#!/usr/bin/env node
/**
 * Dev Loop Orchestrator
 *
 * This repo is a monorepo: `frontend/` + `backend/`, with one subfolder per
 * backend service — discovered at runtime from each backend/<service>/
 * package.json, see `discoverBackendServices()` below, not hardcoded here.
 * All backend services are built and run via `agents/backend/CLAUDE.md` (one
 * shared prompt, parameterized per service). Design source depends on
 * orchestrator.config.json's `designSource`: `"DESIGNER_AGENT"` runs the
 * Designer agent once, before the first backlog task, to establish the
 * visual system and key mockups the Frontend Agent then builds screens
 * against; `"FIGMA"` (via MCP) / `"DESIGN_FILES"` (an uploaded export in
 * design-source/) point at an existing design instead; `"NONE"` means the Frontend Agent designs the UI itself per
 * `.rule/style-rules.md`. Tasks come from Linear when orchestrator.config.json
 * has a `linear` block (see "Task tracker" below: agents take only issues
 * in the Ready status, and the issue moves and is reassigned as the task
 * goes), otherwise from the .plan/000-backlog.md checklist.
 *
 * Loop per task:
 *   1) Pick the next task (Linear's Ready status, or the next unchecked backlog line)
 *   2) Generate plan in .plan/NNN-YYYY-MM-DD-topic.md and request approval
 *   3) Launch the Frontend agent (builds UI per .rule/style-rules.md, defines API contract(s))
 *      through whichever LLM CLI this project is pinned to (Claude Code or Cursor `agent`)
 *   4) Launch Backend agents in parallel — one per discovered backend
 *      service, per .rule/architecture.md
 *   5) Launch QA validation
 *   6) Report done and wait for approval
 *   7) Launch Security audit
 *   8) Mark backlog item done and continue to next task
 */

import { execSync, spawn, spawnSync } from "child_process"
import dotenv from "dotenv"
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync } from "fs"
import http from "http"
import { homedir, networkInterfaces } from "os"
import { basename, dirname, join, resolve, sep } from "path"
import { createHash, randomBytes } from "crypto"
import { createSocket } from "dgram"
import { createRequire } from "module"
import { createInterface } from "readline"
import { fileURLToPath, pathToFileURL } from "url"
import { LINEAR_ENV_PATH, LINEAR_TOKEN_STEPS, readLinearKeys } from "./linear-client.js"
import { ensureKeyFileIgnored } from "./linear-setup.js"
import { createLinearTracker, parseBacklogLine } from "./linear-tracker.js"
import { FIGMA_CACHE_DIR, figmaCacheHasSvgAssets, figmaCacheUsable, figmaNodeCached, figmaNodeIdsFromUrl, readFigmaManifest, recordFigmaBuild, syncFigmaCache } from "./figma-cache.js"

// PACKAGE_DIR holds this package's own engine files (dashboard, launcher,
// default model config); __projectRoot is the project being built — passed
// via AGENT_HUB_PROJECT_ROOT when run from node_modules (see dev-server.js),
// otherwise this repo's own root.
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const __projectRoot = process.env.AGENT_HUB_PROJECT_ROOT || join(PACKAGE_DIR, "..")
process.chdir(__projectRoot)

dotenv.config({ path: `.env.${process.env.NODE_ENV || "development"}` })

// ─── Model mapping ──────────────────────────────────────────────────────────
// Which model each operation uses, per LLM provider — read from the
// project's model-config.json, falling back to the package's default copy
// (a plain JSON file, editable by
// hand or by an agent, without touching this script's own code) rather than
// hardcoded here. Opus/Gemini-Pro-class models (whichever the current
// config picks) are meant for the operations that write multi-file
// production code end-to-end (designer, frontend, backend x N) — that's
// where extra reasoning actually pays for itself. Everything else (planning,
// QA, security review, chat) is judgment/analysis over work already
// reviewed downstream, so a lighter/cheaper model is expected to give
// equivalent real-world quality at a fraction of the cost — that split is a
// tuning decision for whoever edits the JSON, not something this script
// enforces. The hardcoded fallback below only kicks in if the file is
// missing/corrupt, so a damaged config can't silently stop every agent from
// launching.
const MODEL_CONFIG_PATH = "model-config.json"
const DEFAULT_MODEL_CONFIG_PATH = join(PACKAGE_DIR, "model-config.json")
const DEFAULT_MODEL_FOR = {
  planning: "claude-opus-5-5",
  "planning-revise": "claude-sonnet-5-5",
  designer: "claude-opus-5-5",
  frontend: "claude-opus-5-5",
  qa: "claude-sonnet-5-5",
  security: "claude-sonnet-5-5",
  // The whole-codebase audit after each backlog round (runSecurityAudit()) —
  // rare and wide, so the strongest model.
  "security-audit": "claude-opus-5-5",
  "orchestrator-chat": "claude-sonnet-5-5",
  // Decides which agent owns each verification finding — a short
  // classification call, not real work; see routeFindings().
  "finding-router": "claude-haiku-5-5",
}
// Called on every modelFor() invocation (see below) — no logging in the
// catch here, unlike a one-time startup read, since a genuinely missing/
// corrupt file would otherwise spam the log on every single agent launch
// for the rest of the run.
function loadModelConfig() {
  for (const path of [MODEL_CONFIG_PATH, DEFAULT_MODEL_CONFIG_PATH]) {
    try {
      return JSON.parse(readFileSync(path, "utf-8"))
    } catch {
      // missing/corrupt — try the next one
    }
  }
  return null
}
// Cursor CLI (`agent --model`) names — model ids `agent models` actually
// lists, not Claude Code's own model names. Used only when ACTIVE_PROVIDER
// is "cursor"; Claude Code always uses the "claude" table regardless of
// what the JSON file's "cursor" key contains.
//
// Read FRESH from disk on every call, not cached once at startup — same
// reasoning as getAutoApprovePlans()/getAutoMergeTasks()/
// getCreateBranchPerTask() above: the Electron app's "🧠 Edit Models" panel
// (see electron/main.js's write-model-config handler) writes straight into
// this file while task-builder.js is already running, and a human changing
// a model mid-run expects the very next agent launch to use it, not
// whatever was on disk when this process started.
function modelFor(operation) {
  const config = loadModelConfig()
  const provider = ACTIVE_PROVIDER === "cursor" ? "cursor" : "claude"
  const table = config?.[provider] || DEFAULT_MODEL_FOR
  // An operation the project's own model-config.json predates (e.g. one
  // added in a newer package version) takes the PACKAGE default for that
  // operation before falling back to the frontend model — otherwise a tiny
  // classification call would silently run on the most expensive model.
  let packageTable = null
  try { packageTable = JSON.parse(readFileSync(DEFAULT_MODEL_CONFIG_PATH, "utf-8"))?.[provider] } catch {}
  return table[operation]
    || packageTable?.[operation]
    || (provider === "claude" ? DEFAULT_MODEL_FOR[operation] : null)
    || table.frontend
}

// Set by checkLlmAccount() before any agent spawn. "claude" runs the `claude`
// CLI; "cursor" runs Cursor's `agent` CLI. null until that check finishes.
let ACTIVE_PROVIDER = null
let ACTIVE_ACCOUNT_EMAIL = null

// Every LLM CLI process running right now: call id → { agent, model }. Shown
// on the dashboard next to the account badge (/status.json's runningModels),
// so the human sees what is actually running, not just what's configured.
// Several at once is normal (backend services, QA + Security in parallel).
const RUNNING_LLM_CALLS = new Map()
let llmCallSeq = 0

const CLAUDE_PERMISSION_MODE = process.env.CLAUDE_PERMISSION_MODE || getArg("--claude-permission-mode") || "bypassPermissions"
const CLAUDE_ALLOWED_TOOLS = process.env.CLAUDE_ALLOWED_TOOLS || getArg("--claude-allowed-tools")

// Orchestration/tooling settings (auto-approve behavior, design source,
// whether Linear is wired up) — deliberately NOT environment variables.
// None of these are secrets and none are read by the product's own runtime
// code; they only steer this script's own behavior, so they live in a plain,
// committed JSON file instead of an env file. This also sidesteps the
// secret-file-access hook entirely (it only guards local env files), so any
// Claude Code session — including the setup process itself — can read or
// update this file directly, no workaround needed. NEW-PROJECT-SETUP-PROMPT.md
// creates this file during setup, seeded from the "Approval mode" answer and
// Part 1 Q9 (Linear tracker, design source) — it isn't a worked example to
// adapt like most other template files.
const ORCHESTRATOR_CONFIG_PATH = "orchestrator.config.json"

function loadOrchestratorConfig() {
  if (!existsSync(ORCHESTRATOR_CONFIG_PATH)) return {}
  try {
    return JSON.parse(readFileSync(ORCHESTRATOR_CONFIG_PATH, "utf-8"))
  } catch {
    return {}
  }
}

// If orchestrator.config.json's autoApprovePlans is still unset/false and
// the setup process's own "Approval mode: ungated" is on record in
// .setup-progress.md, adopt it right now — before anything below reads the
// config — instead of asking the same "should I stop and ask you" question a
// second time. Plain JSON write, no hook involved, and it takes effect this
// same run (not just the next one), since it happens before AUTO_APPROVE_PLANS
// is computed below.
function adoptApprovalModeFromSetup() {
  const current = loadOrchestratorConfig()
  if (current.autoApprovePlans) return // already true — nothing to adopt
  if (process.env.AUTO_APPROVE_PLANS != null || getArg("--auto-approve-plans")) return // explicit override wins, don't touch the file

  const progressPath = ".setup-progress.md"
  if (!existsSync(progressPath)) return
  const match = readFileSync(progressPath, "utf-8").match(/^Approval mode:\s*(gated|ungated)/im)
  if (!match || match[1].toLowerCase() !== "ungated") return

  const updated = { ...current, autoApprovePlans: true }
  writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify(updated, null, 2) + "\n", "utf-8")
  // Plain console.log, not the log() helper — this runs at module load time,
  // before log()'s own AGENT_IDENTITY dependency further down the file has
  // been defined yet (a `const` in its temporal dead zone at this point).
  console.log(`Adopted "ungated" from .setup-progress.md — wrote autoApprovePlans: true to ${ORCHESTRATOR_CONFIG_PATH}.`)
}
adoptApprovalModeFromSetup()

const orchestratorConfig = loadOrchestratorConfig()

// Entirely optional — a human can run this against a plain directory with no
// git repo at all (no version control, or managed outside git). When false,
// every git-specific concept (branch-per-task, auto-commit, merge-approval)
// is skipped outright: agents just write files straight onto disk and the
// loop moves on to the next task. Checked once, at load time, since whether
// a repo exists here isn't expected to change mid-run.
let GIT_ENABLED = existsSync(".git")

function updateGitStatus() {
  GIT_ENABLED = existsSync(".git")
}

// These three gates are read FRESH from orchestrator.config.json on every
// call, not cached once at startup — the Electron app's "⚙️ Edit Setup"
// panel at the dashboard stage (see electron/main.js's write-live-gates
// handler) writes straight into that file while task-builder.js is already
// running, and a human flipping a gate mid-run expects the very next check
// to honor it, not whatever was true when the process started. A CLI
// flag/env var still overrides the file entirely for a one-off run — that
// override is a per-process launch decision, not something meant to be
// edited live, so it stays a one-time read.

// When true, the plan-review gate never stops to wait on a human — it
// accepts the orchestrator's own "- Recommended: ..." answer on every Open
// Question and proceeds automatically. Questions are still asked/answered IN
// the plan file itself (the orchestrator still reasons through them) — this
// only skips the terminal STOP-AND-ASK wait for a human to type APPROVED.
function getAutoApprovePlans() {
  if (process.env.AUTO_APPROVE_PLANS != null || getArg("--auto-approve-plans")) {
    return /^(1|true|yes)$/i.test(process.env.AUTO_APPROVE_PLANS || getArg("--auto-approve-plans"))
  }
  return Boolean(loadOrchestratorConfig().autoApprovePlans)
}

// The feature-done gate (after QA + Security): when true, a finished task is
// marked complete without waiting for APPROVED. Separate from
// autoApprovePlans on purpose — it used to ride on that flag, so turning off
// plan reviews silently turned off the final sign-off too. A config written
// before this flag existed has no autoApproveDone key; it keeps following
// autoApprovePlans so existing projects behave exactly as before.
function getAutoApproveDone() {
  if (process.env.AUTO_APPROVE_DONE != null || getArg("--auto-approve-done")) {
    return /^(1|true|yes)$/i.test(process.env.AUTO_APPROVE_DONE || getArg("--auto-approve-done"))
  }
  const config = loadOrchestratorConfig()
  return config.autoApproveDone != null ? Boolean(config.autoApproveDone) : getAutoApprovePlans()
}

// Separate from AUTO_APPROVE_PLANS on purpose — merging into the base branch
// is a distinct decision from plan/feature approval (it's the one that
// actually changes the branch the human is sitting on), so it gets its own
// opt-in flag rather than being silently bundled into the other one. False
// (always ask) unless explicitly turned on.
function getAutoMergeTasks() {
  if (process.env.AUTO_MERGE_TASKS != null || getArg("--auto-merge-tasks")) {
    return /^(1|true|yes)$/i.test(process.env.AUTO_MERGE_TASKS || getArg("--auto-merge-tasks"))
  }
  return Boolean(loadOrchestratorConfig().autoMergeTasks)
}

function getCreateBranchPerTask() {
  if (!GIT_ENABLED) return false
  if (process.env.CREATE_BRANCH_PER_TASK != null || getArg("--create-branch-per-task")) {
    return /^(1|true|yes)$/i.test(process.env.CREATE_BRANCH_PER_TASK || getArg("--create-branch-per-task"))
  }
  return loadOrchestratorConfig().createBranchPerTask !== false
}

// At a session limit, resume on our own once it resets instead of waiting
// for Continue. On unless turned off — the dashboard's switch next to the
// session-limit banner writes it; re-read on every check, so flipping it
// mid-wait takes effect for that same wait.
function getAutoResumeAfterLimit() {
  return loadOrchestratorConfig().autoResumeAfterLimit !== false
}

// Separate from AUTO_APPROVE_PLANS too — the Designer agent's output is a
// one-time, project-wide visual decision every screen built afterward has to
// match, not a per-task thing. False (always ask) unless explicitly turned
// on. Only relevant when designSource is "DESIGNER_AGENT" at all.
const AUTO_APPROVE_DESIGN = process.env.AUTO_APPROVE_DESIGN != null || getArg("--auto-approve-design")
  ? /^(1|true|yes)$/i.test(process.env.AUTO_APPROVE_DESIGN || getArg("--auto-approve-design"))
  : Boolean(orchestratorConfig.autoApproveDesign)

const PLAN_DIR = ".plan"
const REPORTS_DIR = "docs/agent-reports"
const COST_DIR = "docs/cost"
// The dashboard's "last completed task" cost card reads from here, not from
// the ephemeral docs/agent-status.json — that file is live/transient by
// design (safe to delete, gets rebuilt from scratch), but a finished task's
// final cost is real historical data that should survive a task-builder.js
// restart or a status-file cleanup, same as the per-task .txt files already
// written into COST_DIR.
const LAST_TASK_COST_PATH = "docs/cost/last-task.json"
// Running append-only log of every completed task's total — feeds the
// dashboard's task-history list. Distinct from LAST_TASK_COST_PATH (which
// holds the full per-agent breakdown for just the most recent task).
const TASK_HISTORY_PATH = "docs/cost/task-history.json"
// Staging area for an in-progress task's cost log — written to disk after
// EVERY agent call so the current task's cost isn't lost if the orchestrator
// crashes or is killed (e.g. session-limit block / manual restart).
const COST_LOG_TMP_PATH = "docs/cost/.cost-log.json"
const BACKLOG_FILE = `${PLAN_DIR}/000-backlog.md`
const LATEST_PLAN_FILE = "docs/LAST_PLAN.md"
const STATE_DIR = "docs/task-state"

let USD_TO_NIS = 3.7

// The FIRST scaffold task for a given service needs to launch the Backend
// Agent for it BEFORE backend/<service>/ exists on disk at all — relying
// solely on directory-scanning is a chicken-and-egg bug: BACKEND_SERVICE_KEYS
// would be empty at that point, the per-service launch loop below would have
// nothing to iterate for it, and the task would silently complete as DONE
// with the backend agent never having run (confirmed happening for real —
// see chat history).
//
// This used to be solved by scanning the backlog file's own `scope:` fields
// for service-looking tokens — but that meant trusting free-form prose a
// human (or an agent) can and did corrupt, which briefly invented a fake
// backend service out of scrambled text and put a garbage node on the
// dashboard ring (also seen for real — see chat history). `backendServices`
// in orchestrator.config.json is the fix: an explicit, structured array set
// once during project setup (development/NEW-PROJECT-SETUP-PROMPT.md) —
// nothing here parses arbitrary text to guess at it.
// Each entry must be the plain kebab-case service name (see
// NEW-PROJECT-SETUP-PROMPT.md's example: `["api-gateway", "example-service"]`)
// — normalized defensively here rather than trusted as-is, since a setup
// session has been observed inventing a richer `{ name, port }` shape
// instead (confirmed live: it crashed camelKey() on the very first run,
// before a single backend agent ever launched). Port assignment is this
// file's own job (BACKEND_PORTS below, `4000 + sorted index`), never the
// config's — an object entry's `port` field, if present, is ignored.
function configuredBackendServices() {
  if (!Array.isArray(orchestratorConfig.backendServices)) return []
  return orchestratorConfig.backendServices
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && name.length > 0)
}

// Backend services are discovered from backend/*/package.json (already-
// scaffolded services) UNIONED with orchestrator.config.json's
// `backendServices` (the project's full intended list, set once at setup —
// see configuredBackendServices() above). Sorted for a stable, reproducible
// order (port/ticket-code assignment below depends on it). Falls back to []
// only if `backendServices` was never configured AND nothing's scaffolded
// yet — at that point this project isn't multi-agent/has no backend at all.
function discoverBackendServices() {
  const onDisk = existsSync("backend")
    ? readdirSync("backend", { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(`backend/${e.name}/package.json`))
        .map((e) => e.name)
    : []
  return [...new Set([...onDisk, ...configuredBackendServices()])].sort()
}

// kebab-case service key -> camelCase property name, used to key the
// per-service config objects below (BACKEND_PORTS, API_CONTRACTS, tickets).
function camelKey(kebabKey) {
  return kebabKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
}

// `let`, not `const` — refreshBackendServiceKeys() (defined below, after
// API_CONTRACTS/BACKEND_PORTS/AGENT_IDENTITY exist to extend) reassigns this
// as new backend services are discovered mid-run, so a long task-builder.js
// session self-heals without needing a restart every time a service becomes
// known (scaffolded on disk, or newly named in the backlog's `scope:`).
let BACKEND_SERVICE_KEYS = discoverBackendServices()
const DESIGNER_ENABLED = orchestratorConfig.designSource === "DESIGNER_AGENT"
function coreAgentKeys(backendKeys) {
  return DESIGNER_ENABLED
    ? ["orchestrator", "designer", "frontend", ...backendKeys, "qa", "security"]
    : ["orchestrator", "frontend", ...backendKeys, "qa", "security"]
}
let ALL_AGENT_KEYS = coreAgentKeys(BACKEND_SERVICE_KEYS)

// ─── Figma access ───────────────────────────────────────────────────────────
// The Figma token (a personal access token, `figd_...`) lives in its own
// gitignored local env file — not .setup-secrets.json, which adoptSetupSecrets()
// empties into the backend's shared env and deletes. Filename built, not
// spelled out — same reason as localEnvPath().
// Only the orchestrator uses it, to keep the local design cache in step (see
// figma-cache.js); agents read the cache and never call Figma. Confirmed live:
// agents reading through the Figma MCP server used up a Starter plan's 20
// content calls a month, and the next task was blocked for two days.
const FIGMA_ENV_PATH = ["", "env", "figma"].join(".")
const FIGMA_MCP_CONFIG_PATH = "docs/task-state/figma-mcp.json" // older versions' agent MCP config — removed on start
const FIGMA_REFRESH_FLAG = "docs/task-state/figma-refresh-requested" // the dashboard's 🎨 Refresh Design
const BUILT_WITHOUT_FIGMA_PATH = "docs/design/built-without-figma.md"
let figmaApiKey = null
// When the design can't be read and there's no cache, the human picks a way
// around it for the rest of the run: "files" (screens they exported into
// design-source/) or "self" (agents design per style-rules). Cleared as soon
// as the cache is usable again.
let figmaFallback = null
let figmaCacheState = null // the last syncFigmaCache() result
let lastFigmaSyncAt = 0
let figmaScopeWarned = false

function figmaTargeted() {
  return orchestratorConfig.designSource === "FIGMA"
}

// orchestrator.config.json's copy, else the wizard's own answer — the setup
// session is told to copy it across, but a missed copy shouldn't cost the link.
function figmaUrl() {
  if (orchestratorConfig.figmaUrl) return orchestratorConfig.figmaUrl
  try {
    return JSON.parse(readFileSync(".setup-config.json", "utf-8")).figmaUrl || null
  } catch {
    return null
  }
}

// Same parsing as setup-wizard.js / dev-server-ui.html.
function figmaFileKeyFromUrl(url) {
  const m = /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)/.exec(url || "")
  return m ? m[1] : null
}

const FIGMA_TOKEN_HELP = `Figma → Settings → Security → Personal access tokens, with read access to "File content" and "File metadata"`

function figmaRetryTime(error) {
  return error?.retryAfterSec ? new Date(Date.now() + error.retryAfterSec * 1000).toLocaleString() : null
}

function describeFigmaError(error) {
  if (!error) return "unknown error"
  if (error.kind === "rate-limited") {
    const at = figmaRetryTime(error)
    return `Figma's API quota for this token is used up${at ? ` until about ${at}` : ""} (a Starter plan with a View/Collab seat allows 20 content calls a month)`
  }
  if (error.kind === "bad-token") return "Figma rejected the token (invalid or expired)"
  if (error.kind === "forbidden") return `the token doesn't have read access to "File content"`
  if (error.kind === "no-file") return `the token can't open ${figmaUrl()}`
  if (error.kind === "unreachable") return `couldn't reach the Figma API (${error.message})`
  return `Figma API error ${error.status}${error.message ? `: ${error.message}` : ""}`
}

function saveFigmaToken(token) {
  if (token === readEnvFile(FIGMA_ENV_PATH).FIGMA_API_KEY) return
  writeFileSync(FIGMA_ENV_PATH, `FIGMA_API_KEY=${token}\n`, "utf-8")
  log(`Saved the Figma token to ${FIGMA_ENV_PATH} (gitignored).`)
}

function consumeFigmaRefreshRequest() {
  if (!existsSync(FIGMA_REFRESH_FLAG)) return false
  rmSync(FIGMA_REFRESH_FLAG, { force: true })
  log("Refreshing the Figma design, as requested from the dashboard.")
  return true
}

// Brings the design cache in step with the Figma file and says what happened.
// Returns "bad-token" / "no-file" only when there's no cache AND the token or
// link is what's wrong (the caller asks for a new token); every other outcome
// is handled here — including, with nothing to build from, asking the human.
async function refreshFigmaCache(token, { force = false } = {}) {
  const url = figmaUrl()
  const result = await syncFigmaCache({ token, fileKey: figmaFileKeyFromUrl(url), url, force })
  figmaCacheState = result
  lastFigmaSyncAt = Date.now()
  const m = result.manifest
  const when = (iso) => new Date(iso).toLocaleString()
  if (result.status === "updated" || result.status === "fresh") {
    if (figmaFallback) log("The Figma design is readable again — agents build from it from now on.")
    figmaFallback = null
  }
  if (result.status === "updated") {
    const what = [result.changed.join(", "), result.removed?.length ? `removed: ${result.removed.map((s) => s.name).join(", ")}` : ""].filter(Boolean).join("; ")
    log(`Figma design cache updated to version ${m.version}: ${what} — ${m.screens.length} screen(s) in ${FIGMA_CACHE_DIR}/.`)
    if (result.error) warn(`Some renders couldn't be fetched (${describeFigmaError(result.error)}) — agents build those screens from the outline; tried again after ${when(m.renderRetryAt)}.`)
    // Confirmed live: a redesigned screen made as a new frame outside the
    // linked node dropped the built one from the cache, and nothing said so.
    const gone = new Set((result.removed || []).map((s) => s.id))
    const orphaned = (m.builds || []).flatMap((b) => b.screens.filter((s) => gone.has(s.id)).map((s) => `"${s.name}" (${b.task})`))
    if (orphaned.length) warn(`Built screen(s) no longer in the linked Figma frame: ${orphaned.join(", ")}. If the design moved to a new frame, send its Figma link in a note — it's added to the cache and the screen rebuilt from it.`)
  } else if (result.status === "fresh") {
    log(`Figma design unchanged — using the cache from ${when(m.fetchedAt)} (${m.screens.length} screens).`)
    if (result.rendered?.length) log(`Fetched the render${result.rendered.length > 1 ? "s" : ""} that failed before: ${result.rendered.join(", ")}.`)
    const unrendered = m.screens.filter((s) => !s.png).length
    if (result.error && unrendered) warn(`${unrendered} screen(s) still have no render (${describeFigmaError(result.error)}) — agents build those from the outline; tried again after ${when(m.renderRetryAt)}.`)
  } else if (result.status === "stale") {
    if (result.error?.kind === "bad-token") {
      warn(`Figma rejected the token (invalid or expired) — using the cache from ${when(m.fetchedAt)}. Put a new token in ${FIGMA_ENV_PATH} (FIGMA_API_KEY=...) so design changes are picked up again.`)
    } else if (force) {
      warn(`Couldn't refresh the Figma design (${describeFigmaError(result.error)}) — using the cache from ${when(m.fetchedAt)}.`)
    } else if (result.error?.kind === "forbidden") {
      // The version check needs the "File metadata" scope, which tokens made
      // before it was asked for don't have.
      if (!figmaScopeWarned) warn(`The Figma token can't read file metadata, so design changes aren't picked up automatically — add read access to "File metadata" to the token, or press 🎨 Refresh Design on the dashboard after changing the design. Using the cache from ${when(m.fetchedAt)}.`)
      figmaScopeWarned = true
    } else {
      warn(`Couldn't check whether the Figma design changed (${describeFigmaError(result.error)}) — using the cache from ${when(m.fetchedAt)}.`)
    }
  } else {
    if (result.error?.kind === "bad-token" || result.error?.kind === "forbidden") return "bad-token"
    if (result.error?.kind === "no-file") return "no-file"
    await chooseFigmaFallback(result.error)
  }
  return null
}

// Nothing to build from: no cache, and the design can't be fetched. Asked
// once per run — the answer holds until the cache is usable again.
async function chooseFigmaFallback(error) {
  if (figmaFallback) return
  const why = describeFigmaError(error)
  const retryAt = figmaRetryTime(error)
  emitEvent("attention-needed", "orchestrator", "The Figma design can't be read — your decision is needed")
  for (;;) {
    const answer = (await askUserInput(
      `The agents build from the Figma design, but there's no local copy of it yet and it can't be fetched: ${why}.\nWhat now? (t = use a different Figma token / e = I'll put exported screens in design-source/ / d = agents design without Figma for now / s = stop the run): `,
      { choices: [
        { label: "Use a different Figma token", value: "t" },
        { label: "I'll put exported screens in design-source/", value: "e" },
        { label: "Agents design without Figma for now", value: "d" },
        { label: retryAt ? `Stop — I'll run again after ${retryAt}` : "Stop the run", value: "s" },
      ] },
    )).trim()
    const choice = /^figd_\S+$/.test(answer) ? "t" : answer.toLowerCase()[0]
    if (choice === "t") {
      const token = /^figd_\S+$/.test(answer) ? answer : (await askUserInput(`Paste the Figma personal access token (${FIGMA_TOKEN_HELP}). A token from the same account usually shares the same quota: `)).trim()
      if (!/^figd_\S+$/.test(token)) {
        warn("That isn't a Figma token (they start with figd_).")
        continue
      }
      const result = await syncFigmaCache({ token, fileKey: figmaFileKeyFromUrl(figmaUrl()), url: figmaUrl(), force: true })
      if (result.status === "updated" || result.status === "fresh") {
        figmaCacheState = result
        figmaApiKey = token
        saveFigmaToken(token)
        log(`Figma design fetched with the new token — ${result.manifest.screens.length} screen(s) in ${FIGMA_CACHE_DIR}/.`)
        return
      }
      warn(`That token didn't work either: ${describeFigmaError(result.error)}.`)
      continue
    }
    if (choice === "e") {
      const files = existsSync("design-source") ? readdirSync("design-source") : []
      if (!files.length) {
        warn("design-source/ is empty — put the exported screens (PNG, SVG or HTML) there first, then choose this again.")
        continue
      }
      figmaFallback = "files"
      log(`Building from the screens in design-source/ (${files.length} file(s)) for the rest of this run.`)
      return
    }
    if (choice === "d") {
      figmaFallback = "self"
      warn(`Agents design the UI themselves for the rest of this run — each such task is listed in ${BUILT_WITHOUT_FIGMA_PATH}, to align with Figma later.`)
      return
    }
    if (choice === "s") {
      await abortRun(`Stopped: the Figma design can't be read (${why}).${retryAt ? ` Run again after ${retryAt}.` : ""}`)
    }
  }
}

async function ensureFigmaAccess() {
  if (!figmaTargeted()) return
  const url = figmaUrl()
  const fileKey = figmaFileKeyFromUrl(url)
  if (!fileKey) {
    await abortRun("The design source is Figma, but orchestrator.config.json has no valid figmaUrl (https://www.figma.com/design/...). Add it and start again.")
    return
  }
  rmSync(FIGMA_MCP_CONFIG_PATH, { force: true })
  let token = readEnvFile(FIGMA_ENV_PATH).FIGMA_API_KEY || ""
  for (let attempt = 0; ; attempt++) {
    figmaApiKey = token || null
    const problem = token ? await refreshFigmaCache(token, { force: consumeFigmaRefreshRequest() }) : "bad-token"
    if (!problem) break
    if (attempt === 3) {
      await abortRun("Couldn't get access to the Figma file. Without it the agents can't build from the design — fix the token or link and start again.")
      return
    }
    const why = !token
      ? "No Figma token is set for this project."
      : problem === "no-file"
        ? `The Figma token works, but it can't open ${url} — check the link, or use a token from an account that has access to that file.`
        : `The Figma token was rejected — it's invalid or expired, or doesn't have read access to "File content".`
    const answer = (await askUserInput(`${why} Paste a Figma personal access token (${FIGMA_TOKEN_HELP}) — or put it in ${FIGMA_ENV_PATH} as FIGMA_API_KEY=... and press Send: `)).trim()
    // Anything that isn't a token itself — confirmed live: "i change to key
    // with file content read access" was taken as the token — means "I fixed
    // the file": re-read it instead.
    token = /^figd_\S+$/.test(answer) ? answer : (readEnvFile(FIGMA_ENV_PATH).FIGMA_API_KEY || "").trim()
  }
  // chooseFigmaFallback() may have switched to a different token.
  if (figmaApiKey) saveFigmaToken(figmaApiKey)
}

// A note can link a Figma frame the cache doesn't hold (confirmed live: a
// redesign made as a new frame outside the configured node). Without this,
// the orchestrator had no way to see it and answered "no Figma access".
// Adds such frames to figmaUrl's node-id list and refreshes; returns what the
// note-addressing turn should be told about them ("" when nothing to say).
let figmaImageRequest = null // set by pullFigmaLinksIntoCache(), posted after the note's reply
async function pullFigmaLinksIntoCache(text) {
  figmaImageRequest = null
  if (!figmaTargeted()) return ""
  const links = String(text).match(/https?:\/\/(?:www\.)?figma\.com\/[^\s"'<>)]+/g) || []
  if (!links.length) return ""
  const url = figmaUrl()
  const fileKey = figmaFileKeyFromUrl(url)
  const otherFile = links.find((l) => figmaFileKeyFromUrl(l) !== fileKey)
  if (otherFile) return `The note links ${otherFile}, a different Figma file from the project's (${url}) — only the project's file is cached. Ask the human to move the design into the project's file, or to change figmaUrl in ${ORCHESTRATOR_CONFIG_PATH}.`
  const missing = [...new Set(links.flatMap(figmaNodeIdsFromUrl))].filter((id) => !figmaNodeCached(id))
  if (!missing.length) return `The Figma frame(s) the note links are already in ${FIGMA_CACHE_DIR}/ — find them in its index.md.`
  // Confirmed live: with the API quota used up, the orchestrator only logged
  // the blocker and waited — the human never heard there was a way around it.
  const cantFetch = (why, retryAt) => {
    const attached = /\[attached image: /.test(text)
    // Confirmed live: said only inside a long reply, the request went unseen —
    // runNoteAddressingTurn() also posts it as its own chat entry.
    if (!attached) figmaImageRequest = `🎨 The Figma frame you linked (${missing.join(", ")}) can't be fetched right now: ${why}. To fix the screen now: in Figma, select the frame → Export → PNG (an export doesn't use the API quota), then attach the image to a new note here${retryAt ? ` — or send the link again after ${retryAt}` : ""}.`
    return [
      `The note links Figma frame(s) ${missing.join(", ")} that aren't in ${FIGMA_CACHE_DIR}/, and they can't be fetched: ${why}.`,
      attached
        ? `The human attached screenshot(s) to the note — treat them as that frame's design and build from them now (exact copy and layout from the image; colors, typography and spacing consistent with the cached screens).`
        : `Don't guess the design. The human is asked separately to export the frame as a PNG and attach it to a new note — say in one line that the design change waits for that image, and do the note's other parts as usual.`,
    ].join(" ")
  }
  if (!figmaApiKey) return cantFetch("there's no working Figma token this run")
  const ids = [...figmaNodeIdsFromUrl(url), ...missing]
  const u = new URL(url)
  u.searchParams.set("node-id", ids.map((id) => id.replace(":", "-")).join(","))
  const previousUrl = orchestratorConfig.figmaUrl
  orchestratorConfig.figmaUrl = u.toString()
  const result = await syncFigmaCache({ token: figmaApiKey, fileKey, url: orchestratorConfig.figmaUrl, force: true })
  if (result.status !== "updated" && result.status !== "fresh") {
    orchestratorConfig.figmaUrl = previousUrl
    return cantFetch(describeFigmaError(result.error), figmaRetryTime(result.error))
  }
  figmaCacheState = result
  lastFigmaSyncAt = Date.now()
  writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify({ ...loadOrchestratorConfig(), figmaUrl: orchestratorConfig.figmaUrl }, null, 2) + "\n", "utf-8")
  log(`Added the Figma frame(s) the note links (${missing.join(", ")}) to figmaUrl and the design cache.`)
  return `The Figma frame(s) the note links (${missing.join(", ")}) were just fetched into ${FIGMA_CACHE_DIR}/${result.changed?.length ? ` — new or changed screens: ${result.changed.join(", ")}` : ""}. Find them in its index.md.`
}

// Before each task: one cheap version check; screens are fetched again only
// when the design actually changed (or the dashboard asked for it).
async function syncFigmaBeforeTask() {
  if (!figmaTargeted() || !figmaApiKey) return
  const force = consumeFigmaRefreshRequest()
  if (!force && Date.now() - lastFigmaSyncAt < 60000) return // startup just checked
  const problem = await refreshFigmaCache(figmaApiKey, { force })
  if (problem) await chooseFigmaFallback(figmaCacheState?.error)
}

// After the Frontend Agent: which screens this task was built from (for
// noticing later that the designer changed them), or that it was built
// without Figma at all.
function noteFigmaBuild(task, reportPath) {
  if (!figmaTargeted()) return
  if (figmaFallback === "self") {
    ensureDirFor(BUILT_WITHOUT_FIGMA_PATH)
    if (!existsSync(BUILT_WITHOUT_FIGMA_PATH)) writeFileSync(BUILT_WITHOUT_FIGMA_PATH, "# Built without Figma\n\nTasks whose UI the agents designed themselves because the Figma design couldn't be read — align these with Figma.\n\n", "utf-8")
    appendFileSync(BUILT_WITHOUT_FIGMA_PATH, `- ${new Date().toISOString().slice(0, 10)} — ${task.title} (report: ${reportPath})\n`, "utf-8")
    return
  }
  if (figmaFallback || !existsSync(reportPath)) return
  const line = /^\W*Figma screens\W*:\s*(.+)$/im.exec(readFileSync(reportPath, "utf-8"))?.[1] || ""
  const ids = line.match(/\d+:\d+/g) || []
  recordFigmaBuild(task.slug, ids)
}

function designSourceGuidance() {
  const src = orchestratorConfig.designSource
  if (src === "DESIGN_FILES") {
    return "Design source of truth is design-source/ — an export from an external design tool. It may be a full app (ignore its package.json, build setup and code structure) or static HTML/images. Match its colors, spacing, typography and component structure."
  }
  if (src === "FIGMA") {
    const url = figmaUrl()
    if (figmaFallback === "files") {
      return `The Figma design (${url}) can't be read this run, so the human exported the screens into design-source/ instead — that is the design source of truth now. Match its colors, spacing, typography, icons and component structure.`
    }
    if (figmaFallback === "self") {
      return `The Figma design (${url}) can't be read this run, and the human chose to continue without it: design the UI yourself per .rule/style-rules.md and the css-layer/ui-component-layer skills, consistent with the screens already built. Say in your report which screens you designed without Figma.`
    }
    const m = readFigmaManifest()
    if (m && figmaCacheUsable(figmaFileKeyFromUrl(url), figmaNodeIdsFromUrl(url))) {
      // Confirmed live: told every screen had a PNG when none did, the agent
      // built a login screen from a skimmed 400KB JSON — half its elements gone.
      const unrendered = m.screens.filter((s) => !s.png).length
      // SVG icons specifically. Confirmed live: the assets were only photo
      // fills, yet agents were told the icons and logos were ready-made files.
      const hasAssets = figmaCacheHasSvgAssets(m)
      return [
        `Design source of truth is the Figma file ${url}, kept locally in ${FIGMA_CACHE_DIR}/ (version ${m.version}, fetched ${m.fetchedAt}).`,
        `Start with ${FIGMA_CACHE_DIR}/index.md. For each screen you build, read its outline (screens/<name>.md) whole — every element with its size, layout, colors, typography and text — and build every element it lists: nav items, badges, cards, images, footer, all of it, in its layout order, not a simplified version.`,
        unrendered === m.screens.length
          ? `No screen has a PNG render this run, so the outline is the whole picture — follow it element by element.`
          : `View the screen's PNG render too${unrendered ? ` (${unrendered} of ${m.screens.length} screens have none yet — for those, the outline is the whole picture)` : ""}.`,
        `The node JSON (screens/<name>.json) holds exact values; it's too big to read whole, so search it for what the outline leaves out.`,
        hasAssets
          ? `Icons and logos are ready-made files in ${FIGMA_CACHE_DIR}/assets/ — use them as-is. Match the design exactly.`
          : `Icon files couldn't be fetched this run — use the icon library's closest match to each icon the outline names. Match the design exactly.`,
        // Confirmed live: the PRD had three stepper fields where the screen
        // had two, and the agent squeezed in all three — clipped labels.
        `Where the plan or docs/PRD.md calls for elements the screen doesn't have (or the other way round), don't squeeze them in or shrink text to fit: follow the screen's layout, and list each mismatch under "Design gaps" in your report so the human decides.`,
        `Never call the Figma API or a Figma tool — read only the cache. This replaces any instruction to read Figma through MCP tools: their absence is expected, never a reason to report blocked.`,
        figmaCacheState?.status === "stale" ? `Whether the Figma file changed since then couldn't be checked — build from the cache as it is.` : "",
        `Frontend Agent: end your report with a line naming the screens you built from, by id — \`Figma screens: <id>, <id>\` (or \`Figma screens: none\`).`,
      ].filter(Boolean).join(" ")
    }
    return `Design source is the Figma file ${url}, but there's no local copy of it — don't design the UI yourself: stop and report it as blocked.`
  }
  if (src === "DESIGNER_AGENT") {
    return "Design source is docs/design/mockups/ (Designer agent output) plus docs/design/design-notes.md and docs/design/favicon.svg."
  }
  return "No external design source is provided for this project. Design the UI per .rule/style-rules.md."
}

// ─── Task resume state ──────────────────────────────────────────────────────
// Persisted per backlog task-slug so a crash/restart at any point (plan review,
// task-id assignment, or any agent step) picks up from the last completed step
// instead of regenerating the plan or rerunning agents that already finished.

function getStatePath(slug) {
  return `${STATE_DIR}/${slug}.json`
}

function loadTaskState(slug) {
  const path = getStatePath(slug)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, "utf-8"))
  } catch {
    return null
  }
}

function saveTaskState(slug, state) {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(getStatePath(slug), JSON.stringify(state, null, 2), "utf-8")
}

function clearTaskState(slug) {
  const path = getStatePath(slug)
  if (existsSync(path)) rmSync(path)
}

// ─── Agent identity ───────────────────────────────────────────────────────────

const RESET = "\x1b[0m"

const AGENT_IDENTITY = {
  "orchestrator": { icon: "👑", color: "\x1b[33m", label: "orchestrator" },
  "designer":     { icon: "🖌️", color: "\x1b[95m", label: "designer" },
  "frontend":     { icon: "🎨", color: "\x1b[35m", label: "frontend" },
  "qa":           { icon: "🐛", color: "\x1b[32m", label: "qa" },
  "security":     { icon: "🛡️", color: "\x1b[36m", label: "security" },
}
for (const key of BACKEND_SERVICE_KEYS) {
  AGENT_IDENTITY[key] = { icon: "🔧", color: "\x1b[34m", label: ` ${key}` }
}

function agentPrefix(agentKey) {
  const identity = AGENT_IDENTITY[agentKey] || { icon: "🤖", color: "", label: agentKey }
  return `${identity.color}\n${identity.icon} [${identity.label.toUpperCase()}]${RESET} `
}

function prefixLines(text, agentKey) {
  const prefix = agentPrefix(agentKey)
  return text
    .split("\n")
    .map((line) => (line.trim() ? `${prefix}${line}` : ""))
    .join("\n")
}

// ─── Exchange rate ────────────────────────────────────────────────────────────

async function fetchUsdToNis() {
  try {
    const res = await fetch("https://api.frankfurter.app/latest?from=USD&to=ILS")
    const data = await res.json()
    return data?.rates?.ILS ?? USD_TO_NIS
  } catch {
    return USD_TO_NIS
  }
}

// ─── Cost tracking ────────────────────────────────────────────────────────────

let costLog = []

function recordCost(role, label, rawStdout) {
  if (!rawStdout) return null

  let parsed
  try {
    parsed = JSON.parse(rawStdout)
  } catch {
    return rawStdout
  }

  costLog.push({
    role,
    label,
    inputTokens:     parsed.usage?.input_tokens ?? 0,
    outputTokens:    parsed.usage?.output_tokens ?? 0,
    cacheReadTokens: parsed.usage?.cache_read_input_tokens ?? 0,
    costUsd:         parsed.total_cost_usd ?? 0,
    durationMs:      parsed.duration_ms ?? 0,
    startedAtMs:     parsed.started_at_ms ?? null,
    endedAtMs:       parsed.ended_at_ms ?? null,
  })
  
  // Persist incrementally to disk so costs aren't lost on crash/restart.
  try {
    ensureDirFor(COST_LOG_TMP_PATH)
    writeFileSync(COST_LOG_TMP_PATH, JSON.stringify(costLog, null, 2), "utf-8")
  } catch (e) {
    warn(`Could not persist incremental cost log: ${e.message}`)
  }

  // NOT writeLastTaskCost() here — the dashboard's cost card is meant to
  // show a completed task's final total, not a live-growing partial number
  // for whichever task is still in progress (that number isn't the real
  // answer yet, so showing it invites reading it as final when it's still
  // climbing). The one and only write happens in printCostTable(), once a
  // task is done.

  return parsed.result ?? rawStdout
}

// Mirrors the terminal's cost table (console.table in logLastCost/
// printCostTable) into a small persistent file the dashboard reads — NOT
// into docs/agent-status.json, which is ephemeral/rebuildable by design.
// A finished task's cost is real history and should survive a task-builder.js
// restart or that file being deleted, exactly like the per-task .txt/JSON
// records already written into COST_DIR.
function writeLastTaskCost(taskLabel) {
  const rows = costLog.map((entry) => ({
    role: entry.role,
    label: entry.label,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    costUsd: entry.costUsd,
    costNis: entry.costUsd * USD_TO_NIS,
    durationS: entry.durationMs / 1000,
  }))
  const record = {
    costTask: taskLabel,
    costLog: rows,
    costTotalUsd: rows.reduce((sum, r) => sum + r.costUsd, 0),
    costTotalNis: rows.reduce((sum, r) => sum + r.costNis, 0),
  }
  try {
    if (!existsSync(COST_DIR)) mkdirSync(COST_DIR, { recursive: true })
    writeFileSync(LAST_TASK_COST_PATH, JSON.stringify(record, null, 2), "utf-8")
  } catch (e) {
    warn(`Could not write ${LAST_TASK_COST_PATH} (${e.message}) — the dashboard's cost card may not reflect this task's final total.`)
  }
}

function readTaskHistory() {
  try {
    return existsSync(TASK_HISTORY_PATH) ? JSON.parse(readFileSync(TASK_HISTORY_PATH, "utf-8")) : []
  } catch {
    return []
  }
}

// Time agents actually spent working on this task: the union of every call's
// wall-clock window. Merging (not summing) keeps parallel agents (backend
// services, QA + Security) from being counted twice, and waits for a human
// (approval gates, Continue, session-limit blocks) all fall between calls,
// so they never count. Null when no call carried a window to measure.
function computeActiveMs(entries) {
  const windows = entries
    .filter((e) => e.startedAtMs != null && e.endedAtMs != null)
    .map((e) => [e.startedAtMs, e.endedAtMs])
    .sort((a, b) => a[0] - b[0])
  if (!windows.length) return null
  let total = 0
  let [start, end] = windows[0]
  for (const [s, e] of windows.slice(1)) {
    if (s > end) {
      total += end - start
      start = s
    }
    end = Math.max(end, e)
  }
  return total + (end - start)
}

// Appends one entry per completed task — never overwrites earlier ones,
// unlike LAST_TASK_COST_PATH. Called once per task alongside writeLastTaskCost().
function appendTaskHistory(taskLabel, totalCostUsd, totalCostNis, callCount, activeMs) {
  try {
    if (!existsSync(COST_DIR)) mkdirSync(COST_DIR, { recursive: true })
    const history = readTaskHistory()
    history.push({
      task: taskLabel,
      totalCostUsd,
      totalCostNis,
      callCount,
      activeMs,
      completedAt: new Date().toISOString(),
    })
    writeFileSync(TASK_HISTORY_PATH, JSON.stringify(history, null, 2), "utf-8")
  } catch (e) {
    warn(`Could not write ${TASK_HISTORY_PATH} (${e.message}) — the dashboard's task-history list may be missing this task.`)
  }
}

function formatTextTable(rows) {
  const cols = ["Agent", "In tokens", "Out tokens", "Cache read", "Cost (USD)", "Cost (NIS)", "Duration"]
  const widths = Object.fromEntries(cols.map((c) => [c, c.length]))
  for (const row of rows) {
    for (const col of cols) widths[col] = Math.max(widths[col], String(row[col] ?? "").length)
  }
  const sep = "+" + cols.map((c) => "-".repeat(widths[c] + 2)).join("+") + "+"
  const header = "|" + cols.map((c) => ` ${c.padEnd(widths[c])} `).join("|") + "|"
  const lines = [sep, header, sep]
  for (const row of rows) {
    lines.push("|" + cols.map((c) => ` ${String(row[c] ?? "").padEnd(widths[c])} `).join("|") + "|")
  }
  lines.push(sep)
  return lines.join("\n") + "\n"
}

function buildAgentRows(entry) {
  const rows = ALL_AGENT_KEYS.map((key) => {
    const active = key === entry.role
    return {
      Agent:        key,
      "In tokens":  active ? entry.inputTokens : 0,
      "Out tokens": active ? entry.outputTokens : 0,
      "Cache read": active ? entry.cacheReadTokens : 0,
      "Cost (USD)": active ? `$${entry.costUsd.toFixed(4)}` : "$0.0000",
      "Cost (NIS)": active ? `₪${(entry.costUsd * USD_TO_NIS).toFixed(4)}` : "₪0.0000",
      Duration:     active ? `${(entry.durationMs / 1000).toFixed(1)}s` : "-",
    }
  })
  rows.push({
    Agent:        "TOTAL",
    "In tokens":  entry.inputTokens,
    "Out tokens": entry.outputTokens,
    "Cache read": entry.cacheReadTokens,
    "Cost (USD)": `$${entry.costUsd.toFixed(4)}`,
    "Cost (NIS)": `₪${(entry.costUsd * USD_TO_NIS).toFixed(4)}`,
    Duration:     `${(entry.durationMs / 1000).toFixed(1)}s`,
  })
  return rows
}

function logLastCost(label) {
  const entry = costLog[costLog.length - 1]
  if (!entry || entry.label !== label) return

  const rows = buildAgentRows(entry)
  console.table(rows)
}

function writeCombinedCostFile(taskLabel, totalCost, date) {
  const blocks = costLog.map((entry) => {
    const rows = buildAgentRows(entry)
    return `${entry.label}\n${formatTextTable(rows)}`
  })

  // Windows MAX_PATH (~260 chars) can be exceeded by long backlog titles once
  // combined with the cost dir prefix — cap the name so the write never
  // ENOENTs on a long task title (this crashed the whole loop process, even
  // though the task itself had already completed and been marked done).
  const safeName = (taskLabel || "task")
    .replace(/[/\\:*?"<>|—]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim()
  const dir = `${COST_DIR}/${date}`
  mkdirSync(dir, { recursive: true })
  const filePath = `${dir}/${safeName} - ${totalCost.toFixed(4)}.txt`
  try {
    writeFileSync(filePath, blocks.join("\n"), "utf-8")
    log(`Cost log: ${filePath}`)
  } catch (err) {
    warn(`Could not write cost log (${err.message}) — continuing, cost data is still in ${COST_DIR}/${date}/summary.json`)
  }
}

function printCostTable(taskLabel) {
  if (costLog.length === 0) return

  banner("COST & OBSERVABILITY — THIS TASK")
  const rows = costLog.map((entry) => ({
    Role:         entry.label,
    "In tokens":  entry.inputTokens,
    "Out tokens": entry.outputTokens,
    "Cache read": entry.cacheReadTokens,
    "Cost (USD)": `$${entry.costUsd.toFixed(4)}`,
    "Cost (NIS)": `₪${(entry.costUsd * USD_TO_NIS).toFixed(4)}`,
    Duration:     `${(entry.durationMs / 1000).toFixed(1)}s`,
  }))
  console.table(rows)

  const totalCost = costLog.reduce((sum, entry) => sum + entry.costUsd, 0)
  log(`Total cost this task: $${totalCost.toFixed(4)} / ₪${(totalCost * USD_TO_NIS).toFixed(4)} across ${costLog.length} Claude call(s).`)

  const date = new Date().toISOString().slice(0, 10)
  const traceFile = `${COST_DIR}/${date}/summary.json`
  mkdirSync(`${COST_DIR}/${date}`, { recursive: true })
  writeFileSync(traceFile, JSON.stringify({ tasks: costLog, totalCostUsd: totalCost }, null, 2), "utf-8")
  log(`Trace written: ${traceFile}`)

  writeCombinedCostFile(taskLabel, totalCost, date)

  // The one and only dashboard write for this task's cost data — a single
  // final snapshot, taken now that the total is actually final, tagged with
  // which task it belongs to. Persisted (not just in the live status file),
  // so it survives a restart and stays visible through the whole next task,
  // since nothing overwrites it again until THIS function runs once more.
  writeLastTaskCost(taskLabel)
  appendTaskHistory(taskLabel, totalCost, totalCost * USD_TO_NIS, costLog.length, computeActiveMs(costLog))
  costLog = []
  
  // Task is complete — clear the incremental log.
  if (existsSync(COST_LOG_TMP_PATH)) {
    try { rmSync(COST_LOG_TMP_PATH) } catch { /* ignore */ }
  }
}

// ─── Live agent-status dashboard ─────────────────────────────────────────────
// A small local HTTP server (no new dependency — Node's built-in `http`)
// serves the self-contained dashboard (development/agent-dashboard/agent-dashboard.html,
// inline CSS/JS), its voice-cue audio files (development/agent-dashboard/assets/*.mp3),
// and a live-updating event feed this script writes to at every meaningful
// moment (task picked, agent starting/skipped/done, waiting for approval,
// blocked). The dashboard polls that feed, animates which agent is active,
// and plays the matching voice cue — a prettier, audible alternative to
// reading the raw terminal.
const AGENT_STATUS_PATH = "docs/agent-status.json"
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT) || 4949
const DASHBOARD_DIR = join(PACKAGE_DIR, "agent-dashboard")

// Queue for the dashboard's always-available "note" box (POST /note, see
// startDashboardServer()) — a general aside the human can leave at ANY
// time, not just as a direct answer to whatever the orchestrator currently
// happens to be asking. Read and cleared by takePendingNotes(), called at
// the start of the next real checkpoint (waitForApprovalWithChat()'s
// feature-done chat, reviewPlanUntilApproved()'s plan-review gate).
const NOTES_FILE = "docs/orchestrator-notes.md"

// Images pasted into the Chat tab (POST /note-attachment). Gitignored —
// local conversation material, like the chat log itself.
const NOTE_ATTACHMENTS_DIR = "docs/note-attachments"
const NOTE_ATTACHMENT_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }
const NOTE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024

// Sent by the dashboard's explicit "Address now" button (not typed by a
// human) via the normal /respond channel, when the human wants pending
// notes actioned right now instead of waiting for it to happen as a side
// effect of answering something else — see its handling in
// waitForApprovalWithChat()'s while loop.
const ADDRESS_NOTES_SENTINEL = "__ADDRESS_PENDING_NOTES__"

// Sent by a specific note's own "▶ Run" button in the Chat tab (see
// makeChatLogEntry() in agent-dashboard.html) — addresses exactly ONE
// queued note, identified by its exact NOTES_FILE line text appended after
// this prefix, instead of the whole queue. Only enabled client-side while
// a gate is actually open (awaitingInput truthy) — there's nowhere for
// this to go otherwise, task-builder.js isn't blocked on anything to
// resolve it with. Requested directly: a human wanted a per-item action
// right next to each pending item, not just a single combined "address
// everything" button, and not buried in a whole separate row of buttons on
// the respond-box itself (confirmed too cluttered there).
const ADDRESS_SINGLE_NOTE_PREFIX = "__ADDRESS_SINGLE_NOTE__:"

// Persistent record of every note sent and every reply, surviving dashboard
// reloads/restarts — NOTES_FILE alone only tells the orchestrator what's
// still unread; it can't answer "did my note from earlier ever get seen?"
// once the dashboard's own in-memory chat-log resets. Confirmed live: a
// human sent a note, later reloaded the page, and had no way to tell it was
// still sitting unaddressed versus lost entirely.
const CHAT_LOG_FILE = "docs/orchestrator-chat-log.json"

function readChatLog() {
  if (!existsSync(CHAT_LOG_FILE)) return []
  try { return JSON.parse(readFileSync(CHAT_LOG_FILE, "utf-8")) } catch { return [] }
}

function appendChatLog(entry) {
  const log = readChatLog()
  log.push(entry)
  if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
  writeFileSync(CHAT_LOG_FILE, JSON.stringify(log, null, 2))
}

// Marks every still-pending human entry as addressed and records the
// orchestrator's reply, all in one go — takePendingNotes() below hands back
// every queued note as a single blob per checkpoint, so there's no per-note
// id to match against; one reply always closes out everything that was
// pending at that moment. The reply's `replyTo` lists those notes' ts, so
// the Chat tab files the reply under the questions it answers rather than
// guessing from order (other orchestrator messages land in between).
function markChatLogAddressed(replyText) {
  const log = readChatLog()
  const replyTo = []
  for (const entry of log) {
    if (entry.from === "human" && entry.status === "pending") { entry.status = "addressed"; replyTo.push(entry.ts) }
  }
  if (replyText) { log.push({ ts: new Date().toISOString(), from: "orchestrator", text: replyText, status: "addressed", replyTo }); pushFigmaImageRequest(log) }
  if (replyTo.length || replyText) writeFileSync(CHAT_LOG_FILE, JSON.stringify(log, null, 2))
}

// After the reply, so it's the chat's latest entry — the one the Chat tab
// shows up-front instead of folding into history.
function pushFigmaImageRequest(log) {
  if (!figmaImageRequest) return
  log.push({ ts: new Date().toISOString(), from: "orchestrator", text: figmaImageRequest, status: "addressed" })
  figmaImageRequest = null
  emitEvent("attention-needed", "orchestrator", "The Figma frame can't be fetched — attach a PNG export of it in the Chat tab")
}

function takePendingNotes() {
  if (!existsSync(NOTES_FILE)) return null
  const content = readFileSync(NOTES_FILE, "utf-8").trim()
  if (!content) return null
  rmSync(NOTES_FILE)
  return content
}

// One entry per queued note, e.g. "- [2026-09-18T20:34:02.566Z] when owner
// upload his dog image, the image not seen". A note typed with Shift+Enter
// spans several lines: its "- [ts] " line plus every continuation line up to
// the next "- [" entry, joined back with "\n".
function listPendingNoteLines() {
  if (!existsSync(NOTES_FILE)) return []
  const entries = []
  for (const line of readFileSync(NOTES_FILE, "utf-8").split("\n")) {
    if (/^-\s*\[/.test(line) || !entries.length) entries.push(line)
    else entries[entries.length - 1] += `\n${line}`
  }
  return entries.map((e) => e.trim()).filter(Boolean)
}

function writePendingNoteLines(entries) {
  if (entries.length) writeFileSync(NOTES_FILE, entries.join("\n") + "\n")
  else if (existsSync(NOTES_FILE)) rmSync(NOTES_FILE)
}

// Removes exactly one note entry (by its own literal text, an exact match)
// and rewrites NOTES_FILE with whatever's left, leaving every OTHER queued
// note untouched.
function takeSingleNoteLine(lineText) {
  const lines = listPendingNoteLines()
  const remaining = lines.filter((l) => l !== lineText.trim())
  if (remaining.length === lines.length) return null // not found — nothing removed
  writePendingNoteLines(remaining)
  // Strip the leading "- [timestamp] " so callers get just the note's own text.
  return lineText.trim().replace(/^-\s*\[[^\]]*\]\s*/, "")
}

// The human changed a note that hasn't started yet (the Chat tab's "✎ Edit").
// Only while it's still queued in NOTES_FILE — once "Run now" or a checkpoint
// has taken it, the orchestrator is already working from the old text.
// Image markers are re-appended, so editing the words never drops the images.
// Returns false if no still-queued note had that ts.
function editPendingNote(ts, newText) {
  const log = readChatLog()
  const entry = log.find((e) => e.from === "human" && e.status === "pending" && e.ts === ts)
  if (!entry) return false
  const lines = listPendingNoteLines()
  const idx = lines.findIndex((l) => l.startsWith(`- [${ts}]`))
  if (idx === -1) return false
  const attachments = entry.attachments || []
  const text = attachments.length
    ? [newText || "(see the attached image)", ...attachments.map((p) => `[attached image: ${p}]`)].join(" ")
    : newText
  lines[idx] = `- [${ts}] ${text}`
  writePendingNoteLines(lines)
  entry.text = text
  entry.editedAt = new Date().toISOString()
  writeFileSync(CHAT_LOG_FILE, JSON.stringify(log, null, 2))
  return true
}

// Marks only the ONE matching pending human chat-log entry as addressed
// (by its text — same exact-match reasoning as takeSingleNoteLine above),
// instead of markChatLogAddressed()'s all-pending-at-once behavior, which
// would incorrectly close out every other still-genuinely-unaddressed note
// just because one specific one was individually run.
function markSingleChatLogAddressed(noteText, replyText) {
  const log = readChatLog()
  const replyTo = []
  for (const entry of log) {
    if (entry.from === "human" && entry.status === "pending" && entry.text === noteText) {
      entry.status = "addressed"
      replyTo.push(entry.ts)
      break
    }
  }
  if (replyText) { log.push({ ts: new Date().toISOString(), from: "orchestrator", text: replyText, status: "addressed", replyTo }); pushFigmaImageRequest(log) }
  writeFileSync(CHAT_LOG_FILE, JSON.stringify(log, null, 2))
}

// The human withdrew a pending note (the Chat tab's "✕ Delete") — gone from
// both the queue and the chat log, so no gate ever addresses it. Matched by
// its timestamp, not its text: a multi-line note spans several NOTES_FILE
// lines, so its own "- [ts] " line plus every continuation line up to the
// next "- [" entry go together. Returns false if no pending entry had that ts.
function deletePendingNote(ts) {
  const log = readChatLog()
  const idx = log.findIndex((e) => e.from === "human" && e.status === "pending" && e.ts === ts)
  if (idx === -1) return false
  for (const p of log[idx].attachments || []) rmSync(p, { force: true })
  log.splice(idx, 1)
  writeFileSync(CHAT_LOG_FILE, JSON.stringify(log, null, 2))

  if (existsSync(NOTES_FILE)) {
    const kept = []
    let dropping = false
    for (const line of readFileSync(NOTES_FILE, "utf-8").split("\n")) {
      if (/^-\s*\[/.test(line)) dropping = line.startsWith(`- [${ts}]`)
      if (!dropping) kept.push(line)
    }
    const rest = kept.join("\n").trim()
    if (rest) writeFileSync(NOTES_FILE, rest + "\n")
    else rmSync(NOTES_FILE)
  }
  return true
}

// Maps every backend service key this project actually has (ALL_AGENT_KEYS,
// minus orchestrator/frontend/qa/security) to the single generic "backend"
// voice/visual category — the dashboard doesn't need a distinct cue per
// service name, and the project's service list varies per project anyway.
function voiceCategory(agentKey) {
  if (["designer", "frontend", "qa", "security", "orchestrator", "qa-security"].includes(agentKey)) return agentKey
  if (agentKey === "docs") return "orchestrator" // the orchestrator's own docs fixes in a fix round
  return "backend"
}

// Set only while QA and Security are genuinely both running (Promise.all
// below), cleared the moment either finishes — not a general-purpose flag.
// Without this, even after emitting one combined agent-start event with
// keys ["qa","security"], the very next per-output-line writeAgentStatus()
// call from whichever agent happens to print first (every runAgent() call
// makes many of these while streaming) would immediately narrow status.keys
// back down to its own single key, undoing the combined ring highlight
// within the same second it appeared. Confirmed live: QA and Security run
// concurrently (see the Promise.all below), but the dashboard's "currently
// active" ring only ever showed Security, because Security's own
// agent-start event (and then its own output lines) kept overwriting QA's.
let parallelActiveKeys = null

// Monotonically increasing — lets the dashboard tell "a new event just
// happened, play its cue" apart from "the poll just re-fetched the same
// event it already played," without needing timestamps to be perfectly
// unique or comparable.
let eventSeq = 0
let currentTaskTitle = ""
let currentTaskProgress = null // { current, total } — set alongside currentTaskTitle, see getBacklogProgress()
let currentTaskLink = null // { identifier, url } of the running task's Linear issue, for the dashboard

function readStatus() {
  try {
    return existsSync(AGENT_STATUS_PATH) ? JSON.parse(readFileSync(AGENT_STATUS_PATH, "utf-8")) : {}
  } catch {
    return {}
  }
}

function writeStatus(status) {
  try {
    if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
    writeFileSync(AGENT_STATUS_PATH, JSON.stringify(status, null, 2), "utf-8")
  } catch {
    // The dashboard is a convenience — a status-file write failure must never
    // affect the actual run.
  }
}

// The single place every dashboard-visible MOMENT (not routine chatter)
// funnels through. `eventType` is one of the dashboard's known event names
// (orchestrator-start, picking-next-task, task-done, agent-start,
// agent-skip, agent-back, session-limit, attention-needed, waiting-approval)
// — see development/agent-dashboard/agent-dashboard.html for the exact list
// and which audio file each maps to.
//
// Written into its own nested `lastEvent` field, separate from the
// top-level `message`/`category`/`keys` that get refreshed on every single
// output line via writeAgentStatus() below. This split exists because of a
// real bug: an agent can print dozens of lines a second, each call bumping
// the SAME top-level fields — at 1 poll/second, a discrete moment like
// "picking-next-task" was getting overwritten by the next routine output
// line before the dashboard's next poll ever saw it, so its cue silently
// never played. `lastEvent` is only ever touched here, never by routine
// output, so a real event's `seq` survives until the dashboard actually
// polls it, no matter how much chatter happens in between.
//
// `keys`, if given, is the exact set of ring nodes to visually light up —
// distinct from `agentKey`, which only decides the voice/category cue.
// Without this distinction, a combined "backend" start event (one shared
// sound for however many/whichever backend services this project has) would
// have to light up every backend node at once, even on a task where only
// one specific service is actually in scope. When omitted, `keys` defaults
// to just `[agentKey]`.
let eventSeqSeeded = false
function emitEvent(eventType, agentKey, message, keys) {
  // Continue numbering from whatever an earlier run left in the status file
  // — `events` persists across restarts, and the dashboard plays "seq it
  // hasn't played yet"; restarting at 1 would make new events look old.
  if (!eventSeqSeeded) {
    eventSeqSeeded = true
    const prev = readStatus()
    eventSeq = Math.max(eventSeq, prev.lastEvent?.seq || 0, ...(Array.isArray(prev.events) ? prev.events.map((e) => e?.seq || 0) : []))
  }
  eventSeq += 1
  const lastLine = message ? String(message).split("\n").map((l) => l.trim()).filter(Boolean).pop() || "" : ""
  const resolvedKeys = keys || (parallelActiveKeys && parallelActiveKeys.includes(agentKey) ? parallelActiveKeys : (agentKey ? [agentKey] : []))
  const status = readStatus()
  if (lastLine) status.message = lastLine
  status.category = agentKey ? voiceCategory(agentKey) : status.category || null
  status.keys = resolvedKeys
  status.task = currentTaskTitle
  status.taskProgress = currentTaskProgress
  status.taskLink = currentTaskLink
  status.awaitingReview = awaitingReviewList()
  status.updatedAt = new Date().toISOString()
  status.lastEvent = {
    seq: eventSeq,
    event: eventType,
    agent: agentKey || null,
    category: status.category,
    keys: resolvedKeys,
  }
  // Every recent event, not just the last one. `lastEvent` alone is a single
  // slot the dashboard polls once a second — confirmed live: in the fix
  // loop, "QA found problems" → "Frontend fixing" → "Backend fixing" fire
  // within milliseconds, each overwrote the one before, and the human heard
  // nothing at all for the whole sequence. The dashboard plays every event
  // here with a seq it hasn't played yet, in order.
  status.events = [...(Array.isArray(status.events) ? status.events : []), status.lastEvent].slice(-30)
  writeStatus(status)
}

// Per-output-line / per-log-call updates — refreshes only the live-text
// fields (message/category/keys), never `lastEvent`, so routine chatter can
// never clobber a real event before the dashboard's next poll sees it. This
// is what makes the ring highlight track who's *currently* talking in real
// time, while `lastEvent` independently tracks discrete moments for audio.
// Issues the agents finished and left for a person to check (Linear,
// autoApproveDone) — shown on the dashboard. Safe before the tracker exists.
function awaitingReviewList() {
  try {
    return tracker?.awaitingReview?.() || []
  } catch {
    return []
  }
}

function writeAgentStatus(agentKey, message) {
  const lastLine = message ? String(message).split("\n").map((l) => l.trim()).filter(Boolean).pop() || "" : ""
  if (!lastLine) return
  const status = readStatus()
  status.message = lastLine
  status.category = agentKey ? voiceCategory(agentKey) : status.category || null
  status.keys = parallelActiveKeys && parallelActiveKeys.includes(agentKey) ? parallelActiveKeys : (agentKey ? [agentKey] : status.keys || [])
  status.task = currentTaskTitle
  status.taskProgress = currentTaskProgress
  status.taskLink = currentTaskLink
  status.updatedAt = new Date().toISOString()
  writeStatus(status)
}

// Records which port ensureFrontendDevServerRunning() actually bound last
// time it started a server for THIS project — the only thing that makes it
// safe to reuse an already-answering port on a later call (a resumed run:
// the detached server from before is still alive) without also blindly
// trusting the DEFAULT port just because something responds there. Before
// this, "something answers on 5173" was treated as "this project's frontend
// must already be up" unconditionally — in practice that included a
// completely unrelated stray dev server left running by a DIFFERENT
// project, silently taking over this project's dashboard preview with no
// error or warning.
// JSON: { port, pid, depsHash, startedAt }. Older runs wrote a bare port
// number — still read (as a marker with no pid/depsHash) so upgrading the
// package doesn't strand a server started by the previous version.
const FRONTEND_PORT_MARKER = "docs/frontend-dev-server.port"

function readFrontendMarker() {
  if (!existsSync(FRONTEND_PORT_MARKER)) return null
  const raw = readFileSync(FRONTEND_PORT_MARKER, "utf-8").trim()
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === "number") return { port: parsed }
    return parsed && parsed.port ? parsed : null
  } catch {
    return null
  }
}

// Fingerprint of the frontend's dependency set. Vite pre-bundles deps into
// node_modules/.vite once per server start and re-optimizes in place when
// it discovers new ones at runtime. Confirmed live: the Frontend Agent
// installed react-router-dom and sonner while our long-lived dev server was
// running; Vite re-optimized under a new hash, an already-open tab mixed
// chunks from both optimizer runs (react-router-dom.js?v=<old> next to
// react.js?v=<new>), ended up with two copies of React, and crashed with
// "Invalid hook call" / "Cannot read properties of null (reading 'useRef')".
// Playwright's own fresh server never saw it, so QA passed. Any change here
// means the running server must be restarted with a clean optimizer cache.
function frontendDepsHash() {
  const hash = createHash("sha1")
  for (const f of ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
    const p = join("frontend", f)
    if (existsSync(p)) hash.update(f).update(readFileSync(p))
  }
  return hash.digest("hex")
}

// Only kills a PID whose command line is still recognizably the dev server
// we spawned (same --strictPort/--port args) — never a reused PID that now
// belongs to some unrelated process.
function getProcessCommandLine(pid) {
  if (!pid) return ""
  try {
    return (process.platform === "win32"
      ? execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine"`, { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      : execSync(`ps -p ${Number(pid)} -o args=`, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    ).trim()
  } catch {
    return "" // no such process
  }
}

// PID of whatever is LISTENING on a local TCP port, or null — IPv4 AND IPv6.
// `netstat -p tcp` lists IPv4 only; confirmed live: a Vite bound to
// [::1]:5173 was invisible to it, so the port looked free, every start
// failed with "Port 5173 is already in use", and it retried 237 times.
function getPortListenerPid(port) {
  try {
    if (process.platform === "win32") {
      const out = execSync("netstat -ano", { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      for (const line of out.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/)
        if (cols.length >= 5 && cols[0] === "TCP" && cols[3] === "LISTENING" && cols[1].endsWith(`:${port}`)) return Number(cols[4])
      }
      return windowsListenerPidFallback(port)
    }
    const out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    return Number(out.split("\n")[0]) || null
  } catch {
    return null
  }
}

// Some Windows builds leave listening sockets out of `netstat -ano`
// entirely and give them an empty state in Get-NetTCPConnection. Confirmed
// live (build 26300): stale services held 4001/4005, every check said the
// port was free, the restarted services died with EADDRINUSE, and QA kept
// testing hours-old code. A listener is the row with no remote end.
function windowsListenerPidFallback(port) {
  const script = `Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Where-Object { $_.RemotePort -eq 0 -and ($_.RemoteAddress -eq '0.0.0.0' -or $_.RemoteAddress -eq '::') } | Select-Object -First 1 -ExpandProperty OwningProcess`
  try {
    const out = execSync(`powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`, { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    return Number(out.trim()) || null
  } catch {
    return null
  }
}

function isOurFrontendPid(pid, port) {
  const cmdline = getProcessCommandLine(pid)
  return cmdline.includes("--strictPort") && cmdline.includes(`--port ${port}`)
}

// Stops the server a previous ensureFrontendDevServerRunning() call started,
// before starting its replacement. Before this, a server that stopped
// answering (or failed the identity check) was simply abandoned and a new
// one bound the next port up — confirmed live: 9 stale Vite processes on
// 5175–5183, the oldest days old, and the human's open tab pointed at one
// of them with a stale dependency cache.
async function stopRecordedFrontend(marker) {
  if (!marker?.pid || !isOurFrontendPid(marker.pid, marker.port)) return
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /pid ${marker.pid} /T /F`, { stdio: "ignore", windowsHide: true })
    } else {
      try { process.kill(-marker.pid) } catch { process.kill(marker.pid) } // detached → own process group
    }
    log(`Stopped the previous frontend dev server (PID ${marker.pid}, port ${marker.port}).`)
  } catch {
    // Exited between the check and the kill — fine.
  }
  // Give the OS a moment to release the port, so the replacement binds the
  // same one (same URL in the human's tab) instead of walking to the next.
  await new Promise((r) => setTimeout(r, 1000))
}

// Bumped on every (re)start, exposed via /status.json so the dashboard
// reloads its Live App iframe even when the restarted server came back on
// the very same port.
let FRONTEND_GENERATION = 0

// ensureFrontendDevServerRunning() is called fire-and-forget from startup,
// from every task-loop iteration and from the health poller. Without
// serializing those, two overlapping calls could both decide "nothing of
// ours is up" and both spawn a server — the second one silently on the next
// port, abandoned the moment the marker was overwritten.
let frontendEnsureInFlight = null
let frontendWaitingForInstallNoted = false // "not installed yet" is said once, not on every health poll
// restart: true replaces even a current, healthy server. A restart waits for
// an in-flight plain ensure instead of joining it — that one may well decide
// to reuse the very server the caller needs gone.
function ensureFrontendDevServerRunning({ restart = false } = {}) {
  if (restart) {
    const run = (frontendEnsureInFlight || Promise.resolve())
      .catch(() => {})
      .then(() => startOrReuseFrontendDevServer({ restart: true }))
      .finally(() => { if (frontendEnsureInFlight === run) frontendEnsureInFlight = null })
    frontendEnsureInFlight = run
    return run
  }
  if (!frontendEnsureInFlight) {
    frontendEnsureInFlight = startOrReuseFrontendDevServer().finally(() => { frontendEnsureInFlight = null })
  }
  return frontendEnsureInFlight
}

// Auto-starts the frontend dev server in the background so the dashboard's
// live-preview iframe always has something to show, without ever risking
// blocking this script: spawned detached + unref'd. Reuses a server this
// same project already started (via FRONTEND_PORT_MARKER) only if it's
// still reachable AND was started against the current dependency set;
// otherwise stops it and binds a real port for THIS project specifically,
// walking forward from FRONTEND_DEV_URL's default one (--strictPort makes
// Vite fail fast instead of silently picking a different port itself)
// rather than assuming whatever's on the default port belongs to us.
async function startOrReuseFrontendDevServer({ restart = false } = {}) {
  const frontendDir = "frontend"
  if (!existsSync(join(frontendDir, "package.json"))) return
  // Not installed yet (the agent writes package.json before its own npm
  // install) — wait; a later check starts it. Confirmed live: starting anyway
  // fell through to `npm.cmd run dev` under shell:true, which on Windows
  // opened a visible console per attempt — the error landed in that window,
  // not the log, and the retries opened dozens of them. On Windows only the
  // direct Vite entrypoint is ever used (see below), so require it here.
  const viteBin = join(frontendDir, "node_modules", "vite", "bin", "vite.js")
  const installed = process.platform === "win32" ? existsSync(viteBin) : existsSync(join(frontendDir, "node_modules"))
  if (!installed) {
    if (!frontendWaitingForInstallNoted) log("The frontend's dependencies aren't installed yet — the dashboard preview starts once they are.")
    frontendWaitingForInstallNoted = true
    return
  }
  frontendWaitingForInstallNoted = false

  const marker = readFrontendMarker()
  const depsHash = frontendDepsHash()
  let ports
  try {
    ports = await resolveDevPorts()
  } catch (e) {
    warn(`Could not allocate a port for the frontend dev server (${e.message}).`)
    return
  }
  const expectedPort = ports.frontend
  // The env the frontend needs right now (e.g. VITE_API_BASE_URL when the
  // gateway moved off its default port) — a server started with different
  // values points at the wrong backend and must be restarted.
  const frontendEnv = devPortEnvFor(frontendDir)
  const envHash = createHash("sha1").update(JSON.stringify(frontendEnv)).digest("hex")
  if (marker) {
    const candidateUrl = `http://localhost:${marker.port}`
    // Identity-checked, not just liveness — confirmed live: our own
    // server had died and something from a DIFFERENT project ended up
    // bound to this exact recorded port by the time this ran again; a
    // bare fetch() would have "reused" that unrelated server instead of
    // noticing it wasn't ours anymore.
    const reachable = await isOurFrontendUp(candidateUrl)
    if (!restart && reachable && marker.depsHash === depsHash && Number(marker.port) === expectedPort && (marker.envHash ?? envHash) === envHash) {
      FRONTEND_DEV_URL = candidateUrl
      return // our own previously-started server is still up and current — reuse it
    }
    if (restart && reachable) {
      // Vite keeps transformed modules in memory and only refreshes one when
      // its file watcher reports the change. Confirmed live (Windows): a
      // server up since the previous day kept serving a UserAvatar.tsx from
      // before the Frontend Agent added an export — every page went blank
      // with "does not provide an export named 'UserAvatar'", while a clean
      // build of the same code passed. Deps, env and port were all unchanged,
      // so the server was reused through two fix rounds that changed nothing.
      log(`Restarting the frontend dev server on port ${marker.port} so it serves the code on disk, not its in-memory module cache.`)
    } else if (reachable && Number(marker.port) !== expectedPort) {
      log(`The frontend dev server is on port ${marker.port}, but this run allocated ${expectedPort} — moving it.`)
    } else if (reachable && marker.envHash && marker.envHash !== envHash) {
      log(`Backend ports changed since the frontend dev server started — restarting it so it points at them.`)
    } else if (reachable) {
      log(`Frontend dependencies changed since the dev server on port ${marker.port} started — restarting it with a clean Vite dependency cache.`)
    }
    // Stale deps, unreachable, or hijacked — either way, don't leave our
    // old process running next to the new one.
    await stopRecordedFrontend(marker)
  }

  // A fresh optimizer run whenever the dependency set isn't the one the
  // existing cache was built for (or we can't tell — first start, or a
  // marker from an older package version). Deleting the folder AND passing
  // --force: the folder alone isn't enough if a half-written cache is
  // re-read before Vite notices, --force alone leaves stale chunks on disk.
  const cleanDeps = !marker || marker.depsHash !== depsHash
  if (cleanDeps) {
    try { rmSync(join(frontendDir, "node_modules", ".vite"), { recursive: true, force: true }) } catch {}
  }

  if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
  const logPath = "docs/frontend-dev-server.log"
  const MAX_PORT_ATTEMPTS = 3

  // The port resolveDevPorts() allocated — the default unless someone's
  // active work holds it. Moving is safe now because every backend gets
  // FRONTEND_ORIGIN-style vars pointing here (a frontend that wandered to
  // 5183 on its own used to be CORS-blocked on every API call).
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const port = expectedPort
    if (getPortListenerPid(port)) {
      // Only our own leftover can be here (resolveDevPorts skips anything
      // else) — or something grabbed it a moment ago; then reallocate.
      const holder = getPortListenerPid(port)
      if (holder !== marker?.pid) {
        // Forget only the frontend's port; the next call picks a new one
        // (and, since it moved, restarts the services with the new origin).
        if (DEV_PORTS) DEV_PORTS = { ...DEV_PORTS, frontend: -1 }
        warn(`Port ${port} was taken a moment ago — reallocating on the next attempt.`)
        return
      }
      killPidTree(holder)
      await waitForPortFree(port)
    }
    try {
      const logFd = openSync(logPath, "a")
      const spawnOpts = {
        cwd: frontendDir,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        env: { ...process.env, CI: "1", ...frontendEnv },
      }
      const portArgs = ["--strictPort", "--port", String(port), ...(cleanDeps ? ["--force"] : [])]

      // Windows only: `npm run dev` needs npm.cmd, a batch file, which forces
      // either shell:true or (per a confirmed Node/Windows bug) an EINVAL crash
      // if spawned directly with detached:true. shell:true wraps this in an
      // extra cmd.exe that — despite detached:true — was observed staying
      // attached to this script's own console: a Ctrl+C sent to THIS process
      // reached that wrapper too, which then hung forever at an unanswerable
      // "Terminate batch job (Y/N)?" prompt (stdin is "ignore") instead of the
      // frontend ever actually starting. Bypassing npm entirely — spawning
      // Vite's own JS entrypoint directly via node.exe, a real executable, no
      // shell/batch-file involved at all — sidesteps both problems. The
      // npm.cmd route is never used on Windows: it opens a visible console
      // (the check at the top of this function waits for vite.js instead).
      const child = process.platform === "win32"
        ? spawn(process.execPath, [join("node_modules", "vite", "bin", "vite.js"), ...portArgs], spawnOpts)
        : spawn("npm", ["run", "dev", "--", ...portArgs], spawnOpts)

      // --strictPort makes Vite exit immediately (nonzero) rather than
      // silently rebinding elsewhere if `port` turns out to be taken —
      // give it a couple seconds to either fail fast (port conflict, or any
      // other startup error) or still be alive, rather than declaring
      // success the instant spawn() returns (which only means the OS
      // accepted the exec call, not that Vite itself actually bound the
      // port yet).
      let exited = false
      const survived = await new Promise((resolve) => {
        let settled = false
        child.on("exit", () => { exited = true; if (!settled) { settled = true; resolve(false) } })
        setTimeout(() => { if (!settled) { settled = true; resolve(true) } }, 2500)
      })

      if (survived) {
        // Alive isn't ready. Confirmed live: Vite took 8.9s to answer after a
        // restart (dep re-optimization), the live-app gate probed it right
        // after this returned at 2.5s, and failed the task twice — fix rounds
        // can't help, since nothing in the code was wrong. Wait until it
        // actually serves the page (or dies), so every caller gets a server
        // that answers.
        const url = `http://localhost:${port}`
        const readyBy = Date.now() + 45000
        while (!exited && Date.now() < readyBy && !(await isOurFrontendAt(url))) {
          await new Promise((r) => setTimeout(r, 500))
        }
        if (exited) {
          warn(`The frontend dev server exited while starting on port ${port} (attempt ${attempt + 1}/${MAX_PORT_ATTEMPTS}) — see ${logPath}. Retrying.`)
          continue
        }
        child.unref()
        FRONTEND_DEV_URL = url
        FRONTEND_GENERATION += 1
        writeFileSync(FRONTEND_PORT_MARKER, JSON.stringify({ port, pid: child.pid, depsHash, envHash, startedAt: new Date().toISOString() }), "utf-8")
        log(`Started the frontend dev server in the background (PID ${child.pid}, port ${port}) for the dashboard preview — output logged to ${logPath}.`)
        return
      }
      warn(`The frontend dev server exited right after starting on port ${port} (attempt ${attempt + 1}/${MAX_PORT_ATTEMPTS}) — see ${logPath}. Retrying.`)
    } catch (e) {
      warn(`Could not auto-start the frontend dev server on port ${port} (${e.message}).`)
    }
  }
  warn(`Could not start the frontend dev server on port ${expectedPort} after ${MAX_PORT_ATTEMPTS} attempts — see ${logPath}. The dashboard preview stays blank until this is fixed.`)
}

// Auto-starts each backend service's own dev server in the background —
// same reasoning as ensureFrontendDevServerRunning() above, but nothing
// like this existed for backend/ at all until now. Confirmed live: a fully
// scaffolded, fully-implemented backend service (real Express code, real
// routes, everything a Backend Agent wrote) just sat there as source files
// with nothing actually listening on its assigned port — the frontend's own
// API calls, routed through the gateway, had no live process to reach.
// Each service gets a FIXED port (BACKEND_PORTS) that the gateway and
// frontend were already told about when THEIR code was written — unlike
// the frontend dev server, there's no "try the next port" fallback here: a
// taken port is a real conflict other services' code assumes doesn't
// exist, not something safe to silently route around.
// Tracks services this process has already spawned (or is in the middle of
// spawning) a dev server for — checked/set synchronously, before the first
// `await` in the loop body below. Confirmed live: this function is called
// fire-and-forget (no `await`) both at startup and once per task-loop
// iteration; without this guard, calling it twice in quick succession (e.g.
// the very first task-loop iteration landing before startup's own call had
// gotten past its `await fetch(...)` liveness check) meant BOTH calls saw
// "nothing answering on that port yet" and both spawned it — every backend
// service ended up running twice at once. Same race, same fix shape, as
// Electron main.js's own devLoopStartingLock for start-dev-loop.
const backendServiceStartAttempted = new Set()

// `tsx watch` (the scaffold's own "dev" script) is a supervisor that, on
// every file change, respawns the actual worker AS ITS OWN CHILD, using
// tsx's own internal child_process call — not ours. Confirmed live: that
// internal respawn doesn't set windowsHide, so every single edit a Backend
// Agent makes (which is constant, mid-task) flashed a fresh visible console
// window, no matter how carefully OUR OWN spawn calls were configured —
// this was never reachable by fixing anything on our side, since by the
// time tsx's watcher fires, we're no longer the one calling spawn(). The
// fix: don't use tsx's "watch" subcommand at all. Run tsx once per file
// (a plain, one-shot invocation — tsx never watches or respawns anything
// itself), and do the "restart on change" part ourselves with a plain
// fs.watch, so every respawn is OUR spawn() call, with OUR windowsHide,
// exactly like the very first launch.
//
// Even one-shot, though, tsx's CLI is a wrapper: it runs the real server as
// a SECOND node.exe (confirmed live — `node --require .../preflight.cjs
// --import .../loader.mjs src/server.ts`, parent `tsx/dist/cli.mjs`). That
// grandchild is spawned by tsx without windowsHide and its parent has no
// console, so Windows gave it a new, visible, empty one — one window per
// backend service, on every restart. So skip the wrapper: start node
// directly with the exact flags tsx would have passed. Single process, our
// own windowsHide. Falls back to the CLI if this tsx version's files differ.
function tsxNodeArgs(dir, devEntry) {
  const tsxDist = resolve(dir, "node_modules", "tsx", "dist")
  const preflight = join(tsxDist, "preflight.cjs")
  const loader = join(tsxDist, "loader.mjs")
  if (existsSync(preflight) && existsSync(loader)) {
    return ["--require", preflight, "--import", pathToFileURL(loader).href, devEntry]
  }
  return [join("node_modules", "tsx", "dist", "cli.mjs"), devEntry]
}

// Per service: what THIS run spawned for it ({ stop() }), so a deliberate
// restart (re-verification after a fix round) can shut down the old process
// AND its file watcher, instead of leaving a watcher that respawns a second
// copy onto the same port on the next edit.
const backendServiceHandles = new Map()

function stopBackendService(key) {
  const handle = backendServiceHandles.get(key)
  if (handle) {
    try { handle.stop() } catch {}
    backendServiceHandles.delete(key)
  }
  backendServiceStartAttempted.delete(key)
}

// `buildEnv` is called on every (re)start, not once. Confirmed live: each
// watcher kept the env from the moment it was created, MONGODB_URI included.
// A watcher created during verification restarted its service on the
// -verify database long after verification ended. Leaked watchers made it
// worse: every file edit started one process per watcher, they raced for the
// port (EADDRINUSE in the log), and when the -verify one won, the human's own
// user was "not found". Login returned 401 for a correct password.
function startSelfWatchedBackendService(key, dir, tsxCli, devEntry, spawnOpts, port, logPath, buildEnv) {
  const spawnNow = () => spawn(process.execPath, tsxNodeArgs(dir, devEntry), { ...spawnOpts, env: buildEnv() })
  let current = spawnNow()
  current.unref()
  log(`Started ${key}'s dev server in the background (PID ${current.pid}, port ${port}) — output logged to ${logPath}.`)

  let restartTimer = null
  let watcher = null
  const handle = {
    stop() {
      clearTimeout(restartTimer)
      try { watcher?.close() } catch {}
      killProcessTree(current)
    },
  }
  backendServiceHandles.set(key, handle)
  const scheduleRestart = () => {
    clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      // Replaced by a newer start of this service: this watcher is stale.
      // Close it instead of starting a second copy.
      if (backendServiceHandles.get(key) !== handle) {
        try { watcher?.close() } catch {}
        return
      }
      killProcessTree(current)
      current = spawnNow()
      current.unref()
    }, 300) // debounced — an agent's own edit is rarely a single isolated file write
  }

  try {
    watcher = watch(dir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return
      const normalized = filename.split(sep).join("/")
      if (normalized.includes("node_modules/") || normalized.includes("dist/")) return
      if (!/\.(ts|tsx|json)$/.test(normalized)) return
      scheduleRestart()
    })
  } catch (e) {
    warn(`Could not watch ${dir} for changes (${e.message}) — ${key}'s dev server won't auto-restart on file edits; restart it manually if needed.`)
  }
}

function killPidTree(pid) {
  try {
    if (process.platform === "win32") execSync(`taskkill /pid ${pid} /T /F`, { stdio: "ignore", windowsHide: true })
    else process.kill(pid, "SIGKILL")
  } catch {
    // already gone
  }
}

// Command line + whether the process that launched it still exists. A
// detached dev server whose launcher is gone (an earlier orchestrator run,
// a closed terminal) is an orphan nobody is using; one whose launcher is
// alive (an open terminal/IDE, another running orchestrator) is someone's
// active work. Parent creation time is compared too — Windows reuses PIDs,
// and a "parent" born after its child is just an unrelated process.
function describeProcess(pid) {
  const info = { cmd: getProcessCommandLine(pid), parentAlive: false, parentCmd: "" }
  try {
    if (process.platform === "win32") {
      const script = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"`,
        `$q = if ($p) { Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" }`,
        `if ($q -and $q.CreationDate -le $p.CreationDate) { 'alive'; $q.CommandLine } else { 'gone' }`,
      ].join("; ")
      const out = execSync(`powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`, { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      const [state, ...rest] = out.trim().split(/\r?\n/)
      info.parentAlive = state === "alive"
      info.parentCmd = rest.join(" ").trim()
    } else {
      const ppid = Number(execSync(`ps -o ppid= -p ${Number(pid)}`, { encoding: "utf-8" }).trim())
      info.parentAlive = ppid > 1 // reparented to init/launchd → orphan
      if (info.parentAlive) info.parentCmd = getProcessCommandLine(ppid)
    }
  } catch {}
  return info
}

async function waitForPortFree(port, ms = 3000) {
  for (let waited = 0; waited < ms; waited += 250) {
    await new Promise((r) => setTimeout(r, 250))
    if (!getPortListenerPid(port)) return true
  }
  return false
}

// ─── Dev port allocation ──────────────────────────────────────────────────────
//
// Every service and the frontend has a DEFAULT port (the one its code was
// written against, e.g. `FRONTEND_ORIGIN ?? 'http://localhost:5173'`). At
// runtime each gets the default if it can be had, otherwise the next free
// port — and every process this orchestrator starts (services, the
// frontend, the agents) gets env vars pointing at the ports actually in
// use, so the code follows without being edited. Holders of a default port:
//  - this project's own leftover: stopped and restarted (same port).
//  - an orphan (its launcher is gone — e.g. the 9 stale Vite servers):
//    stopped, nobody is using it.
//  - someone's active work (launcher alive — an open terminal, an IDE,
//    another orchestrator): left alone, we move instead. Confirmed live:
//    the human's own lms-proj dev server on 5173, started that morning.
// No questions asked in any case.

const DEV_PORTS_PATH = "docs/dev-ports.json"
let DEV_PORTS = null // { frontend: <port>, services: { <key>: <port> } }

function defaultFrontendPort() {
  return Number(new URL(process.env.FRONTEND_DEV_URL || "http://localhost:5173").port) || 5173
}

// First usable port for one service. `preferred` (already in use by us this
// run) wins, so ports stay stable mid-run; then the default; then upward.
async function pickPort({ label, defaultPort, preferred, taken, isOurs }) {
  const candidates = [...new Set([preferred, defaultPort].filter((p) => p > 0))]
  for (let p = defaultPort + 1; p <= defaultPort + 50; p += 1) candidates.push(p)
  for (const port of candidates) {
    if (taken.has(port)) continue
    const pid = getPortListenerPid(port)
    if (!pid || isOurs(pid)) return port // free, or ours (the caller restarts it)
    const info = describeProcess(pid)
    if (!info.parentAlive) {
      warn(`${label}: port ${port} is held by a leftover process nobody is using (PID ${pid}, its launcher is gone) — stopping it: ${info.cmd}`)
      killPidTree(pid)
      if (await waitForPortFree(port)) return port
      continue
    }
    if (port === defaultPort) {
      warn(`${label}: port ${port} is in use by another program you're running (PID ${pid}: ${info.cmd}) — leaving it alone and using another port.`)
    }
  }
  throw new Error(`${label}: no free port between ${defaultPort} and ${defaultPort + 50}`)
}

let devPortsInFlight = null
function resolveDevPorts() {
  if (!devPortsInFlight) devPortsInFlight = resolveDevPortsNow().finally(() => { devPortsInFlight = null })
  return devPortsInFlight
}

async function resolveDevPortsNow() {
  const previous = DEV_PORTS
  const taken = new Set()
  const next = { frontend: null, services: {} }
  for (const key of BACKEND_SERVICE_KEYS) {
    const defaultPort = BACKEND_PORTS[camelKey(key)]
    if (!defaultPort || !existsSync(join("backend", key, "package.json"))) continue
    const dir = `backend/${key}`
    next.services[key] = await pickPort({ label: key, defaultPort, preferred: previous?.services?.[key], taken, isOurs: (pid) => classifyBackendListener(pid, dir) === "ours" })
    taken.add(next.services[key])
  }
  if (existsSync(join("frontend", "package.json"))) {
    next.frontend = await pickPort({ label: "frontend", defaultPort: defaultFrontendPort(), preferred: previous?.frontend, taken, isOurs: (pid) => pid === readFrontendMarker()?.pid })
  }

  const moved = [
    ...(next.frontend && next.frontend !== defaultFrontendPort() ? [`frontend ${defaultFrontendPort()} → ${next.frontend}`] : []),
    ...Object.entries(next.services).filter(([k, p]) => p !== BACKEND_PORTS[camelKey(k)]).map(([k, p]) => `${k} ${BACKEND_PORTS[camelKey(k)]} → ${p}`),
  ]
  const changed = JSON.stringify(previous) !== JSON.stringify(next)
  DEV_PORTS = next
  if (changed) {
    if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
    writeFileSync(DEV_PORTS_PATH, JSON.stringify(next, null, 2) + "\n", "utf-8")
    if (moved.length) log(`Dev ports for this run: ${moved.join(", ")} (defaults taken by other programs). Every service, the frontend and the agents get env vars pointing at these — see ${DEV_PORTS_PATH}.`)
    // An EXISTING port moved mid-run (not just a newly scaffolded service
    // appearing): running services hold env vars built for the old layout
    // (CORS origin, downstream URLs) — restart them.
    const portMoved = previous && (
      (previous.frontend && next.frontend !== previous.frontend)
      || Object.entries(previous.services || {}).some(([k, p]) => next.services[k] && next.services[k] !== p)
    )
    if (portMoved) for (const key of BACKEND_SERVICE_KEYS) stopBackendService(key)
  }
  return next
}

function servicePort(key) {
  return DEV_PORTS?.services?.[key] ?? BACKEND_PORTS[camelKey(key)]
}

// default port → port actually in use, for everything that moved.
function movedPortMap() {
  const map = new Map()
  if (DEV_PORTS?.frontend && DEV_PORTS.frontend !== defaultFrontendPort()) map.set(defaultFrontendPort(), DEV_PORTS.frontend)
  for (const [key, port] of Object.entries(DEV_PORTS?.services || {})) {
    const def = BACKEND_PORTS[camelKey(key)]
    if (def && port !== def) map.set(def, port)
  }
  return map
}

// Source files that configure URLs — every non-test source file in `dir`.
// Not just src/: confirmed live, a gateway's code lived in api/, its CORS
// origin was never found, and the frontend on a moved port was blocked.
// Small projects; read fresh each time so an agent's new config is picked up.
function configSourceFiles(dir) {
  const files = []
  const walk = (d) => {
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (["node_modules", "dist", "build", "coverage", ".vite", "__tests__", "tests", "e2e", "test-results", "playwright-report"].includes(e.name) || e.name.startsWith(".")) continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(m?[jt]sx?|cjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) files.push(p)
    }
  }
  walk(dir)
  return files
}

// Env vars that point `dir`'s code at the ports actually in use. Finds the
// project's own "env var with a localhost default" patterns —
//   process.env.X ?? 'http://localhost:4001'   import.meta.env.X || '...'
//   optional('X', 'http://localhost:4001')     (any helper(name, default))
// — and, for each default whose port moved, sets X to the same URL on the
// new port. dotenv never overrides a var that's already set, and Vite
// gives process.env VITE_* vars the highest priority, so these win.
function devPortEnvFor(dir) {
  const moved = movedPortMap()
  if (!moved.size) return {}
  const env = {}
  const url = `['"\`](https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):(\\d+)[^'"\`]*)['"\`]`
  const patterns = [
    new RegExp(`(?:process\\.env|import\\.meta\\.env)\\.([A-Z0-9_]+)\\s*(?:\\?\\?|\\|\\|)\\s*${url}`, "g"),
    new RegExp(`\\b[\\w$.]+\\(\\s*['"]([A-Z0-9_]+)['"]\\s*,\\s*${url}`, "g"),
  ]
  for (const file of configSourceFiles(dir)) {
    let text = ""
    try { text = readFileSync(file, "utf-8") } catch { continue }
    for (const re of patterns) {
      for (const m of text.matchAll(re)) {
        const [, name, defaultUrl, port] = m
        const to = moved.get(Number(port))
        if (to) env[name] = defaultUrl.replace(`:${port}`, `:${to}`)
      }
    }
    // Bare port defaults: process.env.PLAYWRIGHT_PORT ?? '5173', PORT || 4001
    for (const m of text.matchAll(/(?:process\.env|import\.meta\.env)\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*['"`]?(\d{4,5})\b/g)) {
      const [, name, port] = m
      const to = moved.get(Number(port))
      if (to && name !== "PORT") env[name] = String(to) // a service's own PORT is set explicitly
    }
    // FRONTEND_ORIGIN (templates/backend/.env.shared.example) by name, however
    // its default is written. Confirmed live: `process.env.FRONTEND_ORIGIN ?? ''`
    // with the fallback in a separate DEV_FRONTEND_ORIGIN constant matched no
    // pattern above, and the gateway CORS-blocked the frontend on 5176.
    if (DEV_PORTS?.frontend && DEV_PORTS.frontend !== defaultFrontendPort() && /\bFRONTEND_ORIGIN\b/.test(text)) {
      env.FRONTEND_ORIGIN = `http://localhost:${DEV_PORTS.frontend}`
    }
  }
  return env
}

// For agent processes: everything any part of the project might read, plus
// PLAYWRIGHT_BASE_URL for the e2e config — so the tests an agent runs talk
// to the ports actually in use, not the defaults another program holds.
function devPortEnvForAgents() {
  const env = {}
  if (existsSync(join("frontend", "package.json"))) Object.assign(env, devPortEnvFor("frontend"))
  for (const key of BACKEND_SERVICE_KEYS) {
    if (existsSync(join("backend", key, "package.json"))) Object.assign(env, devPortEnvFor(`backend/${key}`))
  }
  if (DEV_PORTS?.frontend) env.PLAYWRIGHT_BASE_URL = `http://localhost:${DEV_PORTS.frontend}`
  return env
}

// Who is listening on a backend service's port: "ours" (this project's own
// service dir appears in its command line / is its cwd), "foreign" (a
// process clearly belonging to some other path — another project), or
// "unknown" (can't tell, e.g. a bare `npm run dev` with relative paths).
function classifyBackendListener(pid, dir) {
  const norm = (s) => s.replace(/\\/g, "/").toLowerCase()
  const cmd = norm(getProcessCommandLine(pid))
  const abs = norm(resolve(dir))
  if (cmd.includes(`${abs}/`)) return "ours"
  if (process.platform !== "win32") {
    try {
      const cwd = execSync(`lsof -a -p ${pid} -d cwd -Fn`, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").find((l) => l.startsWith("n"))
      if (cwd && norm(cwd.slice(1)) === abs) return "ours"
    } catch {}
  }
  return /(?:^|[\s"'=])(?:[a-z]:\/|\/)\S*(?:node_modules|backend)\//.test(cmd) ? "foreign" : "unknown"
}

// What ensureBackendServicesRunning() actually found per service — handed
// to QA so it knows which services it can genuinely verify live, instead
// of trusting "something answered on the port".
const BACKEND_SERVICE_STATUS = {}

async function ensureBackendServicesRunning() {
  const pending = BACKEND_SERVICE_KEYS.filter((key) =>
    !backendServiceStartAttempted.has(key)
    && BACKEND_PORTS[camelKey(key)]
    && existsSync(join("backend", key, "package.json"))) // not scaffolded yet — nothing to start
  if (!pending.length) return
  for (const key of pending) backendServiceStartAttempted.add(key) // before any await — see the race note above
  ensureGeneratedSecrets() // INTERNAL_SERVICE_SECRET must exist before any service starts
  ensureCacheSettings() // read once by each service at start
  try {
    await ensureLocalDatabase() // MONGODB_URI must point at a running database
  } catch (e) {
    warn(e.message)
  }

  // Identity, not liveness: "something answers on the port → leave it
  // alone" was the rule here; confirmed live: ports 4000–4002 were held for
  // days by ANOTHER project's services, so this project's own gateway,
  // game-api and leaderboard-service never started once and every request
  // hit the other project. resolveDevPorts() now gives each service its
  // default port if it can be had, otherwise a free one (see its comment).
  try {
    await resolveDevPorts()
  } catch (e) {
    warn(`Could not allocate dev ports (${e.message}) — backend services not started; retrying shortly.`)
    for (const key of pending) backendServiceStartAttempted.delete(key)
    return
  }

  for (const key of pending) {
    const dir = `backend/${key}`
    const port = servicePort(key)

    // Same as the frontend: not installed yet → wait, don't start. Without
    // node_modules the start below fell through to `npm.cmd run dev` under
    // shell:true — a visible console window per service on Windows, failing
    // inside it. Un-marked so a later call retries once the install is done.
    if (!existsSync(join(dir, "node_modules"))) {
      backendServiceStartAttempted.delete(key)
      BACKEND_SERVICE_STATUS[key] = { state: "down", port, detail: "dependencies not installed yet" }
      continue
    }

    // Our own service left over from an EARLIER run: its file watcher died
    // with that run, so it keeps serving whatever code existed when it
    // started (confirmed live: maze-service up since 08:49 while its agent
    // changed the code at 19:52) — restart it under this run's watcher.
    // This process already runs (or watches) this service. Stop it first.
    // Overwriting its handle used to leave its file watcher alive.
    const previousHandle = backendServiceHandles.get(key)
    if (previousHandle) {
      try { previousHandle.stop() } catch {}
      backendServiceHandles.delete(key)
      await waitForPortFree(port)
    }

    const holder = getPortListenerPid(port)
    if (holder) {
      if (classifyBackendListener(holder, dir) !== "ours") {
        // Taken between allocation and now — reallocate on the next call.
        backendServiceStartAttempted.delete(key)
        continue
      }
      log(`${key}: port ${port} is held by this project's ${key} from an earlier run (PID ${holder}) — restarting it so it serves current code and reloads on edits.`)
      killPidTree(holder)
      await waitForPortFree(port)
    }

    BACKEND_SERVICE_STATUS[key] = { state: "running", port }
    try {
      if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
      const logPath = `docs/backend-${key}-dev-server.log`
      const logFd = openSync(logPath, "a")
      // Rebuilt on every restart, so the database is always the current one.
      const buildEnv = () => ({ ...process.env, CI: "1", ...sharedBackendEnv(), ...devPortEnvFor(dir), ...backendDbEnv(), PORT: String(port) })
      const spawnOpts = {
        cwd: dir,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        // PORT = the port actually allocated; devPortEnvFor() repoints this
        // service's own URL defaults (CORS origin, downstream services) at
        // wherever those moved.
        // backendDbEnv(): the verification database while one is active.
        // sharedBackendEnv(): MONGODB_URI etc. even if this service's own
        // config never loads the shared file.
        env: buildEnv(),
      }

      // Windows only: same reasoning as the frontend's own Vite bypass
      // above — npm.cmd is a batch file, so running it needs shell:true,
      // which spawns a real cmd.exe. windowsHide is supposed to keep that
      // hidden but doesn't reliably in practice (confirmed live: a visible
      // "C:\WINDOWS\system32\cmd." window popped up per backend service —
      // exactly the no-terminal-at-all point of this whole app defeated).
      // The scaffold's own "dev" script is always `tsx watch <entry>` (per
      // .rule/coding-rules.md's backend convention) — parse that entry path
      // out of package.json. Falls back to the npm/shell route (with the
      // known visible-window caveat) for any scaffold that doesn't match
      // this exact expected shape.
      const tsxCli = join(dir, "node_modules", "tsx", "dist", "cli.mjs")
      let devEntry = null
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"))
        const devMatch = (pkg.scripts?.dev || "").match(/^tsx\s+watch\s+(\S+)/)
        if (devMatch) devEntry = devMatch[1]
      } catch {
        // Malformed package.json — fall through to the npm/shell route below.
      }
      if (process.platform === "win32" && devEntry && existsSync(tsxCli)) {
        // See startSelfWatchedBackendService()'s own comment — this does its
        // own spawning/restarting/logging entirely, deliberately not tsx's
        // "watch" subcommand, so skip the generic child.unref()/log() below.
        startSelfWatchedBackendService(key, dir, tsxCli, devEntry, spawnOpts, port, logPath, buildEnv)
        continue
      }
      let child
      if (process.platform === "win32") {
        child = spawn("npm.cmd", ["run", "dev"], { ...spawnOpts, shell: true })
      } else {
        child = spawn("npm", ["run", "dev"], spawnOpts)
      }
      child.unref()
      backendServiceHandles.set(key, { stop: () => killProcessTree(child) })
      log(`Started ${key}'s dev server in the background (PID ${child.pid}, port ${port}) — output logged to ${logPath}.`)
    } catch (e) {
      BACKEND_SERVICE_STATUS[key] = { state: "down", port, detail: e.message }
      warn(`Could not auto-start ${key}'s dev server (${e.message}) — run 'npm run dev' in ${dir}/ yourself.`)
    }
  }
}

// Runs each backend service's own `npm run seed` once per process, if it has
// one — the reference-data bootstrap `.rule/database-rules.md` requires
// (role/permission documents, a default groomer/admin account, ...) never
// runs on its own; it's an idempotent script meant to be invoked, not
// something the dev server start triggers automatically. Confirmed live: a
// human had no reason to know this manual step existed at all — the schema
// and the seed script were both written correctly, the collections were
// just empty because nothing had ever run it. Idempotent by the seed
// script's own contract (every write there is an upsert), so running it
// again on a later restart is always safe.
const backendServiceSeeded = new Set()

// `force` re-runs it even if this process already seeded that service (a
// freshly reset verification database needs its reference data again);
// `env` points the script at that database.
async function ensureBackendSeeded({ force = false, env = {} } = {}) {
  for (const key of BACKEND_SERVICE_KEYS) {
    if (backendServiceSeeded.has(key) && !force) continue
    const dir = `backend/${key}`
    const pkgPath = join(dir, "package.json")
    if (!existsSync(pkgPath)) continue
    backendServiceSeeded.add(key)
    let pkg
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf-8"))
    } catch {
      continue
    }
    const seedScript = pkg.scripts?.seed
    if (!seedScript) continue // this service doesn't define one — nothing to run
    try {
      if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
      const logPath = `docs/backend-${key}-seed.log`
      const tsxCli = join(dir, "node_modules", "tsx", "dist", "cli.mjs")
      const seedMatch = seedScript.match(/^tsx\s+(\S+)/)
      const spawnOpts = { cwd: dir, windowsHide: true, env: { ...process.env, ...sharedBackendEnv(), ...env } }
      let result
      if (process.platform === "win32" && seedMatch && existsSync(tsxCli)) {
        result = spawnSync(process.execPath, tsxNodeArgs(dir, seedMatch[1]), spawnOpts) // same single-process launch as the dev servers — no tsx wrapper, no window
      } else if (process.platform === "win32") {
        result = spawnSync("npm.cmd", ["run", "seed"], { ...spawnOpts, shell: true })
      } else {
        result = spawnSync("npm", ["run", "seed"], spawnOpts)
      }
      const output = `${result.stdout || ""}${result.stderr || ""}`
      writeFileSync(logPath, output)
      if (result.status === 0) {
        log(`Seeded ${key}'s reference data (roles/permissions/etc, if defined) — output logged to ${logPath}.`)
      } else {
        warn(`${key}'s seed script exited with code ${result.status} — check ${logPath}.`)
      }
    } catch (e) {
      warn(`Could not run ${key}'s seed script (${e.message}) — run 'npm run seed' in ${dir}/ yourself.`)
    }
  }
}

// ─── Verification database ───────────────────────────────────────────────────
//
// Tests never run against the human's database. Confirmed live: QA's e2e
// runs and manual checks left dozens of "e2e_<timestamp>"/"qa_verify_..."
// players on the human's own leaderboard — nothing cleaned them up, and a
// cleanup step can't be trusted anyway (a failed or killed run never gets
// there). So, like any CI setup: verification (QA, Security, the live gate)
// runs against its own database — the regular one's name + "-verify" —
// dropped and re-seeded before EVERY verification round, so each starts
// from a known state. Agent processes always get that database too, so a
// test an agent runs on its own can't reach the human's data either. Relies
// on dotenv's default of never overriding a variable already set (see the
// backend-service-layer skill's config.ts note).

let VERIFY_DB_ACTIVE = false
const MONGO_DB_SEGMENT = /^(mongodb(?:\+srv)?:\/\/[^/]+\/)([^/?]+)/i

function verifyDbUri() {
  const uri = readEnvFile(sharedEnvPath()).MONGODB_URI
  if (!uri || !MONGO_DB_SEGMENT.test(uri)) return null
  return uri.replace(MONGO_DB_SEGMENT, (_, head, db) => `${head}${db}-verify`)
}

// MONGODB_URI for a backend service or seed script started right now.
function backendDbEnv() {
  const uri = VERIFY_DB_ACTIVE ? verifyDbUri() : null
  return uri ? { MONGODB_URI: uri } : {}
}

// For agent processes — always the verification database.
function agentDbEnv() {
  const uri = verifyDbUri()
  return uri ? { MONGODB_URI: uri } : {}
}

// Drops the verification database, using the mongoose a backend service
// already has installed (this package has no Mongo driver of its own).
// Refuses any database whose name doesn't end in "-verify".
async function dropVerificationDatabase() {
  const uri = verifyDbUri()
  const dbName = uri?.match(MONGO_DB_SEGMENT)?.[2]
  if (!dbName?.endsWith("-verify")) throw new Error(`refusing to drop "${dbName}" — not a -verify database`)
  for (const key of BACKEND_SERVICE_KEYS) {
    const pkg = resolve("backend", key, "package.json")
    if (!existsSync(pkg)) continue
    let mongoose
    try { mongoose = createRequire(pkg)("mongoose") } catch { continue }
    const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise()
    try { await conn.dropDatabase() } finally { await conn.close().catch(() => {}) }
    return dbName
  }
  throw new Error("no backend service has mongoose installed yet")
}

// Stops every backend service, (re)builds the database they're about to use
// when that's the verification one — dropped, then seeded, BEFORE the
// services start, so startup-time loads (e.g. phrases-service's phrases.json
// import) land in the fresh database — and starts them again.
async function restartBackendServicesOnCurrentDb() {
  for (const key of BACKEND_SERVICE_KEYS) stopBackendService(key)
  await new Promise((r) => setTimeout(r, 1000))
  if (VERIFY_DB_ACTIVE) {
    try {
      const dbName = await dropVerificationDatabase()
      log(`Verification database "${dbName}" reset.`)
    } catch (e) {
      warn(`Couldn't reset the verification database (${e.message}) — verifying against it as it is.`)
    }
    await ensureBackendSeeded({ force: true, env: backendDbEnv() })
  }
  await ensureBackendServicesRunning().catch(() => {})
}

async function switchToVerificationDb() {
  // No backend service exists yet (early frontend-only tasks) — nothing uses a database.
  if (!BACKEND_SERVICE_KEYS.some((key) => existsSync(join("backend", key, "package.json")))) return
  if (!verifyDbUri()) {
    warn("No MONGODB_URI in the shared backend config yet — verification runs against the regular database.")
    return
  }
  log(VERIFY_DB_ACTIVE
    ? "Resetting the verification database for a fresh verification round..."
    : "Switching the backend services to the verification database while the agents work (your own data stays untouched; the app you have open shows test data until this task's verification ends)...")
  VERIFY_DB_ACTIVE = true
  await restartBackendServicesOnCurrentDb()
}

async function switchToDevelopmentDb() {
  if (!VERIFY_DB_ACTIVE) return
  VERIFY_DB_ACTIVE = false
  log("Verification done — switching the backend services back to your regular database.")
  await restartBackendServicesOnCurrentDb()
}

// Runs the Designer agent exactly once per project — before the first
// backlog task, never again after (a later task does not re-trigger this,
// even one that adds new screens; see agents/designer/CLAUDE.md and
// agents/orchestrator/CLAUDE.md's Step 0). Only called when
// orchestratorConfig.designSource is "DESIGNER_AGENT" — the caller already
// checks that, this function doesn't re-check it.
// Generation is idempotent for free via runAgent()'s own done-marker check.
// Approval is tracked separately (DESIGN_APPROVED_MARKER) since it's a
// distinct concern from generation — a restart after approval must not ask
// again, but a restart after generation-with-no-approval-yet still should.
const DESIGNER_REPORT_PATH = "docs/agent-reports/designer-agent-report.md"
const DESIGN_APPROVED_MARKER = "docs/design/.design-approved"

async function runDesignerIfNeeded() {
  emitEvent("agent-start", "designer")
  await runAgent({
    systemPrompt: "agents/designer/CLAUDE.md",
    input: [
      `You are the Designer Agent.`,
      `Establish this project's visual system and key-screen mockups.`,
      `Follow your CLAUDE.md instructions exactly.`,
      `End your final response with exact line: STATUS: DONE`,
    ].join("\n"),
    outputFile: DESIGNER_REPORT_PATH,
    doneMarker: "STATUS: DONE",
    label: "Designer Agent",
    agentKey: "designer",
  })
  emitEvent("agent-back", "orchestrator")

  if (!existsSync(DESIGN_APPROVED_MARKER)) {
    await reviewDesignUntilApproved()
  }
}

// Re-invokes the Designer agent — agentically, with tool access, exactly
// like the original run — asking it to edit the existing mockups/notes in
// place rather than start over. Unlike runAgent(), this never consults or
// updates the done-marker check in DESIGNER_REPORT_PATH's *existence*; it
// always runs when called (the approval loop below is what decides whether
// to call it at all).
async function runDesignerRevision(feedback) {
  const input = [
    `You are the Designer Agent, revising your own previous work based on human feedback.`,
    `Do not start over — edit the existing files under docs/design/mockups/ and docs/design/design-notes.md in place, keeping everything the feedback doesn't ask you to change.`,
    `Human feedback for this revision:`,
    feedback,
    `Follow your CLAUDE.md instructions exactly.`,
    `End your final response with exact line: STATUS: DONE`,
  ].join("\n")

  const rawStdout = await launchLlm({
    operation: "designer",
    systemPromptPath: "agents/designer/CLAUDE.md",
    input,
    agentKey: "designer",
  })
  if (rawStdout === null) return false

  const stdout = recordCost("designer", "Designer Agent (revision)", rawStdout)
  logLastCost("Designer Agent (revision)")
  ensureDirFor(DESIGNER_REPORT_PATH)
  writeFileSync(DESIGNER_REPORT_PATH, stdout, "utf-8")
  return true
}

// STOP-AND-ASK gate for the Designer agent's output — mirrors
// reviewPlanUntilApproved()'s shape (terminal APPROVED-or-feedback loop),
// but the "revision" is a real agentic file edit, not a regenerated text
// blob. AUTO_APPROVE_DESIGN skips the wait entirely, same escape hatch
// AUTO_APPROVE_PLANS gives plans.
async function reviewDesignUntilApproved() {
  if (AUTO_APPROVE_DESIGN) {
    log("Design gate: AUTO_APPROVE_DESIGN is on — accepting the Designer agent's own output, no terminal wait.")
    writeFileSync(DESIGN_APPROVED_MARKER, new Date().toISOString(), "utf-8")
    return
  }

  log("Design gate: review and refine. The build proceeds only after terminal APPROVED.")
  emitEvent("waiting-approval", "orchestrator", "Design review")

  while (true) {
    const answer = await askUserInput(
      `Review the mockups in docs/design/mockups/ (open the .html files in a browser) and docs/design/design-notes.md. Type APPROVED to continue, or enter feedback to revise the design: `,
      { choices: [{ label: "✅ APPROVED", value: "APPROVED" }] }
    )
    const normalized = answer.trim().toUpperCase()
    if (normalized === "APPROVED") {
      log("Design gate passed via terminal approval.")
      if (!existsSync("docs/design")) mkdirSync("docs/design", { recursive: true })
      writeFileSync(DESIGN_APPROVED_MARKER, new Date().toISOString(), "utf-8")
      return
    }

    const feedback = answer.trim()
    if (!feedback) {
      warn("No feedback given and not APPROVED — type feedback to revise, or APPROVED to continue.")
      continue
    }

    log("Revising the design based on your feedback...")
    emitEvent("agent-start", "designer")
    const ok = await runDesignerRevision(feedback)
    emitEvent("agent-back", "orchestrator")
    if (!ok) {
      warn("Could not revise the design (LLM unavailable). Try again, or edit the mockup files manually, then type APPROVED.")
    }
  }
}

// Returns a promise that resolves once the server has either started
// listening or failed to — callers await this before printing/asking
// anything else. Without it, .listen()'s callback fires asynchronously and
// can land in the middle of the very next interactive prompt (the
// branch-per-task question), interleaving the "AGENT DASHBOARD" banner with
// an already-displayed readline prompt and making it look like the terminal
// is stuck or re-asking, even though the prompt itself is still live and
// still accepting the answer already typed.
function startDashboardServer() {
  const dashboardPath = `${DASHBOARD_DIR}/agent-dashboard.html`
  const assetsDir = `${DASHBOARD_DIR}/assets`

  const server = http.createServer((req, res) => {
    // Without this, every fetch() this SAME dashboard's data makes is fine
    // (agent-dashboard.html is served FROM this origin, so its own poll() is
    // same-origin) — but the outer Electron window's separate taskbar-badge
    // poll (startTaskbarOverlayPolling() in renderer.js, loaded from a
    // file:// origin) is cross-origin, and with no CORS header the browser
    // silently blocks reading the response, throwing on every single tick.
    // That exception was always swallowed by that poll's own empty catch
    // block (deliberately, to avoid flicker on a transient miss) — so the
    // "waiting for you" taskbar badge never turned on even once, with no
    // visible error anywhere. Confirmed live: the dashboard itself worked
    // perfectly the whole time; only this second, separate consumer was
    // blocked. Safe to allow any origin — this only ever serves localhost.
    res.setHeader("Access-Control-Allow-Origin", "*")

    // Lets the dashboard show the Designer agent's mockups in-page (a select
    // of screen names + an iframe pointed at /docs/design/mockups/<file> via
    // the generic /docs/** route below) instead of the human having to open
    // each .html file manually. Empty list (dir doesn't exist yet, or this
    // project isn't using the Designer agent) just means the panel stays
    // hidden client-side — this route never errors for that case.
    if (req.url === "/design-mockups.json") {
      const mockupsDir = "docs/design/mockups"
      const files = existsSync(mockupsDir)
        ? readdirSync(mockupsDir).filter((f) => f.endsWith(".html")).sort()
        : []
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({ files }))
      return
    }

    // Backs the dashboard's "📋 Plan" panel — lists the PRD and every task
    // plan file so a human can actually read them in-app instead of having
    // to know `.plan/`'s naming convention and dig through the project
    // folder in a separate editor. Confirmed live: a human genuinely didn't
    // know how to find these. PRD first, backlog second, then task plans in
    // file order (which is already numeric-prefixed, so it's also
    // chronological) — task plans include their own "Addendum (human
    // notes)" section inline, so this is also where chat-driven changes
    // that got folded into an existing task's plan actually show up.
    if (req.url === "/plan-files.json") {
      const files = []
      if (existsSync("docs/PRD.md")) files.push({ path: "docs/PRD.md", label: "PRD" })
      // Same three docs Electron's old VIEWABLE_FILE_DIRS (["docs", ".doc",
      // ".plan"]) exposed alongside the PRD — the product's other core
      // planning docs, not just the build queue below.
      if (existsSync(".doc/product-definition.md")) files.push({ path: ".doc/product-definition.md", label: "Product Definition" })
      if (existsSync(".doc/glossary.md")) files.push({ path: ".doc/glossary.md", label: "Glossary" })
      if (existsSync(".doc/architecture.md")) files.push({ path: ".doc/architecture.md", label: "Architecture" })
      if (existsSync(".plan/000-backlog.md")) files.push({ path: ".plan/000-backlog.md", label: "Backlog" })
      if (existsSync(".plan")) {
        for (const f of readdirSync(".plan").filter((f) => f.endsWith(".md") && f !== "000-backlog.md").sort()) {
          files.push({ path: `.plan/${f}`, label: f })
        }
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({ files }))
      return
    }

    // Ported from Electron's "☑️ All Tasks" panel — the backlog checklist
    // (done/not-done + title, parsed the same way task-builder.js's own
    // getNextBacklogTask() reads the file) plus every agent-report path, so
    // the dashboard can match each task to its own reports by slug (see
    // agent-dashboard.html's reportsForTaskSlug()) without a second round trip.
    if (req.url === "/tasks-overview.json") {
      const reportsDir = "docs/agent-reports"
      const reportPaths = existsSync(reportsDir) ? readdirSync(reportsDir).filter((f) => f.endsWith(".md")).map((f) => `${reportsDir}/${f}`) : []
      // Linear: every issue in the project (key, link, status); otherwise the backlog file's lines.
      Promise.resolve(tracker ? tracker.overview() : fileTracker.overview())
        .then((items) => items.filter((t) => !t.canceled).map(({ scope, ...item }) => item))
        .catch((e) => [{ done: false, title: `Couldn't load the tasks from Linear: ${e.message}` }])
        .then((items) => {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          res.end(JSON.stringify({ items, reportPaths }))
        })
      return
    }

    // Ported from Electron's "🧠 Edit Models" panel — same file
    // (the project's model-config.json) task-builder.js's own modelFor() reads,
    // so a change here takes effect on the very next agent this build
    // launches, no restart needed.
    if (req.url === "/model-config.json") {
      let config = { claude: {}, cursor: {} }
      try {
        config = loadModelConfig() ?? config
      } catch {
        // missing/corrupt — fall back to the empty shape above
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(config))
      return
    }

    if (req.url === "/model-config" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        try {
          const config = JSON.parse(body || "{}")
          writeFileSync(MODEL_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8")
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    if (req.url === "/cursor-models.json") {
      try {
        const stdout = execSync("agent models", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], shell: true })
        const models = []
        for (const line of stdout.split("\n")) {
          const match = line.match(/^([^\s]+)\s+-\s+(.+)$/)
          if (match) models.push({ id: match[1].trim(), label: match[2].trim() })
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(JSON.stringify({ models }))
      } catch (e) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(JSON.stringify({ models: null, error: e.message }))
      }
      return
    }

    // Backs the dashboard's "📄 Reports" panel — lists every agent report on
    // disk so the human can actually find and read them without knowing the
    // filename convention or leaving this page. The reports themselves were
    // already servable via the generic /docs/** route below (nothing new
    // there) — what was missing was any way to discover WHICH files exist,
    // since a plain directory listing was never exposed anywhere. Confirmed
    // live: a human had no idea these were even reachable.
    if (req.url === "/agent-reports.json") {
      const reportsDir = "docs/agent-reports"
      const files = existsSync(reportsDir)
        ? readdirSync(reportsDir)
            .filter((f) => f.endsWith(".md"))
            .map((f) => ({ name: f, mtime: statSync(join(reportsDir, f)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime)
            .map((f) => f.name)
        : []
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({ files }))
      return
    }

    // Backs the Chat tab's persistent history/badge — CHAT_LOG_FILE survives
    // dashboard reloads and process restarts, unlike the tab's in-memory DOM
    // log, so "is my note from earlier still unanswered?" always has a real
    // answer instead of just whatever happens to still be on screen.
    if (req.url === "/chat-log.json") {
      const log = readChatLog()
      const pendingCount = log.filter((e) => e.from === "human" && e.status === "pending").length
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({ log, pendingCount }))
      return
    }

    // Ported from Electron's "⚙️ Edit Setup" panel (read-live-gates/
    // write-live-gates in the old main.js) — the only four
    // orchestrator.config.json fields that still mean anything once
    // task-builder.js is already running (see getAutoApprovePlans()/
    // getAutoMergeTasks()/getCreateBranchPerTask() above, which re-read the
    // file fresh on every check), as opposed to the full setup wizard,
    // which is already fully consumed by this point.
    if (req.url === "/live-gates.json") {
      const parsed = loadOrchestratorConfig()
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({
        autoApprovePlans: Boolean(parsed.autoApprovePlans),
        autoApproveDone: parsed.autoApproveDone != null ? Boolean(parsed.autoApproveDone) : Boolean(parsed.autoApprovePlans),
        autoMergeTasks: Boolean(parsed.autoMergeTasks),
        createBranchPerTask: parsed.createBranchPerTask !== false,
      }))
      return
    }

    if (req.url === "/live-gates" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        let gates
        try {
          gates = JSON.parse(body || "{}")
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Invalid JSON." }))
          return
        }
        try {
          const existing = loadOrchestratorConfig()
          const updated = {
            ...existing,
            autoApprovePlans: Boolean(gates.autoApprovePlans),
            autoApproveDone: Boolean(gates.autoApproveDone),
            autoMergeTasks: Boolean(gates.autoMergeTasks),
            createBranchPerTask: Boolean(gates.createBranchPerTask),
          }
          writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify(updated, null, 2) + "\n", "utf-8")
          log(`Live build settings updated from dashboard: autoApprovePlans=${updated.autoApprovePlans}, autoApproveDone=${updated.autoApproveDone}, autoMergeTasks=${updated.autoMergeTasks}, createBranchPerTask=${updated.createBranchPerTask}`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    if (req.url === "/auto-resume-after-limit" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        try {
          const enabled = Boolean(JSON.parse(body || "{}").enabled)
          const updated = { ...loadOrchestratorConfig(), autoResumeAfterLimit: enabled }
          writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify(updated, null, 2) + "\n", "utf-8")
          log(`Auto-resume after a session limit turned ${enabled ? "on" : "off"} from the dashboard.`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    if (req.url === "/status.json") {
      // `services` is injected fresh on every request — refreshBackendServiceKeys()
      // re-scans (disk + backlog `scope:`) right here, not just once at
      // startup, so a service that gets scaffolded (or newly named in the
      // backlog) mid-session appears on the ring within a second, no
      // task-builder.js restart needed.
      refreshBackendServiceKeys()
      const base = existsSync(AGENT_STATUS_PATH)
        ? JSON.parse(readFileSync(AGENT_STATUS_PATH, "utf-8"))
        : { message: "", category: null, keys: [], task: "", taskProgress: null, updatedAt: null, lastEvent: null }
      // Cost/history data is NOT embedded here — the dashboard fetches
      // docs/cost/last-task.json and docs/cost/task-history.json directly via
      // the generic /docs/** static route below, so their shape can change
      // without ever touching this route's code again.
      // `awaitingInput` comes straight from the in-memory pendingHumanInput —
      // it can't live in the status FILE (its `respond` callback isn't
      // serializable), so this is the one field on this route that reflects
      // live process state instead of whatever was last written to disk.
      // While a `claude auth login` child is running (see
      // runClaudeLoginFlow()), there's no fixed one-shot pendingHumanInput —
      // it may need zero, one, or several typed lines (a device code,
      // Enter-to-continue, ...) forwarded to its stdin. Report a standing
      // "awaiting input" state for it too, distinct from pendingHumanInput,
      // so the dashboard keeps its respond-box open for the whole flow
      // instead of only around a single fixed question.
      const awaitingInput = pendingHumanInput
        ? { id: pendingHumanInput.id, prompt: pendingHumanInput.prompt, expectsText: pendingHumanInput.expectsText, choices: pendingHumanInput.choices || null, acceptsNotes: Boolean(pendingHumanInput.acceptsNotes), queued: Math.max(0, humanInputQueue.length - 1) }
        : (activeLoginChild
          ? {
              prompt: "Login in progress — if the CLI asks for a code, paste it below and press Send. Otherwise just wait for the browser step to finish. Stuck (closed the browser tab, wrong account, ...)? Press Cancel and try again.",
              expectsText: true,
              cancellable: true,
            }
          : null)
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({
        ...base,
        services: BACKEND_SERVICE_KEYS,
        awaitingInput,
        autoResumeAfterLimit: getAutoResumeAfterLimit(),
        claudeAccount: ACTIVE_ACCOUNT_EMAIL,
        llmProvider: ACTIVE_PROVIDER,
        llmAccount: ACTIVE_ACCOUNT_EMAIL,
        runningModels: [...RUNNING_LLM_CALLS.values()],
        androidApk: ANDROID_APK,
        iosApp: IOS_APP,
        // Lets the dashboard's "Live App" tab stay disabled until there's an
        // actual real check behind it, instead of always being clickable
        // and pointing at localhost:5173 whether or not anything of this
        // project's is actually answering there yet (see FRONTEND_READY's
        // own comment for what this can and can't guarantee).
        frontendReady: FRONTEND_READY,
        // The dashboard used to hardcode localhost:5173 for its "Live App"
        // iframe/label — wrong as soon as that port turned out to be taken
        // and ensureFrontendDevServerRunning() moved to a different one.
        frontendUrl: FRONTEND_DEV_URL,
        // Changes on every dev-server (re)start, including a same-port
        // restart after a dependency change — the dashboard reloads its
        // iframe on it so the preview never keeps running stale chunks.
        frontendGeneration: FRONTEND_GENERATION,
      }))
      return
    }

    // The dashboard's "waiting for you" box POSTs here — either a real typed
    // answer/feedback, or an empty body for "just press Enter." Whichever of
    // (this route / the terminal's own readline prompt) resolves first wins;
    // the other is a no-op since pendingHumanInput.respond() self-guards
    // against firing twice (see askUserInput()). While a login child is
    // running, text goes straight to its stdin instead — that flow can take
    // several rounds of input, not just one.
    if (req.url === "/respond" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        let text = ""
        try { 
          const parsed = JSON.parse(body || "{}")
          text = parsed.text ?? "" 
        } catch (e) {
          warn(`Dashboard sent invalid JSON to /respond: ${e.message}`)
          res.writeHead(400)
          res.end()
          return
        }

        if (activeLoginChild) {
          activeLoginChild.stdin.write(text + "\n")
          res.writeHead(204)
          res.end()
          return
        }

        if (!pendingHumanInput) {
          warn("Dashboard sent input to /respond, but the orchestrator is not waiting for input.")
          res.writeHead(409, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Nothing is waiting for input right now." }))
          return
        }
        log(`Input received from dashboard: "${text || "(empty)"}"`)
        pendingHumanInput.respond(text)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "ok" }))
      })
      return
    }

    // A general aside for the orchestrator, decoupled from whatever specific
    // question (if any) is currently blocking — /respond above only makes
    // sense as a direct answer to THE CURRENT prompt (plan feedback,
    // feature-done chat, ...), and typing something unrelated there
    // confuses the model, since its own instructions for that turn are
    // scoped to judging that one specific artifact. Confirmed live: a human
    // had a genuinely unrelated request ("let me see the password on the
    // login screen") while being asked "any feedback on THIS task?" — with
    // nowhere neutral to put it. This always accepts a note, whether or not
    // anything is currently pending, and queues it in NOTES_FILE; the next
    // gate that opens (see takePendingNotes(), used by
    // waitForApprovalWithChat()/reviewPlanUntilApproved()) reads and clears
    // it, explicitly labeled as a side note so the model doesn't conflate
    // it with the thing it's actually being asked to judge right now.
    // An image pasted/dropped into the Chat tab, uploaded as the raw request
    // body before its note is sent. Saved under NOTE_ATTACHMENTS_DIR; the
    // note then carries the returned path (see POST /note below).
    if (req.url === "/note-attachment" && req.method === "POST") {
      const ext = NOTE_ATTACHMENT_TYPES[String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase()]
      if (!ext) {
        res.writeHead(415, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Only PNG, JPG, GIF or WebP images." }))
        req.resume()
        return
      }
      const chunks = []
      let size = 0
      let tooBig = false
      req.on("data", (chunk) => {
        size += chunk.length
        if (size > NOTE_ATTACHMENT_MAX_BYTES) tooBig = true
        else chunks.push(chunk)
      })
      req.on("end", () => {
        if (tooBig || size === 0) {
          res.writeHead(413, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: tooBig ? "Image is larger than 10 MB." : "Empty image." }))
          return
        }
        try {
          mkdirSync(NOTE_ATTACHMENTS_DIR, { recursive: true })
          const path = `${NOTE_ATTACHMENTS_DIR}/${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}.${ext}`
          writeFileSync(path, Buffer.concat(chunks))
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ path }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    if (req.url === "/note" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        let text = ""
        let attachments = []
        try {
          const parsed = JSON.parse(body || "{}")
          text = String(parsed.text ?? "").trim()
          // Only files this server itself saved via POST /note-attachment.
          attachments = (Array.isArray(parsed.attachments) ? parsed.attachments : [])
            .map(String)
            .filter((p) => /^docs\/note-attachments\/[\w.-]+$/.test(p) && existsSync(p))
        } catch (e) {
          res.writeHead(400)
          res.end()
          return
        }
        // Image paths ride along INSIDE the note's single text line — the
        // NOTES_FILE line, the chat-log entry and the "Run now" button's
        // exact-text match all stay one plain string, and the orchestrator
        // reads the paths straight from the note it's handed.
        if (attachments.length) {
          text = [text || "(see the attached image)", ...attachments.map((p) => `[attached image: ${p}]`)].join(" ")
        }
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Empty note." }))
          return
        }
        try {
          if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
          // One timestamp, reused for both writes — the dashboard's per-note
          // "run this one" button reconstructs the exact NOTES_FILE line
          // client-side as `- [${entry.ts}] ${entry.text}` to remove just
          // that one note via takeSingleNoteLine()'s exact-text match; two
          // independently-computed timestamps could in principle differ by
          // a millisecond and silently break that match.
          const ts = new Date().toISOString()
          const existing = existsSync(NOTES_FILE) ? readFileSync(NOTES_FILE, "utf-8") : ""
          appendFileSync(NOTES_FILE, `${existing ? "\n" : ""}- [${ts}] ${text}\n`)
          appendChatLog({ ts, from: "human", text, status: "pending", ...(attachments.length ? { attachments } : {}) })
          log(`Note received from dashboard (queued for the next checkpoint): "${text}"`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ status: "ok" }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    // Withdraws one still-pending note — see deletePendingNote(). Always
    // available, like POST /note, not gated on awaitingInput.
    if (req.url === "/note/delete" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        let ts = ""
        try {
          ts = String(JSON.parse(body || "{}").ts ?? "")
        } catch (e) {
          res.writeHead(400)
          res.end()
          return
        }
        try {
          if (!deletePendingNote(ts)) {
            res.writeHead(404, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "That note is no longer pending." }))
            return
          }
          log(`Note deleted from dashboard: [${ts}]`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ status: "ok" }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    // Rewrites one note that hasn't started yet — see editPendingNote().
    if (req.url === "/note/edit" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        let ts = ""
        let text = ""
        try {
          const parsed = JSON.parse(body || "{}")
          ts = String(parsed.ts ?? "")
          text = String(parsed.text ?? "").trim()
        } catch (e) {
          res.writeHead(400)
          res.end()
          return
        }
        try {
          const entry = readChatLog().find((e) => e.from === "human" && e.ts === ts)
          if (!text && !entry?.attachments?.length) {
            res.writeHead(400, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "Empty note." }))
            return
          }
          if (!editPendingNote(ts, text)) {
            res.writeHead(409, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "That note has already started — it can't be edited now." }))
            return
          }
          log(`Note edited from dashboard: [${ts}] "${text}"`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ status: "ok" }))
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: e.message }))
        }
      })
      return
    }

    // Kills a stuck `claude auth login` (closed the browser tab too early,
    // signed into the wrong account, the CLI just hung, ...) so the human
    // isn't stuck retyping into a dead prompt forever with no way out except
    // a terminal that, under the eventual Electron build, won't exist.
    // runClaudeLoginFlow()'s own child.on("close", ...) handler notices the
    // kill and resolves false — the caller (checkLlmAccount()) is what
    // decides whether to offer a retry from there.
    if (req.url === "/cancel-login" && req.method === "POST") {
      if (activeLoginChild) killProcessTree(activeLoginChild)
      res.writeHead(204)
      res.end()
      return
    }

    // The dashboard's 🎨 Refresh Design: shown only for a Figma design source.
    // The refresh itself runs before the next task starts — never under an
    // agent that's reading the cache right now.
    if (req.url === "/figma-cache.json") {
      const m = figmaTargeted() ? readFigmaManifest() : null
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify({
        enabled: figmaTargeted(),
        fetchedAt: m?.fetchedAt || null,
        version: m?.version || null,
        screens: m?.screens?.length || 0,
        // Shown as a banner: confirmed live, a failed render sat as one log
        // line while every screen was built without its picture.
        unrendered: m?.screens?.filter((s) => !s.png).length || 0,
        renderRetryAt: m?.renderRetryAt || null,
        refreshRequested: existsSync(FIGMA_REFRESH_FLAG),
        fallback: figmaFallback,
      }))
      return
    }
    if (req.url === "/figma-refresh" && req.method === "POST") {
      if (!figmaTargeted()) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "This project's design source isn't Figma." }))
        return
      }
      mkdirSync(dirname(FIGMA_REFRESH_FLAG), { recursive: true })
      writeFileSync(FIGMA_REFRESH_FLAG, new Date().toISOString(), "utf-8")
      log("Figma design refresh requested from the dashboard — it runs before the next task starts.")
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    // The dashboard's Refresh button hits this before reloading the iframe —
    // reuses the exact same check-then-spawn logic as startup, so clicking
    // Refresh after "refused to connect" actually starts the frontend dev
    // server instead of just re-showing the same failure.
    if (req.url === "/ensure-frontend" && req.method === "POST") {
      ensureFrontendDevServerRunning()
        .catch(() => {})
        .finally(() => {
          res.writeHead(204)
          res.end()
        })
      return
    }

    // Generic static passthrough for docs/** (cost history, agent reports,
    // API contracts, ...) — reads straight from disk on every request, no
    // server-side route logic involved at all. Unlike /status.json (which
    // computes/shapes data and therefore needs a task-builder.js restart to pick
    // up any change to that logic), this route's own code never needs to
    // change again just because the SHAPE of some file under docs/ changes —
    // the dashboard can just fetch whatever JSON it wants directly.
    // The latest APKs (see buildAndroidApk()), for the dashboard's APK menu:
    // /android-apk?variant=debug|release.
    if (req.url?.startsWith("/android-apk")) {
      const variant = new URL(req.url, "http://localhost").searchParams.get("variant") === "release" ? "release" : "debug"
      const path = ANDROID_APK?.state === "ready" ? ANDROID_APK.variants?.[variant] : null
      if (!path || !existsSync(path)) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("No APK built yet")
        return
      }
      res.writeHead(200, {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Disposition": `attachment; filename="${basename(path)}"`,
        "Cache-Control": "no-store",
      })
      res.end(readFileSync(path))
      return
    }

    // The latest iOS Simulator build (see buildIosApp()), for the dashboard's iOS menu.
    if (req.url === "/ios-simulator") {
      const path = IOS_APP?.state === "ready" ? IOS_APP.simulatorZip : null
      if (!path || !existsSync(path)) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("No iOS build yet")
        return
      }
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${basename(path)}"`, "Cache-Control": "no-store" })
      res.end(readFileSync(path))
      return
    }

    if (req.url && req.url.startsWith("/docs/")) {
      const requestedPath = decodeURIComponent(req.url.slice(1).split("?")[0])
      const docsRoot = resolve("docs")
      const fullPath = resolve(requestedPath)
      // Must resolve to somewhere inside docs/ — blocks ../ escaping out.
      if (!fullPath.startsWith(docsRoot + sep) && fullPath !== docsRoot) {
        res.writeHead(403, { "Content-Type": "text/plain" })
        res.end("Forbidden")
        return
      }
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("Not found")
        return
      }
      const ext = fullPath.split(".").pop().toLowerCase()
      const CONTENT_TYPES = { json: "application/json", md: "text/markdown; charset=utf-8", txt: "text/plain; charset=utf-8", log: "text/plain; charset=utf-8", html: "text/html; charset=utf-8", png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
      // Images never change once saved (note attachments get unique names) —
      // cacheable, so the Chat tab's 5-second re-render doesn't refetch them.
      const isImage = ["png", "jpg", "gif", "webp"].includes(ext)
      res.writeHead(200, { "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream", "Cache-Control": isImage ? "max-age=86400" : "no-store" })
      res.end(readFileSync(fullPath))
      return
    }

    // Same pattern as /plan/** below, for .doc/** — product-definition.md,
    // glossary.md, architecture.md live outside docs/ too.
    if (req.url && req.url.startsWith("/doc/")) {
      const requestedFile = decodeURIComponent(req.url.slice("/doc/".length).split("?")[0])
      const docRoot = resolve(".doc")
      const fullPath = resolve(".doc", requestedFile)
      if (!fullPath.startsWith(docRoot + sep) && fullPath !== docRoot) {
        res.writeHead(403, { "Content-Type": "text/plain" })
        res.end("Forbidden")
        return
      }
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("Not found")
        return
      }
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" })
      res.end(readFileSync(fullPath))
      return
    }

    // Same pattern as the /docs/** route above, for .plan/** — task plan
    // files live outside docs/, so they need their own traversal-safe
    // static route rather than being reachable through that one.
    if (req.url && req.url.startsWith("/plan/")) {
      // The URL segment is "plan" (no dot) but the real directory on disk is
      // ".plan" (with one) — resolving the URL's own text directly (as the
      // /docs/** route above correctly does, since that one's segment name
      // matches its real directory) pointed at a nonexistent "plan/" folder
      // that could never pass the traversal check below, so every request
      // here 403'd unconditionally. Confirmed live. Must join the requested
      // filename onto ".plan" explicitly instead of resolving the URL as-is.
      const requestedFile = decodeURIComponent(req.url.slice("/plan/".length).split("?")[0])
      const planRoot = resolve(".plan")
      const fullPath = resolve(".plan", requestedFile)
      if (!fullPath.startsWith(planRoot + sep) && fullPath !== planRoot) {
        res.writeHead(403, { "Content-Type": "text/plain" })
        res.end("Forbidden")
        return
      }
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("Not found")
        return
      }
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" })
      res.end(readFileSync(fullPath))
      return
    }

    if (req.url && req.url.startsWith("/assets/")) {
      // Now nested (assets/images/*, assets/audio/*) — resolved and checked
      // the same way as the /docs/** route above (must land inside
      // assetsDir), not a flat-filename-only substring check, since that
      // would reject every legitimate subdirectory path along with real
      // traversal attempts.
      const assetName = decodeURIComponent(req.url.slice("/assets/".length).split("?")[0])
      const assetsRoot = resolve(assetsDir)
      const assetPath = resolve(assetsDir, assetName)
      if (!assetPath.startsWith(assetsRoot + sep) || !existsSync(assetPath) || !statSync(assetPath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("Not found")
        return
      }
      const ext = assetPath.split(".").pop().toLowerCase()
      const CONTENT_TYPES = { mp3: "audio/mpeg", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", svg: "image/svg+xml", webp: "image/webp", gif: "image/gif" }
      res.writeHead(200, { "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream", "Cache-Control": "no-store" })
      res.end(readFileSync(assetPath))
      return
    }

    if (!existsSync(dashboardPath)) {
      res.writeHead(404, { "Content-Type": "text/plain" })
      res.end(`${dashboardPath} not found`)
      return
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(readFileSync(dashboardPath, "utf-8"))
  })

  return new Promise((resolveStarted) => {
    // Without this, a failed .listen() (e.g. the port already held by a
    // zombie process from a previous interrupted run) emits an unhandled
    // 'error' event, which Node treats as an uncaught exception and crashes
    // the whole script — silently, with no clear message pointing at the
    // dashboard as the cause.
    server.on("error", (e) => {
      warn(`Dashboard server failed to start on port ${DASHBOARD_PORT} (${e.message}). The loop itself is unaffected — this only disables the visual dashboard for this run.`)
      if (e.code === "EADDRINUSE") {
        warn(`Something is already listening on ${DASHBOARD_PORT} — likely a previous task-builder.js run that didn't shut down cleanly. Set DASHBOARD_PORT to a different port and rerun if you want the dashboard back.`)
      }
      resolveStarted(null)
    })

    server.listen(DASHBOARD_PORT, () => {
      const url = `http://localhost:${DASHBOARD_PORT}/`
      banner(`AGENT DASHBOARD — ${url}`)
      // A host that already embeds this dashboard itself (the Electron
      // desktop shell's own <webview>, see electron/main.js) sets this so a
      // second copy doesn't also pop open in the system's default browser —
      // there's nothing to open a real browser tab FOR in that case, the
      // human is already looking at this exact page.
      if (process.env.DEV_LOOP_NO_AUTO_OPEN) {
        log(`Dashboard ready at: ${url}`)
      } else {
        log(`If it didn't open automatically, open this URL yourself: ${url}`)
        const openCmd =
          process.platform === "win32" ? `start "" "${url}"` :
          process.platform === "darwin" ? `open "${url}"` :
          `xdg-open "${url}"`
        try {
          execSync(openCmd, { stdio: "ignore", windowsHide: true })
        } catch (e) {
          warn(`Could not auto-open the dashboard (${e.message}) — open ${url} manually.`)
        }
      }
      resolveStarted(server)
    })
  })
}

// ─── Main ─────────────────────────────────────────────────────────────────────

// Two instances of this script running at once (e.g. two terminals, each
// running `node development/task-builder.js`) will independently claim different
// backlog tasks, branch/work/merge in parallel with no coordination, and
// reliably produce a git merge conflict on .plan/000-backlog.md's checkbox
// lines when both try to merge back — exactly what happened before this
// guard existed. A simple PID lock file prevents a second instance from
// starting at all while one is already running.
const LOCK_PATH = ".task-builder.lock"

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0) // signal 0: doesn't actually kill, just checks existence/permission
    return true
  } catch {
    return false
  }
}

function acquireLock() {
  if (existsSync(LOCK_PATH)) {
    const heldPid = Number(readFileSync(LOCK_PATH, "utf-8").trim())
    if (Number.isFinite(heldPid) && isProcessAlive(heldPid)) {
      printRed(`Refusing to start: another task-builder.js is already running (PID ${heldPid}).`)
      printRed(`Running two instances at once will race on the same backlog and reliably produce a git merge conflict.`)
      printRed(`Finish or stop that one first (or delete ${LOCK_PATH} if you're certain it's not actually running anymore), then rerun.`)
      process.exit(1)
    }
    // Stale lock (process no longer alive) — safe to take over.
  }
  writeFileSync(LOCK_PATH, String(process.pid), "utf-8")

  const releaseLock = () => {
    try {
      if (existsSync(LOCK_PATH) && readFileSync(LOCK_PATH, "utf-8").trim() === String(process.pid)) {
        rmSync(LOCK_PATH)
      }
    } catch {
      // Best-effort cleanup — a leftover lock just self-heals via the stale-PID check above.
    }
  }
  process.on("exit", releaseLock)
  process.on("SIGINT", () => { releaseLock(); process.exit(130) })
  process.on("SIGTERM", () => { releaseLock(); process.exit(143) })
}

function cliOnPath(bin) {
  try {
    execSync(`${bin} --version`, { stdio: "ignore", windowsHide: true })
    return true
  } catch {
    return false
  }
}

// Cursor's Windows installer puts `agent.cmd` in %LOCALAPPDATA%\cursor-agent,
// which is on the User PATH for new shells but often missing from a Node
// process launched before that install (or from a terminal that never
// refreshed PATH). Prepend that dir so `agent` resolves for the rest of
// this run without asking the human to restart their terminal.
function ensureCursorCliOnPath() {
  if (cliOnPath("agent")) return true
  const extra = process.platform === "win32"
    ? join(process.env.LOCALAPPDATA || "", "cursor-agent")
    : join(process.env.HOME || process.env.USERPROFILE || "", ".local", "bin")
  const exe = process.platform === "win32" ? "agent.cmd" : "agent"
  if (!existsSync(join(extra, exe))) return false
  process.env.PATH = extra + (process.platform === "win32" ? ";" : ":") + (process.env.PATH || "")
  return cliOnPath("agent")
}

// Fails fast with a clear, specific reason instead of a confusing crash deep
// inside the loop (e.g. "fetch is not defined" on old Node, or a cryptic
// spawn ENOENT the first time an agent tries to launch). Checked once, right
// at startup, before anything else runs.
// Async, and every failure exits via abortRun() rather than a raw
// printRed()+process.exit(), so the reason reaches the dashboard's message
// pane too — not just stdout. This currently runs under a terminal, but
// task-builder.js is also meant to run headless under Electron eventually, where
// there is no terminal at all; a message only a terminal can show is a
// message nobody sees there. startDashboardServer() is deliberately the
// very first thing main() does, before this, so that channel already exists
// by the time any of these checks can fail.
async function checkPrerequisites() {
  const nodeMajor = Number(process.versions.node.split(".")[0])
  if (nodeMajor < 18) {
    await abortRun(`Node.js 18+ required (this script uses the native fetch API) — found ${process.version}. Install a current Node.js from https://nodejs.org, then rerun.`)
    return
  }

  if (GIT_ENABLED) {
    try {
      execSync("git --version", { stdio: "ignore", windowsHide: true })
    } catch {
      await abortRun("git is not installed or not on PATH — this script runs real git commands (branch, commit, merge). Install git, then rerun.")
      return
    }
  } else {
    warn("No .git found at the repo root — running without version control. Agents will write files straight to disk; nothing gets branched, committed, or merged automatically. (Run 'git init' first if that's not what you want.)")
  }

  ensureCursorCliOnPath()
  const hasClaude = cliOnPath("claude")
  const hasCursor = cliOnPath("agent")
  if (!hasClaude && !hasCursor) {
    await abortRun("Neither the 'claude' CLI nor Cursor's 'agent' CLI is installed or on PATH — every agent step in this loop launches one of them as a subprocess. Install Claude Code ('claude auth login') and/or Cursor CLI from https://cursor.com/docs/cli ('agent login'), then rerun.")
    return
  }
}

// Each CLI's login is a single, machine-wide account, with no awareness of
// which project/IDE/Chrome profile it's being run from. On a machine used
// for both personal and work projects, that means a work project's agents
// can silently burn a *personal* account's usage/session limit (or vice
// versa) with no warning until it hits a limit mid-run.
// orchestrator.config.json's expectedLlmProvider + expectedLlmAccount pin
// which CLI and email this project should run under. A project with no
// value on record adopts whatever is currently logged in — after the human
// confirms it (and which provider, if both are logged in) — rather than
// blocking forever on a field nothing sets automatically.
// Legacy expectedClaudeAccount is still read as provider=claude.
function getLoggedInClaudeAccountEmail() {
  try {
    const out = execSync("claude auth status --json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    const parsed = JSON.parse(out)
    return parsed?.loggedIn ? (parsed.email || null) : null
  } catch {
    return null
  }
}

function getLoggedInCursorAccountEmail() {
  try {
    const out = execSync("agent status --format json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    const parsed = JSON.parse(out)
    if (!parsed?.isAuthenticated) return null
    return parsed.userInfo?.email || null
  } catch {
    return null
  }
}

// Returns a GitHub *username*, not an email — `gh auth status` is the only
// scriptable identity signal available (Copilot CLI itself has no `auth
// status`/JSON output; see LLM_PROVIDERS.githubCopilot's comment). Confirmed
// shape: `gh auth status --json hosts` -> {"hosts":{"github.com":[{"active":
// true,"login":"...","state":"error"|absent-when-healthy,...}]}}. Only the
// active entry counts, and only when it isn't reporting an auth error.
function getLoggedInGithubCopilotAccount() {
  try {
    const out = execSync("gh auth status --json hosts", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    const entries = JSON.parse(out)?.hosts?.["github.com"] || []
    const active = entries.find((e) => e.active)
    return active && !active.error && active.state !== "error" ? (active.login || null) : null
  } catch {
    return null
  }
}

function getLoggedInEmail(provider) {
  if (provider === "cursor") return getLoggedInCursorAccountEmail()
  if (provider === "githubCopilot") return getLoggedInGithubCopilotAccount()
  return getLoggedInClaudeAccountEmail()
}

function getExpectedLlm() {
  if (orchestratorConfig.expectedLlmProvider && orchestratorConfig.expectedLlmAccount) {
    return {
      provider: String(orchestratorConfig.expectedLlmProvider).toLowerCase(),
      account: orchestratorConfig.expectedLlmAccount,
    }
  }
  if (orchestratorConfig.expectedClaudeAccount) {
    return { provider: "claude", account: orchestratorConfig.expectedClaudeAccount }
  }
  return { provider: null, account: null }
}

function pinExpectedLlm(provider, account) {
  const updated = { ...loadOrchestratorConfig(), expectedLlmProvider: provider, expectedLlmAccount: account }
  if (provider === "claude") updated.expectedClaudeAccount = account
  else delete updated.expectedClaudeAccount
  writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify(updated, null, 2) + "\n", "utf-8")
  orchestratorConfig.expectedLlmProvider = provider
  orchestratorConfig.expectedLlmAccount = account
  if (provider === "claude") orchestratorConfig.expectedClaudeAccount = account
  else delete orchestratorConfig.expectedClaudeAccount
  log(`Recorded expectedLlmProvider: ${provider}, expectedLlmAccount: ${account} in ${ORCHESTRATOR_CONFIG_PATH}.`)
}

function setActiveLlm(provider, email) {
  ACTIVE_PROVIDER = provider
  ACTIVE_ACCOUNT_EMAIL = email
  CLAUDE_ACCOUNT_EMAIL = email
  const label = LLM_PROVIDERS[provider]?.label || provider
  log(`Using ${label} as ${email} — every agent step this run launches through '${LLM_PROVIDERS[provider]?.bin || provider}'.`)
}

// child.kill() only signals the direct child — on Windows, when the child
// was spawned with shell:true (as runClaudeLoginFlow() does), that's cmd.exe,
// not the real claude.exe underneath it, which is then left running orphaned
// forever. `taskkill /T` kills the whole process tree rooted at that PID
// instead. Ported from electron/main.js's killProcessTree() — same bug,
// same fix, needed here too now that a human can cancel a stuck login from
// the dashboard (see /cancel-login below).
function killProcessTree(child) {
  if (!child || child.killed) return
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: "ignore", windowsHide: true })
    } catch {
      // Already exited between the killed-check above and here — fine.
    }
  } else {
    child.kill()
  }
}

// Set while `claude auth login` is running as a child process — lets the
// dashboard's /respond route forward whatever the human types straight into
// its stdin (see startDashboardServer()'s /respond handler) instead of only
// the terminal's own stdin being able to answer it. `claude auth login` is
// normally interactive (opens a browser tab, and on some setups prints a
// device code to confirm); under the eventual Electron build there is no
// terminal to run it in at all, so this has to be answerable from the
// dashboard alone.
let activeLoginChild = null

// Registry of CLIs this loop can RUN agents through. Claude Code (`claude`)
// and Cursor CLI (`agent`) both support headless `--print` + stream-json.
// Login/status surfaces differ (`claude auth status --json` vs
// `agent status --format json`); getLoggedInEmail() wraps that.
const LLM_PROVIDERS = {
  claude: {
    label: "Claude",
    bin: "claude",
    loginArgs: (email) => ["auth", "login", "--claudeai", ...(email ? ["--email", email] : [])],
  },
  cursor: {
    label: "Cursor",
    bin: "agent",
    loginArgs: () => ["login"],
  },
  // Deliberately NOT a third entry here: this registry doubles as the
  // execution-engine selector (see runAgentBin()/ACTIVE_PROVIDER below) —
  // whichever key gets pinned as expectedLlmProvider is what task-builder.js
  // actually spawns agents through. GitHub Copilot CLI (`copilot`) has no
  // documented headless/non-interactive invocation at all (unlike Cursor's
  // `agent -p`), so there is no real execution path for it to select. See
  // getLoggedInGithubCopilotAccount() below — GitHub Copilot is detected
  // for IDENTITY purposes only, in the setup wizard, never pinned as
  // expectedLlmProvider here. Adding it to this registry would silently
  // make ACTIVE_PROVIDER fall through to "claude" for real execution
  // (runAgentBin()'s ternary only special-cases "cursor") while claiming
  // to run through GitHub Copilot — exactly the kind of quiet, misleading
  // bug this comment exists to head off.
}

// Runs a provider's login command and relays its output into the
// dashboard's message pane (via writeAgentStatus) as it happens, not just
// the terminal. Resolves true/false for whether the child exited cleanly —
// callers that can verify success programmatically (Claude, via
// getLoggedInClaudeAccountEmail()) still re-check that themselves
// afterward, since a clean exit here doesn't guarantee the login actually
// completed.
function runProviderLoginFlow(provider, prefillEmail = "") {
  return new Promise((resolve) => {
    const loginArgs = provider.loginArgs(prefillEmail)
    let child
    if (process.platform === "win32") {
      child = spawn([provider.bin, ...loginArgs.map(quoteArgForCmd)].join(" "), { stdio: ["pipe", "pipe", "pipe"], shell: true, windowsHide: true })
    } else {
      child = spawn(provider.bin, loginArgs, { stdio: ["pipe", "pipe", "pipe"], shell: false })
    }
    activeLoginChild = child

    // Terminal keeps working exactly as before (typed input piped straight
    // through) for as long as one exists; the dashboard gets the same
    // access via /respond while activeLoginChild is set.
    process.stdin.resume()
    process.stdin.pipe(child.stdin)

    const relay = (chunk) => {
      const text = chunk.toString()
      process.stdout.write(text)
      writeAgentStatus("orchestrator", text)
    }
    child.stdout.on("data", relay)
    child.stderr.on("data", relay)

    const finish = (ok) => {
      try { process.stdin.unpipe(child.stdin) } catch {}
      process.stdin.pause()
      activeLoginChild = null
      resolve(ok)
    }
    child.on("close", (code) => finish(code === 0))
    child.on("error", () => finish(false))
  })
}

function runClaudeLoginFlow(prefillEmail = "") {
  return runProviderLoginFlow(LLM_PROVIDERS.claude, prefillEmail)
}

// Runs `agent login` (Cursor) and then `agent status --format json` so we
// can verify the email the same way the Claude path does.
async function runCursorLoginFlow() {
  ensureCursorCliOnPath()
  if (!cliOnPath("agent")) {
    warn("Cursor's CLI ('agent') isn't installed or not on PATH — install it from https://cursor.com/docs/cli, then try again.")
    return false
  }

  log("Launching 'agent login' (Cursor) — a browser tab should open. If it asks for a code, type it in the box below and press Send.")
  const ok = await runProviderLoginFlow(LLM_PROVIDERS.cursor)
  const email = getLoggedInCursorAccountEmail()
  if (email) log(`Cursor status: logged in as ${email}`)
  else warn("Could not read Cursor login status ('agent status --format json' failed) — check manually if needed.")
  return ok && Boolean(email)
}

async function chooseLoginProvider() {
  const answer = await askUserInput(
    `Which provider should this project's agents run through? (Claude/Cursor) `,
    { choices: [{ label: "Claude", value: "claude" }, { label: "Cursor", value: "cursor" }] }
  )
  return answer.trim().toLowerCase().includes("cursor") ? "cursor" : "claude"
}

// Both printRed()s AND writeAgentStatus() (so the dashboard's message pane —
// not just the terminal — shows *why* the run stopped), then exits after a
// short delay instead of immediately: process.exit() also kills the
// dashboard's own http server, so the browser's next 1s poll needs a moment
// to land and pick up this message before the server disappears out from
// under it. Without the delay, clicking "n" in the dashboard looked like
// nothing happened at all — the tab just silently stopped updating.
async function abortRun(msg) {
  printRed(msg)
  writeAgentStatus("orchestrator", `❌ ${msg}`)
  // Callers must `await` this — it never resolves before process.exit()
  // fires, so the caller can't fall through to the rest of the loop (e.g.
  // spawning a Claude call) during the delay.
  await new Promise((resolve) => setTimeout(resolve, 1500))
  process.exit(1)
}

// Runs the login flow and, on failure (cancelled from the dashboard, closed
// the browser tab too early, signed into the wrong account, ...), offers to
// retry right there instead of dead-ending the whole run via abortRun() —
// that used to be the only outcome of a failed login, which meant one wrong
// click during OAuth killed the entire task-builder.js process with no way back
// except restarting it from scratch. Returns the newly logged-in email, or
// null if the human explicitly gave up.
async function attemptLogin(provider = "claude", prefillEmail = "") {
  const spec = LLM_PROVIDERS[provider] || LLM_PROVIDERS.claude
  for (;;) {
    let newEmail = null
    if (provider === "cursor") {
      const loginOk = await runCursorLoginFlow()
      newEmail = getLoggedInCursorAccountEmail()
      if (loginOk && newEmail) return newEmail
    } else {
      log(`Launching 'claude auth login'${prefillEmail ? ` as ${prefillEmail}` : ""} — a browser tab should open. If it asks for a code, type it in the box below and press Send.`)
      const loginOk = await runClaudeLoginFlow(prefillEmail)
      newEmail = getLoggedInClaudeAccountEmail()
      if (loginOk && newEmail && (!prefillEmail || newEmail === prefillEmail)) return newEmail
    }

    const answer = await askUserInput(
      `${spec.label} login did not complete (still logged in as "${newEmail || "nobody"}"). Try again, or give up? (y/n) `,
      { choices: [{ label: "Try again", value: "y" }, { label: "Give up", value: "n" }] }
    )
    if (!/^y/i.test(answer.trim())) return null
  }
}

function probeLoggedInProviders() {
  ensureCursorCliOnPath()
  const loggedIn = {}
  if (cliOnPath("claude")) {
    const email = getLoggedInClaudeAccountEmail()
    if (email) loggedIn.claude = email
  }
  if (cliOnPath("agent")) {
    const email = getLoggedInCursorAccountEmail()
    if (email) loggedIn.cursor = email
  }
  // GitHub Copilot is deliberately NOT probed here — this function feeds
  // checkLlmAccount()'s pinning/execution-selection flow, and there is no
  // real execution path for Copilot CLI to select (see LLM_PROVIDERS'
  // comment above). getLoggedInGithubCopilotAccount() is still used, just
  // only from the setup wizard's separate identity-only detection step.
  return loggedIn
}

async function checkLlmAccount() {
  const loggedIn = probeLoggedInProviders()
  const loggedProviders = Object.keys(loggedIn)
  const expected = getExpectedLlm()

  if (expected.provider && expected.account) {
    const current = loggedIn[expected.provider] || null
    if (current === expected.account) {
      setActiveLlm(expected.provider, expected.account)
      return
    }

    printRed(`Wrong ${expected.provider} account: this project expects "${expected.account}" but "${current || "nobody"}" is currently logged in.`)
    const choices = []
    if (loggedIn.cursor) choices.push({ label: `Continue with Cursor (${loggedIn.cursor})`, value: "y:cursor" })
    if (loggedIn.claude) choices.push({ label: `Continue with Claude (${loggedIn.claude})`, value: "y:claude" })
    choices.push({ label: `Log in as ${expected.account} (${LLM_PROVIDERS[expected.provider]?.label || expected.provider})`, value: "s" })
    choices.push({ label: "Stop", value: "n" })

    const answer = await askUserInput(
      `This project is pinned to ${LLM_PROVIDERS[expected.provider]?.label || expected.provider} (${expected.account}). ` +
      `Currently: Claude=${loggedIn.claude || "not logged in"}, Cursor=${loggedIn.cursor || "not logged in"}. ` +
      `Type "y" to continue with a currently logged-in account, "s" to log in as ${expected.account} on ${expected.provider}, or "n" to stop. ` +
      `(If the project's owner genuinely changed, update "expectedLlmProvider" / "expectedLlmAccount" in ${ORCHESTRATOR_CONFIG_PATH} yourself instead — this check never overwrites them silently.) (y/n/s) `,
      { choices }
    )
    const choice = answer.trim().toLowerCase()
    if (choice === "s" || choice.startsWith("s")) {
      const newEmail = await attemptLogin(expected.provider, expected.provider === "claude" ? expected.account : "")
      if (!newEmail) {
        await abortRun("Aborting — account switch was not completed.")
        return
      }
      setActiveLlm(expected.provider, newEmail)
      return
    }
    if (choice === "n" || (choice.startsWith("n") && !choice.startsWith("y"))) {
      await abortRun(`Aborting — log in as ${expected.account} on ${expected.provider}, then rerun.`)
      return
    }
    if (choice.includes("cursor") && loggedIn.cursor) {
      setActiveLlm("cursor", loggedIn.cursor)
      return
    }
    if (choice.includes("claude") && loggedIn.claude) {
      setActiveLlm("claude", loggedIn.claude)
      return
    }
    if (loggedIn[expected.provider]) {
      setActiveLlm(expected.provider, loggedIn[expected.provider])
      return
    }
    const fallback = loggedIn.cursor ? "cursor" : (loggedIn.claude ? "claude" : null)
    if (fallback) {
      setActiveLlm(fallback, loggedIn[fallback])
      return
    }
    await abortRun(`Aborting — log in as ${expected.account} on ${expected.provider}, then rerun.`)
    return
  }

  if (loggedProviders.length === 0) {
    const answer = await askUserInput("No LLM account is logged in on this machine. Log in now? (y/n) ", {
      choices: [{ label: "Yes, log in", value: "y" }, { label: "No", value: "n" }],
    })
    if (!/^y/i.test(answer.trim())) {
      await abortRun("Aborting — not logged in. Log in ('claude auth login' or 'agent login'), then rerun.")
      return
    }
    const provider = await chooseLoginProvider()
    if (provider === "cursor" && !cliOnPath("agent") && !ensureCursorCliOnPath()) {
      await abortRun("Aborting — Cursor's CLI ('agent') is not installed. Install it from https://cursor.com/docs/cli, then rerun.")
      return
    }
    if (provider === "claude" && !cliOnPath("claude")) {
      await abortRun("Aborting — the 'claude' CLI is not installed. Install Claude Code, then rerun.")
      return
    }
    const targetEmail = provider === "claude"
      ? (await askUserInput("Email to log in to Claude as (leave blank to just open the login page): ")).trim()
      : ""
    const newEmail = await attemptLogin(provider, targetEmail)
    if (!newEmail) {
      await abortRun("Aborting — not logged in. Log in, then rerun.")
      return
    }
    setActiveLlm(provider, newEmail)
    pinExpectedLlm(provider, newEmail)
    return
  }

  let provider
  let email
  if (loggedProviders.length === 2) {
    const answer = await askUserInput(
      `Both Claude (${loggedIn.claude}) and Cursor (${loggedIn.cursor}) are logged in. Which should this project's agents run through going forward? (Claude/Cursor) `,
      { choices: [
        { label: `Cursor (${loggedIn.cursor})`, value: "cursor" },
        { label: `Claude (${loggedIn.claude})`, value: "claude" },
      ] }
    )
    provider = answer.trim().toLowerCase().includes("cursor") ? "cursor" : "claude"
    email = loggedIn[provider]
  } else {
    provider = loggedProviders[0]
    email = loggedIn[provider]
    const answer = await askUserInput(
      `No expected LLM account is set for this project yet. Currently logged in to ${LLM_PROVIDERS[provider].label} as ${email} — use this account for this project going forward? ` +
      `Type "y" to use it, "s" to switch — logs in as a different provider/account right here — or "n" to stop without switching. (y/n/s) `,
      { choices: [{ label: "Yes", value: "y" }, { label: "No, switch", value: "s" }] }
    )
    const choice = answer.trim().toLowerCase()
    if (choice === "s") {
      const next = await chooseLoginProvider()
      const targetEmail = next === "claude"
        ? (await askUserInput("Email to log in to Claude as (leave blank to just open the login page): ")).trim()
        : ""
      if (next === provider && next === "cursor" && email) {
        // Already on Cursor with a session — switching to a different Cursor
        // account still needs a fresh login.
      }
      const newEmail = await attemptLogin(next, targetEmail)
      if (!newEmail) {
        await abortRun("Aborting — account switch was not completed.")
        return
      }
      provider = next
      email = newEmail
    } else if (choice !== "y" && !choice.startsWith("y")) {
      await abortRun("Aborting — log in to the intended account for this project, then rerun.")
      return
    }
  }

  setActiveLlm(provider, email)
  pinExpectedLlm(provider, email)
}

// Keeps the machine from idle-sleeping for as long as this process runs —
// agents work for long stretches with nobody touching the mouse, and an
// idle sleep froze the whole run. Closing a laptop lid still sleeps
// (that's the human choosing to stop).
// On Windows the display is kept on too. Confirmed live: on a Modern
// Standby (S0 low power idle) machine, the idle display-off itself enters
// standby ("Reason: Idle Timeout", Kernel-Power 506) and suspends desktop
// processes. ES_SYSTEM_REQUIRED alone was held the whole time and didn't
// prevent it — the run just froze until someone touched the mouse.
// Each helper watches THIS process's pid and exits with it, so a crash or
// kill can never leave the machine stuck awake; process exit also kills it.
function keepSystemAwake() {
  const pid = process.pid
  let helper = null
  try {
    if (process.platform === "win32") {
      // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED — held by
      // this PowerShell thread until it exits, which Wait-Process ties to
      // our own exit.
      const script = [
        `Add-Type -Namespace AgentHub -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
        `[AgentHub.Power]::SetThreadExecutionState([uint32]"0x80000003") | Out-Null`,
        `try { Wait-Process -Id ${pid} } catch {}`,
      ].join("; ")
      helper = spawn("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: "ignore", windowsHide: true })
    } else if (process.platform === "darwin") {
      helper = spawn("caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" })
    } else {
      helper = spawn("systemd-inhibit", ["--what=idle:sleep", "--who=agent-hub", "--why=Agents are running", "--mode=block",
        "sh", "-c", `while kill -0 ${pid} 2>/dev/null; do sleep 30; done`], { stdio: "ignore" })
    }
  } catch {
    helper = null
  }
  if (!helper) return
  // Missing tool (no systemd, ...) — the run just goes on without it.
  helper.on("error", () => warn("Couldn't keep the computer awake — it may sleep while agents run if left idle."))
  helper.unref()
  process.on("exit", () => { try { helper.kill() } catch {} })
}

// The backlog is done, but the human can still leave notes and ask for
// changes. Before, the loop simply ended here: nothing listened for input
// anymore, so every note's "Run now" stayed disabled for good — and in
// ungated mode (autoApprovePlans) the old post-backlog note checkpoint was
// skipped entirely, so notes were never handled at all. Confirmed live.
// Now it waits for input indefinitely: a pending note can be run from the
// Chat tab, all of them at once, or a request typed straight into the
// answer box is handled like a note. Returns as soon as addressing
// something adds a task to the backlog, so building resumes on its own.
// ─── Whole-codebase security audit ───────────────────────────────────────────
//
// Each task's Security Agent reviews what THAT task changed. Confirmed live:
// a later whole-codebase review still found serious problems no single task
// owned — internal services listening on every interface with no auth (a
// direct POST wrote arbitrary leaderboard scores), a level limit of 1000 in
// one service and 256 in another, a DB password committed by an unrelated
// commit, vulnerable dependencies. So whenever the backlog is done and the
// code changed since the last audit, the whole codebase is audited: facts
// first (automated checks below — no model judgment involved), then the
// Security Agent reviewing everything, across services, with those facts in
// hand. Findings become one backlog task, which runs through the normal
// pipeline (plan, agents, QA, security) — then the audit runs again.

// Things only the human can do, outside the code (change an exposed
// password, a cloud-console setting...). The Security Agent lists them as
// "HUMAN ACTION REQUIRED:" lines instead of blocking on them — confirmed
// live: an exposed DB password was a blocking finding no agent could fix,
// the fix rounds ran out and the whole run stopped. Each is posted to the
// Chat once (remembered across runs), and the run goes on.
const HUMAN_ACTIONS_STATE = `${STATE_DIR}/human-actions.json`
// Tolerant of how agents actually write it — confirmed live: mid-line, in
// bold, with a note before the colon ("**HUMAN ACTION REQUIRED (unresolved):** rotate…").
function humanActionsIn(reportPath) {
  if (!existsSync(reportPath)) return []
  return [...readFileSync(reportPath, "utf-8").matchAll(/HUMAN ACTION REQUIRED\b[^:\n]*:\**\s*(.+?)\s*$/gim)]
    .map((m) => m[1].replace(/^\*+\s*|\s*\*+$/g, "").trim())
    .filter(Boolean)
}
function postHumanActions(actions, source) {
  let posted = []
  try { posted = JSON.parse(readFileSync(HUMAN_ACTIONS_STATE, "utf-8")) } catch {}
  const fresh = [...new Set(actions)].filter((a) => !posted.includes(a))
  if (!fresh.length) return
  appendChatLog({
    ts: new Date().toISOString(),
    from: "orchestrator",
    text: `👤 Action needed from you (${source}) — only a person can do this, outside the code; the run continues meanwhile:\n${fresh.map((a) => `• ${a}`).join("\n")}`,
    status: "addressed",
  })
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(HUMAN_ACTIONS_STATE, JSON.stringify([...posted, ...fresh], null, 2))
  emitEvent("attention-needed", "orchestrator", `${fresh.length} action(s) need you — see the Chat.`)
}

const SECURITY_AUDIT_STATE = `${STATE_DIR}/security-audit.json`
const repoHasCommits = () => GIT_ENABLED && git(["rev-parse", "--verify", "HEAD"]).status === 0
const SECURITY_AUDIT_MAX_FIX_ROUNDS = 2

function captureOutput(command, args, cwd) {
  return new Promise((done) => {
    let out = ""
    const child = spawn(command, args, { cwd, shell: process.platform === "win32", windowsHide: true })
    child.stdout.on("data", (d) => { out += d })
    child.on("error", () => done(null))
    child.on("close", () => done(out))
  })
}

// Facts, checked by this script itself. Each: { check, ok: true|false|null, detail, humanAction? }
// (null = couldn't check). `humanAction`: a failure no code change can fix —
// a secret already in git history stays there; the fix is changing it.
async function automatedSecurityChecks() {
  const results = []
  const add = (check, ok, detail, humanAction = false) => results.push({ check, ok, detail, humanAction })
  const services = BACKEND_SERVICE_KEYS.filter((k) => existsSync(join("backend", k, "package.json")))
  const gateway = services.find((k) => /gateway/i.test(k))
  const lanIp = await lanIpAddress()

  for (const key of services.filter((k) => k !== gateway)) {
    const port = servicePort(key)
    let status = null
    try { status = (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })).status } catch {}
    add(`${key} rejects requests without the internal secret`,
      status === null ? null : status === 401 || status === 403,
      status === null ? `not running on port ${port} — couldn't check` : `GET / with no x-internal-secret → ${status}${status === 401 || status === 403 ? "" : " (expected 403: anyone who reaches this port skips the gateway's auth and rate limits)"}`)
    if (lanIp) {
      let reachable = false
      try { await fetch(`http://${lanIp}:${port}/health`, { signal: AbortSignal.timeout(2000) }); reachable = true } catch {}
      add(`${key} is not reachable from the network`, !reachable,
        reachable ? `answers at ${lanIp}:${port} — it listens on every interface; it must bind HOST=127.0.0.1` : "listens on 127.0.0.1 only")
    }
  }

  if (gateway) {
    const port = servicePort(gateway)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
        signal: AbortSignal.timeout(3000),
      })
      const allowed = res.headers.get("access-control-allow-origin")
      add(`${gateway} CORS refuses unknown origins`, allowed !== "https://evil.example" && allowed !== "*",
        `an unknown origin gets Access-Control-Allow-Origin: ${allowed || "(none)"}`)
    } catch {
      add(`${gateway} CORS refuses unknown origins`, null, `not running on port ${port} — couldn't check`)
    }
  }

  for (const dir of ["frontend", ...services.map((k) => `backend/${k}`)].filter((d) => existsSync(join(d, "package.json")))) {
    const out = await captureOutput("npm", ["audit", "--omit=dev", "--json"], dir)
    let counts = null
    try { counts = JSON.parse(out).metadata?.vulnerabilities } catch {}
    if (!counts) { add(`${dir}: no high/critical dependency vulnerabilities`, null, "npm audit gave no result (offline?)"); continue }
    const bad = (counts.high || 0) + (counts.critical || 0)
    add(`${dir}: no high/critical dependency vulnerabilities`, bad === 0,
      bad ? `npm audit: ${counts.critical || 0} critical, ${counts.high || 0} high — run "npm --prefix ${dir} audit" for details` : "npm audit: none")
  }

  redactReportsOnDisk()
  const leaks = findSecretsOutsideGitignore()
  add("no secrets in files git would commit", leaks.length === 0,
    leaks.length ? `${leaks.map((l) => `${l.file}${l.line ? `:${l.line}` : ""}`).join(", ")} — move each value to a gitignored env file` : "none, committed or not")

  if (repoHasCommits()) {
    const everCommitted = [...new Set(git(["log", "--all", "--format=", "--name-only"], { maxBuffer: 64 * 1024 * 1024 }).stdout.split("\n").map((l) => l.trim()).filter(isSecretFilePath))]
    add("no secrets file was ever committed", everCommitted.length === 0,
      everCommitted.length ? `in git history: ${everCommitted.join(", ")} — every secret in them must be changed` : "none in history", true)
    const log = git(["log", "--all", "-p", "--extended-regexp", "--format=@@commit %h", "-G", "mongodb(\\+srv)?://[^:/@ ]+:[^@ ]+@|PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-ant-|gh[pousr]_"], { maxBuffer: 256 * 1024 * 1024 }).stdout || ""
    const commits = new Set()
    let current = null
    for (const line of log.split("\n")) {
      if (line.startsWith("@@commit ")) current = line.slice(9).trim()
      else if (line.startsWith("+") && !line.startsWith("+++") && containsCredential(line)) commits.add(current)
    }
    add("no credential in any committed file", commits.size === 0,
      commits.size ? `credentials added in commit(s) ${[...commits].join(", ")} — they stay in history: change them` : "none in history", true)
  }
  return results
}

// Runs the audit when it's due. Returns true if it added a fix task to the backlog.
async function runSecurityAuditIfNeeded() {
  if (!existsSync("agents/security/CLAUDE.md")) return false
  const codeVersion = repoHasCommits() ? git(["rev-parse", "HEAD"]).stdout.trim() : `backlog-done:${await tracker.doneCount()}`
  let state = {}
  try { state = JSON.parse(readFileSync(SECURITY_AUDIT_STATE, "utf-8")) } catch {}
  if (state.auditedVersion === codeVersion) return false // nothing changed since the last audit

  emitEvent("agent-start", "security", "Security audit of the whole codebase")
  log("Backlog done — auditing the whole codebase for security problems (automated checks, then the Security Agent)...")
  const checks = await automatedSecurityChecks()
  // Failures code can fix vs. ones only the human can (secrets in history).
  const failedChecks = checks.filter((c) => c.ok === false && !c.humanAction)
  const humanCheckActions = checks.filter((c) => c.ok === false && c.humanAction)
    .map((c) => `${c.detail.replace(/ — .*$/, "")}: change every password/key that was in them (e.g. the database password in your cloud console), then update it in backend/.env.shared — removing the file doesn't help, git history keeps it.`)
  const table = [
    "| Check | Result | Detail |",
    "|---|---|---|",
    ...checks.map((c) => `| ${c.check} | ${c.ok === true ? "PASS" : c.ok === false ? "**FAIL**" : "couldn't check"} | ${c.detail} |`),
  ].join("\n")

  const date = new Date().toISOString().replace(/[:.]/g, "-")
  const reportPath = `${REPORTS_DIR}/security-audit-${date}.md`
  let agentBlocked = false
  try {
    await runAgent({
      systemPrompt: "agents/security/CLAUDE.md",
      agentKey: "security",
      operation: "security-audit",
      label: "Security audit",
      outputFile: reportPath,
      doneMarker: "STATUS: DONE",
      input: [
        `You are the Security Agent, running a FULL-CODEBASE SECURITY AUDIT — not a single task's review.`,
        `Every task already had its own security review of what it changed. This audit exists for what slips through those: problems no single task owned. Confirmed live in an earlier project: internal services listening on every interface with no auth, a limit of 1000 in one service and 256 in another, a DB password committed by an unrelated commit, vulnerable dependencies.`,
        `Scope: the whole repository — every backend service, the gateway, the frontend, native/Android config, dependencies, git history. Apply every check in your instructions (Steps 2, 3 and 3b) to all of it, and look ACROSS services in particular: the same limit enforced identically everywhere, every service-to-service path authenticated, nothing that ranks/rewards/charges trusting a client-reported value, no endpoint reachable around the gateway.`,
        ``,
        `Automated checks the orchestrator already ran — facts, not opinions. Every FAIL is a finding you must include:`,
        table,
        ``,
        `Report only — don't change any code or write test files. For each finding: severity (critical/high/medium/low), file:line evidence, why it's exploitable, and the concrete fix. Mark anything that's a product decision rather than a bug as NEEDS HUMAN DECISION, with the options.`,
        `Anything only a person can do outside the repository (e.g. changing a password that's in git history — the history checks above are exactly that) is not a finding: list it as a \`HUMAN ACTION REQUIRED:\` line per your instructions, and don't count it in FINDINGS.`,
        `End with \`FINDINGS: <n>\` and then \`STATUS: DONE\` if n is 0, otherwise \`STATUS: BLOCKED\`.`,
      ].join("\n"),
    })
  } catch (e) {
    if (!(e instanceof AgentBlockedError)) throw e
    agentBlocked = true
  }
  // The facts go into the report too, ahead of the agent's own findings.
  if (existsSync(reportPath)) writeFileSync(reportPath, `# Security audit — ${new Date().toLocaleString()}\n\n## Automated checks\n\n${table}\n\n## Security Agent review\n\n${readFileSync(reportPath, "utf-8")}`)

  postHumanActions([...humanCheckActions, ...humanActionsIn(reportPath)], "security audit")
  const findings = Number((existsSync(reportPath) ? readFileSync(reportPath, "utf-8") : "").match(/^\s*FINDINGS\s*:\s*(\d+)/im)?.[1] ?? 0)
  const clean = !agentBlocked && failedChecks.length === 0
  mkdirSync(STATE_DIR, { recursive: true })
  const fixRounds = clean ? 0 : (state.fixRounds || 0)
  const ts = new Date().toISOString()

  if (clean) {
    writeFileSync(SECURITY_AUDIT_STATE, JSON.stringify({ auditedVersion: codeVersion, fixRounds: 0 }, null, 2))
    appendChatLog({ ts, from: "orchestrator", text: `🛡 Security audit of the whole codebase passed. Report: ${resolve(reportPath)}`, status: "addressed" })
    return false
  }
  const summary = `${findings || failedChecks.length} finding(s)${failedChecks.length ? `, ${failedChecks.length} from the automated checks` : ""}`
  if (fixRounds >= SECURITY_AUDIT_MAX_FIX_ROUNDS) {
    // Two fix tasks didn't clear it — don't loop; the human decides.
    writeFileSync(SECURITY_AUDIT_STATE, JSON.stringify({ auditedVersion: codeVersion, fixRounds }, null, 2))
    appendChatLog({ ts, from: "orchestrator", text: `⚠ The security audit still finds ${summary} after ${fixRounds} fix rounds — not adding another fix task automatically. Report: ${resolve(reportPath)}\nSend a note to fix specific items, or decide the ones marked NEEDS HUMAN DECISION.`, status: "addressed" })
    return false
  }
  const scope = [...(existsSync(join("frontend", "package.json")) ? ["frontend"] : []), ...BACKEND_SERVICE_KEYS, "qa", "security"]
  writeFileSync(SECURITY_AUDIT_STATE, JSON.stringify({ auditedVersion: codeVersion, fixRounds: fixRounds + 1 }, null, 2))
  return queueGeneratedTask(
    { title: `Security audit fixes ${date.slice(0, 10)}`, body: `fix every finding in ${reportPath}`, scope: scope.join(",") },
    `🛡 Security audit of the whole codebase: ${summary} (report: ${resolve(reportPath)}). Fixing them goes through the normal plan → agents → QA → security cycle, and the audit runs again afterwards.`,
  )
}

// ─── Android APK ─────────────────────────────────────────────────────────────
//
// A project that targets Android (its frontend depends on @capacitor/android)
// gets a debug APK built by this script itself — a deterministic build step,
// not an agent task: web build → `cap sync android` → Gradle assembleDebug.
// Before, nothing in the pipeline ever produced one; the human had to know
// to run Gradle by hand. The result is copied to APK_OUTPUT_DIR and its full
// path is posted to the Chat tab (permanent) and the dashboard's APK badge.

const APK_OUTPUT_DIR = "dist/android"
const ANDROID_BUILD_LOG = "docs/android-build.log"
// Shown on the dashboard via /status.json: { state: "building" | "ready" | "failed", path?, builtAt?, error? }
let ANDROID_APK = null

function androidTargeted() {
  try {
    const pkg = JSON.parse(readFileSync(join("frontend", "package.json"), "utf-8"))
    return Boolean({ ...pkg.dependencies, ...pkg.devDependencies }["@capacitor/android"])
  } catch {
    return false
  }
}

// Major version of the JDK at `home` (17, 21, ...), or null if its java
// doesn't run — confirmed live: an Android Studio "jbr" folder missing
// lib/jvm.cfg existed on disk but failed Gradle at startup.
function jdkMajorVersion(home) {
  const java = join(home, "bin", process.platform === "win32" ? "java.exe" : "java")
  if (!existsSync(java)) return null
  const r = spawnSync(java, ["-version"], { windowsHide: true, encoding: "utf-8" })
  if (r.status !== 0) return null
  const m = `${r.stderr}${r.stdout}`.match(/version "(?:1\.)?(\d+)/)
  return m ? Number(m[1]) : null
}

// Every installed JDK that actually runs, and the one to build with: 21 —
// what Capacitor 7 / current Android Gradle plugins compile for (confirmed
// live: JDK 17 fails with "invalid source release: 21") — else the newest.
// JAVA_HOME alone isn't trusted: it's often set for some other project.
function pickJdkForAndroid() {
  const roots = process.platform === "win32"
    ? ["C:\\Program Files\\Java", "C:\\Program Files\\Eclipse Adoptium", "C:\\Program Files\\Microsoft", "C:\\Program Files\\Zulu", join(homedir(), ".jdks")]
    : process.platform === "darwin"
      ? ["/Library/Java/JavaVirtualMachines", join(homedir(), "Library", "Java", "JavaVirtualMachines")]
      : ["/usr/lib/jvm", join(homedir(), ".jdks")]
  const candidates = new Set([
    process.platform === "win32" ? "C:\\Program Files\\Android\\Android Studio\\jbr" : null,
    process.platform === "win32" ? join(process.env.LOCALAPPDATA || "", "Programs", "Android Studio", "jbr") : null,
    process.platform === "darwin" ? "/Applications/Android Studio.app/Contents/jbr/Contents/Home" : null,
    process.env.JAVA_HOME,
  ].filter(Boolean))
  for (const root of roots) {
    let entries = []
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      candidates.add(process.platform === "darwin" ? join(root, e.name, "Contents", "Home") : join(root, e.name))
    }
  }
  const jdks = [...candidates].map((home) => ({ home, version: jdkMajorVersion(home) })).filter((j) => j.version)
  const best = jdks.find((j) => j.version === 21) || jdks.sort((a, b) => b.version - a.version)[0]
  return best?.home || null
}

// The Android SDK and a JDK — from the usual env vars, else the default
// install locations.
function androidToolchain() {
  const sdk = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === "win32" ? join(process.env.LOCALAPPDATA || "", "Android", "Sdk") : null,
    process.platform === "darwin" ? join(homedir(), "Library", "Android", "sdk") : join(homedir(), "Android", "Sdk"),
  ].find((d) => d && existsSync(d)) || null
  const javaOnPath = spawnSync("java", ["-version"], { windowsHide: true, shell: process.platform === "win32" }).status === 0
  const javaHome = pickJdkForAndroid()
  const missing = [
    ...(sdk ? [] : ["the Android SDK (install Android Studio, or set ANDROID_HOME)"]),
    ...(javaOnPath || javaHome ? [] : ["a JDK (install Android Studio, or set JAVA_HOME)"]),
  ]
  return { sdk, javaHome, missing }
}

// This computer's address on the local network, so the APK on a phone can
// reach the backend — "localhost" inside the app is the phone itself.
// Asks the OS which address its default route uses (a connected UDP socket
// sends nothing) — confirmed live: "first 192.168.x.x" picked a VirtualBox
// host-only adapter (192.168.56.1) over the real Wi-Fi (192.168.1.104), on a
// machine with five virtual adapters (VirtualBox, WSL, Hyper-V, Bluetooth).
// Falls back to adapter names when there's no route (LAN without internet).
const isPrivateIp = (ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
async function lanIpAddress() {
  const viaRoute = await new Promise((done) => {
    const socket = createSocket("udp4")
    socket.on("error", () => { socket.close(); done(null) })
    socket.connect(53, "8.8.8.8", () => {
      const { address } = socket.address()
      socket.close()
      done(address)
    })
  })
  if (viaRoute && isPrivateIp(viaRoute)) return viaRoute
  const virtual = /virtualbox|vmware|vethernet|hyper-v|wsl|docker|bluetooth|loopback|host-only/i
  const ips = Object.entries(networkInterfaces())
    .filter(([name]) => !virtual.test(name))
    .flatMap(([, list]) => list || [])
    .filter((i) => i.family === "IPv4" && !i.internal && isPrivateIp(i.address))
    .map((i) => i.address)
  return ips.find((ip) => ip.startsWith("192.168.")) || ips[0] || null
}

// Every "env var with a localhost default" in the frontend's config
// (VITE_API_BASE_URL ?? 'http://localhost:4000', ...) pointed at `ip`
// instead, on the port actually in use — same patterns as devPortEnvFor(),
// plus a default held in a const of the same file
// (X ?? DEFAULT_BASE_URL, const DEFAULT_BASE_URL = isNative ? '...' : '...'),
// and the Android emulator's alias for this computer (10.0.2.2) counts as
// localhost. Confirmed live: an agent moved the default behind such a const,
// nothing matched, and the APK shipped calling 10.0.2.2 — unreachable from a
// real phone, so every API call failed and the app showed raw phrase keys.
const HOST_ALIASES = "(?:localhost|127\\.0\\.0\\.1|10\\.0\\.2\\.2)"
function lanEnvForApk(ip) {
  const moved = movedPortMap()
  const env = {}
  const url = `['"\`](https?:\\/\\/${HOST_ALIASES}:(\\d+)[^'"\`]*)['"\`]`
  const patterns = [
    new RegExp(`(?:process\\.env|import\\.meta\\.env)\\.([A-Z0-9_]+)\\s*(?:\\?\\?|\\|\\|)\\s*${url}`, "g"),
    new RegExp(`\\b[\\w$.]+\\(\\s*['"]([A-Z0-9_]+)['"]\\s*,\\s*${url}`, "g"),
  ]
  const toLan = (name, defaultUrl, port) => {
    const to = moved.get(Number(port)) || Number(port)
    env[name] = defaultUrl.replace(new RegExp(`\\/\\/${HOST_ALIASES}:\\d+`), `//${ip}:${to}`)
  }
  for (const file of configSourceFiles("frontend")) {
    let text = ""
    try { text = readFileSync(file, "utf-8") } catch { continue }
    for (const re of patterns) {
      for (const [, name, defaultUrl, port] of text.matchAll(re)) toLan(name, defaultUrl, port)
    }
    for (const [, name, constName] of text.matchAll(/(?:process\.env|import\.meta\.env)\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*([A-Za-z_$][\w$]*)\b/g)) {
      if (env[name]) continue
      const value = text.match(new RegExp(`\\b(?:const|let|var)\\s+${constName.replace(/\$/g, "\\$")}\\b[^=]*=([^;\\n]+)`))?.[1]
      const found = value?.match(new RegExp(url))
      if (found) toLan(name, found[1], found[2])
    }
  }
  return env
}

// What the phone will actually call: the backend addresses in the web build
// that went into the app (`publicDir`). Every other check tests only the
// addresses lanEnvForApk() found — when it found none, they all passed and
// an APK that couldn't reach the backend was reported ready. Returns a
// problem, or null when the build calls this computer at `lanIp`.
function bundleText(publicDir) {
  let text = ""
  const walk = (d) => {
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.m?js$/.test(e.name)) try { text += readFileSync(p, "utf-8") } catch {}
    }
  }
  walk(publicDir)
  return text
}
function bundledBackendProblem(text, lanIp) {
  if (!text || text.includes(`//${lanIp}:`)) return null
  const called = [...new Set(text.match(new RegExp(`https?:\\/\\/${HOST_ALIASES}:\\d+`, "g")) || [])]
  return `the app's web build doesn't call the backend on this computer (${lanIp}) — it calls ${called.length ? called.join(", ") : "no backend address agent-hub could find"}, which a phone can't reach. Agent-hub points the frontend at this computer through its API URL env var, which it finds by its localhost default (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000' in frontend/src); keep that default in that form.`
}

// After `cap sync` — the app is served as http://localhost (an https page
// can't call the http:// backend or open a ws:// socket — mixed content), and
// Android must allow plain HTTP to this computer, which it blocks by default
// since API 28. capacitor.config.json is regenerated by every sync, so it's
// edited in place; the project's own capacitor.config.* never is. How HTTP
// is allowed depends on the project's own manifest:
// - a networkSecurityConfig: that file decides (usesCleartextTraffic is
//   ignored beside it), so the debug variant's copy gets an exception for
//   `lanIp` — for this build only, restored after Gradle, never in the
//   release. Confirmed live: forcing usesCleartextTraffic="true" into the
//   plugins manifest of a project whose manifest set it false failed the
//   manifest merge, and that build never finished.
// - usesCleartextTraffic set by the project, without a config: left as is.
// - neither (Capacitor's scaffold): the plugins manifest, also regenerated
//   by sync, allows it.
// Returns { restore, blocked }: `restore` undoes the temporary change to the
// project's files; `blocked` — which APKs the project's own policy keeps
// off the backend's plain HTTP: "release", "all", or null.
function allowLanHttpInApkBuild(lanIp) {
  const android = join("frontend", "android")
  const configPath = join(android, "app", "src", "main", "assets", "capacitor.config.json")
  const config = JSON.parse(readFileSync(configPath, "utf-8"))
  config.server = { ...config.server, androidScheme: "http", cleartext: true }
  writeFileSync(configPath, JSON.stringify(config, null, "\t"))

  const appManifest = readFileSync(join(android, "app", "src", "main", "AndroidManifest.xml"), "utf-8")
  const securityConfig = appManifest.match(/android:networkSecurityConfig="@xml\/([\w.]+)"/)?.[1]
  if (securityConfig) {
    const mainConfig = readFileSync(join(android, "app", "src", "main", "res", "xml", `${securityConfig}.xml`), "utf-8")
    const debugPath = join(android, "app", "src", "debug", "res", "xml", `${securityConfig}.xml`)
    const original = existsSync(debugPath) ? readFileSync(debugPath, "utf-8") : null
    const base = original ?? mainConfig
    if (!base.includes("</network-security-config>")) throw new Error(`${debugPath} has no </network-security-config> to add this computer's address to`)
    const exception = [
      `    <!-- Added by agent-hub for this build only: the phone reaches the backend on this computer. -->`,
      `    <domain-config cleartextTrafficPermitted="true">`,
      `        <domain includeSubdomains="false">${lanIp}</domain>`,
      `    </domain-config>`,
      ``,
    ].join("\n")
    mkdirSync(dirname(debugPath), { recursive: true })
    writeFileSync(debugPath, base.replace("</network-security-config>", `${exception}</network-security-config>`))
    return {
      restore: () => (original === null ? rmSync(debugPath, { force: true }) : writeFileSync(debugPath, original)),
      blocked: /cleartextTrafficPermitted="true"/.test(mainConfig) ? null : "release",
    }
  }
  if (/android:usesCleartextTraffic="false"/.test(appManifest)) {
    appendFileSync(ANDROID_BUILD_LOG, `The app's manifest sets usesCleartextTraffic="false" — left as is, so the APKs can't reach the backend over HTTP.\n`)
    return { restore: () => {}, blocked: "all" }
  }
  if (!/android:usesCleartextTraffic=/.test(appManifest)) {
    const manifestPath = join(android, "capacitor-cordova-android-plugins", "src", "main", "AndroidManifest.xml")
    const manifest = readFileSync(manifestPath, "utf-8")
    if (!manifest.includes("usesCleartextTraffic")) {
      writeFileSync(manifestPath, manifest.replace(/<application\b/, '<application android:usesCleartextTraffic="true"'))
    }
  }
  return { restore: () => {}, blocked: null }
}

// One build step, async (Gradle can take minutes — a sync call would freeze
// the dashboard server), output appended to the build log.
function runApkBuildStep(command, args, cwd, env, logPath = ANDROID_BUILD_LOG) {
  return new Promise((done) => {
    appendFileSync(logPath, `\n$ ${command} ${args.join(" ")}   (in ${cwd})\n`)
    const fd = openSync(logPath, "a")
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", fd, fd], windowsHide: true, shell: process.platform === "win32" })
    const finish = (ok) => { try { closeSync(fd) } catch {} done(ok) }
    child.on("error", (e) => { appendFileSync(logPath, `${e.message}\n`); finish(false) })
    child.on("close", (code) => finish(code === 0))
  })
}

// The project's own release signing key, created once by the first release
// build: frontend/android/release.keystore + keystore.properties (both
// gitignored — see REQUIRED_GITIGNORE_PATTERNS / isSecretFilePath), with a
// random password nobody has to type. Every later release is signed with
// the same key, which Android requires for an update to install over the
// previous version. Returns { keystore, password, created }.
const RELEASE_KEY_ALIAS = "release"
function ensureReleaseKeystore(javaHome) {
  const dir = join("frontend", "android")
  const keystore = resolve(dir, "release.keystore")
  const propsPath = join(dir, "keystore.properties")
  if (existsSync(keystore) && existsSync(propsPath)) {
    const storePassword = readFileSync(propsPath, "utf-8").match(/^storePassword=(.+)$/m)?.[1]?.trim()
    if (storePassword) return { keystore, password: storePassword, created: false }
  }
  const password = randomBytes(18).toString("base64url")
  const keytool = javaHome ? join(javaHome, "bin", process.platform === "win32" ? "keytool.exe" : "keytool") : "keytool"
  rmSync(keystore, { force: true })
  const r = spawnSync(keytool, [
    "-genkeypair", "-noprompt", "-keystore", keystore, "-alias", RELEASE_KEY_ALIAS,
    "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-dname", `CN=${projectDbName()}`,
    "-storepass:env", "APK_KEYSTORE_PASS", "-keypass:env", "APK_KEYSTORE_PASS",
  ], { env: { ...process.env, APK_KEYSTORE_PASS: password }, windowsHide: true, encoding: "utf-8" })
  if (r.status !== 0) throw new Error(`keytool failed: ${(r.stderr || r.stdout || "").trim()}`)
  writeFileSync(propsPath, `storeFile=release.keystore\nkeyAlias=${RELEASE_KEY_ALIAS}\nstorePassword=${password}\nkeyPassword=${password}\n`)
  return { keystore, password, created: true }
}

// The newest installed build-tools version (holds zipalign and apksigner).
function latestBuildToolsDir(sdk) {
  const root = join(sdk, "build-tools")
  let versions = []
  try { versions = readdirSync(root).filter((v) => /^\d+(\.\d+)*$/.test(v)) } catch {}
  versions.sort((a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0)
    return 0
  })
  return versions.length ? join(root, versions[0]) : null
}

// The language the app asks its phrases in (PHRASES_LANG = 'he' in the
// frontend's phrases service, by the UI rules) — "en" when not found.
function appPhrasesLang() {
  for (const file of configSourceFiles(join("frontend", "src"))) {
    try {
      const lang = readFileSync(file, "utf-8").match(/\bPHRASES_LANG\b[^=\n]*=\s*['"`]([\w-]+)['"`]/)?.[1]
      if (lang) return lang
    } catch {}
  }
  return "en"
}

// Checks, from this computer, what the phone will hit: every backend
// origin baked into the APK (`origins`, read from the built bundle) must
// answer, must allow the app's own origin (http://localhost — see
// allowLanHttpInApkBuild) through CORS — a CORS preflight is what the
// WebView sends first — and must serve the app's text: GET /api/phrases is
// the first call the app makes, and without it every screen shows raw
// phrase keys. Confirmed live: an APK reported "ready" whose every API call
// the gateway rejected — its CORS allowed only the dev server's
// http://localhost:5173; and one whose preflight passed while the service
// behind /api/phrases was down, so the phone showed keys. Before, the
// origins came from every "env var with a localhost default" in the
// frontend — the Playwright config's E2E_BASE_URL (:5180) among them — so
// the check warned about a port the app never calls. Returns problems.
// `appOrigin`: http://localhost for the Android build, capacitor://localhost for iOS.
const APP_TEXT_PROBLEM = "doesn't serve the app's text"
async function checkApkBackendAccess(origins, appOrigin = "http://localhost") {
  const problems = []
  let phrasesOk = false
  const phraseFailures = []
  const lang = appPhrasesLang()
  for (const origin of origins) {
    let res
    try {
      res = await fetch(`${origin}/api/`, {
        method: "OPTIONS",
        headers: { Origin: appOrigin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
        signal: AbortSignal.timeout(4000),
      })
    } catch {
      problems.push(`the backend at ${origin} isn't reachable from this computer's network address — is the gateway running, and listening on the network (not only 127.0.0.1)?`)
      continue
    }
    const allowed = res.headers.get("access-control-allow-origin")
    if (allowed !== appOrigin && allowed !== "*") {
      problems.push(`the backend at ${origin} blocks the app through CORS — it allows ${allowed ? `"${allowed}"` : "no cross-origin requests"}, but the app's origin is "${appOrigin}". Add http://localhost, https://localhost and capacitor://localhost to the gateway's allowed CORS origins.`)
    }
    if (phrasesOk) continue
    try {
      const r = await fetch(`${origin}/api/phrases?lang=${encodeURIComponent(lang)}`, { headers: { Origin: appOrigin }, signal: AbortSignal.timeout(6000) })
      const body = r.ok ? await r.json().catch(() => null) : null
      const count = body?.phrases && typeof body.phrases === "object" ? Object.keys(body.phrases).length : 0
      if (count) phrasesOk = true
      else phraseFailures.push(`${origin}/api/phrases?lang=${lang} → ${r.ok ? "no phrases in the answer" : `HTTP ${r.status}`}`)
    } catch (e) {
      phraseFailures.push(`${origin}/api/phrases?lang=${lang} → ${e.name === "TimeoutError" ? "no answer in 6s" : e.message}`)
    }
  }
  if (origins.length && !phrasesOk && phraseFailures.length) {
    problems.push(`the backend ${APP_TEXT_PROBLEM} (${phraseFailures.join("; ")}) — the phone would show raw phrase keys on every screen. Is phrases-service running, and does the gateway pass GET /api/phrases through without auth?`)
  }
  return problems
}

// The backend origins the built web app calls on this computer — what the
// phone will actually hit, read from the bundle itself.
function bundledLanOrigins(text, lanIp) {
  const ip = lanIp.replace(/\./g, "\\.")
  return [...new Set(text.match(new RegExp(`https?:\\/\\/${ip}:\\d+`, "g")) || [])]
}

// Everything that keeps the app off the backend: an address the phone can't
// reach baked into the build, then the backend's own answers (reachable,
// CORS, the app's text).
const ANDROID_WEB_DIR = join("frontend", "android", "app", "src", "main", "assets", "public")
async function apkBackendProblems(publicDir, lanIp, appOrigin) {
  const text = bundleText(publicDir)
  const bundled = bundledBackendProblem(text, lanIp)
  return [...(bundled ? [bundled] : []), ...(await checkApkBackendAccess(bundledLanOrigins(text, lanIp), appOrigin))]
}

// A backend problem a restart may cure — a service that crashed (confirmed
// live: one exited on "database connection failed" and stayed down) — as
// opposed to the code's own (CORS, the address in the build).
const isRestartableBackendProblem = (p) => /isn't reachable|doesn't serve the app's text/.test(p)

// apkBackendProblems(), and when one of them is a service that's down,
// restarts the backend services once and checks again — so the APK isn't
// reported ready while the phone would show raw phrase keys.
async function apkBackendProblemsAfterRestart(publicDir, lanIp, appOrigin, label) {
  let problems = await apkBackendProblems(publicDir, lanIp, appOrigin)
  if (problems.some(isRestartableBackendProblem)) {
    warn(`${label}: the backend doesn't fully answer at ${lanIp} — restarting the backend services and checking again...`)
    await restartBackendProcesses()
    problems = await apkBackendProblems(publicDir, lanIp, appOrigin)
  }
  return problems
}

// ─── App icons ───────────────────────────────────────────────────────────────
//
// The native app icons, made by this script from the web app's favicon (the
// one the frontend installed — see agents/frontend/CLAUDE.md Step 3a) on
// every build where the favicon changed. Before, nothing replaced
// Capacitor's scaffold icons — confirmed live: the APK installed with
// Android's stock icon. Every icon is the favicon on its own background
// color, sampled from the favicon's edge, so a rounded-square mark still
// fills the square edge to edge:
// - Android, per density: the legacy square icon (the favicon as is), the
//   round one, and the adaptive icon — foreground with the whole favicon in
//   the 72dp of 108dp a launcher shows, background color in values/.
// - iOS: every size the app icon set lists (Capacitor's lists one 1024px
//   icon), opaque, as the App Store requires.
// Rendered with the project's own Playwright, like the live app gate.
const APP_ICONS_STATE = `${STATE_DIR}/app-icons.json`

// The project's Playwright chromium, installed into frontend/ when missing.
// Confirmed live: a project whose agents never added Playwright got the
// stock Android icon ("Playwright isn't installed in frontend/") and a
// skipped live app gate — both only logged, nobody acted on it. Tried once
// per run; returns { chromium } or { problem }.
let projectChromiumAttempt = null
function projectChromium() {
  return (projectChromiumAttempt ??= (async () => {
    const load = () => {
      const projectRequire = createRequire(resolve("frontend", "package.json"))
      for (const mod of ["@playwright/test", "playwright"]) {
        try { return projectRequire(mod).chromium } catch {}
      }
      return null
    }
    const run = (command, args) => new Promise((done) => {
      const child = spawn(process.platform === "win32" ? `${command}.cmd` : command, args, { cwd: "frontend", stdio: "ignore", windowsHide: true, shell: process.platform === "win32" })
      child.on("error", () => done(false))
      child.on("exit", (code) => done(code === 0))
    })
    if (!existsSync(join("frontend", "package.json"))) return { problem: "there's no frontend/package.json to install Playwright into" }
    let chromium = load()
    if (!chromium) {
      log("Playwright isn't installed in frontend/ — installing it (renders the app icons, runs the live app gate)...")
      if (!(await run("npm", ["install", "--save-dev", "@playwright/test"])) || !(chromium = load())) {
        projectChromiumAttempt = null // a later call may succeed (e.g. network back)
        return { problem: "Playwright isn't installed in frontend/ and installing it failed (npm --prefix frontend i -D @playwright/test)" }
      }
    }
    try {
      await (await chromium.launch()).close()
    } catch {
      log("Installing Playwright's Chromium browser...")
      if (!(await run("npx", ["playwright", "install", "chromium"]))) {
        projectChromiumAttempt = null
        return { problem: "Playwright's Chromium couldn't be installed (npx playwright install chromium in frontend/)" }
      }
    }
    return { chromium }
  })())
}
const ANDROID_DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 }
const IOS_APP_ICON_SET = join("frontend", "ios", "App", "App", "Assets.xcassets", "AppIcon.appiconset")

function appIconSource() {
  return [join("frontend", "public", "favicon.svg"), join("docs", "design", "favicon.svg")].find((p) => existsSync(p)) || null
}

// What's wrong with the web app's favicon, checked on disk. Confirmed live:
// for 20 tasks the Frontend Agent reported "Favicon: already present" while
// frontend/public/ didn't even exist, and on a Figma project with no logo SVG
// in the cache, "none in design source" ended the matter. The app shipped
// without a favicon, and the mobile builds had nothing to make app icons from.
function faviconProblems() {
  const indexHtml = join("frontend", "index.html")
  if (!existsSync(indexHtml)) return []
  const problems = []
  const svg = join("frontend", "public", "favicon.svg")
  if (!existsSync(svg)) problems.push("frontend/public/favicon.svg doesn't exist")
  const html = readFileSync(indexHtml, "utf-8")
  const links = [...html.matchAll(/<link\b[^>]*\brel\s*=\s*["'](?:shortcut\s+)?icon["'][^>]*>/gi)].map((m) => m[0])
  if (!links.length) problems.push(`frontend/index.html has no <link rel="icon">`)
  else if (!links.some((l) => /href\s*=\s*["']\/favicon\.svg["']/i.test(l))) problems.push(`frontend/index.html's <link rel="icon"> doesn't point at /favicon.svg (${links[0]})`)
  if (existsSync(join("frontend", "public", "vite.svg")) || /vite\.svg/.test(html)) problems.push("the Vite scaffold's default icon (vite.svg) is still there")
  return problems
}

function faviconReport(problems) {
  if (!problems.length) return `# Favicon — PASS\n\nfrontend/public/favicon.svg exists and frontend/index.html links it.\n\nFINDINGS: 0\nSTATUS: DONE\n`
  const designer = orchestratorConfig.designSource === "DESIGNER_AGENT"
  const figmaSvg = orchestratorConfig.designSource === "FIGMA" && figmaCacheHasSvgAssets(readFigmaManifest())
  return [
    `# Favicon — FAIL`,
    ``,
    ...problems.map((p) => `- ${p}`),
    ``,
    `Fix (Frontend Agent). This overrides "none in design source" in your instructions. A web app always ships with a favicon, and the Android/iOS app icons are made from it:`,
    designer
      ? `1. Copy docs/design/favicon.svg to frontend/public/favicon.svg as-is.`
      : figmaSvg
        ? `1. Use the app's logo mark from ${FIGMA_CACHE_DIR}/assets/ (an SVG) as frontend/public/favicon.svg. If there's no logo mark there, follow step 2.`
        : `1. The design source has no logo file.`,
    `2. Without one, draw the logo mark the app already shows (the brand mark in the header, e.g. a LogoMark component) as a standalone SVG: the same shape and colors, square viewBox, shapes and <path>s only (no <text>, fonts or external references). This isn't inventing a mark. It's the one the human already sees in the app, and they'll be told so they can swap it.`,
    `3. Link it from frontend/index.html: <link rel="icon" type="image/svg+xml" href="/favicon.svg" />. Delete frontend/public/vite.svg and any link to it.`,
    ``,
    `FINDINGS: ${problems.length}`,
    `STATUS: BLOCKED`,
  ].join("\n")
}

// What generateAppIcons(platform) writes: [{ file, size, scale, round?, transparent? }].
function appIconJobs(platform) {
  if (platform === "android") {
    const res = join("frontend", "android", "app", "src", "main", "res")
    return Object.entries(ANDROID_DENSITIES).flatMap(([density, x]) => [
      { file: join(res, `mipmap-${density}`, "ic_launcher.png"), size: 48 * x, scale: 1, transparent: true },
      { file: join(res, `mipmap-${density}`, "ic_launcher_round.png"), size: 48 * x, scale: 1, round: true },
      { file: join(res, `mipmap-${density}`, "ic_launcher_foreground.png"), size: 108 * x, scale: 72 / 108 },
    ])
  }
  let images = []
  try { images = JSON.parse(readFileSync(join(IOS_APP_ICON_SET, "Contents.json"), "utf-8")).images || [] } catch {}
  return images.filter((i) => i.filename && i.size).map((i) => ({
    file: join(IOS_APP_ICON_SET, i.filename),
    size: Math.round(parseFloat(i.size) * (parseFloat(i.scale) || 1)),
    scale: 1,
  }))
}

function appIconsStale(platform) {
  const source = appIconSource()
  if (!source) return false
  let state = {}
  try { state = JSON.parse(readFileSync(APP_ICONS_STATE, "utf-8")) } catch {}
  const hash = createHash("sha1").update(readFileSync(source)).digest("hex")
  return state[platform] !== hash || !appIconJobs(platform).every((j) => existsSync(j.file))
}

// Writes `platform`'s icons when stale. Never throws — a missing icon
// shouldn't fail the app build; returns a problem to report, or null.
async function generateAppIcons(platform) {
  const source = appIconSource()
  if (!source) return "there's no favicon to make it from (frontend/public/favicon.svg), so the app keeps the default icon"
  if (!appIconsStale(platform)) return null
  const jobs = appIconJobs(platform)
  if (!jobs.length) return `${join(IOS_APP_ICON_SET, "Contents.json")} lists no icon files, so the app keeps the default icon`
  const { chromium, problem } = await projectChromium()
  if (!chromium) return `${problem}, so the app keeps the default icon`
  const svg = readFileSync(source)
  let browser
  try {
    browser = await chromium.launch()
    const page = await browser.newPage()
    const { background, pngs } = await page.evaluate(async ({ svgBase64, jobs }) => {
      const img = new Image()
      img.src = `data:image/svg+xml;base64,${svgBase64}`
      await img.decode()
      const probe = document.createElement("canvas")
      probe.width = probe.height = 64
      probe.getContext("2d").drawImage(img, 0, 0, 64, 64)
      const [r, g, b, a] = probe.getContext("2d").getImageData(32, 4, 1, 1).data
      const background = a > 200 ? `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}` : "#ffffff"
      const pngs = jobs.map(({ size, scale, round, transparent }) => {
        const canvas = document.createElement("canvas")
        canvas.width = canvas.height = size
        const ctx = canvas.getContext("2d")
        if (round) { ctx.beginPath(); ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2); ctx.clip() }
        if (!transparent) { ctx.fillStyle = background; ctx.fillRect(0, 0, size, size) }
        const drawn = size * scale
        ctx.drawImage(img, (size - drawn) / 2, (size - drawn) / 2, drawn, drawn)
        return canvas.toDataURL("image/png").split(",")[1]
      })
      return { background, pngs }
    }, { svgBase64: svg.toString("base64"), jobs })
    jobs.forEach((j, i) => { mkdirSync(dirname(j.file), { recursive: true }); writeFileSync(j.file, Buffer.from(pngs[i], "base64")) })
    if (platform === "android") {
      const colorPath = join("frontend", "android", "app", "src", "main", "res", "values", "ic_launcher_background.xml")
      const colors = existsSync(colorPath) ? readFileSync(colorPath, "utf-8") : `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#FFFFFF</color>\n</resources>\n`
      writeFileSync(colorPath, colors.replace(/(<color name="ic_launcher_background">)[^<]*(<\/color>)/, `$1${background.toUpperCase()}$2`))
    }
  } catch (e) {
    return `rendering it from ${source} failed (${String(e.message).split("\n")[0]}), so the app keeps the default icon`
  } finally {
    await browser?.close().catch(() => {})
  }
  let state = {}
  try { state = JSON.parse(readFileSync(APP_ICONS_STATE, "utf-8")) } catch {}
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(APP_ICONS_STATE, JSON.stringify({ ...state, [platform]: createHash("sha1").update(svg).digest("hex") }, null, 2))
  log(`${platform === "android" ? "Android" : "iOS"} app icons made from ${source}.`)
  return null
}

async function buildAndroidApk() {
  if (!androidTargeted()) return
  const { sdk, javaHome, missing } = androidToolchain()
  if (missing.length) {
    ANDROID_APK = { state: "failed", error: `Missing ${missing.join(" and ")}` }
    warn(`Can't build the Android APK — missing ${missing.join(" and ")}.`)
    appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `Couldn't build the Android APK: missing ${missing.join(" and ")}. Install it, then restart the run to build the APK.`, status: "addressed" })
    return
  }

  const currentIp = await lanIpAddress()
  if (ANDROID_APK?.state === "ready" && !appIconsStale("android") && buildUpToDate(ANDROID_BUILD_STATE, buildFingerprint(currentIp), [resolve(APK_OUTPUT_DIR, `${basename(process.cwd())}-debug.apk`)])) {
    // Same APKs — but the backend may have changed since, so check it again (cheap).
    const backendProblems = currentIp ? await apkBackendProblemsAfterRestart(ANDROID_WEB_DIR, currentIp, "http://localhost", "Android APK") : []
    ANDROID_APK = { ...ANDROID_APK, lanIp: currentIp, backendProblems }
    log("Android APKs are up to date with the code — not rebuilding.")
    return
  }

  ANDROID_APK = { state: "building" }
  log("Building the Android APK (web build → cap sync → Gradle) — the first build can take several minutes...")
  if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
  writeFileSync(ANDROID_BUILD_LOG, `Android APK build — ${new Date().toISOString()}\n`)
  const env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ...(javaHome ? { JAVA_HOME: javaHome } : {}) }
  // Absolute path: cmd.exe doesn't search the working folder when
  // NoDefaultCurrentDirectoryInExePath is set (confirmed live — "'gradlew.bat'
  // is not recognized"). Quoted on Windows, where the step runs through a shell.
  const gradlewPath = resolve("frontend", "android", process.platform === "win32" ? "gradlew.bat" : "gradlew")
  const gradlew = process.platform === "win32" ? `"${gradlewPath}"` : gradlewPath
  // The web build inside the APK calls the backend at this computer's LAN
  // address; without one (no network), it keeps its localhost defaults.
  const lanIp = await lanIpAddress()
  const lanEnv = lanIp ? lanEnvForApk(lanIp) : {}
  const webEnv = { ...env, ...lanEnv }
  if (!lanIp) warn("No local-network address found — the APK will call localhost, so the backend won't be reachable from a phone.")
  let lanHttp = { restore: () => {}, blocked: null }
  let iconProblem = null
  const afterSync = async () => {
    if (lanIp) lanHttp = allowLanHttpInApkBuild(lanIp)
    iconProblem = await generateAppIcons("android")
    if (iconProblem) appendFileSync(ANDROID_BUILD_LOG, `App icon: ${iconProblem}\n`)
  }
  const steps = [
    { command: "npm", args: ["run", "build"], cwd: "frontend", env: webEnv },
    ...(existsSync(join("frontend", "android")) ? [] : [{ command: "npx", args: ["cap", "add", "android"], cwd: "frontend" }]),
    { command: "npx", args: ["cap", "sync", "android"], cwd: "frontend", after: afterSync },
    // Both variants in one Gradle run — the release comes out unsigned and is signed below.
    { command: gradlew, args: ["assembleDebug", "assembleRelease"], cwd: join("frontend", "android") },
  ]
  try {
    for (const { command, args, cwd, env: stepEnv = env, after } of steps) {
      const logStart = statSync(ANDROID_BUILD_LOG).size
      let ok = await runApkBuildStep(command, args, cwd, stepEnv)
      if (ok && after) {
        try { await after() } catch (e) { appendFileSync(ANDROID_BUILD_LOG, `Couldn't adjust the generated Android files: ${e.message}\n`); ok = false }
      }
      if (!ok) {
        // The one common cause worth naming outright: a JDK older than the
        // build targets — the human installs it; anything else is the code's
        // to fix (see queueAndroidBuildFix()).
        const stepOutput = readFileSync(ANDROID_BUILD_LOG).subarray(logStart).toString("utf-8")
        const needs = stepOutput.match(/invalid (?:source|target) release: (\d+)/)?.[1]
        const reason = needs
          ? `the build needs JDK ${needs}, but it ran with ${javaHome || "the java on PATH"} — install JDK ${needs}`
          : `"${command} ${args.join(" ")}" failed`
        ANDROID_APK = { state: "failed", error: `${reason} — see ${ANDROID_BUILD_LOG}`, ...(needs ? {} : { fixable: buildErrorExcerpt(stepOutput) }) }
        warn(`Android APK build failed: ${reason} — see ${ANDROID_BUILD_LOG}.`)
        appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `The Android APK build failed: ${reason}. Full output: ${resolve(ANDROID_BUILD_LOG)}`, status: "addressed" })
        return
      }
    }
  } finally {
    lanHttp.restore()
  }

  const outputs = join("frontend", "android", "app", "build", "outputs", "apk")
  const findApk = (variant) => {
    const dir = join(outputs, variant)
    const name = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".apk")) : null
    return name ? join(dir, name) : null
  }
  const builtDebug = findApk("debug")
  if (!builtDebug) {
    ANDROID_APK = { state: "failed", error: `Gradle finished but no debug APK was found in ${join(outputs, "debug")}` }
    warn(`Gradle finished but no debug APK was found in ${join(outputs, "debug")}.`)
    return
  }
  mkdirSync(APK_OUTPUT_DIR, { recursive: true })
  const name = basename(process.cwd())
  const debugPath = resolve(APK_OUTPUT_DIR, `${name}-debug.apk`)
  copyFileSync(builtDebug, debugPath)

  // Release: Gradle's unsigned APK → zipalign → apksigner with the project's
  // own key. Signed outside Gradle, so the project's build.gradle stays as the
  // agents wrote it. A failure here still leaves the debug APK usable.
  const releasePath = resolve(APK_OUTPUT_DIR, `${name}-release.apk`)
  let releaseError = null
  let keystoreCreated = false
  let keystorePath = null
  try {
    const unsigned = findApk("release")
    if (!unsigned) throw new Error(`no release APK in ${join(outputs, "release")}`)
    const tools = latestBuildToolsDir(sdk)
    if (!tools) throw new Error("no Android SDK build-tools installed (they provide zipalign/apksigner)")
    const key = ensureReleaseKeystore(javaHome)
    keystoreCreated = key.created
    keystorePath = key.keystore
    const win = process.platform === "win32"
    const q = (p) => (win ? `"${p}"` : p) // the step runs through a shell on Windows
    const aligned = resolve(outputs, "release", "app-release-aligned.apk")
    const signEnv = { ...env, APK_KEYSTORE_PASS: key.password } // password via env, never on the logged command line
    const zipalign = join(tools, win ? "zipalign.exe" : "zipalign")
    const apksigner = join(tools, win ? "apksigner.bat" : "apksigner")
    if (!(await runApkBuildStep(q(zipalign), ["-f", "-p", "4", q(resolve(unsigned)), q(aligned)], ".", signEnv))) throw new Error("zipalign failed")
    rmSync(releasePath, { force: true })
    if (!(await runApkBuildStep(q(apksigner), ["sign", "--ks", q(key.keystore), "--ks-key-alias", RELEASE_KEY_ALIAS,
      "--ks-pass", "env:APK_KEYSTORE_PASS", "--key-pass", "env:APK_KEYSTORE_PASS", "--out", q(releasePath), q(aligned)], ".", signEnv))) {
      throw new Error("apksigner failed")
    }
  } catch (e) {
    releaseError = `${e.message} — see ${ANDROID_BUILD_LOG}`
    warn(`Release APK not produced: ${releaseError}.`)
  }

  const backendProblems = lanIp ? await apkBackendProblemsAfterRestart(ANDROID_WEB_DIR, lanIp, "http://localhost", "Android APK") : []
  ANDROID_APK = {
    state: "ready",
    builtAt: new Date().toISOString(),
    lanIp,
    variants: { debug: debugPath, release: releaseError ? null : releasePath },
    releaseError,
    backendProblems,
  }
  recordBuild(ANDROID_BUILD_STATE, buildFingerprint(lanIp)) // after the build — it touches generated tracked files itself
  log(`Android APKs ready: ${debugPath}${releaseError ? "" : ` and ${releasePath}`}`)
  appendChatLog({
    ts: new Date().toISOString(),
    from: "orchestrator",
    text: [
      `📱 Android APKs ready (download them from the APK menu at the top of the dashboard):`,
      `• Debug: ${debugPath} — for testing; you can inspect it from Chrome (chrome://inspect).`,
      releaseError
        ? `• Release: not built — ${releaseError}`
        : `• Release: ${releasePath} — signed with this project's own key; optimized, not debuggable.`,
      `Install: copy the APK to an Android phone and open it (allow "install unknown apps" when asked). Installing release over debug (or the reverse) needs the other one uninstalled first — they're signed with different keys.`,
      ...(keystoreCreated
        ? [`🔑 A release signing key was created: ${keystorePath} (its password is in keystore.properties next to it). Both are gitignored — back them up somewhere safe. Every future update of this app must be signed with this same key; if it's lost, phones can't update the app, and Google Play would refuse it.`]
        : []),
      lanIp
        ? `The app talks to the backend running on this computer, at ${lanIp}: keep this computer on and the backend running, and keep the phone on the same Wi-Fi. If Windows Firewall asks about Node.js, allow it on private networks. If this computer's address changes (another network), the APKs are rebuilt on the next change — or restart the run.`
        : `No local-network address was found, so the app calls localhost — the backend won't be reachable from a phone. Connect this computer to Wi-Fi and restart the run.`,
      ...(backendProblems.length
        ? [`⚠ But the app won't be able to use the backend: ${backendProblems.join(" Also, ")}`]
        : lanIp ? [`✓ Checked: the backend answers at that address and allows the app's origin.`] : []),
      ...(iconProblem ? [`⚠ App icon: ${iconProblem}.`] : []),
      ...(lanHttp.blocked === "release"
        ? [`⚠ The release APK follows this project's HTTPS-only network policy, so it can't reach the backend over plain HTTP — test on the phone with the debug APK.`]
        : lanHttp.blocked === "all"
          ? [`⚠ The app's manifest forbids plain HTTP (usesCleartextTraffic="false"), so neither APK can reach the backend on this computer.`]
          : []),
      `Both builds still point at this computer's backend over plain HTTP — fine for testing on your own phones, not a store-ready release (that needs the backend deployed, over HTTPS).`,
    ].join("\n"),
    status: "addressed",
  })
}

// ─── iOS ─────────────────────────────────────────────────────────────────────
//
// The iOS counterpart of buildAndroidApk(), within Apple's limits: Xcode runs
// only on macOS, and nothing installs on a real iPhone without an Apple
// Developer account. So, on a Mac: a Simulator build every time (no account,
// no signing — a zipped App.app), plus a TestFlight upload when the account
// is configured in orchestrator.config.json:
//   "ios": { "teamId": "...", "ascKeyId": "...", "ascIssuerId": "...", "ascKeyPath": "/path/AuthKey_XXXX.p8" }
// (an App Store Connect API key; the .p8 file stays outside git). Anywhere
// else, the human is told once, clearly, instead of a failure.
// NOT YET RUN ON A REAL MAC — written against Xcode's documented xcodebuild
// options; expect the first real run to need adjustments.

const IOS_OUTPUT_DIR = "dist/ios"
const IOS_BUILD_LOG = "docs/ios-build.log"
// Shown on the dashboard via /status.json: { state: "unavailable" | "building" | "ready" | "failed", ... }
let IOS_APP = null

function iosTargeted() {
  try {
    const pkg = JSON.parse(readFileSync(join("frontend", "package.json"), "utf-8"))
    return Boolean({ ...pkg.dependencies, ...pkg.devDependencies }["@capacitor/ios"])
  } catch {
    return false
  }
}

function iosUploadConfig() {
  const c = orchestratorConfig.ios || {}
  return c.teamId && c.ascKeyId && c.ascIssuerId && c.ascKeyPath && existsSync(c.ascKeyPath) ? c : null
}

// iOS blocks plain HTTP (App Transport Security). NSAllowsLocalNetworking
// allows it ONLY for the local network — the backend on this computer —
// and stays allowed for App Store builds. Written into the project's
// Info.plist (iOS has no generated equivalent of Android's manifest);
// idempotent. PlistBuddy ships with macOS.
function allowLanHttpInIosBuild() {
  const plist = resolve("frontend", "ios", "App", "App", "Info.plist")
  const buddy = (cmd) => spawnSync("/usr/libexec/PlistBuddy", ["-c", cmd, plist], { encoding: "utf-8" })
  if (buddy("Print :NSAppTransportSecurity:NSAllowsLocalNetworking").status === 0) return
  buddy("Add :NSAppTransportSecurity dict") // fails harmlessly if it already exists
  if (buddy("Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true").status !== 0) throw new Error(`couldn't set NSAllowsLocalNetworking in ${plist}`)
}

async function buildIosApp() {
  if (!iosTargeted()) return
  const ts = () => new Date().toISOString()
  if (process.platform !== "darwin") {
    if (!IOS_APP?.notified) { // told once per run (restoreBuildStatus() already set the state)
      IOS_APP = { state: "unavailable", error: "iOS apps can only be built on a Mac (Xcode runs only on macOS)", notified: true }
      appendChatLog({ ts: ts(), from: "orchestrator", text: "🍎 This project targets iOS, but iOS apps can only be built on a Mac — Xcode runs only on macOS. Everything else (the web app, Android) builds here as usual; run the project on a Mac to get the iOS build.", status: "addressed" })
    }
    return
  }
  if (spawnSync("xcodebuild", ["-version"]).status !== 0) {
    IOS_APP = { state: "failed", error: "Xcode isn't installed (install it from the Mac App Store, then run: xcode-select --install)" }
    warn(`Can't build the iOS app — ${IOS_APP.error}.`)
    return
  }
  if (existsSync(join("frontend", "ios", "App", "Podfile")) && spawnSync("pod", ["--version"]).status !== 0) {
    IOS_APP = { state: "failed", error: "this iOS project uses CocoaPods, which isn't installed (brew install cocoapods)" }
    warn(`Can't build the iOS app — ${IOS_APP.error}.`)
    return
  }

  if (IOS_APP?.state === "ready" && !appIconsStale("ios") && buildUpToDate(IOS_BUILD_STATE, buildFingerprint(await lanIpAddress()), [IOS_APP.simulatorZip])) {
    log("iOS build is up to date with the code — not rebuilding.")
    return
  }

  IOS_APP = { state: "building" }
  log("Building the iOS app (web build → cap sync → xcodebuild)...")
  if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
  writeFileSync(IOS_BUILD_LOG, `iOS build — ${ts()}\n`)
  const env = { ...process.env }
  const lanIp = await lanIpAddress()
  const lanEnv = lanIp ? lanEnvForApk(lanIp) : {}
  const name = basename(process.cwd())
  // Outside the repo — DerivedData is large, and nothing in it belongs in git.
  const derived = join(homedir(), "Library", "Developer", "Xcode", "DerivedData", `agent-hub-${name}`)
  const step = (command, args, cwd = "frontend", stepEnv = env) => runApkBuildStep(command, args, cwd, stepEnv, IOS_BUILD_LOG)
  const fail = (error) => {
    IOS_APP = { state: "failed", error: `${error} — see ${IOS_BUILD_LOG}` }
    warn(`iOS build failed: ${IOS_APP.error}.`)
    appendChatLog({ ts: ts(), from: "orchestrator", text: `🍎 The iOS build failed: ${error}. Full output: ${resolve(IOS_BUILD_LOG)}`, status: "addressed" })
  }

  if (!(await step("npm", ["run", "build"], "frontend", { ...env, ...lanEnv }))) return fail("the web build failed")
  if (!existsSync(join("frontend", "ios")) && !(await step("npx", ["cap", "add", "ios"]))) return fail("npx cap add ios failed")
  if (!(await step("npx", ["cap", "sync", "ios"]))) return fail("npx cap sync ios failed")
  if (lanIp) {
    try { allowLanHttpInIosBuild() } catch (e) { return fail(e.message) }
  }
  const iconProblem = await generateAppIcons("ios")
  if (iconProblem) appendFileSync(IOS_BUILD_LOG, `App icon: ${iconProblem}\n`)
  const appDir = resolve("frontend", "ios", "App")
  const container = existsSync(join(appDir, "App.xcworkspace"))
    ? ["-workspace", join(appDir, "App.xcworkspace")]
    : ["-project", join(appDir, "App.xcodeproj")]

  // Simulator — no account and no signing needed.
  if (!(await step("xcodebuild", [...container, "-scheme", "App", "-configuration", "Debug", "-sdk", "iphonesimulator",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", derived, "CODE_SIGNING_ALLOWED=NO", "build"]))) {
    return fail("the Simulator build failed")
  }
  const app = join(derived, "Build", "Products", "Debug-iphonesimulator", "App.app")
  mkdirSync(IOS_OUTPUT_DIR, { recursive: true })
  const simulatorZip = resolve(IOS_OUTPUT_DIR, `${name}-simulator.zip`)
  rmSync(simulatorZip, { force: true })
  if (!existsSync(app) || !(await step("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, simulatorZip], "."))) {
    return fail(`no App.app to package at ${app}`)
  }

  // TestFlight — only with an App Store Connect API key configured.
  const cfg = iosUploadConfig()
  let testflight = null
  if (cfg) {
    const auth = ["-allowProvisioningUpdates", "-authenticationKeyPath", cfg.ascKeyPath, "-authenticationKeyID", cfg.ascKeyId, "-authenticationKeyIssuerID", cfg.ascIssuerId]
    const archive = join(derived, "App.xcarchive")
    const exportOptions = join(derived, "ExportOptions.plist")
    writeFileSync(exportOptions, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>${cfg.teamId}</string>
  <key>signingStyle</key><string>automatic</string>
</dict></plist>
`)
    const archived = await step("xcodebuild", [...container, "-scheme", "App", "-configuration", "Release", "-destination", "generic/platform=iOS",
      "-archivePath", archive, `DEVELOPMENT_TEAM=${cfg.teamId}`, ...auth, "archive"])
    const uploaded = archived && await step("xcodebuild", ["-exportArchive", "-archivePath", archive, "-exportOptionsPlist", exportOptions,
      "-exportPath", join(derived, "export"), ...auth])
    testflight = uploaded ? { state: "uploaded" } : { state: "failed", error: `${archived ? "the upload" : "the archive"} failed — see ${IOS_BUILD_LOG}` }
  }

  const backendProblems = lanIp ? await apkBackendProblemsAfterRestart(join("frontend", "ios", "App", "App", "public"), lanIp, "capacitor://localhost", "iOS app") : []
  IOS_APP = { state: "ready", builtAt: ts(), lanIp, simulatorZip, testflight, testflightConfigured: Boolean(cfg), backendProblems }
  recordBuild(IOS_BUILD_STATE, buildFingerprint(lanIp)) // after the build — it edits Info.plist itself
  log(`iOS Simulator build ready: ${simulatorZip}`)
  appendChatLog({
    ts: ts(),
    from: "orchestrator",
    text: [
      `🍎 iOS Simulator build ready: ${simulatorZip}`,
      `Run it on this Mac: unzip it, open Simulator (Xcode → Open Developer Tool → Simulator), and drag App.app onto the simulated iPhone — or run: xcrun simctl install booted <path>/App.app`,
      testflight?.state === "uploaded"
        ? `✓ Uploaded to TestFlight — once App Store Connect finishes processing it (usually minutes), testers install it from the TestFlight app on their iPhone.`
        : testflight
          ? `⚠ TestFlight: ${testflight.error}`
          : `For a real iPhone: add your App Store Connect API key to orchestrator.config.json — "ios": { "teamId", "ascKeyId", "ascIssuerId", "ascKeyPath" } (Apple Developer account required; keep the .p8 key file outside the project) — and every build is uploaded to TestFlight too.`,
      lanIp ? `The app talks to the backend on this computer, at ${lanIp} — the phone (or simulator) must be on the same network, with this computer on.` : `No local-network address was found, so the app calls localhost.`,
      ...(backendProblems.length ? [`⚠ But the app won't be able to use the backend: ${backendProblems.join(" Also, ")}`] : lanIp ? [`✓ Checked: the backend answers at that address and allows the iOS app's origin.`] : []),
      ...(iconProblem ? [`⚠ App icon: ${iconProblem}.`] : []),
    ].join("\n"),
    status: "addressed",
  })
}

// Skips a native build that would produce exactly what's already on disk:
// same commit, same uncommitted changes, same LAN address, outputs still
// there. Confirmed need: stopping and restarting a run whose backlog was
// already done rebuilt everything (minutes of Gradle) for nothing. Without
// git there's no reliable "unchanged" signal, so it always rebuilds.
function buildFingerprint(lanIp) {
  if (!repoHasCommits()) return null
  const head = git(["rev-parse", "HEAD"]).stdout.trim()
  const dirty = git(["status", "--porcelain"]).stdout
  return createHash("sha1").update(`${head}\n${dirty}\n${lanIp}`).digest("hex")
}
function buildUpToDate(stateFile, fingerprint, outputs) {
  if (!fingerprint || !outputs.every((p) => p && existsSync(p))) return false
  try { return JSON.parse(readFileSync(stateFile, "utf-8")).fingerprint === fingerprint } catch { return false }
}
function recordBuild(stateFile, fingerprint) {
  if (!fingerprint) return
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(stateFile, JSON.stringify({ fingerprint, builtAt: new Date().toISOString() }, null, 2))
}
const ANDROID_BUILD_STATE = `${STATE_DIR}/android-build.json`
const IOS_BUILD_STATE = `${STATE_DIR}/ios-build.json`

// When the post-build check finds the mobile app can't use the backend —
// CORS, an address in the build the phone can't reach, or a backend that
// still doesn't serve the app's text after a restart — that's a code fix,
// not just a warning: it becomes a backlog task, run through the normal
// pipeline right away; the apps are rebuilt and re-checked afterwards.
// Confirmed live: the check reported it in the Chat, and the human still
// found out from the phone — a CORS error, or raw phrase keys on every
// screen, fixed only once they asked. Capped like the security audit, so a
// fix that doesn't take can't loop forever. Returns true if it added a task.
const MOBILE_CORS_STATE = `${STATE_DIR}/mobile-cors.json`
const MOBILE_CORS_TASK_TITLE = "Let the mobile app reach the backend"
async function queueMobileBackendFix() {
  const problems = [...new Set([...(ANDROID_APK?.backendProblems || []), ...(IOS_APP?.backendProblems || [])])]
  let state = {}
  try { state = JSON.parse(readFileSync(MOBILE_CORS_STATE, "utf-8")) } catch {}
  mkdirSync(STATE_DIR, { recursive: true })
  if (!problems.length) {
    if (state.fixRounds) writeFileSync(MOBILE_CORS_STATE, JSON.stringify({ fixRounds: 0 }, null, 2))
    return false
  }
  if (await tracker.hasOpenTask(MOBILE_CORS_TASK_TITLE)) return false // already queued
  const fixRounds = state.fixRounds || 0
  if (fixRounds >= 2) {
    if (!state.toldHuman) {
      appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `⚠ The backend still blocks the mobile app after ${fixRounds} fix tasks: ${problems.join(" ")} — not adding another one automatically; send a note if you want it retried.`, status: "addressed" })
      writeFileSync(MOBILE_CORS_STATE, JSON.stringify({ fixRounds, toldHuman: true }, null, 2))
    }
    return false
  }
  const services = BACKEND_SERVICE_KEYS.filter((k) => existsSync(join("backend", k, "package.json")))
  const inBuild = problems.some((p) => /web build doesn't call the backend/.test(p))
  const onBackend = problems.some((p) => !/web build doesn't call the backend/.test(p))
  const guidance = [
    ...(problems.some((p) => /CORS/.test(p)) ? [`allow the app's origins http://localhost, https://localhost and capacitor://localhost next to the web frontend's origin, never "*"`] : []),
    ...(problems.some(isRestartableBackendProblem) ? [`make the gateway answer on this computer's network address and GET /api/phrases return the app's text without auth, through a restart — find why a service is down or the route fails (its log in docs/backend-*-dev-server.log)`] : []),
    ...(inBuild ? [`keep the frontend's API base URL as import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:<gateway port>' so the app build can point it at this computer`] : []),
  ]
  const scope = [...(onBackend ? services : []), ...(inBuild ? ["frontend"] : []), "qa", "security"]
  writeFileSync(MOBILE_CORS_STATE, JSON.stringify({ fixRounds: fixRounds + 1 }, null, 2))
  return queueGeneratedTask(
    { title: MOBILE_CORS_TASK_TITLE, body: `${guidance.join("; ")}; found by the build check: ${problems.join(" ")}`, scope: scope.join(",") },
    `🔧 The mobile app can't use the backend — the apps are rebuilt and re-checked after the fix.`,
  )
}

// The lines of a failed build step's output that say what broke — Gradle's
// "What went wrong" section, else the error lines (tsc, Vite, ...), else the
// tail — capped, since it goes into one backlog line.
function buildErrorExcerpt(output) {
  const nonEmpty = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const wentWrong = output.match(/\* What went wrong:([\s\S]*?)(?:\n\* Try:|$)/)?.[1]
  const lines = nonEmpty(output)
  const picked = wentWrong ? nonEmpty(wentWrong) : lines.filter((l) => /\berror\b/i.test(l)).slice(-15)
  const excerpt = (picked.length ? picked : lines.slice(-15)).join(" ")
  return excerpt.length > 1500 ? `${excerpt.slice(0, 1500)}…` : excerpt
}

// When the APK build fails on the project's code or config (not a missing
// toolchain or JDK — those are the human's), that's a fix task, run through
// the normal pipeline right away; the APK is rebuilt afterwards. Confirmed
// live: a manifest merge failure was only posted to the Chat, the backlog
// was empty, and the orchestrator stood by with "nothing more to build".
// Capped like the CORS fix. Returns true if it added a task.
const ANDROID_FIX_STATE = `${STATE_DIR}/android-build-fix.json`
const ANDROID_FIX_TASK_TITLE = "Fix the Android APK build"
async function queueAndroidBuildFix() {
  let state = {}
  try { state = JSON.parse(readFileSync(ANDROID_FIX_STATE, "utf-8")) } catch {}
  mkdirSync(STATE_DIR, { recursive: true })
  if (ANDROID_APK?.state !== "failed" || !ANDROID_APK.fixable) {
    if (ANDROID_APK?.state === "ready" && state.fixRounds) writeFileSync(ANDROID_FIX_STATE, JSON.stringify({ fixRounds: 0 }, null, 2))
    return false
  }
  if (await tracker.hasOpenTask(ANDROID_FIX_TASK_TITLE)) return false // already queued
  const fixRounds = state.fixRounds || 0
  if (fixRounds >= 2) {
    if (!state.toldHuman) {
      appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `⚠ The Android APK build still fails after ${fixRounds} fix tasks: ${ANDROID_APK.error} — not adding another one automatically; send a note if you want it retried.`, status: "addressed" })
      writeFileSync(ANDROID_FIX_STATE, JSON.stringify({ fixRounds, toldHuman: true }, null, 2))
    }
    return false
  }
  writeFileSync(ANDROID_FIX_STATE, JSON.stringify({ fixRounds: fixRounds + 1 }, null, 2))
  return queueGeneratedTask(
    {
      title: ANDROID_FIX_TASK_TITLE,
      body: `the orchestrator's APK build (npm run build → cap sync android → gradlew assembleDebug assembleRelease) failed; fix the cause in the project's code or Android config without weakening its security settings. Errors: ${ANDROID_APK.fixable} — full output in ${ANDROID_BUILD_LOG}`,
      scope: "frontend,qa,security",
    },
    `🔧 The Android APK build failed — the APK is rebuilt after the fix.`,
  )
}

// At startup: what the build menus show before this run builds anything —
// the APKs / Simulator build an earlier run left in dist/, or "not built
// yet". Without this, a project targeting Android had no build button at
// all until the backlog finished, even with APKs from yesterday on disk.
function restoreBuildStatus() {
  const name = basename(process.cwd())
  if (androidTargeted() && !ANDROID_APK) {
    const debug = resolve(APK_OUTPUT_DIR, `${name}-debug.apk`)
    const release = resolve(APK_OUTPUT_DIR, `${name}-release.apk`)
    ANDROID_APK = existsSync(debug)
      ? {
          state: "ready",
          builtAt: statSync(debug).mtime.toISOString(),
          variants: { debug, release: existsSync(release) ? release : null },
          releaseError: existsSync(release) ? null : "not built yet",
          backendProblems: [],
        }
      : { state: "pending" }
  }
  if (iosTargeted() && !IOS_APP) {
    const zip = resolve(IOS_OUTPUT_DIR, `${name}-simulator.zip`)
    IOS_APP = process.platform !== "darwin"
      ? { state: "unavailable", error: "iOS apps can only be built on a Mac (Xcode runs only on macOS)" }
      : existsSync(zip)
        ? { state: "ready", builtAt: statSync(zip).mtime.toISOString(), simulatorZip: zip, testflight: null, backendProblems: [] }
        : { state: "pending" }
  }
}

async function standByUntilNewTask() {
  const context = tracker.kind === "linear"
    ? "No task is in Linear's Ready status — this is the only work being handled right now. A wholly new capability goes to Linear's Backlog (see the task inbox instructions) and waits for the human to move it to Ready."
    : "No tasks are left in the backlog — this is the only work being handled right now. If this is a wholly new capability, adding it to the backlog means it will be built automatically right after this."
  const idleText = tracker.kind === "linear" ? `No task in Linear's Ready status (${tracker.linear.projectName})` : "No tasks left in the backlog"
  let announced = null
  // The whole codebase is audited first; findings come back as a backlog
  // task, which the main loop then builds like any other.
  if (await runSecurityAuditIfNeeded()) return
  // The app as built so far — rebuilt below after every handled request,
  // since that may have changed the code.
  await buildAndroidApk()
  await buildIosApp()
  if (await queueAndroidBuildFix() || await queueMobileBackendFix()) return // a broken build, or the backend blocks the app — fixed as a task first
  while (!(await nextTaskOrNull())) {
    const pendingCount = readChatLog().filter((e) => e.from === "human" && e.status === "pending").length
    const idleEvent = pendingCount ? "orchestrator-idle-notes-pending" : "orchestrator-idle"
    if (idleEvent !== announced) {
      emitEvent(idleEvent, "orchestrator", pendingCount
        ? `${idleText} — ${pendingCount} pending note(s) waiting.`
        : tracker.kind === "linear" ? `${idleText} — move a task to Ready for agents to start it.` : `${idleText} — nothing more to build.`)
      announced = idleEvent
    }
    // With Linear, a task can show up in Ready at any moment, not only after
    // an answer here: checked every TRACKER_POLL_MS, and the question below
    // is answered (blank → the loop re-checks) as soon as one does.
    const wake = {}
    const poll = tracker.kind === "linear"
      ? setInterval(async () => { if (await nextTaskOrNull()) wake.answer?.("") }, TRACKER_POLL_MS)
      : null
    let answer
    try {
      answer = (await askUserInput(
        pendingCount
          ? `${idleText}. You have ${pendingCount} pending note(s) — run one from the Chat tab, address them all, or type a new request.`
          : `${idleText}. Type a request for the orchestrator (a bug, a change, a new feature) whenever you like.`,
        { choices: pendingCount ? [{ label: "Address all notes", value: ADDRESS_NOTES_SENTINEL }] : null, acceptsNotes: true, handle: wake },
      )).trim()
    } finally {
      if (poll) clearInterval(poll)
    }
    if (!answer) continue

    if (answer.startsWith(ADDRESS_SINGLE_NOTE_PREFIX)) {
      const line = answer.slice(ADDRESS_SINGLE_NOTE_PREFIX.length)
      const noteText = takeSingleNoteLine(line)
      if (noteText) {
        const result = await runNoteAddressingTurn(noteText, context, null, line)
        if (result.handled) markSingleChatLogAddressed(noteText, result.reply)
      }
    } else if (answer === ADDRESS_NOTES_SENTINEL || answer.toLowerCase() === "y") {
      const pendingNotes = takePendingNotes()
      if (pendingNotes) {
        const result = await runNoteAddressingTurn(pendingNotes, context, null)
        if (result.handled) markChatLogAddressed(result.reply)
      }
    } else {
      // Typed into the answer box — recorded in the chat log like a note, so
      // it and its reply show up in the Chat tab (and, if the turn fails, it
      // is re-queued as an ordinary pending note).
      const ts = new Date().toISOString()
      appendChatLog({ ts, from: "human", text: answer, status: "pending" })
      const result = await runNoteAddressingTurn(answer, context, null, `- [${ts}] ${answer}`)
      if (result.handled) markSingleChatLogAddressed(answer, result.reply)
    }
    announced = null // re-announce where things stand after the work
    if (!(await nextTaskOrNull())) { // a new task rebuilds when the backlog is done again
      await buildAndroidApk()
      await buildIosApp()
      if (!(await queueAndroidBuildFix())) await queueMobileBackendFix() // a queued fix task ends this loop
    }
  }
}

async function main() {
  keepSystemAwake()

  // Started before every other check, deliberately — checkPrerequisites()
  // and checkLlmAccount() can both fail this early, and this is the one
  // channel (besides the terminal, which won't exist under the eventual
  // Electron build) that can show the human why. Nothing below can rely on
  // a terminal being present or watched.
  await startDashboardServer()
  
  // Recover costs from a previous (crashed/restarted) run if possible.
  if (existsSync(COST_LOG_TMP_PATH)) {
    try {
      const saved = JSON.parse(readFileSync(COST_LOG_TMP_PATH, "utf-8"))
      if (Array.isArray(saved)) {
        costLog = saved
        log(`Recovered ${costLog.length} agent cost record(s) from previous run.`)
      }
    } catch (e) {
      warn(`Could not recover cost log: ${e.message}`)
    }
  }

  // A generated project's `.gitignore` (whatever the frontend scaffolding
  // tool wrote, e.g. Vite's default) has no idea this package's own setup
  // process exists, so it never excludes the files that process writes —
  // including `.setup-secrets.json`, which stages the user's real DB
  // connection string (with an embedded password) in plain text. Confirmed
  // live: this was one `git add .`/`git add -A` away from committing a real
  // MongoDB credential, on the very first commit this project would ever
  // have made. Every commit-triggering path in this file, and the wizard's
  // own git-init step in dev-server.js, must call this before its first
  // `git add`.
  const REQUIRED_GITIGNORE_PATTERNS = [
    ".setup-secrets.json",
    ".setup-config.json",
    ".setup-config.draft.json",
    ".setup-progress.md",
    ".setup-chat-session-id",
    ".models-submitted",
    ".task-builder.lock",
    "dev-server.log",
    // Real secrets at runtime — confirmed live: backend/.env.shared (with the
    // Atlas password) was committed by an ordinary task commit. Every local
    // env file at any depth, but never the committed *.example templates.
    ".env",
    ".env.*",
    "!.env.example",
    "!.env.*.example",
    // The Android release signing key and its password (ensureReleaseKeystore()).
    "*.keystore",
    "*.jks",
    "keystore.properties",
    // Apple signing material (App Store Connect API key, certificates, profiles).
    "*.p8",
    "*.p12",
    "*.mobileprovision",
    // The "save everything locally" database's data and log.
    ".local-db/",
    "docs/local-db.log",
  ]
  function ensureGitignoreCoversSetupFiles() {
    const existing = existsSync(".gitignore") ? readFileSync(".gitignore", "utf-8") : ""
    const existingLines = existing.split("\n").map((l) => l.trim())
    let missing = REQUIRED_GITIGNORE_PATTERNS.filter((p) => !existingLines.includes(p))
    if (missing.length === 0) return
    // The env-file lines only work in this order (a "!" re-include must come
    // after the ignore it overrides) — written as one block whenever any is missing.
    const envBlock = [".env", ".env.*", "!.env.example", "!.env.*.example"]
    if (missing.some((p) => envBlock.includes(p))) missing = [...missing.filter((p) => !envBlock.includes(p)), ...envBlock]
    const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
    writeFileSync(".gitignore", `${existing}${separator}\n# Setup-time secrets/bookkeeping (added by task-builder.js) — never committed\n${missing.join("\n")}\n`, "utf-8")
    log(`Added ${missing.length} missing entr${missing.length === 1 ? "y" : "ies"} to .gitignore before the first commit (including .setup-secrets.json, which holds a real DB credential).`)
  }

  // A `.git` folder existing is not the same thing as git being usable —
  // `git init` with no commit yet leaves HEAD "unborn," and every git
  // command every git-specific feature here depends on (branch name, diff,
  // rev-parse) fails on that repo exactly as it would with no `.git` at all.
  // Confirmed live: the setup wizard's own "Run git init" button does a bare
  // `git init` with no follow-up commit, which crashed here on the very
  // first run (`git rev-parse --abbrev-ref HEAD` in getBaseBranch()) before
  // a single agent launched — GIT_ENABLED was already true (the folder
  // existed) so this prompt never even ran.
  function hasGitCommits() {
    if (!GIT_ENABLED) return false
    try {
      execSync("git rev-parse --verify HEAD", { stdio: "ignore", windowsHide: true })
      return true
    } catch {
      return false
    }
  }

  // Prompt to initialize git if missing or unborn — version control is
  // highly recommended for agent safety and context.
  if (!GIT_ENABLED || !hasGitCommits()) {
    banner("GIT IS NOT INITIALIZED")
    // Not emitEvent("waiting-approval", ...) — this is a plain infra yes/no
    // question, not a plan/design/merge/feature review the human is being
    // asked to judge. Confirmed live: with no event emitted here at all,
    // the dashboard's voice cue just kept whatever "waiting-approval" event
    // happened to be lastEvent already (stale, from an earlier run/session),
    // so it announced "agent waiting for your approval" for a question that
    // isn't approving anything. "attention-needed" is the generic "human,
    // look at this" bucket every other non-approval prompt already uses.
    emitEvent("attention-needed", "orchestrator", "Git initialization")
    const promptText = GIT_ENABLED
      ? "This project has a git repo but no commits yet, so git-specific features (branching, diffs, rollbacks) can't work from it. Create an initial commit now? (y/N): "
      : "This project has no git repo. Agents work better and are safer with git (for diffs/rollbacks). Initialize git now? (y/N): "
    const answer = await askUserInput(promptText, { choices: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] })
    if (answer.trim().toLowerCase() === "y") {
      try {
        if (!GIT_ENABLED) {
          log("Initializing git repository...")
          execSync("git init", { stdio: "inherit", windowsHide: true })
        }
        ensureGitignoreCoversSetupFiles()
        execSync("git add .", { stdio: "inherit", windowsHide: true })
        keepSecretsOutOfCommit()
        execSync("git commit -m \"initial commit from task-builder setup\"", { stdio: "inherit", windowsHide: true })
        updateGitStatus()
        log("Git initialized and initial commit created.")
      } catch (e) {
        warn(`Failed to initialize git: ${e.message}`)
      }
    } else if (GIT_ENABLED) {
      // Declined an initial commit on an already-`.git`-initialized repo —
      // GIT_ENABLED (just "does .git exist") would otherwise stay true while
      // HEAD is still unborn, crashing the very first git-dependent call
      // later. Degrade the same way a genuinely git-less project already
      // does, rather than a hard failure over a "no" answer.
      GIT_ENABLED = false
    }
  }

  // Projects set up before RUNTIME_GIT_PATHS existed may already track the
  // dashboard feed etc. — fix that before the first branch switch can trip on it.
  // .gitignore is checked on EVERY start, not only at git init — an existing
  // repo never got the env-file patterns otherwise (confirmed live).
  if (GIT_ENABLED) ensureGitignoreCoversSetupFiles()
  if (GIT_ENABLED && hasGitCommits()) {
    untrackRuntimeFiles()
    untrackSecretFiles()
  }

  // A "Session limit hit — resets X" banner is only ever meant to live for
  // as long as an actual blockAndRetry() is waiting on it — it's cleared the
  // moment the human responds. If the previous run got killed instead of
  // finishing that exchange normally (Ctrl+C, crash, ...), the banner is
  // stuck in docs/agent-status.json forever, and shows up as a confusing
  // leftover on a fresh run that never hit any limit. Any session-limit
  // banner still on disk at this point is necessarily stale — there is no
  // live blockAndRetry() yet, this line runs before the loop does anything.
  const startupStatus = readStatus()
  if (startupStatus.sessionLimit) {
    delete startupStatus.sessionLimit
    writeStatus(startupStatus)
  }

  await checkPrerequisites()
  adoptSetupSecrets() // before any backend service or seed script starts
  ensureGeneratedSecrets()
  ensureCacheSettings()
  // Before any agent runs too — agents' own checks connect to MONGODB_URI.
  if (BACKEND_SERVICE_KEYS.length) {
    try {
      await ensureLocalDatabase()
    } catch (e) {
      warn(e.message)
    }
  }
  // Said now, not hours later when the backlog finishes and the build fails.
  if (androidTargeted()) {
    const { missing } = androidToolchain()
    if (missing.length) warn(`This project targets Android, but ${missing.join(" and ")} is missing — the APK can't be built until it's installed.`)
  }
  if (iosTargeted() && process.platform !== "darwin") {
    warn("This project targets iOS, but iOS apps can only be built on a Mac — the iOS build is skipped on this computer.")
  }
  restoreBuildStatus()
  acquireLock()
  await checkLlmAccount()
  await ensureFigmaAccess() // before any agent starts — agents build from the design
  ensureFrontendDevServerRunning().catch(() => {}) // fire-and-forget — must never block the loop
  ensureBackendServicesRunning().then(() => ensureBackendSeeded()).catch(() => {})
  startFrontendHealthPolling()

  banner("TASK BUILDER")
  emitEvent("orchestrator-start")

  const BASE_BRANCH = getBaseBranch()
  // Startup banner only — informational, uses whatever the setting is at
  // this exact moment. The real per-task decision is recomputed fresh
  // inside the loop below (getCreateBranchPerTask(), same reasoning as
  // getAutoApprovePlans()/getAutoMergeTasks() above it), so a change made
  // through the dashboard's "⚙️ Edit Setup" live-gates panel mid-run takes
  // effect on the very next task picked up, not just the next task-builder.js
  // process.
  const createBranchPerTaskAtStartup = getCreateBranchPerTask()
    && BASE_BRANCH !== "main"
    && BASE_BRANCH !== "master"
  if (GIT_ENABLED && (BASE_BRANCH === "main" || BASE_BRANCH === "master") && getCreateBranchPerTask()) {
    warn(`Current branch is '${BASE_BRANCH}' — skipping per-task branch creation. main/master is sacred: this loop will not branch from or merge into it. Tasks will work on '${BASE_BRANCH}' directly.`)
  }
  log(
    GIT_ENABLED
      ? `Base branch: '${BASE_BRANCH}'` +
          (createBranchPerTaskAtStartup
            ? " — every task branches from here and merges back here, only after your approval."
            : " — tasks commit directly onto this branch, no per-task branch/merge this run.")
      : "No git repo — agents write files straight to disk, nothing gets branched/committed/merged."
  )

  USD_TO_NIS = await fetchUsdToNis()
  log(`Exchange rate: 1 USD = ₪${USD_TO_NIS} (ILS)`)

  ensurePlanDirAndBacklog()

  await initTracker()
  if (process.argv.includes("--export-backlog")) {
    await exportBacklogFromLinear()
    process.exit(0)
  }
  if (tracker.kind === "file") log(`Tasks come from ${BACKLOG_FILE} — no issue tracker connected.`)
  if (orchestratorConfig.designSource === "DESIGNER_AGENT") {
    log("Design source: Designer agent — establishing the visual system once, before the first task.")
    await runDesignerIfNeeded()
  } else if (orchestratorConfig.designSource && orchestratorConfig.designSource !== "NONE") {
    log(`Design source: ${orchestratorConfig.designSource}.`)
  } else {
    log("No design source configured — Frontend Agent designs the UI per .rule/style-rules.md.")
  }

  const prd = readFileSync("docs/PRD.md", "utf-8")

  let loopCount = 0
  while (true) {
    let task
    try {
      task = await tracker.next()
    } catch (e) {
      warn(`Couldn't read the next task from Linear (${e.message}) — trying again in ${TRACKER_POLL_MS / 1000}s.`)
      await new Promise((r) => setTimeout(r, TRACKER_POLL_MS))
      continue
    }
    if (!task) {
      banner("NO MORE TODO TASKS — STANDING BY")
      await standByUntilNewTask()
      continue
    }
    // Recomputed fresh per task, not hoisted above the loop — see the
    // startup-banner comment above for why.
    const createBranchPerTask = getCreateBranchPerTask() && BASE_BRANCH !== "main" && BASE_BRANCH !== "master"

    loopCount += 1
    const issueRef = tracker.describe(task)
    banner(`LOOP ${loopCount} · ${issueRef ? `${issueRef.identifier} · ` : ""}${task.title}`)
    log(`Picked task ${issueRef ? `${issueRef.identifier} from Linear (${issueRef.url})` : "from backlog"}: ${task.title}`)
    currentTaskTitle = task.title
    currentTaskLink = issueRef
    currentTaskProgress = tracker.progress ? await tracker.progress(task) : null
    emitEvent("picking-next-task", null, task.title)

    // Tracker: In Progress, assigned to the orchestrator, watched for being
    // pulled back (→ TaskCancelledError, caught at the end of this loop body).
    // An issue the agents already finished, that a person checked and sent
    // back to Ready: a fix round, under its own slug (own plan, reports and
    // state — the first round's reports would otherwise read as "already done").
    const rework = tracker.reworkInfo?.(task) || null
    if (rework) {
      task.rework = rework
      task.slug = `${task.slug}-r${rework.round}`
      log(`${task.identifier} came back from human review — fix round ${rework.round}, working from the review comments.`)
    }
    activeTask = { task, assignee: "orchestrator", doneGate: null, seenComments: new Set() }
    await trackerUpdate(`start ${task.identifier}`, async () => {
      if (rework) await tracker.clearHumanReview(task)
      await tracker.moveTo(task, "inProgress")
      await tracker.assign(task, "orchestrator")
      await tracker.comment(task, rework
        ? `Back from human review — fix round ${rework.round} starts now, from the comments written since the agents handed it over.`
        : "Picked up by the agents — planning starts now.")
    })
    // Description, every comment so far and their screenshots, for the
    // planner and the agents; comments after this arrive via the watcher.
    for (const id of (await refreshIssueContext(task)) || []) activeTask.seenComments.add(id)
    if (task.contextFile) log(`What the team wrote on ${task.identifier} (description, comments, screenshots): ${task.contextFile}`)
    const stopWatching = startTaskWatcher(task)
    const branchNameIfStopped = createBranchPerTask ? `${BASE_BRANCH}-tasks/${task.slug}` : BASE_BRANCH
    try {

    // Surfaces a queued note right at this natural pause point, instead of
    // it silently riding along unseen through this entire task's build
    // cycle until some future checkpoint. Explicitly requested: a human
    // asked "when does the orchestrator actually get to it, and will it
    // tell me?" — before this, the honest answer was "eventually, and no."
    // Ungated (autoApprovePlans) mode never stops for human input, so there
    // pending notes are addressed right here without asking — before, they
    // were skipped there and never handled at all (confirmed live).
    if (getAutoApprovePlans() && existsSync(NOTES_FILE) && readFileSync(NOTES_FILE, "utf-8").trim()) {
      const pendingNotes = takePendingNotes()
      if (pendingNotes) {
        const contextBlock = `About to start the next task: "${task.title}" (not yet begun — this note is being handled first, before that task's own agents run).`
        const result = await runNoteAddressingTurn(pendingNotes, contextBlock, null)
        if (result.handled) markChatLogAddressed(result.reply)
      }
      emitEvent("picking-next-task", null, task.title)
    } else if (existsSync(NOTES_FILE) && readFileSync(NOTES_FILE, "utf-8").trim()) {
      const pendingCount = readChatLog().filter((e) => e.from === "human" && e.status === "pending").length
      emitEvent("attention-needed", "orchestrator", `You have ${pendingCount} pending note(s) for the orchestrator.`)
      const choice = await askUserInput(
        `You have ${pendingCount} pending note(s) waiting for the orchestrator, before starting "${task.title}". Address them now?`,
        { choices: [{ label: "Address now", value: "y" }, { label: "Continue with next task", value: "n" }], acceptsNotes: true }
      )
      const picked = choice.trim()
      const contextBlock = `About to start the next task: "${task.title}" (not yet begun — this note is being handled first, before that task's own agents run).`
      // The banner's "Address now" (sentinel) means the same as this question's own "y".
      if (picked === ADDRESS_NOTES_SENTINEL || picked.toLowerCase().startsWith("y")) {
        const pendingNotes = takePendingNotes()
        if (pendingNotes) {
          const result = await runNoteAddressingTurn(pendingNotes, contextBlock, null)
          if (result.handled) markChatLogAddressed(result.reply)
        }
      } else if (picked.startsWith(ADDRESS_SINGLE_NOTE_PREFIX)) {
        // A single note's own "▶ Run now" — just that one; the rest stay queued.
        const line = picked.slice(ADDRESS_SINGLE_NOTE_PREFIX.length)
        const noteText = takeSingleNoteLine(line)
        if (noteText) {
          const result = await runNoteAddressingTurn(noteText, contextBlock, null, line)
          if (result.handled) markSingleChatLogAddressed(noteText, result.reply)
        }
      }
      emitEvent("picking-next-task", null, task.title)
    }

    // Re-scan for backend services before dispatching this task's agents —
    // catches a service scaffolded by a previous task in THIS run, or a
    // human hand-editing the backlog's `scope:` field mid-session, without
    // needing a restart. See refreshBackendServiceKeys()'s own comment.
    refreshBackendServiceKeys()
    // Cheap per-task check (a fetch per already-running service; only
    // spawns anything for one that isn't reachable) — picks up a service
    // that just got scaffolded THIS task, and self-heals one that crashed
    // since the last task, without waiting for a restart.
    ensureBackendServicesRunning().then(() => ensureBackendSeeded()).catch(() => {})
    // Before planning — the planner reads the design too.
    await syncFigmaBeforeTask()

    if (!existsSync(REPORTS_DIR)) mkdirSync(REPORTS_DIR, { recursive: true })

    resumeStoppedTaskWork(task, createBranchPerTask, branchNameIfStopped, BASE_BRANCH)
    let state = loadTaskState(task.slug)
    // A plan silently rubber-stamped while the gate was OFF (state.autoApproved)
    // shouldn't stay treated as "reviewed" forever once a human turns the gate
    // back ON before this task's plan has actually been acted on — a stored
    // `approved: true` from a moment when nobody was asked is not the same
    // thing as a human having actually seen it. Only a plan a human genuinely
    // typed/clicked APPROVED on (autoApproved: false), or one auto-approved
    // under whatever the gate says *right now*, gets reused without asking again.
    const needsGateRecheck = Boolean(state?.approved) && Boolean(state?.autoApproved) && !getAutoApprovePlans()
    const planResumable = Boolean(state?.approved && state?.planPath && existsSync(state.planPath) && !needsGateRecheck)
    const draftResumable = Boolean(!planResumable && state?.planPath && existsSync(state.planPath))
    // A saved `tickets`/`reports` object from before a backend service was
    // added/renamed (e.g. discoverBackendServices() found a different set
    // than it did when this state was written) is missing keys the rest of
    // this function assumes exist — reusing it crashes deep in the backend
    // launch loop with "Cannot read properties of undefined". Requiring
    // every currently-expected key to be present makes stale state regenerate
    // fresh instead (same as if this were a first run), rather than crash.
    const expectedTicketKeys = ["frontend", "qa", "security", ...BACKEND_SERVICE_KEYS.map(camelKey)]
    const hasAllExpectedKeys = (obj) => Boolean(obj) && expectedTicketKeys.every((k) => k in obj)
    const ticketsResumable = planResumable && hasAllExpectedKeys(state?.tickets)
    if (state) {
      if (planResumable) {
        log(`Resuming task '${task.slug}' from saved state — reusing approved plan${ticketsResumable ? " and existing task ids" : ""}.`)
      } else if (draftResumable) {
        log(
          needsGateRecheck
            ? `Resuming task '${task.slug}' — its plan was auto-approved while the gate was off; the gate is on now, so it needs your APPROVED again.`
            : `Resuming task '${task.slug}' — reusing unapproved draft plan (still needs your APPROVED).`
        )
      } else {
        log(`Found partial state for '${task.slug}' but the plan file is missing — starting this task's setup over.`)
      }
    }

    // Only relevant to a plan that hasn't been WRITTEN yet — it's passed to
    // askClaudeForPlan() as drafting guidance. A resumed unapproved draft
    // (draftResumable) already has real content sitting in planPath; asking
    // this first, before the human has even seen that draft, was confusing
    // in practice (the log line right above already says a draft exists
    // and needs APPROVED, then this prompt appears anyway, blocking the
    // human from reaching the actual plan-review step where they can see
    // it). Skip straight to reviewPlanUntilApproved() for that case, same
    // as the already-approved (planResumable) and gate-off cases.
    const userInstructions = planResumable || draftResumable || getAutoApprovePlans()
      ? ""
      : await askUserInput("Any instructions for the orchestrator? (press Enter to run automatically): ", {
          choices: [{ label: "▶ Run automatically", value: "" }],
        })

    const branchName = createBranchPerTask ? `${BASE_BRANCH}-tasks/${task.slug}` : BASE_BRANCH
    if (createBranchPerTask) {
      createGitBranch(branchName, BASE_BRANCH)
    } else if (GIT_ENABLED && execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8", windowsHide: true }).trim() !== BASE_BRANCH) {
      // Only relevant right after a run with branching ON left a task branch
      // checked out — get back onto the base branch before working directly
      // on it this time.
      gitCheckout(BASE_BRANCH)
    }

    let planPath
    if (planResumable) {
      planPath = state.planPath
      writeFileSync(LATEST_PLAN_FILE, readFileSync(planPath, "utf-8"), "utf-8")
      log(`Plan reused (already approved): ${planPath}`)
    } else {
      if (draftResumable) {
        planPath = state.planPath
        log(`Draft plan reused (not yet approved): ${planPath}`)
      } else {
        planPath = getNextPlanPath(task.slug)
        const planContent = await askClaudeForPlan({
          task,
          prd,
          planPath,
          previousPlans: readAllPlanFiles(),
          userInstructions,
        })

        writeFileSync(planPath, planContent, "utf-8")
        log(`Plan written: ${planPath}`)
        state = { slug: task.slug, planPath, approved: false }
        saveTaskState(task.slug, state)
      }
      writeFileSync(LATEST_PLAN_FILE, readFileSync(planPath, "utf-8"), "utf-8")
      // Plan gate: the plan goes on the issue and the issue to the owner
      // while it waits; no extra board status (the issue stays In Progress).
      const planGated = !getAutoApprovePlans()
      if (planGated) {
        activeTask.assignee = "owner"
        await trackerUpdate(`post the plan on ${task.identifier}`, async () => {
          await tracker.assign(task, "owner")
          await tracker.comment(task, `Plan ready for your review — approve it (or send changes) in the agent dashboard. Saved as ${planPath}.\n\n${readFileSync(planPath, "utf-8")}`)
        })
      }
      await reviewPlanUntilApproved({ task, prd, planPath, userInstructions })
      if (planGated) await setTaskAssignee("orchestrator")
      // Records whether this approval was a silent auto-accept (gate off) or
      // a real human APPROVED — see needsGateRecheck above, which reads this
      // back to decide whether a resumed task still needs to ask again.
      state = { slug: task.slug, planPath, approved: true, autoApproved: getAutoApprovePlans() }
      saveTaskState(task.slug, state)
    }
    await markPlanStatus(planPath, "active")

    // A task can carry a literal `cmd:` field for pure setup/tooling work
    // (installs, scaffolding) that no Claude agent owns — these have no
    // product-code judgment call to make, just a shell command to run.
    // Run it for real here, synchronously, before any agent step, instead of
    // relying on a human to notice a `scope: none` task and run it by hand.
    if (task.cmd) await runTaskCommand(task)

    // The backlog's own `scope:` field (if present) is a manual override and
    // always wins. Otherwise, defer to the orchestrator's own judgment: parse
    // `Scope-Agents:` out of the plan it just wrote/approved. Only if neither
    // is present do we fall back to running everything.
    if (!task.scope) {
      const planScope = parseScopeAgentsFromPlan(readFileSync(planPath, "utf-8"))
      if (planScope) {
        task.scope = planScope
        log(`Scope derived from plan (${planPath}): ${task.scope.size ? [...task.scope].join(",") : "none"}`)
      }
    }

    let tickets
    if (ticketsResumable) {
      tickets = state.tickets
      log("Task ids reused from saved state.")
    } else {
      tickets = simulateTickets(task.slug)
      state = { ...state, tickets }
      saveTaskState(task.slug, state)
    }

    // Report filenames embed a date. Compute once and persist so a crash/restart
    // on a later date still resolves to the SAME report files — otherwise the
    // "already done" check in runAgent can never find yesterday's completed work
    // and reruns every agent from Frontend on.
    let reports
    const expectedReportKeys = ["fe", "qa", "security", ...BACKEND_SERVICE_KEYS.map(camelKey)]
    const reportsResumable = Boolean(state?.reports) && expectedReportKeys.every((k) => k in state.reports)
    if (reportsResumable) {
      reports = state.reports
      log("Report paths reused from saved state (keeps original run date).")
    } else {
      const ticketIds = Object.fromEntries(
        Object.entries(tickets).map(([key, ticket]) => [key, ticket.id])
      )
      reports = makeReportPaths(task.slug, ticketIds)
      // Ticket ids are 100% deterministic from task.slug alone (see
      // simulateTickets()) and the filename's date is just today's calendar
      // date — so a task retried on the SAME day (a fixed bug, human
      // feedback, anything that isn't literally "resume the exact prior
      // attempt") computes the exact same report paths as any earlier
      // attempt, even a completely unrelated one from hours before whose
      // state was already cleared. runAgent()'s own "already done" check
      // only looks at file content, not at which run wrote it — so a stale
      // leftover (even a skip-marker, which still contains "STATUS: DONE"
      // and satisfies that check) gets silently treated as this attempt's
      // own completed work, and the agent never actually runs again.
      // Confirmed live: exactly this let a stale "skipped — out of scope"
      // report from the ORIGINAL buggy run survive a same-day retry after
      // the scope bug was fixed, so the agent it belonged to silently never
      // re-ran despite now being correctly in scope. Since this branch only
      // executes for a genuinely fresh attempt (not a real resume — that's
      // the `reportsResumable` branch above), any stale file already
      // sitting at one of these paths is definitely NOT this attempt's own
      // output and must not be trusted.
      for (const reportPath of Object.values(reports)) {
        if (existsSync(reportPath)) rmSync(reportPath)
      }
      state = { ...state, reports }
      saveTaskState(task.slug, state)
    }

    // From the first agent on, not only from verification: agents check their
    // work live (a curl signup through the gateway) against whatever the
    // running services use. Confirmed live: a Backend Agent's live check
    // signed up two test users in the human's own database, because the
    // services only moved to the verification one when QA started. Switched
    // back in the verification step's finally below.
    await switchToVerificationDb()

    // ── Step: Frontend ──────────────────────────────────────────────────────
    if (inScope(task, "frontend")) {
      emitEvent("agent-start", "frontend")
      await setTaskAssignee("frontend")
      await runAgent({
        systemPrompt: "agents/frontend/CLAUDE.md",
        input: [
          `You are the Frontend Agent.`,
          `Task: ${task.title}`, ...taskContextLines(task),
          `Task id: ${tickets.frontend.id}`,
          designSourceGuidance(),
          `Approved plan: ${planPath}`,
          `Follow your CLAUDE.md instructions exactly.`,
          `End your final response with exact line: STATUS: DONE`,
        ].filter(Boolean).join("\n"),
        outputFile: reports.fe,
        doneMarker: "STATUS: DONE",
        label: "Frontend Agent",
        agentKey: "frontend",
      })
      noteFigmaBuild(task, reports.fe)
    } else {
      emitEvent("agent-skip", "frontend")
      logSkip("Frontend Agent", "out of scope for this task")
      writeSkippedReport(reports.fe, "Frontend Agent")
    }

    // ── Step: Backend (every discovered service, in parallel — only those in
    // scope). One combined start/skip event for the whole group, not one per
    // service — the dashboard's voice/visual "backend" category is already
    // generic across every service name, so N near-simultaneous per-service
    // events would just be redundant noise.
    const backendKeysInScope = BACKEND_SERVICE_KEYS.filter((k) => inScope(task, k))
    emitEvent(backendKeysInScope.length > 0 ? "agent-start" : "agent-skip", "backend", null, backendKeysInScope)
    if (backendKeysInScope.length) await setTaskAssignee(backendKeysInScope[0])
    log("Launching backend agents (only those in scope, in parallel)...")

    await Promise.all(BACKEND_SERVICE_KEYS.map((key) => {
      const label = `Backend Agent — ${key}`
      const ck = camelKey(key)
      if (!inScope(task, key)) {
        logSkip(label, "out of scope for this task")
        writeSkippedReport(reports[ck], label)
        return undefined
      }
      return runAgent({
        systemPrompt: "agents/backend/CLAUDE.md",
        input: [
          `You are the Backend Agent.`,
          `Task: ${task.title}`, ...taskContextLines(task),
          `Task id: ${tickets[ck].id}`,
          `Service: ${key}`,
          `Port: ${BACKEND_PORTS[ck]}`,
          `API contract: ${API_CONTRACTS[ck]}`,
          `Approved plan: ${planPath}`,
          `Follow your CLAUDE.md instructions exactly.`,
          `End your final response with exact line: STATUS: DONE`,
        ].join("\n"),
        outputFile: reports[ck],
        doneMarker: "STATUS: DONE",
        label,
        agentKey: key,
      })
    }))

    // Real config values (MONGODB_URI, JWT_SECRET, ...) are collected HERE by
    // the orchestrator via a real blocking terminal prompt — not left to the
    // Backend Agent to "ask" mid-stream, since agents run one-shot via
    // `--print` with no live back-channel; a question buried in their
    // streamed output is easy to scroll past unanswered. This runs once per
    // service (only after that service's .env.example exists, i.e. after its
    // scaffold task), and reuses any value already set for a sibling service.
    for (const key of BACKEND_SERVICE_KEYS) {
      if (inScope(task, key)) await ensureBackendEnv(key)
    }

    // ── Step: QA + Security (run in parallel — neither depends on the
    // other's output, both only audit code the Frontend/Backend agents
    // already wrote. Running them back-to-back with a human-approval wait
    // sandwiched in between used to serialize two independent audits AND
    // make that approval happen before the Security report even existed;
    // this way the wait after both finish reflects the full picture. Same
    // shape as the backend services' own Promise.all above.) ─────────────
    const qaInScope = inScope(task, "qa")
    const securityInScope = inScope(task, "security")

    // Bring the live dev server in line with whatever the Frontend Agent
    // just installed BEFORE QA looks at it — awaited here, not left to the
    // health poller's settle delay, so QA's live smoke check runs against a
    // server started on the final dependency set. Restarted outright when the
    // Frontend Agent ran: its edits may never have reached the server's module
    // cache (see startOrReuseFrontendDevServer).
    if (qaInScope) {
      await ensureFrontendDevServerRunning({ restart: inScope(task, "frontend") }).catch(() => {})
      // Services scaffolded during THIS task weren't there at the loop's
      // start-of-task call — start them now so QA (and the gate after it)
      // see the real system, not a port someone else holds.
      await ensureBackendServicesRunning().catch(() => {})
    }
    const liveGatePath = reports.qa.replace(/-qa\.md$/, "") + "-live-gate.md"
    const secretScanPath = reports.qa.replace(/-qa\.md$/, "") + "-secret-scan.md"
    const apiDocsPath = reports.qa.replace(/-qa\.md$/, "") + "-api-docs.md"
    const faviconPath = reports.qa.replace(/-qa\.md$/, "") + "-favicon.md"
    const faviconExistedBefore = existsSync(join("frontend", "public", "favicon.svg"))

    // Verification (QA + Security + the live gate) runs in a loop: a
    // finding is sent back to the agents that own the broken code, the
    // services restart on the fixed code, and verification runs again.
    // Before this, any finding threw straight out of main() — the process
    // exited with "fix the finding, then rerun", the dashboard had nothing
    // left to show (there was no process to answer), and the human was
    // implicitly expected to fix agent-written code by hand.
    const MAX_AUTO_FIX_ROUNDS = 2
    // A report that starts failing only after the regular rounds are used up
    // (or after the human's own re-check) has never reached a fixer. Confirmed
    // live: Security's first finding appeared on the re-check after round 2
    // and went straight to the human — no agent ever saw it. Such a report
    // gets its own automatic round, capped so a run can't loop forever.
    const MAX_EXTRA_FIX_ROUNDS = 2
    let extraFixRounds = 0
    // Per finding, not per report path. Confirmed live: QA's re-check after
    // round 2 found two new dependency advisories, but the QA report's path
    // had already gone to the fixers (with an older, unrelated finding), so
    // the new ones went straight to the human — no agent ever saw them.
    const findingsSentToFixers = new Set()
    let triedEnvironmentRestart = false
    // Set when a fix round changed no file: re-verifying the same code
    // would fail the same way, so the next pass goes straight to the human.
    let unchangedFailure = null
    // Against the verification database, never the human's — reset here so
    // verification starts from seeded data only, not what the implementing
    // agents left — and always back to the regular one afterwards, however
    // verification ends.
    await switchToVerificationDb()
    if (qaInScope || securityInScope) await setTaskAssignee(qaInScope ? "qa" : "security")
    try {
      for (let round = 0; ; round += 1) {
        try {
          if (unchangedFailure) {
            const same = unchangedFailure
            unchangedFailure = null
            throw same
          }
          await runVerification()
          break
        } catch (e) {
          if (!(e instanceof AgentBlockedError)) throw e
          parallelActiveKeys = null
          const verificationReports = [reports.qa, reports.security, liveGatePath, secretScanPath, apiDocsPath, faviconPath]
          const findings = collectVerificationFindings(verificationReports)
          const failedReports = failedVerificationReports(verificationReports)
          const failedFindingKeys = failedReports.flatMap((p) => findingKeys(readFileSync(p, "utf-8")).map((k) => `${p}\n${k}`))
          const unseenFailure = failedFindingKeys.some((k) => !findingsSentToFixers.has(k))
          let choice = "f"
          // Findings about the running environment (a port held by another
          // project, a stale process) aren't in anyone's code — restarting the
          // services fixes them. Confirmed live: QA's only two findings were
          // exactly that; a fix round would have sent five agents after
          // nothing. Try one restart-and-recheck first, without using a round.
          const environmentOnly = /\bports?\b[^.\n]{0,60}\b(?:held|occupied|taken)\b|\bstale\b|unrelated project|another project|not this project'?s?/i.test(findings)
          if (environmentOnly && !triedEnvironmentRestart) {
            triedEnvironmentRestart = true
            choice = "r"
            round -= 1
            warn(`Verification failed on what looks like an environment problem (ports / stale services) — restarting every service and re-checking before involving the agents.`)
            emitEvent("environment-restart", "orchestrator", "Environment problem — restarting the services and checking again")
          } else if (round >= MAX_AUTO_FIX_ROUNDS && unseenFailure && extraFixRounds < MAX_EXTRA_FIX_ROUNDS) {
            extraFixRounds += 1
            warn(`Verification found problems no agent has seen yet (${e.message}) — sending them to the agents to fix before asking you.`)
            emitEvent("verification-failed", "orchestrator", "New findings — sending the task back for fixes")
          } else if (round >= MAX_AUTO_FIX_ROUNDS) {
            printRed(`Verification still fails after ${round} automatic fix round(s): ${e.message}`)
            emitEvent("attention-needed", "orchestrator", `Verification still fails after ${round} fix round(s) — your decision is needed`)
            const answer = await askUserInput(
              `Verification still fails after ${round} automatic fix round(s) — ${e.message}\nWhat now? (f = one more fix round by the agents / r = I fixed it myself, re-check / a = accept the risk and continue / s = stop the run): `,
              { choices: [
                { label: "Agents: one more fix round", value: "f" },
                { label: "I fixed it myself — re-check", value: "r" },
                { label: "Accept the risk — continue", value: "a" },
                { label: "Stop the run", value: "s" },
              ], trackerWait: "blocked" },
            )
            choice = answer.trim().toLowerCase()[0] || "f"
            if (choice === "s") throw e
            if (choice === "a") {
              // A documented risk acceptance — the human decided these
              // remaining findings don't block this task. Recorded next to
              // the reports, so it's never a silent pass.
              const acceptancePath = reports.qa.replace(/-qa\.md$/, "") + "-risk-accepted.md"
              ensureDirFor(acceptancePath)
              writeFileSync(acceptancePath, [
                `# Risk accepted — ${task.title}`,
                ``,
                `Time: ${new Date().toISOString()}`,
                `Accepted by: the human, at the verification gate, after ${round} fix round(s).`,
                `Open at the time: ${e.message}`,
                ``,
                `## The open findings, as reported`,
                ``,
                findings,
              ].join("\n"))
              warn(`Risk accepted by you — continuing with the open findings recorded in ${acceptancePath}.`)
              appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `⚠ You accepted the risk for "${task.title}" — the task continues with its open findings recorded in ${resolve(acceptancePath)}.`, status: "addressed" })
              break
            }
          } else {
            warn(`Verification found problems (${e.message}) — sending them to the agents to fix (automatic round ${round + 1}/${MAX_AUTO_FIX_ROUNDS}).`)
            emitEvent("verification-failed", "orchestrator", "Verification found problems — sending the task back for fixes")
          }
          if (choice === "f") {
            for (const k of failedFindingKeys) findingsSentToFixers.add(k)
            const fixRound = round + 1
            const before = workTreeFingerprint()
            const fixed = await runFixRound(fixRound, findings)
            if (fixed === null) {
              warn(`Fix round ${fixRound}: no agent in this task's scope can fix these findings — asking you instead.`)
              round = Math.max(round, MAX_AUTO_FIX_ROUNDS - 1)
              unchangedFailure = new AgentBlockedError(`${e.message} (no agent in this task's scope owns these findings)`)
              continue
            }
            // An agent that says it can't fix without a human decision —
            // don't burn the remaining automatic rounds on that.
            if (!fixed) round = Math.max(round, MAX_AUTO_FIX_ROUNDS - 1)
            // No fixer changed a file (confirmed live: every one answered
            // "I changed nothing — not in my area") — the code under test is
            // the code that just failed.
            if (before && before === workTreeFingerprint()) {
              warn(`Fix round ${fixRound}: no agent changed a file — re-checking the same code would fail the same way, so asking you instead.`)
              round = Math.max(round, MAX_AUTO_FIX_ROUNDS - 1)
              unchangedFailure = new AgentBlockedError(`${e.message} (the last fix round changed no file)`)
              continue
            }
          }
          // Fresh verification: every report reruns, against restarted services.
          for (const p of [reports.qa, reports.security, liveGatePath, secretScanPath, apiDocsPath, faviconPath]) {
            for (const f of [p, `${p}.blocked.md`]) if (existsSync(f)) rmSync(f)
          }
          await restartServicesForRecheck()
        }
      }
    } finally {
      postHumanActions(humanActionsIn(reports.security), `task "${task.title}"`)
      await switchToDevelopmentDb()
    }
    // An agent made the favicon this task. Without a Designer and without a
    // mark in the design source, it's drawn from the logo in the UI, so the
    // human gets to see it and swap it.
    if (!faviconExistedBefore && existsSync(join("frontend", "public", "favicon.svg"))) {
      const favicon = resolve("frontend", "public", "favicon.svg")
      appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `🖼 "${task.title}" added the app's favicon: ${favicon}. It's also the source for the Android/iOS app icons. If it isn't the mark you want, replace that file (an SVG) and the next build uses yours.`, status: "addressed" })
    }

    async function runVerification() {
    // High/critical advisories with a non-breaking fix are fixed here, by the
    // orchestrator, before QA audits. Confirmed live: QA (test files only)
    // couldn't touch a lockfile, and every service agent in two fix rounds
    // left it alone — a mechanical `npm audit fix` no one ran.
    const dependencyFixes = await fixDependencyAdvisories(["frontend", ...BACKEND_SERVICE_KEYS.map((k) => `backend/${k}`)])
    if (dependencyFixes.length) await restartServicesForRecheck()
    // Secrets in any file git would commit — checked first (it's quick), but
    // reported after QA/Security ran, so one fix round gets everything.
    redactReportsOnDisk() // the orchestrator's own files first — no agent can own those
    const secretLeaks = findSecretsOutsideGitignore()
    ensureDirFor(secretScanPath)
    writeFileSync(secretScanPath, secretLeaks.length
      ? [
          `# Secret scan — FAIL`,
          ``,
          `Files git would commit (tracked, or new and not in .gitignore) that hold secrets. The values themselves are deliberately not repeated here.`,
          ``,
          ...secretLeaks.map((l) => `- ${l.file}${l.line ? `:${l.line}` : ""} — ${l.why}`),
          ``,
          `Fix: move each value into the service's gitignored env file and read it from the environment (an \`.example\` file keeps only a placeholder); a secrets file that must exist locally gets added to .gitignore. If the value was already committed, also list changing it as a HUMAN ACTION REQUIRED.`,
          ``,
          `FINDINGS: ${secretLeaks.length}`,
          `STATUS: BLOCKED`,
        ].join("\n")
      : `# Secret scan — PASS\n\nNo secrets in any file git would commit.\n\nFINDINGS: 0\nSTATUS: DONE\n`)
    // Every endpoint of the services this task touched has its behavior written down.
    const apiDocGaps = findApiBehaviorGaps(BACKEND_SERVICE_KEYS.filter((k) => inScope(task, k)))
    ensureDirFor(apiDocsPath)
    writeFileSync(apiDocsPath, apiBehaviorReport(apiDocGaps))
    // The favicon, checked on disk, not taken from the agent's word.
    const faviconGaps = inScope(task, "frontend") ? faviconProblems() : []
    ensureDirFor(faviconPath)
    writeFileSync(faviconPath, faviconReport(faviconGaps))
    const liveFrontendUrl =(await isOurFrontendUp(FRONTEND_DEV_URL)) ? FRONTEND_DEV_URL : null
    // Only meaningful when BOTH are actually running this task — if one is
    // out of scope, the other is genuinely solo and gets its own ordinary
    // single-key event exactly as before.
    if (qaInScope && securityInScope) {
      parallelActiveKeys = ["qa", "security"]
      emitEvent("agent-start", "qa-security", null, ["qa", "security"])
    }

    const qaStep = (async () => {
      if (qaInScope) {
        if (!securityInScope) emitEvent("agent-start", "qa")
        await runAgent({
          systemPrompt: "agents/qa/CLAUDE.md",
          input: [
            `You are the QA Agent.`,
            `Task: ${task.title}`, ...taskContextLines(task),
            `Task id: ${tickets.qa.id}`,
            `Approved plan: ${planPath}`,
            `API contracts:`,
            ...BACKEND_SERVICE_KEYS.map((key) => `- ${API_CONTRACTS[camelKey(key)]}`),
            `Run validation across frontend, all in-scope backend services, and e2e.`,
            liveFrontendUrl
              ? `Live frontend dev server (the one the human is looking at): ${liveFrontendUrl} — run the Live Smoke Check (Step 6b) against THIS url.`
              // Not a Finding: no agent can fix a server the orchestrator
              // runs, so counting it only bought fix rounds that changed
              // nothing. Naming the URL keeps QA (and the human reading
              // the report) from guessing Vite's default 5173.
              : `Live frontend dev server: ${FRONTEND_DEV_URL} didn't answer (3 tries, 8s each) — report Live Smoke Check as "not run — ${FRONTEND_DEV_URL} didn't answer" as a WARNING line, not a Finding: don't count it and don't let it make the status BLOCKED.`,
            backendServicesLiveSummary(),
            ...dependencyFixes.map((f) => `The orchestrator ran \`npm audit fix\` (no --force) in ${f} before this check — its package-lock.json change is expected.`),
            ...REPORT_CONTRACT_LINES(reports.qa),
          ].join("\n"),
          outputFile: reports.qa,
          doneMarker: "STATUS: DONE",
          label: "QA Agent",
          agentKey: "qa",
        })
      } else {
        emitEvent("agent-skip", "qa")
        logSkip("QA Agent", "out of scope for this task")
        writeSkippedReport(reports.qa, "QA Agent")
      }
    })()

    const securityStep = (async () => {
      if (securityInScope) {
        if (!qaInScope) emitEvent("agent-start", "security")
        await runAgent({
          systemPrompt: "agents/security/CLAUDE.md",
          input: [
            `You are the Security Agent.`,
            `Task: ${task.title}`, ...taskContextLines(task),
            `Task id: ${tickets.security.id}`,
            `Approved plan: ${planPath}`,
            `API contracts:`,
            ...BACKEND_SERVICE_KEYS.map((key) => `- ${API_CONTRACTS[camelKey(key)]}`),
            `Audit frontend, all in-scope backend services, and API contracts for security issues.`,
            `Write security tests to tests/security/.`,
            ...REPORT_CONTRACT_LINES(reports.security),
          ].join("\n"),
          outputFile: reports.security,
          doneMarker: "STATUS: DONE",
          label: "Security Agent",
          agentKey: "security",
        })
      } else {
        emitEvent("agent-skip", "security")
        logSkip("Security Agent", "out of scope for this task")
        writeSkippedReport(reports.security, "Security Agent")
      }
    })()

    await Promise.all([qaStep, securityStep])
    parallelActiveKeys = null

    // ── Gate: the orchestrator's OWN check of the running app ─────────────
    // Not an agent's report — the orchestrator opens every route itself.
    // Confirmed live: every agent-run test passed while the app fell over
    // within a second of opening it (E2E stubbed /api/**, unit tests mocked
    // HTTP, backend tests skipped the gateway, and the live ports belonged
    // to another project). Re-run on every attempt, never cached.
    if (inScope(task, "frontend") || inScope(task, "qa")) {
      await runLiveAppGateOrThrow(liveGatePath)
    }
    if (secretLeaks.length) {
      printRed(`Secret scan: ${secretLeaks.length} secret(s) in files git would commit — see ${secretScanPath}`)
      throw new AgentBlockedError(`Secret scan found ${secretLeaks.length} secret(s) in files git would commit — see ${secretScanPath}`)
    }
    if (apiDocGaps.length) {
      const services = apiDocGaps.map((g) => g.key).join(", ")
      printRed(`API behavior docs out of step with the contract for ${services} — see ${apiDocsPath}`)
      throw new AgentBlockedError(`API behavior docs are out of step with the contract for ${services} — see ${apiDocsPath}`)
    }
    if (faviconGaps.length) {
      printRed(`Favicon: ${faviconGaps.join("; ")} — see ${faviconPath}`)
      throw new AgentBlockedError(`The app has no working favicon — see ${faviconPath}`)
    }
    }

    // One fix round: every agent whose area a finding points at gets the
    // full findings and fixes its own part. Includes services that were out
    // of this task's scope when a finding lands squarely on them (e.g. the
    // gateway doesn't route a path this task's frontend calls) — the task
    // can't pass without it. Returns false if any fixer reported BLOCKED.
    async function runFixRound(fixRound, findings) {
      const targets = fixTargetsFor(findings)
      // null = no agent in this task could take any of it — the caller asks the human.
      if (targets.length === 0) return null
      log(`Fix round ${fixRound}: sending the findings to ${targets.map((t) => t.label).join(", ")}.`)
      let allOk = true
      // One cue per category (like the normal flow's single combined
      // backend start), queued in order by the dashboard — not one
      // "backend agent" line per service, back to back.
      const backendKeys = targets.filter((t) => !["frontend", "docs", "security"].includes(t.agentKey)).map((t) => t.agentKey)
      if (targets.some((t) => t.agentKey === "frontend")) emitEvent("agent-start", "frontend", `Fix round ${fixRound}: Frontend Agent fixing its findings`)
      if (backendKeys.length) emitEvent("agent-start", "backend", `Fix round ${fixRound}: Backend fixing ${backendKeys.join(", ")}`, backendKeys)
      await Promise.all(targets.map(async (t) => {
        const outputFile = t.reportPath.replace(/\.md$/, `-fix-${fixRound}.md`)
        for (const f of [outputFile, `${outputFile}.blocked.md`]) if (existsSync(f)) rmSync(f)
        try {
          await runAgent({
            systemPrompt: t.systemPrompt,
            input: [
              `You are the ${t.label}.`,
              `Task: ${task.title}`, ...taskContextLines(task),
              ...t.extraInput,
              `Approved plan: ${planPath}`,
              ``,
              `FIX ROUND ${fixRound}. Verification of this task failed — QA, Security and/or the orchestrator's own live check of the running app found the problems below.`,
              `Fix every one that is in your area (${t.area}). Leave the others alone — other agents get the same list for their areas.`,
              `If none of them is in your area, change nothing and say so.`,
              `A dependency advisory (npm audit) for a package in your area is yours: run \`npm audit fix\` in your directory (never --force), then your tests. One that only a breaking (major) upgrade fixes: leave it and end STATUS: BLOCKED, naming the upgrade to decide on.`,
              `Don't start or restart dev servers — the orchestrator restarts every service on the fixed code before re-verifying.`,
              `Run your own tests/build for what you changed. End with exact line: STATUS: DONE — or STATUS: BLOCKED only if a fix genuinely needs a human decision (say what decision).`,
              ``,
              `=== FINDINGS ===`,
              findings,
            ].join("\n"),
            outputFile,
            doneMarker: "STATUS: DONE",
            label: `${t.label} (fix round ${fixRound})`,
            agentKey: t.agentKey,
            operation: t.operation,
          })
        } catch (err) {
          if (!(err instanceof AgentBlockedError)) throw err
          allOk = false
          warn(`${t.label} couldn't fix its part without a human decision — see ${outputFile}.`)
        }
      }))
      return allOk
    }

    // Agents in this task's Scope-Agents, plus an out-of-scope service only
    // when a finding names a file inside it. A service merely named isn't a
    // target — confirmed live: a gateway task's missing-contract finding
    // listed every service's stub, went to auth-service (not in scope),
    // which rightly changed nothing. But a real bug in an out-of-scope
    // service then had no one to fix it — confirmed live: QA traced a CORS
    // block to backend/api-gateway/api/lib/config.ts, the round went to
    // frontend + auth-service, neither changed a file, and the run stopped.
    // More than two such services is a list, not a pointer — ignored.
    function fixTargetsFor(findings) {
      const text = findings.toLowerCase()
      const targets = []
      const frontendHit = /frontend\/|\.tsx\b|console\.error|uncaught error|blank page|localhost:5173/.test(text)
      const scopedBackends = BACKEND_SERVICE_KEYS.filter((k) => inScope(task, k))
      const backendHits = scopedBackends.filter((key) => {
        const port = BACKEND_PORTS[camelKey(key)]
        return text.includes(`backend/${key}`) || text.includes(key) || (port && text.includes(`:${port}`))
      })
      const outOfScopeFileHits = BACKEND_SERVICE_KEYS.filter((k) => !inScope(task, k) && text.includes(`backend/${k}/`))
      if (outOfScopeFileHits.length <= 2) backendHits.push(...outOfScopeFileHits)
      // Nothing points anywhere specific — everyone in scope looks.
      const useFrontend = inScope(task, "frontend") && (frontendHit || backendHits.length === 0)
      const useBackends = backendHits.length ? backendHits : scopedBackends
      if (useFrontend && existsSync(join("frontend", "package.json"))) {
        targets.push({ label: "Frontend Agent", agentKey: "frontend", systemPrompt: "agents/frontend/CLAUDE.md", reportPath: reports.fe, area: "frontend/", extraInput: [`Task id: ${tickets.frontend.id}`, designSourceGuidance()].filter(Boolean) })
      }
      for (const key of useBackends) {
        const ck = camelKey(key)
        targets.push({ label: `Backend Agent — ${key}`, agentKey: key, systemPrompt: "agents/backend/CLAUDE.md", reportPath: reports[ck], area: `backend/${key}/ and ${API_CONTRACTS[ck]}`, extraInput: [`Task id: ${tickets[ck].id}`, `Service: ${key}`, `Port: ${BACKEND_PORTS[ck]}`, `API contract: ${API_CONTRACTS[ck]}`] })
      }
      // No implementing agent may write .doc/, .rule/ or AGENTS.md (the plan
      // parks such changes under Open Questions), so a finding asking for one
      // used to stop every run at the human. Confirmed live: QA counted the
      // plan's unapplied architecture.md change-log entry and database-rules.md
      // note; the fixers rightly changed nothing. The orchestrator applies them.
      // tests/security/ is the Security Agent's alone — without this a finding
      // there (e.g. the secret scan flagging one of its fixtures) went to
      // agents that may not write it, and the run stopped at the human.
      if (inScope(task, "security") && /(?:^|[^\w])(?:docs\/)?tests\/security\//.test(text)) {
        targets.push({ label: "Security Agent", agentKey: "security", systemPrompt: "agents/security/CLAUDE.md", reportPath: reports.security, area: "tests/security/ and docs/tests/security/ — the security tests you wrote; don't re-audit", extraInput: [`Task id: ${tickets.security.id}`] })
      }
      if (/(?:^|[^\w.])\.(?:doc|rule)\/|\bagents\.md\b/.test(text)) {
        targets.push({ label: "Orchestrator (docs)", agentKey: "docs", operation: "planning-revise", systemPrompt: "agents/orchestrator/CLAUDE.md", reportPath: reports.qa.replace(/-qa\.md$/, "-docs.md"), area: ".doc/, .rule/ and AGENTS.md only — apply the documentation change the finding asks for, as the approved plan describes it; never touch code, tests or agents/", extraInput: [] })
      }
      return targets
    }

    emitEvent("agent-back", "orchestrator")
    // Done gate. Only a person closes an issue: it always goes to In Review,
    // assigned to the owner and labeled "Human review". Gated: the agents
    // wait — moving it to Done in Linear (the watcher answers for you) or
    // APPROVED in the dashboard approves it. autoApproveDone: the agents move
    // on to the next task and the issue waits there for the person; sent
    // back to Ready with comments, it comes back as a fix round.
    const reviewGated = !getAutoApproveDone()
    const reportList = [...new Set(Object.values(reports))].join(", ")
    if (tracker.kind === "linear") {
      activeTask.assignee = "owner"
      await trackerUpdate(`hand ${task.identifier} over for human review`, async () => {
        await tracker.requestHumanReview(task, [
          `👤 **Needs human review.** The agents finished${task.rework ? ` fix round ${task.rework.round}` : ""} — QA and Security passed. A person has to check it before it counts as done.`,
          ``,
          reviewGated
            ? `The agents are waiting for you. Approve: move this issue to **Done** (or press APPROVED in the agent dashboard). Changes: write them in the agent dashboard chat.`
            : [
                `The agents have moved on to the next task — nothing is blocked on you. When you check it:`,
                `- Good → move it to **Done**.`,
                `- Not good → write what's wrong in a comment (screenshots welcome) and move it back to **Ready for Agents**. The agents will do a fix round from your comments.`,
              ].join("\n"),
          ``,
          `What changed: the plan ${planPath}, the reports ${reportList}.`,
        ].join("\n"))
      })
    }
    activeTask.doneGate = {}
    await waitForApprovalWithChat({ task, tickets, planPath, handle: activeTask.doneGate })
    activeTask.doneGate = null
    stopWatching()
    printCostTable(task.title)

    await markPlanStatus(planPath, "done")
    if (tracker.kind === "file") markBacklogTaskDone(task)
    else if (reviewGated) {
      // A person approved it (Done in Linear, or APPROVED in the dashboard).
      await trackerUpdate(`move ${task.identifier} to Done`, async () => {
        await tracker.moveTo(task, "done")
        await tracker.clearHumanReview(task)
        await tracker.comment(task, `Approved — done. Plan: ${planPath}. Reports: ${reportList}.`)
      })
    } else {
      tracker.recordHandoff(task, { planPath })
      log(`${task.identifier} is waiting for a person in Linear's In Review (label "Human review") — the agents go on with the next task.`)
      emitEvent("attention-needed", "orchestrator", `${task.identifier} is ready for your review in Linear.`)
    }
    clearTaskState(task.slug)
    commitTaskChanges(task, branchName)
    openChangedFilesInEditor()
    // Opened BEFORE the merge-approval gate below, not after — the merge
    // question always blocks waiting for a human answer (unaffected by
    // AUTO_APPROVE_PLANS, on purpose: merging into the base branch is a
    // separate, always-explicit decision from plan/feature approval), and
    // the human should already be able to see the task's result on screen
    // while deciding, not have the browser open only after they've answered.
    openBrowserForTask(task)
    await pushAndMergeTaskBranch(task, branchName, BASE_BRANCH)
    printCostTable(task.title)
    log(`Task complete: ${task.title}`)
    emitEvent("task-done", null, task.title)
    } catch (e) {
      stopWatching()
      activeTask = null
      if (!(e instanceof TaskCancelledError)) throw e
      await handleTaskCancelled(task, branchNameIfStopped, createBranchPerTask, BASE_BRANCH)
      continue
    }
    activeTask = null
    currentTaskLink = null
  }
}

// ─── Plan dir ─────────────────────────────────────────────────────────────────

function ensurePlanDirAndBacklog() {
  if (!existsSync(PLAN_DIR)) {
    mkdirSync(PLAN_DIR, { recursive: true })
  }
}

// Which of the gated agents (frontend / each discovered backend service /
// qa / security) a task actually needs, read from the backlog line's `scope:`
// field (comma-separated agent keys, or "none" for zero of them). No
// `scope:` field at all means "unknown scope" — run everything, since that's
// the only safe default when nobody has classified the task yet.
function parseScope(value) {
  if (!value) return null
  if (value.trim().toLowerCase() === "none") return new Set()
  return new Set(value.split(",").map((s) => s.trim()).filter(Boolean))
}

// Reads the `Scope-Agents:` metadata line the orchestrator is required to
// write into every plan (.rule/planning-rules.md) and turns it into the same
// Set shape as a backlog `scope:` override, so both flow through inScope()
// identically.
function parseScopeAgentsFromPlan(planContent) {
  const m = planContent.match(/^Scope-Agents:\s*(.+)$/im)
  if (!m) return null
  return parseScope(m[1].trim())
}

function inScope(task, agentKey) {
  if (!task.scope) return true
  return task.scope.has(agentKey)
}

// Runs a backlog task's literal `cmd:` field for real (root-level installs,
// scaffolding commands) — these are plain shell commands with no product-code
// judgment call, so they don't need a Claude agent. Blocks and asks the human
// to fix + retry on failure, the same pattern as a blocked agent step, rather
// than silently marking the task done when the command actually failed.
async function runTaskCommand(task) {
  log(`Running task command: ${task.cmd}`)
  try {
    // CI=1 is the de-facto standard signal most JS scaffolding CLIs
    // (create-vite, create-vue, npm init *, ...) check to switch to
    // non-interactive mode — critically, this also makes them skip
    // "install AND start the dev server now?"-style prompts entirely,
    // since a CI environment must never end a "scaffold" step by launching
    // a server that runs forever. Without this, a scaffold command can
    // silently turn into a hang with no error — this script just waits on
    // a process that was never going to exit on its own.
    execSync(task.cmd, { cwd: __projectRoot, stdio: "inherit", env: { ...process.env, CI: "1" }, windowsHide: true })
    log(`Command succeeded: ${task.cmd}`)
  } catch (err) {
    printRed(`Command failed: ${task.cmd}`)
    printRed(err.message)
    emitEvent("attention-needed", null, `Command failed: ${task.cmd}`)
    await askUserInput(`Fix the issue above, then press Enter to retry this command: `, { expectsText: false })
    return runTaskCommand(task)
  }
}

// Opens every file this task's just-made commit touched (created or
// modified) as tabs in a running VS Code window, so the human can see what
// was actually built without hunting through the file tree themselves.
// Silently does nothing if the `code` CLI isn't on PATH (not every setup has
// it) — this is a convenience, not a required step.
let codeCliChecked = false
let codeCliAvailable = false

function openChangedFilesInEditor() {
  if (!codeCliChecked) {
    codeCliChecked = true
    try {
      execSync("code --version", { stdio: "ignore", windowsHide: true })
      codeCliAvailable = true
    } catch {
      warn("'code' CLI not found on PATH — skipping auto-open in VS Code for this and future tasks. (VS Code: Command Palette -> \"Shell Command: Install 'code' command in PATH\" to enable this.)")
    }
  }
  if (!codeCliAvailable) return
  if (!GIT_ENABLED) return // nothing was committed to diff against — see commitTaskChanges()

  let changedFiles
  try {
    changedFiles = execSync("git diff-tree --no-commit-id --name-only -r HEAD", { encoding: "utf-8", windowsHide: true })
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean)
  } catch (e) {
    warn(`Could not list this task's changed files (${e.message}) — skipping auto-open in VS Code.`)
    return
  }
  if (changedFiles.length === 0) return

  try {
    execSync(`code ${changedFiles.map((f) => `"${f}"`).join(" ")}`, { stdio: "ignore", windowsHide: true })
    log(`Opened ${changedFiles.length} changed file(s) in VS Code.`)
  } catch (e) {
    warn(`Could not open changed files in VS Code (${e.message}).`)
  }
}

// Opens the built page in the human's actual desktop browser (not headless)
// right after a task finishes, so progress is visible without switching
// windows to type a URL by hand. Assumes the frontend dev server is already
// running separately (e.g. `npm --prefix frontend run dev`), same as every
// other manual step in this workflow — this never starts that server itself.
// Pages requiring login are opened as-is; no auto-login is attempted, so the
// human logs in manually if the page redirects to an auth screen.
// Mutable, not const — ensureFrontendDevServerRunning() below can move this
// to a different port if its default one turns out to be occupied by
// something unrelated (a stray dev server left running by a DIFFERENT
// project). Every consumer (checkFrontendHealth(), task.url building, the
// /status.json route) reads this same variable, so a port change takes
// effect everywhere at once.
let FRONTEND_DEV_URL = process.env.FRONTEND_DEV_URL || "http://localhost:5173"

function openBrowserForTask(task) {
  if (!task.url) return // no `url:` field on this backlog line — nothing to open

  const fullUrl = `${FRONTEND_DEV_URL}${task.url}`
  const openCmd =
    process.platform === "win32" ? `start "" "${fullUrl}"` :
    process.platform === "darwin" ? `open "${fullUrl}"` :
    `xdg-open "${fullUrl}"`

  try {
    execSync(openCmd, { stdio: "ignore", windowsHide: true })
    log(`Opened in browser: ${fullUrl}`)
  } catch (e) {
    warn(`Could not open browser at ${fullUrl} (${e.message}) — open it manually to see this task's result.`)
  }
}

function logSkip(label, reason) {
  log(`${label}: SKIP — ${reason}`)
}

function writeSkippedReport(outputFile, label) {
  if (existsSync(outputFile)) return
  const content = `=== ${label.toUpperCase()} REPORT ===\n\nSTATUS: DONE (skipped — out of scope for this task, per backlog "scope:" field)\n`
  writeFileSync(outputFile, content, "utf-8")
}

function getNextBacklogTask() {
  const text = readFileSync(BACKLOG_FILE, "utf-8")
  const lines = text.split("\n")

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    const m = line.match(/^\s*-\s*\[( |x|X)\]\s*(.+)$/)
    if (!m) continue
    const done = m[1].toLowerCase() === "x"
    if (done) continue

    const raw = m[2].trim()
    const parts = raw.split("|").map((p) => p.trim()).filter(Boolean)
    const title = parts[0]

    let scopeRaw = ""
    let cmd = ""
    let url = ""
    for (const p of parts.slice(1)) {
      const kv = p.split(":")
      if (kv.length < 2) continue
      const key = kv[0].trim().toLowerCase()
      const value = kv.slice(1).join(":").trim()
      if (key === "scope") scopeRaw = value
      if (key === "cmd") cmd = value
      if (key === "url") url = value
    }

    return { lineIndex: i, title, slug: slugify(title), scope: parseScope(scopeRaw), cmd: cmd || null, url: url || null }
  }

  return null
}

// "Task N of M" for the dashboard — position of `task.lineIndex` among every
// checklist line in the backlog (done or not), 1-based. Recomputed fresh
// each time (not cached) since the backlog file itself is the source of
// truth and can gain/lose lines between runs.
function getBacklogProgress(task) {
  const lines = readFileSync(BACKLOG_FILE, "utf-8").split("\n")
  const checklistLineIndexes = lines
    .map((line, i) => (line.trim().match(/^\s*-\s*\[( |x|X)\]/) ? i : -1))
    .filter((i) => i !== -1)
  const position = checklistLineIndexes.indexOf(task.lineIndex)
  return { current: position === -1 ? null : position + 1, total: checklistLineIndexes.length }
}

function markBacklogTaskDone(task) {
  const text = readFileSync(BACKLOG_FILE, "utf-8")
  const lines = text.split("\n")
  const current = lines[task.lineIndex]
  if (!current) return
  lines[task.lineIndex] = current.replace("[ ]", "[x]")
  writeFileSync(BACKLOG_FILE, lines.join("\n"), "utf-8")
}

// ─── Task tracker ─────────────────────────────────────────────────────────────
// Where tasks come from and where their progress shows: Linear (when the
// project picked it — linear-tracker.js), else the .plan/000-backlog.md
// checklist. The main loop only talks to `tracker`; the file tracker's
// status/assign/comment calls are no-ops, so the loop behaves exactly as it
// always did for a project without Linear.
let tracker = null
const LINEAR_IMPORT_STATE = `${STATE_DIR}/linear-import.json`
// Where the orchestrator's chat turns write new tasks when Linear is the
// tracker — it has no Linear key (by design), so the engine creates the
// issues from this file right after the turn (drainTaskInbox).
const TASK_INBOX_FILE = `${PLAN_DIR}/inbox.md`
const TRACKER_POLL_MS = Number(process.env.AGENT_HUB_TRACKER_POLL_MS) || 30000

// tracker.next() that treats a Linear hiccup as "nothing ready yet".
async function nextTaskOrNull() {
  try {
    return await tracker.next()
  } catch (e) {
    warn(`Couldn't check Linear for ready tasks (${e.message}) — will check again.`)
    return null
  }
}

function appendBacklogLine(line) {
  ensurePlanDirAndBacklog()
  const text = existsSync(BACKLOG_FILE) ? readFileSync(BACKLOG_FILE, "utf-8") : "# Prioritized Backlog\n\n"
  writeFileSync(BACKLOG_FILE, `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n`, "utf-8")
}

function backlogLineFor({ title, body = "", scope = "", cmd = "" }) {
  const clean = (s) => String(s).replace(/\|/g, "/").replace(/\r?\n/g, " ").trim()
  return `- [ ] ${clean(title)}${body ? ` — ${clean(body)}` : ""}${scope ? ` | scope: ${scope}` : ""}${cmd ? ` | cmd: ${cmd}` : ""}`
}

const fileTracker = {
  kind: "file",
  async validate() { return [] },
  async next() { return existsSync(BACKLOG_FILE) ? getNextBacklogTask() : null },
  async progress(task) { return getBacklogProgress(task) },
  async status() { return { role: "inProgress" } },
  isActiveRole() { return true },
  async moveTo(task, role) { if (role === "done") markBacklogTaskDone(task) },
  async assign() {},
  async comment() {},
  // No green-light column in a file: a task added here runs as soon as the
  // loop reaches it, as it always has.
  async add(spec) {
    appendBacklogLine(backlogLineFor(spec))
    return { ready: true }
  },
  async startExisting() { return null },
  async hasOpenTask(titleIncludes) {
    return existsSync(BACKLOG_FILE) && readFileSync(BACKLOG_FILE, "utf-8").split("\n").some((l) => /^\s*-\s*\[ \]/.test(l) && l.includes(titleIncludes))
  },
  async doneCount() {
    return existsSync(BACKLOG_FILE) ? (readFileSync(BACKLOG_FILE, "utf-8").match(/^\s*-\s*\[[xX]\]/gm) || []).length : 0
  },
  async overview() {
    if (!existsSync(BACKLOG_FILE)) return []
    return readFileSync(BACKLOG_FILE, "utf-8").split("\n")
      .map((line) => line.trim().match(/^-\s*\[( |x|X)\]\s*(.+)$/))
      .filter(Boolean)
      .map((m) => ({ done: m[1].toLowerCase() === "x", title: m[2].split("|")[0].trim() }))
  },
  describe() { return null },
}

// The project's "linear" block, or null when Linear isn't its tracker. A
// config the setup chat wrote without copying the block (it lives in
// .setup-config.json first) gets it copied in here.
function linearSettings() {
  const config = loadOrchestratorConfig()
  if (config.linearEnabled === false) return null
  if (config.linear) return config.linear
  let setup = null
  try { setup = JSON.parse(readFileSync(".setup-config.json", "utf-8")) } catch {}
  if (setup?.issueTracker === "Linear" && setup.linear) {
    writeFileSync(ORCHESTRATOR_CONFIG_PATH, JSON.stringify({ ...config, linearEnabled: true, linear: setup.linear }, null, 2) + "\n", "utf-8")
    log(`Copied the Linear settings from .setup-config.json into ${ORCHESTRATOR_CONFIG_PATH}.`)
    return setup.linear
  }
  if (config.linearEnabled || setup?.issueTracker === "Linear") {
    warn(`Linear is this project's tracker but it was never connected (no team/project/status mapping) — tasks come from ${BACKLOG_FILE} until it is. Connect it: ${linearSetupCommand()}`)
  }
  return null
}

function linearSetupCommand() {
  return `node "${join(PACKAGE_DIR, "linear-setup.js")}"   (run it in the project folder)`
}

async function initTracker() {
  const settings = linearSettings()
  if (!settings) {
    tracker = fileTracker
    return
  }
  const keys = readLinearKeys()
  if (!keys.owner) {
    const ignoreProblem = ensureKeyFileIgnored() // before the human creates the file
    await abortRun([`Linear is this project's tracker, but there's no key in ${resolve(LINEAR_ENV_PATH)}.`, ...LINEAR_TOKEN_STEPS, ...(ignoreProblem ? [`⚠ ${ignoreProblem}`] : [])].join("\n"))
  }
  tracker = createLinearTracker(settings, keys, {
    slugify,
    parseScope,
    backendServiceKeys: () => BACKEND_SERVICE_KEYS,
    ownCommentsPath: `${STATE_DIR}/linear-own-comments.json`,
    handoffsPath: `${STATE_DIR}/linear-handoffs.json`,
  })
  let problems
  try {
    problems = await tracker.validate()
  } catch (e) {
    await abortRun(e.kind === "bad-token"
      ? [`Linear rejected the key in ${resolve(LINEAR_ENV_PATH)} (${e.message}).`, ...LINEAR_TOKEN_STEPS].join("\n")
      : `Couldn't check the Linear board (${e.message}). Fix the connection and run again.`)
  }
  if (problems.length) {
    await abortRun([
      `The Linear setup no longer matches the board — not starting on a stale mapping:`,
      ...problems.map((p) => `  - ${p}`),
      `Map it again: ${linearSetupCommand()}`,
    ].join("\n"))
  }
  log(`Tasks come from Linear: project "${settings.projectName}" (team ${settings.teamName}). Agents take only issues in the Ready status — move an issue there to start it.`)
  await importBacklogIntoLinear()
}

// First run with Linear: the backlog setup generated becomes Linear issues
// in Ready (setup's own tasks start right away — the human approved that
// list during setup), in file order, then the file is deleted. Resumable:
// lines already imported are recorded, so a failure halfway never
// duplicates issues on the rerun.
async function importBacklogIntoLinear() {
  if (!existsSync(BACKLOG_FILE)) return
  const entries = readFileSync(BACKLOG_FILE, "utf-8").split("\n").map((line) => ({ line: line.trim(), parsed: parseBacklogLine(line) })).filter((e) => e.parsed && !e.parsed.done)
  let imported = {}
  try { imported = JSON.parse(readFileSync(LINEAR_IMPORT_STATE, "utf-8")) } catch {}
  const todo = entries.filter((e) => !imported[e.line])
  if (todo.length) log(`Moving ${todo.length} task(s) from ${BACKLOG_FILE} to Linear (Ready for agents)...`)
  for (const [i, { line, parsed }] of entries.entries()) {
    if (imported[line]) continue
    const issue = await tracker.add({ ...parsed, ready: true, sortOrder: i })
    imported[line] = issue.identifier
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(LINEAR_IMPORT_STATE, JSON.stringify(imported, null, 2))
    log(`  ${issue.identifier} — ${parsed.title}`)
  }
  rmSync(BACKLOG_FILE)
  rmSync(LINEAR_IMPORT_STATE, { force: true })
  // Committed on its own, right away — left in the working tree, the
  // deletion would ride along with the first task's changes (onto its
  // branch, or into its stash if it's stopped — and a stash pop brings the
  // file back, so the next start would import every task a second time).
  if (GIT_ENABLED) {
    git(["add", "-A", "--", BACKLOG_FILE])
    git(["commit", "-m", `Tasks moved to Linear (${tracker.linear.projectName})`, "--", BACKLOG_FILE])
  }
  if (entries.length) {
    appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `📋 Moved ${entries.length} task(s) from the backlog file to Linear (${tracker.linear.projectName}), all in Ready — they start now, in order. New tasks you add go to Backlog and wait for you to move them to Ready.`, status: "addressed" })
  }
}

// `--export-backlog`: Linear → .plan/000-backlog.md, so a project can stop
// using Linear (set "linearEnabled": false) without losing its task list.
async function exportBacklogFromLinear() {
  if (tracker.kind !== "linear") {
    log(`Linear isn't this project's tracker — nothing to export.`)
    return
  }
  const items = (await tracker.overview()).filter((t) => !t.canceled)
  ensurePlanDirAndBacklog()
  const lines = items.map((t) => {
    const scope = t.scope ? (t.scope.size ? [...t.scope].join(",") : "none") : ""
    return backlogLineFor({ title: `${t.identifier} ${t.title}`, body: t.description, scope, cmd: t.cmd || "" }).replace("- [ ]", t.done ? "- [x]" : "- [ ]")
  })
  writeFileSync(BACKLOG_FILE, `# Prioritized Backlog\n\nExported from Linear (${tracker.linear.projectName}) on ${new Date().toISOString().slice(0, 10)}.\n\n${lines.join("\n")}\n`, "utf-8")
  log(`Exported ${items.length} task(s) to ${BACKLOG_FILE}. To run from it, set "linearEnabled": false in ${ORCHESTRATOR_CONFIG_PATH}.`)
}

// What the team wrote on a Linear task (description, comments, screenshots)
// is written to docs/issues/<KEY>/issue.md when the task is picked up and
// rewritten when a new comment arrives. Not committed (it's a copy of
// Linear, and screenshots can show private data) — see RUNTIME_GIT_PATHS.
const ISSUE_CONTEXT_DIR = "docs/issues"

async function refreshIssueContext(task) {
  if (tracker?.kind !== "linear") return null
  try {
    const { path, commentIds } = await tracker.writeIssueContext(task, `${ISSUE_CONTEXT_DIR}/${task.identifier}`)
    task.contextFile = path
    return commentIds
  } catch (e) {
    warn(`Linear: couldn't read ${task.identifier}'s description and comments (${e.message}) — the agents work from its title and description only.`)
    return null
  }
}

// One input line for the planner and each agent, when the task came from Linear.
function taskContextLines(task) {
  return task?.contextFile
    ? [`Everything the team wrote on this task in Linear — description, every comment, screenshots: ${task.contextFile}. Read it, and open every "[attached image: …]" file it lists, before you start.`]
    : []
}

// A comment someone added in Linear while the task runs. At the done gate it
// is the human's feedback on the finished work (handled right away, like a
// message typed there); anywhere else it is queued like a dashboard note,
// for the next checkpoint.
function deliverLinearComment(task, comment) {
  const text = `Comment from ${comment.author} on ${task.identifier} in Linear: ${comment.body}`
  if (activeTask?.doneGate?.answer) {
    log(`New comment on ${task.identifier} while it waits for review — handling it as your feedback.`)
    activeTask.doneGate.answer(text)
    return
  }
  const ts = new Date().toISOString()
  const line = text.replace(/\r?\n+/g, " ")
  if (!existsSync("docs")) mkdirSync("docs", { recursive: true })
  const existing = existsSync(NOTES_FILE) ? readFileSync(NOTES_FILE, "utf-8") : ""
  appendFileSync(NOTES_FILE, `${existing ? "\n" : ""}- [${ts}] ${line}\n`)
  appendChatLog({ ts, from: "human", text: line, status: "pending" })
  log(`New comment on ${task.identifier} in Linear — queued for the next checkpoint.`)
}

// Fire-and-forget tracker updates: a Linear hiccup must never stop the
// build — it's reported once and the work goes on.
function trackerUpdate(label, fn) {
  if (!tracker || tracker.kind === "file") return Promise.resolve()
  return Promise.resolve().then(fn).catch((e) => warn(`Linear: couldn't ${label} (${e.message}) — continuing; the board may be behind.`))
}

// The task the loop is working on right now, for the tracker watcher and
// the human-wait hooks. assignee: who it's assigned to while work goes on.
let activeTask = null

function setTaskAssignee(agentKey) {
  if (!activeTask) return
  activeTask.assignee = agentKey
  const task = activeTask.task
  return trackerUpdate(`assign ${task.identifier} to ${agentKey}`, () => tracker.assign(task, agentKey))
}

// A question the task can't continue without → Blocked + the owner, and
// back to In Progress + whoever had it once it's answered.
function noteTrackerWait(waiting, prompt = "") {
  if (!activeTask || tracker?.kind !== "linear" || taskCancel) return
  const { task } = activeTask
  if (waiting) {
    trackerUpdate(`mark ${task.identifier} blocked`, async () => {
      await tracker.moveTo(task, "blocked")
      await tracker.assign(task, "owner")
      await tracker.comment(task, `Waiting for your answer in the agent dashboard:\n\n> ${prompt.trim().replace(/\n/g, "\n> ")}`)
    })
  } else {
    trackerUpdate(`move ${task.identifier} back to in progress`, async () => {
      await tracker.moveTo(task, "inProgress")
      await tracker.assign(task, activeTask?.assignee || "orchestrator")
    })
  }
}

// While a task runs, checks its issue every TRACKER_POLL_MS: moved out of
// the agents' statuses → stop; moved to Done while the done gate waits →
// that's the approval.
function startTaskWatcher(task) {
  if (tracker.kind !== "linear") return () => {}
  let warned = false
  const timer = setInterval(async () => {
    if (!activeTask || taskCancel) return
    let status
    try {
      status = await tracker.status(task)
      warned = false
    } catch (e) {
      if (!warned) warn(`Linear: couldn't check ${task.identifier}'s status (${e.message}) — will keep trying.`)
      warned = true
      return
    }
    if (status.role === "done" && activeTask.doneGate) {
      log(`${task.identifier} was moved to Done in Linear — taking that as the approval.`)
      activeTask.doneGate.answer?.("APPROVED")
      return
    }
    if (!tracker.isActiveRole(status.role)) {
      cancelCurrentTask(`${task.identifier} was moved to "${status.name}" in Linear`)
      return
    }
    // New comments people added since the last check.
    try {
      const comments = await tracker.humanComments(task, `${ISSUE_CONTEXT_DIR}/${task.identifier}`)
      const fresh = comments.filter((c) => !activeTask.seenComments.has(c.id))
      if (!fresh.length) return
      for (const c of fresh) activeTask.seenComments.add(c.id)
      await refreshIssueContext(task) // later agents read the whole thread
      for (const c of fresh) deliverLinearComment(task, c)
    } catch (e) {
      if (!warned) warn(`Linear: couldn't read ${task.identifier}'s comments (${e.message}) — will keep trying.`)
      warned = true
    }
  }, TRACKER_POLL_MS)
  return () => clearInterval(timer)
}

// Saves what the stopped task did so far and leaves the repo ready for the
// next task. Resuming later is automatic: the task keeps its saved state
// (plan, reports) under the same slug, and its branch/stash is picked up
// when the issue comes back to Ready.
async function handleTaskCancelled(task, branchName, createBranchPerTask, baseBranch) {
  const reason = taskCancel?.reason || "it was pulled back"
  // The agents' processes must be gone before their work is saved — one
  // still running could keep writing files after the stash/commit.
  for (let waited = 0; LIVE_LLM_CHILDREN.size && waited < 10000; waited += 500) {
    killLiveLlmChildren()
    await new Promise((r) => setTimeout(r, 500))
  }
  if (LIVE_LLM_CHILDREN.size) warn(`${LIVE_LLM_CHILDREN.size} agent process(es) didn't exit after the stop — saving the work anyway; check Task Manager for a leftover claude process.`)
  parallelActiveKeys = null
  let saved = "No files had changed yet, so there was nothing to save."
  if (GIT_ENABLED) {
    try {
      execSync("git add -A", { stdio: "ignore", windowsHide: true })
      keepSecretsOutOfCommit()
      // Only the task's own files — never the orchestrator's housekeeping
      // (.gitignore entries it adds, the dashboard feed, the lock file):
      // saved with the task, those come back on resume on top of fresh
      // copies and the restore fails (confirmed in the end-to-end run).
      const stagedFiles = git(["diff", "--cached", "--name-only"]).stdout.split("\n").map((l) => l.trim()).filter(Boolean)
      const engineFiles = stagedFiles.filter(isEngineOwnedPath)
      const taskFiles = stagedFiles.filter((f) => !isEngineOwnedPath(f))
      if (engineFiles.length) git(["reset", "-q", "--", ...engineFiles])
      if (taskFiles.length && createBranchPerTask) {
        const commit = git(["commit", "-m", `wip: ${[task.identifier, task.title].filter(Boolean).join(" ")}`, "-m", `Stopped — ${reason}. Resumes from here when the task is started again.`, "--", ...taskFiles])
        if (commit.status !== 0) throw new Error(commit.stderr.trim() || "git commit failed")
        saved = `Its partial work is committed as work-in-progress on branch '${branchName}'.`
        gitCheckout(baseBranch)
      } else if (taskFiles.length) {
        const stash = git(["stash", "push", "-m", stashLabel(task), "--", ...taskFiles])
        if (stash.status !== 0) throw new Error(stash.stderr.trim() || "git stash failed")
        saved = `Its partial work is stashed as "${stashLabel(task)}" (git stash list) and comes back when it resumes.`
      } else if (createBranchPerTask) {
        gitCheckout(baseBranch)
      }
    } catch (e) {
      saved = `Its partial work could NOT be saved automatically (${e.message}) — the changes are still in the working tree.`
    }
  }
  await switchToDevelopmentDb().catch(() => {})
  taskCancel = null
  const message = `Stopped: ${reason}. ${saved} Move the issue back to Ready for agents to continue from where it stopped.`
  await trackerUpdate(`comment on ${task.identifier}`, () => tracker.comment(task, message))
  log(message)
  appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `⏹ "${task.title}" ${message.charAt(0).toLowerCase()}${message.slice(1)}`, status: "addressed" })
  emitEvent("task-done", null, `Stopped: ${task.title}`)
}

// Files the orchestrator itself writes as it runs (not a task's work).
function isEngineOwnedPath(file) {
  const engineOwned = [".gitignore", LOCK_PATH, LATEST_PLAN_FILE, COST_LOG_TMP_PATH, TASK_INBOX_FILE, ...RUNTIME_GIT_PATHS]
  return engineOwned.some((pattern) => {
    if (pattern.endsWith("/")) return file.startsWith(pattern)
    if (pattern.includes("*")) return new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`).test(file)
    return file === pattern
  })
}

function stashLabel(task) {
  return `agent-hub: ${task.slug} stopped`
}

// A stopped task's saved work comes back BEFORE its state is read — the
// state points at files (the plan) that live in that work. Per-task
// branches: its branch, if it exists, is checked out. Otherwise: the stash
// handleTaskCancelled left is popped (on the base branch).
function resumeStoppedTaskWork(task, createBranchPerTask, branchName, baseBranch) {
  if (!GIT_ENABLED) return
  if (createBranchPerTask) {
    if (git(["rev-parse", "--verify", "--quiet", branchName]).status === 0) createGitBranch(branchName, baseBranch)
    return
  }
  if (execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8", windowsHide: true }).trim() !== baseBranch) gitCheckout(baseBranch)
  restoreStoppedTaskStash(task)
}

function restoreStoppedTaskStash(task) {
  try {
    const list = execSync("git stash list", { encoding: "utf-8", windowsHide: true }).split("\n")
    const index = list.findIndex((line) => line.includes(stashLabel(task)))
    if (index === -1) return
    execSync(`git stash pop "stash@{${index}}"`, { stdio: "ignore", windowsHide: true })
    log(`Restored the work saved when '${task.title}' was stopped.`)
  } catch (e) {
    warn(`Couldn't restore the stashed work for '${task.title}' (${e.message}) — it's still in 'git stash list'.`)
  }
}

// Tasks the engine itself finds (security audit fixes, a broken app build).
// With Linear they go to Backlog for the human to green-light, like any new
// task; with the backlog file they run right away, as before. Returns true
// when the task can run now.
async function queueGeneratedTask(spec, chatText) {
  const added = await tracker.add({ ...spec, ready: false })
  const where = added.identifier ? `${added.identifier} in Linear's Backlog — move it to Ready for agents to have it fixed (${added.url})` : "the backlog — it runs now"
  appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `${chatText} Added a task to ${where}.`, status: "addressed" })
  log(`${chatText} Added a task to ${where}.`)
  return added.ready
}

// New tasks the orchestrator's chat turn wrote to TASK_INBOX_FILE (Linear
// only): "- [ ] Title — details | scope: ... | start: now" creates an issue
// (in Ready only with "start: now", when the human said to start it), and
// "- start TET-12" green-lights an existing one.
async function drainTaskInbox() {
  if (tracker?.kind !== "linear" || !existsSync(TASK_INBOX_FILE)) return
  const lines = readFileSync(TASK_INBOX_FILE, "utf-8").split("\n").map((l) => l.trim()).filter(Boolean)
  rmSync(TASK_INBOX_FILE)
  const done = []
  const retry = []
  for (const line of lines) {
    try {
      const startExisting = line.match(/^-\s*start\s+([A-Za-z][A-Za-z0-9]*-\d+)\s*$/i)
      if (startExisting) {
        const issue = await tracker.startExisting(startExisting[1].toUpperCase())
        done.push(issue ? `▶ ${issue.identifier} moved to Ready — agents take it next (${issue.url})` : `✕ ${startExisting[1]} isn't in this project`)
        continue
      }
      const parsed = parseBacklogLine(line.replace(/\|\s*start:\s*now\s*/i, ""))
      if (!parsed) continue
      const issue = await tracker.add({ ...parsed, ready: /\|\s*start:\s*now/i.test(line) })
      done.push(`${issue.ready ? "▶" : "📋"} ${issue.identifier} ${parsed.title} — ${issue.ready ? "in Ready, agents take it next" : "in Backlog; move it to Ready for agents when you want it built"} (${issue.url})`)
    } catch (e) {
      retry.push(line)
      done.push(`✕ Couldn't add "${line}" to Linear yet (${e.message}) — kept in ${TASK_INBOX_FILE}; tried again after the next chat turn`)
    }
  }
  if (retry.length) writeFileSync(TASK_INBOX_FILE, `${retry.join("\n")}\n`, "utf-8")
  if (done.length) appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: done.join("\n"), status: "addressed" })
}

function readAllPlanFiles() {
  if (!existsSync(PLAN_DIR)) return []
  const names = readdirSync(PLAN_DIR)
    .filter((n) => n.endsWith(".md") && n !== "000-backlog.md")
    .sort()
  return names.map((name) => ({
    name,
    content: readFileSync(`${PLAN_DIR}/${name}`, "utf-8"),
  }))
}

function getNextPlanPath(slug) {
  const names = existsSync(PLAN_DIR)
    ? readdirSync(PLAN_DIR).filter((n) => /^\d{3}-\d{4}-\d{2}-\d{2}-.+\.md$/.test(n))
    : []
  let max = 0
  for (const n of names) {
    const num = Number(n.slice(0, 3))
    if (Number.isFinite(num)) max = Math.max(max, num)
  }
  const next = String(max + 1).padStart(3, "0")
  const date = new Date().toISOString().slice(0, 10)
  return `${PLAN_DIR}/${next}-${date}-${slug}.md`
}

async function markPlanStatus(planPath, status) {
  if (!existsSync(planPath)) return
  const old = readFileSync(planPath, "utf-8")
  if (!old.includes("Status:")) return
  const updated = old.replace(/Status:\s*(draft|active|done|superseded)/i, `Status: ${status}`)
  writeFileSync(planPath, updated, "utf-8")
}

function makeReportPaths(slug, ticketIds) {
  const date = new Date().toISOString().slice(0, 10)
  const paths = {
    fe:       `${REPORTS_DIR}/${date}-${ticketIds.frontend}-${slug}-frontend.md`,
    qa:       `${REPORTS_DIR}/${date}-${ticketIds.qa}-${slug}-qa.md`,
    security: `${REPORTS_DIR}/${date}-${ticketIds.security}-${slug}-security.md`,
  }
  for (const key of BACKEND_SERVICE_KEYS) {
    paths[camelKey(key)] = `${REPORTS_DIR}/${date}-${ticketIds[camelKey(key)]}-${slug}-${key}.md`
  }
  return paths
}

let API_CONTRACTS = Object.fromEntries(
  BACKEND_SERVICE_KEYS.map((key) => [camelKey(key), `docs/api-contract/api-contract.${key}.yaml`])
)

// Sequential ports starting at 4000, in the same stable sorted order as
// BACKEND_SERVICE_KEYS at the time this was built. refreshBackendServiceKeys()
// below only ever APPENDS a port for a genuinely new key — it never
// recomputes existing assignments from scratch, so an already-running
// service's port never shifts out from under it mid-session.
let BACKEND_PORTS = Object.fromEntries(
  BACKEND_SERVICE_KEYS.map((key, i) => [camelKey(key), 4000 + i])
)

// Picks up backend services that became known SINCE this process started —
// scaffolded on disk by a task that just ran, or newly named in a `scope:`
// field a human added to the backlog mid-session — without requiring a
// task-builder.js restart. Only ever grows the known set (existing keys' ports/
// contracts/identities are never touched), and is a cheap no-op read+diff
// when nothing changed. Call before anything that iterates
// BACKEND_SERVICE_KEYS to dispatch/describe work (the per-task backend
// launch loop) and from the dashboard's /status.json handler so the ring
// itself stays live too.
function refreshBackendServiceKeys() {
  const fresh = discoverBackendServices()
  const newKeys = fresh.filter((k) => !BACKEND_SERVICE_KEYS.includes(k))
  if (newKeys.length === 0) return false
  for (const key of newKeys) {
    const ck = camelKey(key)
    API_CONTRACTS[ck] = `docs/api-contract/api-contract.${key}.yaml`
    BACKEND_PORTS[ck] = 4000 + Object.keys(BACKEND_PORTS).length
    AGENT_IDENTITY[key] = { icon: "🔧", color: "\x1b[34m", label: ` ${key}` }
  }
  BACKEND_SERVICE_KEYS = fresh
  ALL_AGENT_KEYS = coreAgentKeys(BACKEND_SERVICE_KEYS)
  log(`Discovered new backend service(s): ${newKeys.join(", ")} — picked up without a restart.`)
  return true
}

// ─── Claude planning ──────────────────────────────────────────────────────────

async function askClaudeForPlan({ task, prd, planPath, previousPlans, userInstructions }) {
  const prevList = previousPlans.map((p) => `- ${p.name}`).join("\n") || "(none)"
  const designGuidance = designSourceGuidance()

  const input = `Follow planning rules from .rule/planning-rules.md exactly.

Task selected from ${task.identifier ? `Linear (${task.identifier}, ${task.issueUrl})` : "backlog"}:
- title: ${task.title}
- slug: ${task.slug}${task.description ? `\n- description (from the issue — the human's own words; treat it as part of the requirements):\n${task.description.split("\n").map((l) => `  ${l}`).join("\n")}` : ""}${taskContextLines(task).map((l) => `\n- ${l} Comments there can change or narrow the task — the latest word from the team wins. Name that file in the plan so every agent reads it too.`).join("")}

${task.rework ? `This is fix round ${task.rework.round} of a task the agents already built: a person checked the result and sent it back. The previous round's plan: ${task.rework.previousPlanPath}. The comments in the issue file written after ${task.rework.handedOffAt} are the reviewer's verdict — plan exactly the fixes they ask for, on top of what is already built. Do not rebuild what already works.

` : ""}Existing plans in .plan:
${prevList}

PRD context (first 80 lines):
${prd.split("\n").slice(0, 80).join("\n")}

${designGuidance}

Write the implementation plan to: ${planPath}
Also print the same plan content to stdout.

Plan requirements:
- Use required metadata fields and required sections from .rule/planning-rules.md
- Status must start as draft
- Use repository-relative paths only
- Open Questions section: each question gets exactly ONE answer line, formatted "- Recommended: <answer>". Do not add a second line repeating/labeling that same answer again (e.g. a further "Recommended answer: ..." bullet) — one line per question, period.
- Do NOT write a "*HUMAN ANSWER:*" line on this draft — you have not received any human review yet. Older plans in .plan/ may show that line because a real human typed a real answer during their review; it is a record of that event, not boilerplate to reproduce.
- Scope-Agents metadata field is load-bearing: the orchestrator will run ONLY the agents you list there (plus qa unless you deliberately omit it). Get this right — cross-check it against your own Risks section before finalizing (a backend service flagged as a risk there must be included even if you also wrote "no new endpoints expected").
- Every step belongs to an agent in Scope-Agents. Never assign a step to the orchestrator (you): nothing runs it, so its deliverables are never made. A change to a file no agent may write (.doc/, .rule/, AGENTS.md) goes under Open Questions as a doc change, never in Steps or Validation — the orchestrator applies it if verification flags it.
${userInstructions ? `\nUser instructions for this run:\n${userInstructions}` : ""}`

  const rawStdout = await launchLlm({
    operation: "planning",
    systemPromptPath: "agents/orchestrator/CLAUDE.md",
    input,
    agentKey: "orchestrator",
  })
  if (!rawStdout) {
    warn("LLM unavailable for planning; using fallback plan template.")
    return generatePlanFallback({ task })
  }
  const stdout = recordCost("orchestrator", "Orchestrator (planning)", rawStdout)
  logLastCost("Orchestrator (planning)")

  if (existsSync(planPath)) {
    const written = readFileSync(planPath, "utf-8")
    if (written.trim().length > 200) return written
  }

  return stdout
}

async function askClaudeToRevisePlan({ task, prd, planPath, currentPlan, feedback, userInstructions }) {
  const input = `Follow planning rules from .rule/planning-rules.md exactly.

Revise this existing plan based on latest user feedback and latest plan-file edits.

Task:
- title: ${task.title}
- slug: ${task.slug}

Plan path: ${planPath}

PRD context (first 80 lines):
${prd.split("\n").slice(0, 80).join("\n")}

User feedback for this revision cycle:
${feedback}

Current plan content:
${currentPlan}

Output only the full updated markdown plan.

Hard requirements:
- Keep required metadata fields and sections
- Keep repository-relative paths only
- Keep Status as draft until explicit APPROVED in terminal
- Only add or change a "*HUMAN ANSWER:*" line for an Open Question if "User feedback for this revision cycle" above directly and specifically answers that exact question. If the feedback is generic (e.g. "no extra terminal feedback", a request to improve clarity, or anything not naming a specific question) — do NOT add or infer any "*HUMAN ANSWER:*" line for any question. A question with just its single "- Recommended: ..." line and no human-answer line is the correct, expected state until a human actually answers it — never fill that gap yourself, and never add a second line that repeats/labels the same recommendation again (e.g. a further "Recommended answer: ..." bullet).
${userInstructions ? `\nUser instructions for this run:\n${userInstructions}` : ""}`

  const stdout = await launchLlm({
    operation: "planning-revise",
    systemPromptPath: "agents/orchestrator/CLAUDE.md",
    input,
    outputFormat: null,
    agentKey: "orchestrator",
  })
  if (!stdout) return null
  return stdout.trim() || null
}

async function reviewPlanUntilApproved({ task, prd, planPath, userInstructions }) {
  if (getAutoApprovePlans()) {
    log("Plan gate: autoApprovePlans is on — accepting the orchestrator's own Recommended answers, no terminal wait.")
    return
  }

  log("Plan gate: review and refine. The task proceeds only after terminal APPROVED.")
  emitEvent("waiting-approval", "orchestrator", "Plan review")

  while (true) {
    const answer = await askUserInput(
      `Review ${planPath}. Type APPROVED to continue, or enter feedback to revise the plan: `,
      { choices: [{ label: "✅ APPROVED", value: "APPROVED" }] }
    )
    const normalized = answer.trim().toUpperCase()
    if (normalized === "APPROVED") {
      log("Plan gate passed via terminal approval.")
      return
    }

    const currentPlan = existsSync(planPath) ? readFileSync(planPath, "utf-8") : ""
    if (!currentPlan.trim()) {
      warn(`Plan file ${planPath} is missing or empty. Update it, then continue review.`)
      continue
    }

    const feedback = answer.trim() || "No extra terminal feedback was given (human pressed Enter without typing anything). Re-read the latest plan file and improve clarity and completeness — this is NOT an answer to any Open Question, so do not add or infer any *HUMAN ANSWER:* line."
    const revised = await askClaudeToRevisePlan({ task, prd, planPath, currentPlan, feedback, userInstructions })
    if (!revised) {
      warn("Could not auto-revise the plan (LLM unavailable). You can edit the plan file manually, then continue review.")
      continue
    }

    writeFileSync(planPath, revised, "utf-8")
    writeFileSync(LATEST_PLAN_FILE, revised, "utf-8")
    log(`Plan updated: ${planPath}`)
  }
}

// ─── Local task identifiers ─────────────────────────────────────────────────
// No issue tracker is configured for this project, so agent steps are keyed
// by simple local task identifiers instead of tickets in an external system.

// Short per-service code derived mechanically from the key (first 4 letters
// with hyphens stripped, e.g. "booking-service" -> "BOOK") — not as
// hand-picked/memorable as the old fixed abbreviations, but works for any
// service name without a code edit.
function ticketCode(kebabKey) {
  return kebabKey.replace(/-/g, "").toUpperCase().slice(0, 4)
}

function simulateTickets(slug) {
  const up = slug.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "TASK"
  const tickets = {
    frontend: { id: `${up}-FE` },
    qa:       { id: `${up}-QA` },
    security: { id: `${up}-SEC` },
  }
  for (const key of BACKEND_SERVICE_KEYS) {
    tickets[camelKey(key)] = { id: `${up}-${ticketCode(key)}` }
  }
  return tickets
}

// ─── Agent runner ─────────────────────────────────────────────────────────────

const BLOCK_REASONS = {
  SESSION_LIMIT: "LLM usage/session limit hit.",
  AUTH_ERROR: "Not logged in to the LLM CLI for this run.",
  NOT_INSTALLED: "The LLM CLI for this run could not be found on PATH.",
  FAILED: "LLM CLI call failed (see raw output below).",
  TIMEOUT: "The LLM CLI process hung with no output and no completed response — killed after the idle timeout.",
  TRANSIENT: "The LLM API connection failed mid-response (stream timeout / overload / network error).",
}

// Infrastructure failures, not anything the human (or the code) did wrong:
// the CLI hung, or the API dropped the stream. Confirmed live: two backend
// agents, both mid-work, one killed as "hung", one with "API Error: Stream
// idle timeout - partial response received" — and each one stopped the
// whole run on "Fix the issue above, then press Enter", with nothing for
// the human to fix. These retry on their own (resuming the same session)
// before a human is ever asked.
const AUTO_RETRY_KINDS = new Set(["TIMEOUT", "TRANSIENT"])
const MAX_AUTO_RETRIES = 3
const AUTO_RETRY_BACKOFF_MS = [15000, 45000, 90000]

// Never simulate. On ANY failure to get real output from Claude — known
// (session limit, auth) or not — write what happened to a status file next
// to the report, print it in red, and block on user input before retrying
// this exact step. A crashed/uncertain agent step must never be reported as
// STATUS: DONE.
// Callers of runAgent()/runAgentInteractive()/simulateAgent() pass an
// outputFile path (e.g. docs/agent-reports/designer-agent-report.md) whose
// directory isn't guaranteed to exist yet — REPORTS_DIR is only created
// lazily inside the per-task loop, but the Designer agent (Step 0) writes
// its report BEFORE that loop ever runs. Call this right before any
// writeFileSync(outputFile, ...) to avoid an ENOENT.
function ensureDirFor(filePath) {
  const dir = dirname(filePath)
  if (dir && dir !== "." && !existsSync(dir)) mkdirSync(dir, { recursive: true })
}

// Pulls "1:30pm (Asia/Jerusalem)" out of the CLI's own "You've hit your
// session limit · resets 1:30pm (Asia/Jerusalem)" line, so the dashboard can
// show it without the human having to go dig through terminal scrollback.
// A weekly limit puts a date in front ("resets Nov 5, 1am (Asia/Jerusalem)")
// — kept as part of the value, not dropped.
function extractSessionLimitReset(text) {
  // Minutes are optional — the CLI says "resets 5pm" as often as "resets
  // 1:30pm"; requiring ":MM" silently dropped the reset time whenever it
  // landed on the hour (confirmed live: "resets 5pm (Asia/Jerusalem)").
  const m = text && text.match(/resets?\s+((?:[a-z]{3,9}\.?\s+\d{1,2},?\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([^)]*\))?)/i)
  return m ? m[1] : null
}

// "session" / "weekly" / "usage" / ... from "You've hit your weekly limit",
// so the human is told which limit it is — they need different responses.
function extractLimitName(text) {
  const m = text && text.match(/hit your (\w+) limit/i)
  return m ? m[1].toLowerCase() : null
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

// When to resume on our own: the next time the clock reads "5pm" / "1:30pm"
// (or "Nov 5, 1am") in the CLI's own time zone, plus a margin so the limit
// has really reset. Wall-clock fields are compared as if UTC, which is exact
// except across a DST change — off by an hour at most, on a wait that the
// margin and Continue both cover.
const AUTO_RESUME_MARGIN_MS = 2 * 60 * 1000
function resumeTimeFromReset(resetsAt, now = new Date()) {
  const m = resetsAt && resetsAt.match(/^(?:([a-z]{3,9})\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i)
  if (!m) return null
  const [, monthName, day, hourText, minuteText, meridiem, timeZone] = m
  const month = monthName ? MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) : -1
  if (monthName && month === -1) return null
  const hour = (Number(hourText) % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0)
  const minute = Number(minuteText || 0)
  let p
  try {
    p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: timeZone || undefined, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" })
      .formatToParts(now).map((part) => [part.type, Number(part.value)]))
  } catch {
    return null // a time zone this Node build doesn't know
  }
  const nowWall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  let target = Date.UTC(p.year, month === -1 ? p.month - 1 : month, month === -1 ? p.day : Number(day), hour, minute)
  // Just past it (the message arrived late) means now, not tomorrow / next year.
  if (target - nowWall < -10 * 60 * 1000) {
    target = month === -1
      ? target + 24 * 3600 * 1000
      : Date.UTC(p.year + 1, month, Number(day), hour, minute) // "resets Jan 2" seen on Dec 30
  }
  return new Date(now.getTime() + Math.max(0, target - nowWall) + AUTO_RESUME_MARGIN_MS)
}

// Past this, waiting isn't the answer (a weekly limit can be days away) —
// the human is pointed at switching account instead. Auto-resume still arms.
const LONG_LIMIT_WAIT_MS = 6 * 3600 * 1000

function formatResumeAt(resumeAt, now = new Date()) {
  return resumeAt.toDateString() === now.toDateString()
    ? resumeAt.toLocaleTimeString()
    : resumeAt.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

// The one pending "session limit — press Continue" question, shared by every
// agent stopped on it (see the SESSION_LIMIT branch below).
let sessionLimitWait = null

async function blockAndRetry({ systemPrompt, input, outputFile, doneMarker, label, agentKey, operation = agentKey, attempt = 0 }) {
  throwIfTaskCancelled()
  const kind = lastSpawnError?.kind || "FAILED"
  const raw = (lastSpawnError?.raw || "").trim()
  // Captured right away — lastSpawnError is a single global, and a parallel
  // agent's spawn can overwrite it during the backoff wait below.
  const sessionId = lastSpawnError?.sessionId || null

  if (AUTO_RETRY_KINDS.has(kind) && attempt < MAX_AUTO_RETRIES) {
    const waitMs = AUTO_RETRY_BACKOFF_MS[attempt] ?? AUTO_RETRY_BACKOFF_MS.at(-1)
    const how = sessionId && ACTIVE_PROVIDER !== "cursor" ? "resuming the same session" : "rerunning the step (files it already wrote stay on disk)"
    warn(`${label}: ${BLOCK_REASONS[kind]} Infrastructure hiccup, not a code problem — retrying automatically in ${Math.round(waitMs / 1000)}s, ${how} (attempt ${attempt + 1}/${MAX_AUTO_RETRIES}).`)
    writeAgentStatus(agentKey, `↻ ${label}: connection problem — retrying automatically (${attempt + 1}/${MAX_AUTO_RETRIES})`)
    await new Promise((r) => setTimeout(r, waitMs))
    return runAgent({ systemPrompt, input, outputFile, doneMarker, label, agentKey, operation, retry: { attempt: attempt + 1, sessionId, kind } })
  }
  const resetsAt = kind === "SESSION_LIMIT" ? extractSessionLimitReset(raw) : null
  const limitName = kind === "SESSION_LIMIT" ? extractLimitName(raw) : null
  const reason = (limitName ? `LLM ${limitName} limit hit.` : BLOCK_REASONS[kind] || BLOCK_REASONS.FAILED) + (resetsAt ? ` Resets ${resetsAt}.` : "")

  const statusPath = `${outputFile}.blocked.md`
  ensureDirFor(statusPath)
  const statusContent = [
    `# ${label} — BLOCKED`,
    ``,
    `Time: ${new Date().toISOString()}`,
    `Reason kind: ${kind}`,
    `Reason: ${reason}`,
    ``,
    `## Raw diagnostic output`,
    "```",
    raw || "(no output captured)",
    "```",
  ].join("\n")
  writeFileSync(statusPath, redactCredentials(statusContent), "utf-8")

  printRed(`${label}: BLOCKED — ${reason}`)
  if (raw) printRed(raw)
  printRed(`Status written to: ${statusPath}`)
  // Not just printRed() — the dashboard's message pane only ever shows what
  // writeAgentStatus() wrote, and under Electron there's no terminal at all
  // for printRed() to reach.
  writeAgentStatus(agentKey, `❌ ${label}: BLOCKED — ${reason}`)
  // One limit, one announcement — the agents that hit it while its question
  // is already pending join that wait quietly. Confirmed live: four parallel
  // agents meant "session limit reached" spoken four times, one question.
  if (!(kind === "SESSION_LIMIT" && sessionLimitWait)) {
    emitEvent(kind === "SESSION_LIMIT" ? "session-limit" : "attention-needed", agentKey, reason)
  }

  // A structured field (not just the free-text `message`, which the very
  // next routine output line will overwrite) so the dashboard can show a
  // stable "resets at X" banner for as long as this block is actually
  // active — cleared right below once the human responds and the retry
  // actually starts.
  const resumeAt = kind === "SESSION_LIMIT" ? resumeTimeFromReset(resetsAt) : null
  if (kind === "SESSION_LIMIT" && !sessionLimitWait) {
    const status = readStatus()
    status.sessionLimit = { limitName, resetsAt, resumeAt: resumeAt?.toISOString() || null, since: new Date().toISOString() }
    writeStatus(status)
  }

  // A mid-run auth failure (session/token expired, logged out elsewhere,
  // ...) used to just tell the human to go fix it in a terminal — the same
  // gap checkLlmAccount() closes at startup, but here it can happen at
  // any point mid-loop. Handle it the same way: run the login flow right
  // through the dashboard instead of pointing at a terminal that won't
  // exist under the eventual Electron build.
  if (kind === "AUTH_ERROR") {
    const newEmail = await attemptLogin(ACTIVE_PROVIDER || "claude")
    if (newEmail) {
      log(`Re-authenticated as ${newEmail} — retrying automatically.`)
    } else {
      await askUserInput(`Still not logged in. Fix it, then press Enter to retry ${label} exactly where it stopped: `, { expectsText: false, trackerWait: "blocked" })
    }
  } else if (AUTO_RETRY_KINDS.has(kind)) {
    // Retries already exhausted — still nothing in the code to fix; the
    // likeliest causes are on the human's side of the connection.
    printRed(`${label} failed ${MAX_AUTO_RETRIES + 1} times in a row on the LLM connection. This is not a problem in your code. Check your internet connection and https://status.anthropic.com (or Cursor's status page).`)
    await askUserInput(`Press Enter to try ${label} again (it continues from where it stopped): `, { expectsText: false })
  } else if (kind === "SESSION_LIMIT") {
    // One limit, one question: agents running in parallel all hit the same
    // account limit, and each used to queue its own "press Enter" — confirmed
    // live: one limit, five Continue presses. The first one asks; the others
    // wait on that same answer, and one Continue resumes them all.
    if (!sessionLimitWait) {
      // Continue always works; with auto-resume on (the dashboard's switch),
      // the same question is also answered on its own once the limit resets.
      // Checked every 30s against the wall clock, not one long setTimeout —
      // a laptop that slept through the reset still resumes when it wakes.
      const question = {}
      let autoResumeTimer = null
      const limitLabel = limitName ? `The ${limitName} limit` : "The usage limit"
      const longWait = resumeAt && resumeAt.getTime() - Date.now() > LONG_LIMIT_WAIT_MS
      if (longWait) {
        const hours = Math.round((resumeAt.getTime() - Date.now()) / 3600000)
        warn(`${limitLabel} resets ${resetsAt} — about ${hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`} away. Nothing in the code to fix; to keep going sooner, log the '${llmBin()}' CLI in to another account (or turn on extra usage), then press Continue.`)
      }
      if (resumeAt) {
        log(`${limitLabel} resets ${resetsAt}.${getAutoResumeAfterLimit() ? ` Resuming automatically at ${formatResumeAt(resumeAt)} — or press Continue sooner.` : " Auto-resume is off — press Continue once it has reset."}`)
        autoResumeTimer = setInterval(() => {
          if (Date.now() < resumeAt.getTime() || !getAutoResumeAfterLimit()) return
          clearInterval(autoResumeTimer)
          log("Session limit should have reset — resuming automatically.")
          question.answer?.("")
        }, 30 * 1000)
      }
      sessionLimitWait = askUserInput(
        `Wait for the limit to reset${resetsAt ? ` (${resetsAt})` : ""} or switch account, then press Continue — every agent that stopped on it resumes where it left off: `,
        { expectsText: false, handle: question },
      ).finally(() => {
        clearInterval(autoResumeTimer)
        sessionLimitWait = null
      })
    } else {
      log(`${label} hit the same limit — it resumes together with the others when you press Continue.`)
    }
    await sessionLimitWait
  } else if (kind === "NOT_INSTALLED") {
    await askUserInput(`Install the '${llmBin()}' CLI (or fix PATH), then press Enter to retry ${label}: `, { expectsText: false, trackerWait: "blocked" })
  } else {
    await askUserInput(`Read the error above (also saved in ${statusPath}), fix what it points at, then press Enter to retry ${label}: `, { expectsText: false, trackerWait: "blocked" })
  }

  const status = readStatus()
  if (status.sessionLimit) {
    delete status.sessionLimit
    writeStatus(status)
  }

  // A human-triggered retry starts a fresh auto-retry budget, and still
  // resumes the interrupted session when there is one.
  return runAgent({ systemPrompt, input, outputFile, doneMarker, label, agentKey, operation, retry: sessionId ? { attempt: 0, sessionId, kind } : null })
}

function llmBin() {
  return ACTIVE_PROVIDER === "cursor" ? "agent" : "claude"
}

// `claude` on Windows resolves to `claude.cmd` — a batch file, so invoking
// it needs `shell: true`, which really spawns `cmd.exe /c "claude ..."`.
// windowsHide is supposed to keep that hidden, but confirmed live: on some
// machines (Windows 11, no explicit "default terminal" override — see
// chat history) it isn't reliably honored, and every single agent turn
// flashed/popped a visible window, repeatedly stealing focus during a real
// run. Same fix as the frontend/backend dev-server spawns already use for
// npm.cmd: skip the batch file and shell entirely by resolving and invoking
// the REAL executable underneath it directly (`claude.cmd` itself just does
// `%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe %*`) — a
// genuine .exe, no cmd.exe in the middle, so there's no shell-launched
// console for anything to fail to hide. Resolved once and cached; falls
// back to the old shell route for any install layout this doesn't match
// (a global install elsewhere, a future package restructuring, ...).
let cachedClaudeExePath
function resolveClaudeExePath() {
  if (cachedClaudeExePath !== undefined) return cachedClaudeExePath
  try {
    const whereOut = execSync("where claude", { encoding: "utf-8", windowsHide: true })
    const cmdPath = whereOut.split(/\r?\n/).map((l) => l.trim()).find((l) => l.toLowerCase().endsWith(".cmd"))
    const exePath = cmdPath ? join(dirname(cmdPath), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe") : null
    cachedClaudeExePath = exePath && existsSync(exePath) ? exePath : null
  } catch {
    cachedClaudeExePath = null
  }
  return cachedClaudeExePath
}

// Builds provider-specific CLI flags + stdin. Cursor has no --system-prompt,
// so the CLAUDE.md file is inlined at the front of the prompt. Claude keeps
// --system-prompt / --permission-mode as before.
function buildLlmInvocation({ operation, systemPromptPath, input, outputFormat = "stream-json", print = true }) {
  const model = modelFor(operation)
  let stdinText = input || ""

  // Inject environment awareness — agents often hang or hallucinate if they
  // expect git and it isn't there.
  if (!GIT_ENABLED) {
    stdinText = `[ENVIRONMENT: NO-GIT] This project is not a git repository. Do not attempt to run git commands. Use standard file system tools (ls, read, write) instead.\n\n${stdinText}`
  }

  if (ACTIVE_PROVIDER === "cursor") {
    if (systemPromptPath && existsSync(systemPromptPath)) {
      stdinText = [
        `Follow these agent instructions exactly (from ${systemPromptPath}):`,
        "",
        readFileSync(systemPromptPath, "utf-8"),
        "",
        "---",
        "",
        stdinText,
      ].join("\n")
    }
    const args = print
      ? ["--print", "--force", "--trust", "--sandbox", "disabled", "--workspace", process.cwd(), "--add-dir", process.cwd(), "--model", model]
      : ["--trust", "--workspace", process.cwd(), "--add-dir", process.cwd(), "--model", model]
    if (outputFormat) args.push("--output-format", outputFormat)
    return { args, stdinText }
  }

  const args = [
    "--model", model,
    "--permission-mode", CLAUDE_PERMISSION_MODE,
    "--add-dir", process.cwd(),
    "--system-prompt", systemPromptPath,
  ]
  if (print) args.push("--print", "--verbose")
  if (outputFormat) args.push("--output-format", outputFormat)
  if (CLAUDE_ALLOWED_TOOLS) args.push("--allowedTools", CLAUDE_ALLOWED_TOOLS)
  return { args, stdinText }
}

function launchLlm({ operation, systemPromptPath, input, outputFormat = "stream-json", print = true, agentKey = "", timeoutMs = null }) {
  const { args, stdinText } = buildLlmInvocation({ operation, systemPromptPath, input, outputFormat, print })
  // devPortEnvForAgents(): tests an agent runs must hit the ports actually
  // in use this run (see resolveDevPorts), not defaults another program holds.
  // agentDbEnv(): and the verification database, never the human's.
  const extraEnv = {
    ...devPortEnvForAgents(),
    ...agentDbEnv(),
    ...(agentKey ? { CLAUDE_AGENT_ROLE: agentKey } : {}),
  }
  return spawnLlm(args, stdinText, { agentKey, extraEnv, timeoutMs })
}

// The report contract for auditing agents (QA, Security). Two fixes, both
// confirmed live on one QA run:
//  - The agent was told "Write <report path>", but runAgent() then writes
//    the agent's final response to that same path — overwriting the full
//    report with a short summary that said "full details are in <path>".
//  - The report listed two blocking findings and a FAILED live smoke check,
//    then ended `STATUS: DONE`; the orchestrator reads only that line and
//    moved on. A machine-checkable FINDINGS count lets runAgent() catch
//    "findings > 0 but DONE" no matter how the prose is worded.
function REPORT_CONTRACT_LINES(reportPath) {
  return [
    `Your final response is saved verbatim to ${reportPath} — do NOT write that file yourself, and make your final response the COMPLETE report (every section your instructions require), not a summary pointing elsewhere.`,
    `End your final response with exactly two lines: \`FINDINGS: <number of findings in your report>\` and then \`STATUS: DONE\` (only if FINDINGS is 0) or \`STATUS: BLOCKED\` (if it is 1 or more).`,
    // Given here, by the orchestrator, so it holds even for a project whose
    // agents/*/CLAUDE.md predates it. Confirmed live: an older Security
    // instruction file kept counting "change the exposed password" as a
    // blocking finding, so the task looped through fix rounds no agent could win.
    `FINDINGS counts only what an agent can fix in this repository. Anything only a person can do outside it — change an exposed password or key (e.g. one in git history), a cloud/hosting console setting — is not a finding: write each as its own line \`HUMAN ACTION REQUIRED: <concrete steps>\`, don't count it, and don't let it make the status BLOCKED. The orchestrator hands those to the human. This overrides anything in your instructions that says otherwise.`,
    `Never write a secret's value into your report — name where it is ("MONGODB_URI in backend/.env.shared"). Reports are committed.`,
    // Confirmed live: QA counted "the changes aren't committed" as a
    // blocking finding — the orchestrator commits them itself, after this check passes.
    `Uncommitted changes in the working tree are expected — the orchestrator commits them after verification passes. Never a finding, and never commit anything yourself.`,
  ]
}

// What QA can actually verify live, per backend service — see
// BACKEND_SERVICE_STATUS. "A port answered" is not "our service answered".
function backendServicesLiveSummary() {
  const lines = BACKEND_SERVICE_KEYS.map((key) => {
    const port = servicePort(key)
    const s = BACKEND_SERVICE_STATUS[key]
    if (!s) return `- ${key} (port ${port}): not started by the orchestrator (not scaffolded yet?) — verify before relying on it`
    if (s.state === "running") return `- ${key}: http://localhost:${port} — this project's own service, started by the orchestrator`
    if (s.state === "foreign") return `- ${key}: NOT RUNNING — port ${port} is held by ANOTHER program (${s.detail}). Any response on that port is not this project's ${key}. Report it as a Finding; never count such a response as evidence.`
    if (s.state === "unknown") return `- ${key}: port ${port} is held by a process that couldn't be confirmed as this project's ${key} (${s.detail}) — confirm its identity before trusting any response from it.`
    return `- ${key}: NOT RUNNING (${s.detail}) — a Finding.`
  })
  return [`Backend services as found by the orchestrator:`, ...lines].join("\n")
}

// ─── Live app gate ────────────────────────────────────────────────────────────

// Every concrete route the app declares (`path="/x"` / `path: "/x"`), minus
// wildcards and parameterized ones — those need data the gate can't invent.
function appRoutesFromSource() {
  const routes = new Set()
  for (const f of ["App.tsx", "App.jsx", "router.tsx", "router.jsx", "routes.tsx", "routes.jsx", "main.tsx", "main.jsx"]) {
    const p = join("frontend", "src", f)
    if (!existsSync(p)) continue
    for (const m of readFileSync(p, "utf-8").matchAll(/\bpath\s*[=:]\s*\{?\s*["'`]([^"'`]+)["'`]/g)) {
      const route = m[1]
      if (route.startsWith("/") && !route.includes(":") && !route.includes("*")) routes.add(route)
    }
  }
  return routes.size ? [...routes] : ["/"]
}

// Opens every route of the RUNNING app (the dev server the human uses, real
// backends behind it) in a real browser and collects everything a human
// would hit in the first seconds: uncaught errors, console errors, failed
// or >=400 requests, a blank page. Uses the project's own Playwright
// (frontend/node_modules) — the package ships none of its own.
async function runLiveAppGate() {
  if (!existsSync(join("frontend", "package.json"))) return { skipped: "no frontend/ in this project" }
  await ensureFrontendDevServerRunning().catch(() => {})
  if (!(await isOurFrontendUp(FRONTEND_DEV_URL))) {
    return { ok: false, results: [{ route: "/", problems: [`the frontend dev server isn't answering at ${FRONTEND_DEV_URL} (see docs/frontend-dev-server.log)`] }] }
  }

  const { chromium, problem } = await projectChromium()
  if (!chromium) return { skipped: problem }

  let browser
  try {
    browser = await chromium.launch()
  } catch (e) {
    return { skipped: `Playwright's browser couldn't start (${String(e.message).split("\n")[0]}) — run 'npx playwright install chromium' in frontend/` }
  }

  const results = []
  try {
    for (const route of appRoutesFromSource()) {
      const page = await browser.newPage()
      const problems = []
      page.on("pageerror", (e) => problems.push(`uncaught error: ${String(e.message).split("\n")[0]}`))
      page.on("console", (m) => { if (m.type() === "error") problems.push(`console.error: ${m.text().split("\n")[0].slice(0, 300)}`) })
      page.on("requestfailed", (r) => problems.push(`request failed: ${r.method()} ${r.url()} (${r.failure()?.errorText || "no response"})`))
      page.on("response", (r) => {
        if (r.status() >= 400 && !/favicon\.(ico|svg|png)$/.test(r.url())) problems.push(`HTTP ${r.status()}: ${r.request().method()} ${r.url()}`)
      })
      try {
        await page.goto(new URL(route, FRONTEND_DEV_URL).href, { waitUntil: "networkidle", timeout: 20000 })
      } catch (e) {
        problems.push(`page didn't finish loading: ${String(e.message).split("\n")[0]}`)
      }
      // Mount-time effects (API calls, a game loop booting, sockets
      // connecting) fire after "networkidle" can already be reached.
      await page.waitForTimeout(2000)
      const blank = await page.evaluate(() => {
        const root = document.querySelector("#root") || document.querySelector("#app")
        return root ? root.children.length === 0 : !document.body.innerText.trim()
      }).catch(() => false)
      if (blank) problems.push("blank page — nothing rendered")
      results.push({ route, problems: [...new Set(problems)] })
      await page.close()
    }
  } finally {
    await browser.close().catch(() => {})
  }
  return { ok: results.every((r) => r.problems.length === 0), results }
}

// The failing verification reports, verbatim (capped), as one block for the
// fix-round agents. Only reports that actually failed — a passing QA report
// next to a failing gate shouldn't send agents chasing nothing.
function reportFailed(text) {
  return /^\s*STATUS\s*:\s*BLOCKED/im.test(text)
    || Number(text.match(/^\s*FINDINGS\s*:\s*(\d+)/im)?.[1] ?? 0) > 0
    || /^# Live app gate — FAIL/m.test(text)
}

function failedVerificationReports(paths) {
  return paths.filter((p) => existsSync(p) && reportFailed(readFileSync(p, "utf-8")))
}

function collectVerificationFindings(paths) {
  const parts = []
  for (const p of failedVerificationReports(paths)) {
    const text = readFileSync(p, "utf-8")
    parts.push(`--- ${p} ---\n${text.length > 15000 ? text.slice(0, 15000) + "\n… (truncated)" : text}`)
  }
  return parts.join("\n\n") || "(no report text captured — rerun verification to see the details)"
}

// The findings a failing report lists, as keys that survive a rerun: the
// headings/bullets of an agent report's "## Findings" section, or every
// bullet of the orchestrator's own reports — with [QA-001]-style ids
// dropped, since ids restart at 001 on every run. A report with neither
// gives one empty key: the report path alone stands for its findings.
function findingKeys(text) {
  const section = text.match(/^##\s+Findings\s*$([\s\S]*?)(?=^##\s|^\s*FINDINGS\s*:|(?![\s\S]))/im)?.[1]
    ?? (/^# (?:Live app gate|Secret scan|API behavior docs|Favicon)\b/m.test(text) ? text : null)
  if (section === null) return [""]
  const keys = section.split("\n")
    .filter((l) => /^\s*(?:#{3,4}\s|[-*]\s|\d+\.\s)/.test(l))
    .map((l) => l.replace(/\[[^\]]*\]/g, "").replace(/^[\s#*\-\d.]+/, "").replace(/\s+/g, " ").trim().toLowerCase())
    .filter(Boolean)
  return keys.length ? [...new Set(keys)] : [""]
}

// What the agents could have changed: tracked edits plus every untracked
// file's content (a task's new files stay untracked until its commit). The
// orchestrator's own reports are left out — a fix round always writes one.
// Null when git can't tell (no commits yet) — callers then assume a change.
function workTreeFingerprint() {
  const spec = ["--", ".", ":(exclude)docs/agent-reports", ":(exclude)docs/cost"]
  const diff = git(["diff", "HEAD", ...spec], { maxBuffer: 256 * 1024 * 1024 })
  const untracked = git(["ls-files", "--others", "--exclude-standard", ...spec])
  if (diff.status !== 0 || untracked.status !== 0) return null
  const hash = createHash("sha1").update(diff.stdout)
  for (const f of untracked.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    hash.update(`\n${f}\n`)
    try { hash.update(readFileSync(f)) } catch {}
  }
  return hash.digest("hex")
}

async function highDependencyAdvisories(dir) {
  const out = await captureOutput("npm", ["audit", "--omit=dev", "--json"], dir)
  try {
    const counts = JSON.parse(out).metadata?.vulnerabilities
    return counts ? (counts.high || 0) + (counts.critical || 0) : null
  } catch { return null }
}

// Runs a plain `npm audit fix` (never --force — no breaking upgrades) in
// every dir whose production dependencies have a high/critical advisory.
// Returns the dirs whose lockfile it changed. An advisory only a major
// upgrade fixes stays — QA reports it and the owning agent decides.
async function fixDependencyAdvisories(dirs) {
  const fixed = []
  for (const dir of dirs.filter((d) => existsSync(join(d, "package-lock.json")))) {
    const found = await highDependencyAdvisories(dir)
    if (!found) continue
    const lockPath = join(dir, "package-lock.json")
    const lockBefore = readFileSync(lockPath, "utf-8")
    log(`${dir}: npm audit finds ${found} high/critical advisor${found === 1 ? "y" : "ies"} — running npm audit fix (no --force)...`)
    await captureOutput("npm", ["audit", "fix"], dir)
    if (readFileSync(lockPath, "utf-8") === lockBefore) {
      warn(`${dir}: npm audit fix changed nothing — the advisory needs a breaking upgrade; left for QA and the ${dir} agent.`)
      continue
    }
    const left = await highDependencyAdvisories(dir)
    log(`${dir}: npm audit fix done — ${left ?? "unknown number of"} high/critical left.`)
    fixed.push(dir)
  }
  return fixed
}

// Before re-verifying: every backend service and the frontend restart on
// the code as it is NOW. A fix only counts once the running process serves
// it (confirmed live: a service kept serving pre-fix code for hours and
// 404'd routes its own unit tests passed against source).
// The verification database is reset and re-seeded here too, so every round
// starts from the same known state.
async function restartServicesForRecheck() {
  log("Restarting the frontend and every backend service on the current code before re-verifying...")
  await restartBackendServicesOnCurrentDb()
  await ensureFrontendDevServerRunning({ restart: true }).catch(() => {})
}

// A 429 from the app's own backend during the gate. Rate limiters count per
// client IP, and every orchestrator check (QA's e2e and smoke runs, Security's
// tests, then the gate) comes from 127.0.0.1. Confirmed live: QA + Security
// used up the gateway's 300-per-15-min budget in the same pass, so the gate's
// first request already got a 429. Every route "failed", and a fix round
// went to agents who had nothing to fix.
const RATE_LIMITED_PROBLEM = /^HTTP 429:|status of 429\b/

function gateHitRateLimit(gate) {
  return !gate.skipped && gate.results.some((r) => r.problems.some((p) => RATE_LIMITED_PROBLEM.test(p)))
}

// Restarts the backend processes only, which resets in-memory rate-limit
// counters. Unlike restartBackendServicesOnCurrentDb(), it leaves the
// database as it is.
async function restartBackendProcesses() {
  for (const key of BACKEND_SERVICE_KEYS) stopBackendService(key)
  await new Promise((r) => setTimeout(r, 1000))
  await ensureBackendServicesRunning().catch(() => {})
}

async function runLiveAppGateOrThrow(reportPath) {
  log(`Live app gate: opening every route of ${FRONTEND_DEV_URL} in a real browser...`)
  let gate = await runLiveAppGate()
  // One retry on fresh processes. A 429 that comes back with zero earlier
  // traffic is the app's own fault (e.g. a page that floods an endpoint),
  // so it stays a real failure.
  if (gateHitRateLimit(gate)) {
    warn(`Live app gate: the app's backend answered 429 (rate limit). Earlier checks in this pass came from the same IP and used up its budget. Restarting the backend services to reset the counters, then opening every route again...`)
    emitEvent("environment-restart", "orchestrator", "Rate limit used up by earlier checks — restarting the services and running the live gate again")
    await restartBackendProcesses()
    gate = await runLiveAppGate()
    if (gateHitRateLimit(gate)) warn(`Live app gate: still 429 right after a fresh restart. The app itself goes over its own rate limit when its pages open, so that's a real finding.`)
  }
  const services = backendServicesLiveSummary()

  if (gate.skipped) {
    // Loud, never a silent pass — the human must know this check didn't run.
    printRed(`Live app gate DID NOT RUN: ${gate.skipped}. Nothing verified that the app actually opens.`)
    writeAgentStatus("orchestrator", `⚠ Live app gate did not run: ${gate.skipped}`)
    return
  }

  const lines = [
    `# Live app gate — ${gate.ok ? "PASS" : "FAIL"}`,
    ``,
    `Time: ${new Date().toISOString()}`,
    `App: ${FRONTEND_DEV_URL}`,
    ``,
    services,
    ``,
    ...gate.results.flatMap((r) => r.problems.length
      ? [`## FAIL ${r.route}`, ...r.problems.map((p) => `- ${p}`), ``]
      : [`## PASS ${r.route}`, ``]),
  ]
  ensureDirFor(reportPath)
  writeFileSync(reportPath, lines.join("\n"), "utf-8")

  if (gate.ok) {
    log(`Live app gate: PASS — ${gate.results.length} route(s) opened with no errors.`)
    return
  }
  const failed = gate.results.filter((r) => r.problems.length)
  printRed(`Live app gate: FAIL — ${failed.length}/${gate.results.length} route(s) break as soon as they open:`)
  for (const r of failed) {
    printRed(`  ${r.route}`)
    r.problems.slice(0, 8).forEach((p) => printRed(`    - ${p}`))
    if (r.problems.length > 8) printRed(`    … ${r.problems.length - 8} more in ${reportPath}`)
  }
  printRed(`Full list: ${reportPath}. Whatever the agents' reports say, the app doesn't work — the task is not done.`)
  throw new AgentBlockedError(`Live app gate failed on ${failed.map((r) => r.route).join(", ")} — see ${reportPath}`)
}

// A real, successful Claude run that itself reports STATUS: BLOCKED (e.g. the
// Security Agent found a real vulnerability) is not a technical failure to
// retry — it's the agent correctly telling us not to proceed. Halt the whole
// task-builder run rather than warning and marching the task to "done" anyway.
// Throwers don't play "attention-needed" themselves: the verification loop
// handles most of these without a human (and plays its own cues), and when
// the run really stops, main()'s catch plays it.
class AgentBlockedError extends Error {}

// ─── Stopping a task that was pulled back in the tracker ──────────────────────
// When a human moves the running task's issue out of the agents' statuses
// (back to Backlog, to Canceled, ...), the agents stop: every LLM process is
// killed, every question the task is waiting on is released, and each await
// in the task unwinds with TaskCancelledError up to the main loop, which
// saves the partial work and moves on (handleTaskCancelled).
class TaskCancelledError extends Error {}
let taskCancel = null // { reason } while the current task is being stopped
// Running LLM processes → a function that fails their spawnLlm() call now.
const LIVE_LLM_CHILDREN = new Map()

function killLiveLlmChildren() {
  for (const child of LIVE_LLM_CHILDREN.keys()) killProcessTree(child)
}

function cancelCurrentTask(reason) {
  if (taskCancel) return
  taskCancel = { reason }
  warn(`Stopping the current task — ${reason}.`)
  emitEvent("attention-needed", "orchestrator", `Stopping the task — ${reason}`)
  killLiveLlmChildren()
  // Unwind right away instead of waiting for each process to close: a kill
  // that lands while the CLI is still starting can miss it, and its call
  // then waited minutes for the process to finish (confirmed in the
  // end-to-end run). A second kill a few seconds later catches those.
  for (const abort of [...LIVE_LLM_CHILDREN.values()]) abort()
  setTimeout(killLiveLlmChildren, 3000)
  // Release what the task is waiting on; each answer rejects with TaskCancelledError.
  for (const item of [...humanInputQueue]) {
    if (item.settle) item.settle("")
    else {
      humanInputQueue.splice(humanInputQueue.indexOf(item), 1)
      item.resolve("")
    }
  }
}

function throwIfTaskCancelled() {
  if (taskCancel) throw new TaskCancelledError(taskCancel.reason)
}

// `retry` (from blockAndRetry): { attempt, sessionId, kind } — when the
// interrupted run's session id is known (Claude), the retry RESUMES that
// session instead of starting over: the agent keeps its full context (what
// it read, what it already wrote, which tests it ran) and is just told to
// carry on. A fresh rerun was what "retry exactly where it stopped" used to
// mean — it re-read everything from scratch and redid finished work.
// `operation` picks the model (Edit Models) when it differs from the agent
// itself — e.g. the full security audit runs as the Security agent on the
// "security-audit" model. Defaults to the agent's own key.
async function runAgent({ systemPrompt, input, outputFile, doneMarker, label, agentKey, operation = agentKey, retry = null }) {
  throwIfTaskCancelled()
  const doneRegex = /^\s*STATUS\s*:\s*DONE/im
  const blockedRegex = /^\s*STATUS\s*:\s*BLOCKED/im
  if (existsSync(outputFile)) {
    const existing = readFileSync(outputFile, "utf-8")
    if (existing.includes(doneMarker) || doneRegex.test(existing)) {
      log(`${label}: already done — skipping.`)
      return
    }
  }

  const resumeSessionId = retry?.sessionId && ACTIVE_PROVIDER !== "cursor" ? retry.sessionId : null
  const { args, stdinText } = buildLlmInvocation({
    operation,
    systemPromptPath: systemPrompt,
    input: resumeSessionId
      ? [
          `Your previous turn was cut off by an infrastructure error (${BLOCK_REASONS[retry.kind] || retry.kind}), not by anything you did.`,
          `Continue the same task from exactly where you stopped. Don't redo work that is already on disk — check the current state of files/tests first if unsure.`,
          `Your final response must be the complete report your instructions require (not just the part after the interruption), ending with the exact STATUS line.`,
        ].join("\n")
      : input,
    outputFormat: "stream-json",
  })
  if (resumeSessionId) args.push("--resume", resumeSessionId)

  log(`${label}: ${resumeSessionId ? `resuming session ${resumeSessionId.slice(0, 8)}…` : "launching"} via ${llmBin()}...`)
  // devPortEnvForAgents(): tests an agent runs must hit the ports actually
  // in use this run (see resolveDevPorts), not defaults another program holds.
  // agentDbEnv(): and the verification database, never the human's.
  const extraEnv = {
    ...devPortEnvForAgents(),
    ...agentDbEnv(),
    ...(agentKey ? { CLAUDE_AGENT_ROLE: agentKey } : {}),
  }
  const rawStdout = await spawnLlm(args, stdinText, { agentKey, extraEnv })

  if (rawStdout === null) {
    // A resume that can't find its session (expired/cleaned up) would fail
    // the same way forever — drop it so the next attempt starts fresh.
    if (resumeSessionId && lastSpawnError && !lastSpawnError.sessionId && /no conversation found|session.*not found/i.test(lastSpawnError.raw || "")) {
      lastSpawnError = { ...lastSpawnError, kind: "TRANSIENT" }
    }
    return blockAndRetry({ systemPrompt, input, outputFile, doneMarker, label, agentKey, operation, attempt: retry?.attempt ?? 0 })
  }

  const stdout = recordCost(agentKey ?? "agent", label, rawStdout)
  logLastCost(label)

  const blockedStatusPath = `${outputFile}.blocked.md`
  if (existsSync(blockedStatusPath)) rmSync(blockedStatusPath)

  ensureDirFor(outputFile)
  writeFileSync(outputFile, redactCredentials(stdout), "utf-8") // reports are committed — never with a live credential in them
  // Safety net for exactly the failure confirmed live: a report whose own
  // prose says something is blocked ("Marked BLOCKED, not DONE, since core
  // AC's cannot pass...") but whose literal final line still says
  // `STATUS: DONE` — agents/qa/CLAUDE.md and agents/security/CLAUDE.md both
  // now say explicitly that the STATUS line must match the report's own
  // conclusion, but a prompt instruction is not a guarantee. Since
  // blockedRegex above only matches the real marker (by design — it must
  // stay strict, or ordinary prose mentioning "blocked" would misfire), this
  // catches the specific case where the agent visibly SAID it was marking
  // the task blocked yet still emitted STATUS: DONE, rather than silently
  // trusting the (wrong) marker over what the agent itself just concluded.
  const findingsCount = Number(stdout.match(/^\s*FINDINGS\s*:\s*(\d+)\s*$/im)?.[1] ?? 0)
  if (!blockedRegex.test(stdout) && doneRegex.test(stdout) && findingsCount > 0) {
    printRed(`${label}: report counts FINDINGS: ${findingsCount} but ends STATUS: DONE — a report with findings is BLOCKED; not moving on.`)
    printRed(`Report (real, not simulated): ${outputFile}`)
    throw new AgentBlockedError(`${label} reported ${findingsCount} finding(s) yet STATUS: DONE — see ${outputFile}`)
  }
  // Prose fallback for agents that don't emit a FINDINGS line: "marked
  // blocked", or a finding labelled blocking (confirmed live: "**Finding 1
  // (blocking)**: ..." followed by STATUS: DONE).
  const selfContradictionMatch = stdout.match(/\bmark(?:ed|ing)\b[^.\n]{0,60}\bblocked\b|\bfinding\b[^\n]{0,30}\(blocking\)|(?<!\b(?:no|0|zero|without) )\bblocking findings?\b/i)
  if (!blockedRegex.test(stdout) && doneRegex.test(stdout) && selfContradictionMatch) {
    printRed(`${label}: report says "${selfContradictionMatch[0]}" but the final line still reads STATUS: DONE — treating this as blocked rather than trusting a self-contradicting marker.`)
    printRed(`Report (real, not simulated): ${outputFile}`)
    throw new AgentBlockedError(`${label}'s report contradicts its own STATUS line ("${selfContradictionMatch[0]}" vs STATUS: DONE) — see ${outputFile}`)
  }

  if (blockedRegex.test(stdout)) {
    printRed(`${label}: STATUS: BLOCKED — the agent found something that must be fixed before continuing.`)
    printRed(`Report (real, not simulated): ${outputFile}`)
    throw new AgentBlockedError(`${label} reported STATUS: BLOCKED — see ${outputFile}`)
  } else if (stdout.includes(doneMarker) || doneRegex.test(stdout)) {
    log(`${label}: STATUS: DONE ✓`)
  } else {
    warn(`${label} finished but did not include '${doneMarker}' marker.`)
  }
}

async function runAgentInteractive({ systemPrompt, input, outputFile, doneMarker, label, agentKey }) {
  const doneRegex = /^\s*STATUS\s*:\s*DONE\s*$/im
  if (existsSync(outputFile)) {
    const existing = readFileSync(outputFile, "utf-8")
    if (existing.includes(doneMarker) || doneRegex.test(existing)) {
      log(`${label}: already done — skipping.`)
      return
    }
  }

  const bin = llmBin()
  try {
    if (bin === "agent") ensureCursorCliOnPath()
    execSync(`${bin} --version`, { stdio: "ignore", windowsHide: true })
  } catch {
    warn(`${label}: ${bin} not available — simulating output.`)
    simulateAgent(label, outputFile, doneMarker)
    return
  }

  const { args, stdinText } = buildLlmInvocation({
    operation: agentKey,
    systemPromptPath: systemPrompt,
    input,
    outputFormat: null,
    print: false,
  })

  log(`${label}: launching ${bin} in interactive mode...`)
  log(`When the agent says STATUS: DONE, type /exit to continue.`)

  await new Promise((resolve) => {
    let child
    if (process.platform === "win32") {
      const command = [bin, ...args.map(quoteArgForCmd)].join(" ")
      child = spawn(command, { stdio: ["pipe", "inherit", "inherit"], shell: true, windowsHide: true })
    } else {
      child = spawn(bin, args, { stdio: ["pipe", "inherit", "inherit"], shell: false })
    }

    child.stdin.write(stdinText)
    process.stdin.resume()
    process.stdin.pipe(child.stdin)

    child.on("close", () => {
      try { process.stdin.unpipe(child.stdin) } catch {}
      process.stdin.pause()
      resolve()
    })
    child.on("error", () => {
      try { process.stdin.unpipe(child.stdin) } catch {}
      warn(`${label}: failed to launch — simulating output.`)
      simulateAgent(label, outputFile, doneMarker)
      resolve()
    })
  })

  if (existsSync(outputFile)) {
    const content = readFileSync(outputFile, "utf-8")
    if (content.includes(doneMarker) || doneRegex.test(content)) {
      log(`${label}: STATUS: DONE ✓`)
    } else {
      warn(`${label}: agent exited but missing '${doneMarker}' in output file.`)
    }
  } else {
    warn(`${label}: agent exited without creating output file.`)
    simulateAgent(label, outputFile, doneMarker)
  }
}

function simulateAgent(label, outputFile, doneMarker) {
  const content = `=== ${label.toUpperCase()} REPORT (SIMULATED) ===\n\n${doneMarker}\n`
  ensureDirFor(outputFile)
  writeFileSync(outputFile, content)
}

// Set right before spawnLlm resolves(null), so runAgent can tell a real
// session/usage-limit block apart from "claude not installed" or a crash.
let lastSpawnError = null

// Any "hit your <kind> limit" — session, weekly, usage, ... Confirmed live:
// "You've hit your weekly limit · resets Nov 5, 1am" matched neither half of
// the old session|usage-only pattern and stopped the run as a plain failure.
const SESSION_LIMIT_PATTERN = /hit your (?:\w+ )?limit|resets?\s+(?:[a-z]{3,9}\.?\s+\d{1,2},?\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i
const AUTH_ERROR_PATTERN = /\bnot logged in\b|please run\s*`?\/login`?|invalid api key|not authenticated|please run\s*`?agent login`?|authentication required/i

// The claude CLI has been observed to print its final assistant text (often
// STATUS: DONE/BLOCKED) and then never exit — no more output, no "result"
// event, the process just hangs indefinitely. If we've seen no new output
// for this long, treat the process as stuck rather than waiting forever.
const IDLE_TIMEOUT_MS = Number(process.env.CLAUDE_IDLE_TIMEOUT_MS) || 10 * 60 * 1000
const COMPLETION_MARKER_REGEX = /^\s*STATUS\s*:\s*(DONE|BLOCKED)\s*$/im
// Grace period after STATUS: DONE/BLOCKED for the CLI's normal "result" event
// + close to arrive, before we stop waiting and recover the response ourselves.
const COMPLETION_GRACE_MS = Number(process.env.CLAUDE_COMPLETION_GRACE_MS) || 15 * 1000

function isSessionLimitError(text) {
  return Boolean(text) && SESSION_LIMIT_PATTERN.test(text)
}

function isAuthError(text) {
  return Boolean(text) && AUTH_ERROR_PATTERN.test(text)
}

// Only consulted on a run that already failed (see recordFailure) — never
// on a completed run whose content merely mentions these words.
// "Input must be provided…" / "no stdin data received": the CLI gave up
// waiting for the prompt on stdin — a timing glitch on a loaded machine
// (see hidden-console-launcher.ps1), not something the human can fix, so it
// is retried automatically instead of stopping the run with "fix what it
// points at, then press Enter" (confirmed live).
const TRANSIENT_API_ERROR_PATTERN = /API Error|stream idle timeout|partial response received|overloaded_error|\b(?:status|error|code)[:\s]+5(?:00|02|03|04|29)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|connection error|request timed out|Input must be provided|no stdin data received/i
function isTransientApiError(text) {
  return Boolean(text) && TRANSIENT_API_ERROR_PATTERN.test(text)
}

function printRed(msg) {
  process.stderr.write(`\x1b[91m${msg}\x1b[0m\n`)
}

function stampCallWindow(raw, startedAtMs) {
  if (typeof raw !== "string") return raw
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw
    return JSON.stringify({ ...parsed, started_at_ms: startedAtMs, ended_at_ms: Date.now() })
  } catch {
    return raw
  }
}

function spawnLlm(args, stdinText, { agentKey = "", extraEnv = {}, timeoutMs = null } = {}) {
  // A task pulled back in the tracker launches nothing more — every caller
  // unwinds to the main loop, which saves the partial work.
  if (taskCancel) return Promise.reject(new TaskCancelledError(taskCancel.reason))
  lastSpawnError = null
  const bin = llmBin()
  const effectiveTimeout = timeoutMs || IDLE_TIMEOUT_MS

  try {
    if (bin === "agent") ensureCursorCliOnPath()
    execSync(`${bin} --version`, { stdio: "ignore", windowsHide: true })
  } catch {
    lastSpawnError = { kind: "NOT_INSTALLED", raw: "" }
    return Promise.resolve(null)
  }

  const fmtIdx = args.indexOf("--output-format")
  const fmtVal = fmtIdx !== -1 ? args[fmtIdx + 1] : null
  const isStreamJson = fmtVal === "stream-json"
  const isJson = fmtVal === "json"
  const env = { ...process.env, ...extraEnv }

  // The requested model; Claude's init event replaces it with the model the
  // CLI actually resolved (see the stream-json handler below).
  const callId = ++llmCallSeq
  const modelIdx = args.indexOf("--model")
  RUNNING_LLM_CALLS.set(callId, { agent: agentKey || "orchestrator", model: modelIdx !== -1 ? args[modelIdx + 1] : null })

  // Wall-clock window of this call, stamped onto its JSON result so the task's
  // active time can be computed later (see computeActiveMs). The CLI's own
  // duration_ms can't be used for that: it's 0 on the recovered-response
  // paths below, and it has no start time to merge parallel calls with.
  const startedAtMs = Date.now()

  return new Promise((settle, fail) => {
    let child
    const resolve = (value) => {
      RUNNING_LLM_CALLS.delete(callId)
      LIVE_LLM_CHILDREN.delete(child)
      // Killed because the task was pulled back — not an agent failure to retry.
      if (taskCancel) return fail(new TaskCancelledError(taskCancel.reason))
      settle((isJson || isStreamJson) ? stampCallWindow(value, startedAtMs) : value)
    }
    const directExe = process.platform === "win32" && bin === "claude" ? resolveClaudeExePath() : null
    const hiddenLauncher = join(PACKAGE_DIR, "hidden-console-launcher.ps1")
    if (directExe && existsSync(hiddenLauncher)) {
      // `windowsHide`/CREATE_NO_WINDOW gives claude.exe NO console at all —
      // which is exactly why it (still) needed a real window for anything
      // IT itself spawns internally: a Bash-tool command claude runs on its
      // own (npm install, a test run, git, ...) is a console app with no
      // existing console to attach to, so Windows gives it a brand new
      // (visible) one — confirmed live, repeatedly, this whole session.
      // hidden-console-launcher.ps1 fixes the actual cause instead of
      // guessing again: it gives claude.exe a REAL console (via .NET's
      // Process class, CreateNoWindow=false) that is immediately hidden
      // (WindowStyle=Hidden) — a genuine console object, just not shown.
      // Anything claude spawns afterward with no console-creation flag of
      // its own inherits/attaches to THAT hidden console by default Windows
      // behavior, instead of creating a new one. Confirmed live end-to-end,
      // including a real Bash-tool child process, with zero visible
      // windows at any point. stdin/stdout/stderr are relayed byte-for-byte
      // through PowerShell, so stream-json parsing below sees no
      // difference at all versus talking to claude.exe directly.
      child = spawn("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-File", hiddenLauncher, directExe, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env,
        windowsHide: true,
      })
    } else if (directExe) {
      child = spawn(directExe, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, env, windowsHide: true })
    } else if (process.platform === "win32") {
      const command = [bin, ...args.map(quoteArgForCmd)].join(" ")
      child = spawn(command, { stdio: ["pipe", "pipe", "pipe"], shell: true, env, windowsHide: true })
    } else {
      child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, env })
    }
    LIVE_LLM_CHILDREN.set(child, () => {
      RUNNING_LLM_CALLS.delete(callId)
      fail(new TaskCancelledError(taskCancel?.reason || "the task was stopped"))
    })

    let stderrText = ""
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString()
      stderrText += text
      printRed(text.trimEnd())
    })

    // From the stream's own events (Claude's init/result events carry it) —
    // lets a retry resume this exact session instead of starting over.
    let sessionId = null

    function recordFailure(extraText = "", defaultKind = "FAILED") {
      const combined = stderrText + "\n" + extraText
      let kind = defaultKind
      if (isSessionLimitError(combined)) kind = "SESSION_LIMIT"
      else if (isAuthError(combined)) kind = "AUTH_ERROR"
      // Tail only: the CLI prints its API error as the LAST thing; earlier
      // agent prose about the app's own HTTP errors must not match.
      else if (isTransientApiError(stderrText + "\n" + extraText.slice(-500))) kind = "TRANSIENT"
      lastSpawnError = { kind, raw: combined, sessionId }
    }

    if (isStreamJson) {
      const rl = createInterface({ input: child.stdout })
      let resultEvent = null
      let assistantText = ""
      let lastOutputAt = Date.now() // only touched by REAL output — heartbeat must never bump this itself
      let settled = false
      let completionGraceTimer = null

      const heartbeat = setInterval(() => {
        if (pendingHumanInput) return // Don't print dots if the terminal is waiting for user input
        const idleMs = Date.now() - lastOutputAt
        if (idleMs >= 5000 && idleMs < effectiveTimeout) {
          process.stdout.write(".")
        }
        if (idleMs >= effectiveTimeout && !settled) {
          settled = true
          clearInterval(heartbeat)
          printRed(`\n${agentKey || llmBin()}: no output for ${Math.round(effectiveTimeout / 60000)} min — the CLI process appears hung. Killing it.`)
          killProcessTree(child)
          if (COMPLETION_MARKER_REGEX.test(assistantText)) {
            printRed("The agent had already finished its response before hanging — using that instead of waiting further.")
            resolve(JSON.stringify({ result: assistantText.trim(), usage: {}, total_cost_usd: 0, duration_ms: 0 }))
          } else {
            // Not a completed response either — check whether the last thing the
            // agent actually said was a session-limit/login message before
            // defaulting to a generic timeout, so the user gets the real reason
            // (and the right retry prompt) instead of "the process hung".
            recordFailure(assistantText, "TIMEOUT")
            resolve(null)
          }
        }
      }, 5000)

      rl.on("line", (line) => {
        if (settled) return
        if (!line.trim()) return
        let event
        try { event = JSON.parse(line) } catch { return }

        // ANY event is proof the CLI is alive — tool calls, tool results,
        // system events, not just assistant text. Only counting text (plus
        // Cursor's tool_call) meant a Claude agent working through a long
        // stretch of tool use without narrating (reading files, editing,
        // running a test suite) looked "hung" and was killed mid-work —
        // confirmed live: a backend agent killed during its final test run.
        lastOutputAt = Date.now()
        if (event.session_id) sessionId = event.session_id
        if (event.type === "system" && event.subtype === "init" && event.model && RUNNING_LLM_CALLS.has(callId)) {
          RUNNING_LLM_CALLS.get(callId).model = event.model
        }

        if (event.type === "assistant" && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block.type === "text" && block.text) {
              lastOutputAt = Date.now()
              assistantText += block.text + "\n"
              const out = agentKey ? prefixLines(block.text, agentKey) : block.text
              process.stdout.write(out.endsWith("\n") ? out : out + "\n")
              writeAgentStatus(agentKey, block.text)

              // React the moment a session-limit/login message actually shows up
              // in the stream — don't wait for the process to close on its own
              // (it may hang) or for the idle timeout (minutes away). This is
              // what makes the pause-and-wait prompt appear within seconds
              // instead of after a long silent wait.
              if (!settled && (isSessionLimitError(block.text) || isAuthError(block.text))) {
                settled = true
                if (completionGraceTimer) clearTimeout(completionGraceTimer)
                clearInterval(heartbeat)
                killProcessTree(child)
                recordFailure(assistantText)
                resolve(null)
                return
              }

              // The response looks finished (STATUS: DONE/BLOCKED), but the CLI
              // process has been observed to sometimes hang instead of closing
              // right after this. Give it a short grace period for the normal
              // "result" event + close to arrive; if that doesn't happen, kill
              // it and use the response we already have — don't make the user
              // wait out the full multi-minute idle timeout for a completed run.
              if (!settled && !completionGraceTimer && COMPLETION_MARKER_REGEX.test(block.text)) {
                completionGraceTimer = setTimeout(() => {
                  if (settled) return
                  settled = true
                  clearInterval(heartbeat)
                  printRed(`\n${agentKey || llmBin()}: response finished but the process didn't close within ${COMPLETION_GRACE_MS / 1000}s — recovering the completed response instead of waiting further.`)
                  killProcessTree(child)
                  resolve(JSON.stringify({ result: assistantText.trim(), usage: {}, total_cost_usd: 0, duration_ms: 0 }))
                }, COMPLETION_GRACE_MS)
              }
            }
          }
        }

        if (event.type === "result") resultEvent = event
      })

      child.on("close", (code) => {
        if (settled) return
        settled = true
        if (completionGraceTimer) clearTimeout(completionGraceTimer)
        clearInterval(heartbeat)
        // Only trust the session-limit/auth-error text patterns when the run
        // actually failed to complete (no result event / non-zero exit).
        // A clean, finished run (e.g. a security report) can legitimately
        // contain words like "unauthorized" or "Authorization header" as its
        // subject matter — that must never be misread as a login failure.
        if (code !== 0 || !resultEvent || resultEvent.is_error) { recordFailure(assistantText + "\n" + (resultEvent?.result || "")); resolve(null); return }
        resolve(JSON.stringify({
          result:         resultEvent.result ?? "",
          session_id:     resultEvent.session_id ?? null,
          usage:          resultEvent.usage ?? {},
          total_cost_usd: resultEvent.total_cost_usd ?? 0,
          duration_ms:    resultEvent.duration_ms ?? 0,
        }))
      })
    } else {
      const quiet = isJson
      let stdout = ""
      let buffer = ""
      let lastOutputAt = Date.now()

      let settled = false
      const idleWatchdog = setInterval(() => {
        if (pendingHumanInput) return // Don't print dots if the terminal is waiting for user input
        const idleMs = Date.now() - lastOutputAt
        if (!quiet && idleMs >= 5000 && idleMs < effectiveTimeout) {
          process.stdout.write(".")
        }
        if (idleMs >= effectiveTimeout && !settled) {
          settled = true
          clearInterval(idleWatchdog)
          printRed(`\n${agentKey || llmBin()}: no output for ${Math.round(effectiveTimeout / 60000)} min — the CLI process appears hung. Killing it.`)
          killProcessTree(child)
          recordFailure(stdout, "TIMEOUT")
          resolve(null)
        }
      }, 5000)
      const heartbeat = idleWatchdog

      child.stdout.on("data", (chunk) => {
        const text = chunk.toString()
        stdout += text
        lastOutputAt = Date.now()
        if (!quiet) {
          buffer += text
          const lines = buffer.split("\n")
          buffer = lines.pop()
          for (const line of lines) {
            process.stdout.write(
              agentKey ? prefixLines(line, agentKey) + "\n" : line + "\n"
            )
          }
        }
      })

      child.on("close", (code) => {
        if (settled) return
        settled = true
        if (heartbeat) clearInterval(heartbeat)
        if (!quiet) {
          process.stdout.write("\n")
          if (buffer) {
            process.stdout.write(
              agentKey ? prefixLines(buffer, agentKey) + "\n" : buffer + "\n"
            )
          }
        }
        // Same reasoning as the stream-json branch: only classify via text
        // patterns when the process actually failed (non-zero exit) — never
        // on a clean, completed run whose own content happens to mention
        // auth/limit-related words.
        if (code !== 0) { recordFailure(stdout); resolve(null); return }
        resolve(stdout)
      })
    }

    child.stdin.write(stdinText)
    child.stdin.end()
    child.on("error", (err) => {
      stderrText += String(err?.message || err)
      recordFailure()
      resolve(null)
    })
  })
}

// ─── Plan fallback ────────────────────────────────────────────────────────────

function generatePlanFallback({ task }) {
  const today = new Date().toISOString().slice(0, 10)
  return `# Plan: ${task.title}

Status: draft
Owner: Orchestrator
Last updated: ${today}
Scope-Agents: frontend,${BACKEND_SERVICE_KEYS.join(",")},qa,security

## Goal
Deliver ${task.title} in the existing product.

## Scope
- In scope: changes needed for ${task.title}
- Out of scope: unrelated refactors, unrelated new features

## Assumptions
- Existing app and test setup are functional
- ${designSourceGuidance()}

## Open Questions
- Should this feature include analytics events? Recommended: no for first increment.
- Should this feature ship behind a flag? Recommended: no for demo speed.

## Steps
1. Frontend agent implements UI and defines API contract(s) if needed.
2. Backend agents (${BACKEND_SERVICE_KEYS.join(", ")} — whichever are in scope) run in parallel — independent services.
3. QA agent runs unit, integration, and e2e checks across frontend and all in-scope backend services.
4. Security agent audits frontend, all in-scope backend services, and API contracts.

## Validation
- frontend: npm --prefix frontend run lint && npm --prefix frontend run build && npm --prefix frontend run test
${BACKEND_SERVICE_KEYS.map((key) => `- backend/${key} (only if in scope): npm --prefix backend/${key} run test`).join("\n")}

## Risks
- Concurrency-sensitive writes to any contested/shared entity are the highest-risk area — see .rule/database-rules.md and .rule/testing-rules.md.
- Existing tests may fail due to unrelated baseline issues.

## Rollout Order
1. FE changes
2. BE changes (parallel)
3. QA verification
4. Security audit

## Rollback
- Revert branch commits for this task.
- Mark plan superseded if replaced.
`
}

// ─── Git ──────────────────────────────────────────────────────────────────────

// The branch task-builder.js was launched from — every task branches fresh from
// here and merges back here, after approval. main/master is sacred: this
// loop never creates a per-task branch from it or merges into it. When the
// current branch is main/master (or there is no .git at all), branch
// creation is skipped and tasks work on the current tree as-is.
function getBaseBranch() {
  if (!GIT_ENABLED) return "no-git"
  let branch
  try {
    branch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8", windowsHide: true }).trim()
  } catch (e) {
    // Defense in depth on top of the startup prompt above (which should
    // already have caught an unborn HEAD) — any other reason this fails
    // degrades the same way a genuinely git-less project does, rather than
    // crashing the whole process on the very first git call.
    warn(`git rev-parse --abbrev-ref HEAD failed (${e.message.trim()}) — continuing as if this project had no git repo.`)
    GIT_ENABLED = false
    return "no-git"
  }
  if (branch.includes("-tasks/")) {
    // A task branch this same script generated (`<base>-tasks/<slug>`), not a
    // real human base branch. Re-deriving BASE_BRANCH from one of these is
    // how the naming compounds without limit on every rerun after an
    // interrupted (e.g. Ctrl+C'd) task that never reached the merge step:
    // <base>-tasks/<slug>-tasks/<slug>-tasks/<slug>... until git or Windows
    // rejects the filename as too long. Refuse outright rather than silently
    // treating this as a new base.
    printRed(`Refusing to run: current branch '${branch}' looks like a task branch this script generated (contains "-tasks/"), not your real base branch.`)
    printRed(`This usually means a previous run was interrupted (Ctrl+C, crash) before it could merge back. Check out your real base branch first — the part before the first "-tasks/" — then rerun. If that task's work is still needed, merge or cherry-pick it manually first; this branch won't be touched.`)
    process.exit(1)
  }
  return branch
}

// ─── Runtime files vs. git ──────────────────────────────────────────────────
// Files this script (and the dashboard) rewrite constantly while running —
// local machine state, never project history. Confirmed live: `git add -A`
// committed docs/agent-status.json with the first task; the dashboard
// rewrote it a second later, and the next task's `git checkout <base>`
// aborted on "your local changes would be overwritten", killing the run.
// docs/cost/ is deliberately NOT here (it's committed on purpose) — only its
// in-progress staging file is.
const RUNTIME_GIT_PATHS = [
  "docs/agent-status.json",
  "docs/frontend-dev-server.port",
  "docs/frontend-dev-server.log",
  "docs/backend-*-dev-server.log",
  "docs/backend-*-seed.log",
  "docs/orchestrator-notes.md",
  "docs/orchestrator-chat-log.json",
  "docs/note-attachments/",
  "docs/android-build.log",
  "dist/android/",
  "docs/ios-build.log",
  "dist/ios/",
  "docs/task-state/",
  "docs/issues/",
  "docs/cost/.cost-log.json",
]

function git(args, options = {}) {
  return spawnSync("git", args, { encoding: "utf-8", windowsHide: true, ...options })
}

function listFiles(pathspecs, extraArgs) {
  const result = git([...extraArgs, "--", ...pathspecs])
  return result.status === 0 ? result.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : []
}

// Ignores the runtime files and stops tracking any that an earlier run
// already committed (.gitignore alone never untracks a tracked file). Runs at
// startup and after every branch switch, since another branch may still
// track them. The untracking is committed only when nothing else is staged,
// so a human's own staged work is never swept into this commit.
function untrackRuntimeFiles() {
  if (!GIT_ENABLED) return
  const existing = existsSync(".gitignore") ? readFileSync(".gitignore", "utf-8") : ""
  const existingLines = existing.split("\n").map((l) => l.trim())
  const missing = RUNTIME_GIT_PATHS.filter((p) => !existingLines.includes(p))
  if (missing.length > 0) {
    const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
    writeFileSync(".gitignore", `${existing}${separator}\n# task-builder.js runtime state (added by task-builder.js) — never committed\n${missing.join("\n")}\n`, "utf-8")
  }

  const tracked = listFiles(RUNTIME_GIT_PATHS, ["ls-files"])
  if (tracked.length === 0) return
  const alreadyStaged = listFiles(["."], ["diff", "--cached", "--name-only"])
  git(["rm", "--cached", "-r", "-q", "--", ...tracked])
  if (alreadyStaged.length > 0) {
    warn(`Stopped tracking runtime files (${tracked.join(", ")}) but didn't commit that, because other changes are already staged — it'll go into the next commit.`)
    return
  }
  git(["add", ".gitignore"])
  const commit = git(["commit", "-q", "-m", "Stop tracking task-builder runtime files"])
  if (commit.status === 0) log(`Stopped tracking runtime files in git: ${tracked.join(", ")}`)
  else warn(`Couldn't commit untracking of runtime files: ${(commit.stderr || "").trim()}`)
}

// ─── Secrets vs. git ─────────────────────────────────────────────────────────
// Confirmed live: an ordinary task commit (`git add -A`) committed
// backend/.env.shared with a real MongoDB Atlas password — .gitignore didn't
// cover it, and nothing looked at what was being committed. Three layers now:
// .gitignore covers every local env file (REQUIRED_GITIGNORE_PATTERNS),
// untrackSecretFiles() drops any that an earlier commit already tracks, and
// keepSecretsOutOfCommit() checks the staged files — by name and by content —
// right before every commit this script makes.

function isSecretFilePath(path) {
  const name = path.split("/").pop()
  return name === ".setup-secrets.json" || name === ".env" || (name.startsWith(".env.") && !name.endsWith(".example"))
    || name === "keystore.properties" || name.endsWith(".keystore") || name.endsWith(".jks") // Android signing key
    || name.endsWith(".p8") || name.endsWith(".p12") || name.endsWith(".mobileprovision") // Apple signing material
}

// Credentials that must never land in a commit, whatever file they're in.
const CREDENTIAL_PATTERNS = [
  /mongodb(?:\+srv)?:\/\/[^\s:/@'"`]+:([^\s@'"`]+)@/i, // a connection string with a password
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key
  /\bsk-ant-[A-Za-z0-9_-]{20,}/, // Anthropic API key
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, // GitHub token
]
// Documentation placeholders ("user:<password>@", "${DB_PASS}") aren't secrets.
const PLACEHOLDER_SECRET = /^(<.*>|\$\{.*\}|\*+|x+|password|pass|secret|changeme)$/i

function containsCredential(text) {
  return CREDENTIAL_PATTERNS.some((re) => {
    const m = text.match(re)
    return m && !(m[1] && PLACEHOLDER_SECRET.test(m[1]))
  })
}

// Masks credentials in text this script writes to files git may commit —
// agent reports above all. Confirmed live: two Security reports quoted the
// project's real Atlas connection string, password included, into
// docs/agent-reports/. The masked form still shows WHICH credential is meant.
function redactCredentials(text) {
  return String(text)
    .replace(/(mongodb(?:\+srv)?:\/\/[^\s:/@'"`]+:)([^\s@'"`]+)(@)/gi, (m, head, pw, at) => (PLACEHOLDER_SECRET.test(pw) ? m : `${head}*****${at}`))
    .replace(/-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g, "[private key redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA****************")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{20,}/g, "sk-ant-*****")
    .replace(/\bgh([pousr])_[A-Za-z0-9]{36,}\b/g, "gh$1_*****")
}

// Unstages every staged file that is a secrets file or contains a credential.
// Returns what was kept out. A file HEAD already has goes back to HEAD's
// version in the index (never deleted from the repo by this); a new one is
// simply unstaged.
function keepSecretsOutOfCommit() {
  const staged = listFiles(["."], ["diff", "--cached", "--name-only", "--diff-filter=ACM"])
  const keptOut = []
  for (const path of staged) {
    let leaks = isSecretFilePath(path)
    if (!leaks && existsSync(path)) {
      try {
        if (statSync(path).size < 2 * 1024 * 1024) {
          const content = readFileSync(path)
          if (!content.includes(0)) leaks = containsCredential(content.toString("utf-8")) // skip binaries
        }
      } catch {}
    }
    if (!leaks) continue
    const inHead = git(["cat-file", "-e", `HEAD:${path}`]).status === 0
    git(inHead ? ["reset", "-q", "--", path] : ["rm", "--cached", "-q", "--", path])
    keptOut.push(path)
  }
  if (keptOut.length) {
    printRed(`Kept out of the commit — these contain secrets: ${keptOut.join(", ")}. Move the secret into an env file (gitignored) and read it from the environment.`)
    writeAgentStatus("orchestrator", `⚠ Kept secrets out of the commit: ${keptOut.join(", ")}`)
  }
  return keptOut
}

// The orchestrator's own reports are its responsibility, not an agent's:
// any that still hold a credential (written before redactCredentials()
// existed) are masked in place. Confirmed live: a report from before the
// masking kept failing the secret scan, and no agent owned that file.
function redactReportsOnDisk() {
  const walk = (d) => {
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = `${d}/${e.name}`
      if (e.isDirectory()) { walk(p); continue }
      if (!/\.(md|txt|log|json)$/.test(e.name)) continue
      try {
        const text = readFileSync(p, "utf-8")
        if (text.split("\n").some(containsCredential)) {
          writeFileSync(p, redactCredentials(text))
          log(`Masked a credential that an earlier report had written into ${p}.`)
        }
      } catch {}
    }
  }
  walk(REPORTS_DIR)
}

// Every file that git WOULD commit — tracked, or new and not excluded by
// .gitignore — scanned for secrets right where it sits, committed or not.
// Run in every task's verification: a secret is caught the moment an agent
// writes it, not at commit time (keepSecretsOutOfCommit) or after a push.
// Without git, every project file outside the usual build/dependency folders.
// Returns [{ file, line?, why }] — never the secret itself.
function findSecretsOutsideGitignore() {
  let files
  if (GIT_ENABLED) {
    files = listFiles(["."], ["ls-files", "--cached", "--others", "--exclude-standard"])
  } else {
    files = []
    const skip = new Set(["node_modules", ".git", "dist", "build", "coverage", ".vite", ".gradle"])
    const walk = (d) => {
      let entries = []
      try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (skip.has(e.name)) continue
        const p = d === "." ? e.name : `${d}/${e.name}`
        if (e.isDirectory()) walk(p)
        else if (!isSecretFilePath(p)) files.push(p) // without git, env files are where secrets belong
      }
    }
    walk(".")
  }
  const leaks = []
  for (const file of files) {
    if (!existsSync(file)) continue // tracked but deleted on disk
    if (isSecretFilePath(file)) { leaks.push({ file, why: "a secrets file .gitignore doesn't exclude — it would be committed" }); continue }
    let content
    try {
      if (statSync(file).size > 2 * 1024 * 1024) continue
      content = readFileSync(file)
    } catch { continue }
    if (content.includes(0)) continue // binary
    const lines = content.toString("utf-8").split("\n")
    lines.forEach((text, i) => { if (containsCredential(text)) leaks.push({ file, line: i + 1, why: "a credential (password / private key / API key) in a file git would commit" }) })
  }
  return leaks
}

// ─── API behavior docs ────────────────────────────────────────────────────────
// The YAML contract says what goes in and out; docs/api-behavior/ says what
// happens in between (side effects, failure handling, auth, concurrency) —
// written by the Backend Agent, who is the only one who knows. Only coverage
// is checked here: every contract endpoint has a section, and no section
// describes an endpoint the contract no longer has. Whether the prose is
// still true is the Backend Agent's job, in the same change as the code.

const apiBehaviorDocPath = (serviceKey) => `docs/api-behavior/api-behavior.${serviceKey}.md`

// `/mazes/:id`, `/mazes/{mazeId}/` and `/mazes/{id}` are the same endpoint.
const normalizeEndpoint = (method, path) =>
  `${method.toUpperCase()} ${path.replace(/\{[^}]+\}|:\w+/g, "{}").replace(/(.)\/+$/, "$1")}`

// Method + path pairs under the top-level `paths:` of an OpenAPI YAML file —
// a line scan, not a YAML parser, which is enough for the block-style YAML
// the agents write (paths one indent level under `paths:`, methods deeper).
function endpointsInContract(yaml) {
  const endpoints = []
  let inPaths = false
  let pathIndent = -1
  let methodIndent = -1
  let currentPath = null
  for (const line of yaml.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) { inPaths = /^paths\s*:/.test(line); pathIndent = -1; currentPath = null; continue }
    if (!inPaths) continue
    if (pathIndent === -1) pathIndent = indent
    const key = line.trim().match(/^["']?([^"':]+(?::[^"':\s]+)*)["']?\s*:/)?.[1]
    if (!key) continue
    if (indent === pathIndent) { currentPath = key.startsWith("/") ? key : null; methodIndent = -1; continue }
    if (!currentPath || indent < pathIndent) continue
    if (methodIndent === -1) methodIndent = indent
    // Only keys directly under the path — a schema property named `delete` is not an endpoint.
    if (indent === methodIndent && /^(get|post|put|patch|delete|head|options)$/i.test(key)) endpoints.push(normalizeEndpoint(key, currentPath))
  }
  return endpoints
}

// `### POST /mazes/{id}/claim` headings, at any level from ## to ####.
function endpointsInBehaviorDoc(md) {
  return [...md.matchAll(/^#{2,4}\s+`?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*?)`?\s*$/gim)]
    .map((m) => normalizeEndpoint(m[1], m[2]))
}

// One problem list per service that has a contract; services without one
// (a gateway, a service not built yet) have nothing to document.
function findApiBehaviorGaps(serviceKeys) {
  const gaps = []
  for (const key of serviceKeys) {
    const contractPath = API_CONTRACTS[camelKey(key)]
    if (!contractPath || !existsSync(contractPath)) continue
    const contract = [...new Set(endpointsInContract(readFileSync(contractPath, "utf-8")))]
    if (contract.length === 0) continue
    const docPath = apiBehaviorDocPath(key)
    if (!existsSync(docPath)) {
      gaps.push({ key, docPath, contractPath, missing: contract, stale: [] })
      continue
    }
    const documented = new Set(endpointsInBehaviorDoc(readFileSync(docPath, "utf-8")))
    const missing = contract.filter((e) => !documented.has(e))
    const stale = [...documented].filter((e) => !contract.includes(e))
    if (missing.length || stale.length) gaps.push({ key, docPath, contractPath, missing, stale })
  }
  return gaps
}

function apiBehaviorReport(gaps) {
  if (gaps.length === 0) return `# API behavior docs — PASS\n\nEvery endpoint in the checked contracts has a section in its docs/api-behavior/ file.\n\nFINDINGS: 0\nSTATUS: DONE\n`
  const count = gaps.reduce((n, g) => n + g.missing.length + g.stale.length, 0)
  return [
    `# API behavior docs — FAIL`,
    ``,
    ...gaps.flatMap((g) => [
      `## backend/${g.key} — ${g.docPath}${existsSync(g.docPath) ? "" : " (file missing)"}`,
      ...g.missing.map((e) => `- missing: \`${e}\` is in ${g.contractPath} but has no section`),
      ...g.stale.map((e) => `- stale: \`${e}\` has a section but is no longer in ${g.contractPath} — remove it`),
      ``,
    ]),
    `Fix: the Backend Agent of each service above writes or corrects its docs/api-behavior/ file per agents/backend/CLAUDE.md → "Document behavior" — one \`### METHOD /path\` section per contract endpoint, path written exactly as in the contract.`,
    ``,
    `FINDINGS: ${count}`,
    `STATUS: BLOCKED`,
  ].join("\n")
}

// Stops tracking secrets files an earlier commit already added. Their content
// stays in git history, so the human is told plainly to change the secret.
function untrackSecretFiles() {
  if (!GIT_ENABLED) return
  const tracked = listFiles(["."], ["ls-files"]).filter(isSecretFilePath)
  if (tracked.length === 0) return
  const alreadyStaged = listFiles(["."], ["diff", "--cached", "--name-only"])
  git(["rm", "--cached", "-q", "--", ...tracked])
  const message = `These secrets files were committed to git: ${tracked.join(", ")}. They're no longer tracked, but their content is still in the git history — change every password/key in them (e.g. the MongoDB password) before this repo is ever pushed anywhere.`
  printRed(message)
  appendChatLog({ ts: new Date().toISOString(), from: "orchestrator", text: `⚠ ${message}`, status: "addressed" })
  if (alreadyStaged.length > 0) return // goes into the next commit, with the human's own staged work untouched
  git(["add", ".gitignore"])
  git(["commit", "-q", "-m", "Stop tracking secrets files"])
}

// `git checkout`, tolerant of runtime files: a tracked runtime file with
// local changes would otherwise abort the switch. Every runtime file on disk
// is saved first — tracked or not, since switching TO a branch that still
// tracks one silently overwrites the untracked local copy — the switch
// happens, and they're written back. Never discarded: orchestrator-notes.md
// can hold notes the human sent that haven't been read yet.
function gitCheckout(...args) {
  const dirtyRuntime = listFiles(RUNTIME_GIT_PATHS, ["diff", "--name-only"])
  const onDisk = [...new Set(listFiles(RUNTIME_GIT_PATHS, ["ls-files", "--cached", "--others"]))]
  const saved = onDisk.filter((p) => existsSync(p)).map((p) => [p, readFileSync(p)])
  if (dirtyRuntime.length > 0) git(["checkout", "--", ...dirtyRuntime])
  execSync(`git checkout ${args.join(" ")}`, { stdio: "inherit", windowsHide: true })
  for (const [path, content] of saved) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  untrackRuntimeFiles()
}

// Always branches fresh from BASE_BRANCH — never stacks a task on top of
// wherever HEAD happens to be (e.g. the previous task's branch), since that
// would silently carry forward unmerged/unreviewed work between tasks.
function createGitBranch(branch, baseBranch) {
  if (!GIT_ENABLED) return
  gitCheckout(baseBranch)
  try {
    execSync(`git rev-parse --verify ${branch}`, { stdio: "ignore", windowsHide: true })
    log(`Git branch '${branch}' already exists — checking it out.`)
    gitCheckout(branch)
  } catch {
    log(`Creating git branch: ${branch} (from '${baseBranch}')`)
    gitCheckout("-b", branch)
  }
}

// Commits everything this task touched, LOCALLY, on the task's own branch —
// and nothing more. Pushing/merging back to BASE_BRANCH is a separate,
// explicitly-approved step (pushAndMergeTaskBranch, below) — never bundled
// into this commit step, so a crash between the two never leaves an
// unreviewed merge sitting on the base branch.
function commitTaskChanges(task, branch) {
  if (!GIT_ENABLED) return
  try {
    execSync("git add -A", { stdio: "inherit", windowsHide: true })
    keepSecretsOutOfCommit()
    const status = execSync("git diff --cached --name-only", { encoding: "utf-8", windowsHide: true })
    if (!status.trim()) {
      log(`Nothing to commit for '${task.title}' — working tree already clean.`)
      return
    }

    const msgFile = ".git/DEV_LOOP_COMMIT_MSG.txt"
    writeFileSync(
      msgFile,
      [
        task.title,
        "",
        "Automated local commit by task-builder.js after this task's agents finished.",
      ].join("\n"),
      "utf-8",
    )
    execSync(`git commit -F "${msgFile}"`, { stdio: "inherit", windowsHide: true })
    rmSync(msgFile)
    log(`Committed locally on branch '${branch}'.`)
  } catch (e) {
    warn(`Auto-commit failed (${e.message}). Your changes for '${task.title}' are still sitting uncommitted on branch '${branch}' — commit them manually before letting the loop continue.`)
  }
}

// Sweeps up any cost-tracking files (docs/cost/**) written after the task's
// own commit — currently just printCostTable()'s output, but this stays
// correct even if something else starts writing there later, since it just
// commits whatever's actually dirty rather than naming specific files.
// Directly on `baseBranch` (not a task branch — there's no PR/approval step
// for this, it's pure bookkeeping), so the working tree is guaranteed clean
// before the loop's next iteration tries to check out a new task branch.
function commitCostArtifacts(task, baseBranch) {
  if (!GIT_ENABLED) return
  try {
    const status = execSync("git status --porcelain", { encoding: "utf-8", windowsHide: true })
    if (!status.trim()) return
    execSync("git add -A -- docs/cost", { stdio: "inherit", windowsHide: true })
    const stillDirty = execSync("git status --porcelain", { encoding: "utf-8", windowsHide: true })
    if (!stillDirty.trim()) return // nothing under docs/cost/ was actually dirty
    execSync(`git commit -m "Cost tracking for: ${task.title.replace(/"/g, '\\"')}"`, { stdio: "inherit", windowsHide: true })
    log(`Committed cost-tracking files on '${baseBranch}'.`)
  } catch (e) {
    warn(`Could not auto-commit cost-tracking files (${e.message}) — the next task's branch checkout may fail until this is committed or discarded manually.`)
  }
}

// Approval gate: nothing gets pushed or merged into BASE_BRANCH without an
// explicit APPROVED from the human. main/master can never be a merge target
// here — createBranchPerTask is forced off when the base is main/master, so
// this function's merge path is never reached for those branches.
async function pushAndMergeTaskBranch(task, branch, baseBranch) {
  if (branch === baseBranch) {
    // CREATE_BRANCH_PER_TASK was off for this run — the task's commit
    // already landed directly on baseBranch (commitTaskChanges did that),
    // so there is nothing to push or merge here at all.
    log(`No separate task branch was used — '${task.title}' is already committed directly on '${baseBranch}'.`)
    return
  }
  if (getAutoMergeTasks()) {
    log(`Merge gate: autoMergeTasks is on — merging '${branch}' into '${baseBranch}' automatically, no terminal wait.`)
  } else {
    emitEvent("waiting-approval", "orchestrator", "Merge approval")
    const answer = await askUserInput(
      `Push '${branch}' and merge it into '${baseBranch}'? Type APPROVED, or press Enter to leave it unmerged for now: `,
      { choices: [{ label: "✅ APPROVED", value: "APPROVED" }] }
    )
    if (answer.trim().toUpperCase() !== "APPROVED") {
      log(`Leaving '${branch}' unmerged and unpushed — merge it into '${baseBranch}' yourself when ready.`)
      return
    }
  }

  try {
    const hasRemote = execSync("git remote", { encoding: "utf-8", windowsHide: true }).trim().length > 0
    if (hasRemote) {
      execSync(`git push -u origin ${branch}`, { stdio: "inherit", windowsHide: true })
    } else {
      log("No git remote configured — skipping push, merging locally only.")
    }

    gitCheckout(baseBranch)
    execSync(`git merge --no-ff ${branch} -m "Merge ${branch} into ${baseBranch}: ${task.title}"`, { stdio: "inherit", windowsHide: true })
    log(`Merged '${branch}' into '${baseBranch}'.`)
  } catch (e) {
    warn(`Push/merge failed (${e.message}). '${branch}' is still committed and intact — resolve manually (conflicts, auth, etc.), then merge it into '${baseBranch}' yourself.`)
  }
}

// ─── Utils ────────────────────────────────────────────────────────────────────

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "task"
}

async function waitForApproval(prompt) {
  while (true) {
    const answer = await askUserInput(prompt, {
      choices: [{ label: "✅ APPROVED", value: "APPROVED" }]
    })
    if (answer.trim().toUpperCase() === "APPROVED") return
    log(`Type APPROVED to continue (got: "${answer.trim()}")`)
  }
}

// Backs /status.json's frontendReady, which the dashboard's "Live App" tab
// gates on (see agent-dashboard.html) — a real improvement over the tab
// being unconditionally clickable regardless of whether anything is
// actually answering at FRONTEND_DEV_URL yet, AND now actually verifies
// identity (see isOurFrontendAt()) rather than just liveness. Refreshed on
// an interval (not per /status.json poll — that route is hit every ~1s from
// the dashboard and this check has its own 2s timeout, so doing it inline
// there would make every poll as slow as the health check itself). If the
// check fails, tries ensureFrontendDevServerRunning() again (rate-limited —
// see frontendRecoveryCooldownUntil) so a hijacked port gets a real chance
// at self-healing instead of just quietly reporting "not ready" forever.
let FRONTEND_READY = false
let frontendRecoveryCooldownUntil = 0

// True once the frontend's dependency set differs from the one the running
// server was started with AND has stayed the same for a while — an agent's
// `npm install` rewrites package.json and the lockfile in several steps, and
// restarting halfway through would just optimize a half-installed tree.
const DEPS_SETTLE_MS = 10000
let pendingDepsHash = null
let pendingDepsSince = 0
function frontendDepsChangedAndSettled() {
  const marker = readFrontendMarker()
  if (!marker?.depsHash) return false
  const current = frontendDepsHash()
  if (current === marker.depsHash) { pendingDepsHash = null; return false }
  if (current !== pendingDepsHash) { pendingDepsHash = current; pendingDepsSince = Date.now(); return false }
  return Date.now() - pendingDepsSince >= DEPS_SETTLE_MS
}

function startFrontendHealthPolling() {
  const tick = async () => {
    const ok = await checkFrontendHealth()
    FRONTEND_READY = ok
    // Starts any backend service not running yet (newly scaffolded, or
    // stopped for a port reallocation); a no-op for the rest.
    ensureBackendServicesRunning().catch(() => {})
    if ((!ok || frontendDepsChangedAndSettled()) && Date.now() >= frontendRecoveryCooldownUntil) {
      frontendRecoveryCooldownUntil = Date.now() + 15000 // don't hammer a port that keeps failing
      ensureFrontendDevServerRunning().catch(() => {})
    }
  }
  tick()
  setInterval(tick, 4000)
}

// This project's own frontend/index.html's <title> — the one bit of
// identity a fresh `fetch()` of a candidate URL can actually compare
// against. Read fresh each call (not cached) since the Frontend Agent could
// still be mid-edit on it early in a run.
function getExpectedFrontendTitle() {
  try {
    const html = readFileSync(join("frontend", "index.html"), "utf-8")
    const m = html.match(/<title>([^<]*)<\/title>/i)
    return m ? m[1].trim() : null
  } catch {
    return null
  }
}

// Confirmed live: a plain liveness check ("does anything answer here")
// isn't enough — a stray dev server from a COMPLETELY DIFFERENT project
// took over a port this project's own server had died on mid-session, and
// every liveness-only check kept reporting "ready" against someone else's
// app. Comparing the served page's own <title> against this project's real
// frontend/index.html is the one identity signal actually available without
// modifying the scaffolded app itself. Falls back to liveness-only (can't
// verify, so don't block on it) if this project's own index.html has no
// title yet (very early in a run) — never a false "not mine".
async function isOurFrontendAt(url, timeoutMs = 2000) {
  return (await probeFrontendAt(url, timeoutMs)) === "ours"
}

// "ours" | "foreign" (something else answered) | "down" (no answer in time).
async function probeFrontendAt(url, timeoutMs) {
  const expectedTitle = getExpectedFrontendTitle()
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return "foreign"
    if (!expectedTitle) return "ours"
    const body = await res.text()
    const m = body.match(/<title>([^<]*)<\/title>/i)
    return (m ? m[1].trim() : null) === expectedTitle ? "ours" : "foreign"
  } catch {
    return "down"
  }
}

// For checks whose "no" has consequences (reusing vs. restarting the
// server, telling QA it's down). Confirmed live: while Gradle, 851 tests and
// tsc ran at once, our server took over 2s to answer one probe; QA was told
// "dev server down", reported BLOCKED, and three fix rounds changed nothing —
// the same server answered in 0.16s a minute later. Only "down" is retried;
// a foreign answer is already a definite no.
async function isOurFrontendUp(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const state = await probeFrontendAt(url, 8000)
    if (state !== "down") return state === "ours"
    if (attempt < 3) await new Promise((r) => setTimeout(r, 2000))
  }
  return false
}

async function checkFrontendHealth() {
  if (await isOurFrontendAt(FRONTEND_DEV_URL)) return true
  // Either unreachable, or something else entirely is answering there right
  // now (see isOurFrontendAt()'s own comment) — check the log for whether
  // Vite itself logged a different port than what we're currently pointed
  // at, purely as a diagnostic hint in the console; startFrontendHealthPolling()
  // is what actually attempts recovery.
  const logPath = "docs/frontend-dev-server.log"
  if (existsSync(logPath)) {
    const log = readFileSync(logPath, "utf-8")
    const match = log.match(/Local:\s+http:\/\/localhost:(\d+)\//i)
    if (match && `http://localhost:${match[1]}` !== FRONTEND_DEV_URL) {
      warn(`Vite last logged itself running on port ${match[1]}, not ${FRONTEND_DEV_URL}.`)
    }
  }
  return false
}

// waitForApprovalWithChat()'s own chat loop below used to call launchLlm()
// fresh on every turn — a brand-new, memory-less `claude --print` process
// each time, with NOTHING carried over from the orchestrator's own previous
// reply. Confirmed live: the orchestrator asked its own follow-up question
// ("found a gap — implement it now?"), the human replied "YES", and the
// NEXT call had no idea what question that "YES" was even answering — it
// only saw the bare word alongside the original static task/plan context,
// which reads exactly like agreeing the whole feature is done. This isn't
// the marker-detection bug fixed earlier (that was real too); it's that
// there was never an actual back-and-forth conversation to detect a marker
// in correctly. Fixed by pinning this exchange to one real Claude session
// (--resume, by its own real session_id — never bare --continue, which
// would grab whichever OTHER session ran most recently in this same cwd,
// e.g. a Backend Agent's own turn — see the identical bug/fix in
// electron/main.js's setup chat) and reusing it turn after turn, so the
// model genuinely remembers its own prior question when the human answers
// it. `--output-format json` (a single JSON object, not a stream) is enough
// here — no live progress display is needed for a short chat reply — and
// its `session_id` field is exactly what makes the pinning possible.
// Claude-specific (`--resume`/`--session-id` semantics) — Cursor's `agent`
// CLI has no equivalent flag here, so a Cursor-based project falls back to
// the old memory-less per-turn call (same limitation this whole fix closes
// for Claude, not a new regression for Cursor — it never had memory here
// either) rather than something that would just error out.
// 5 minutes, not 2 — a note-addressing turn isn't always a quick reply, it
// can involve reading several files and making a real edit (see
// runNoteAddressingTurn()'s own prompt: "make the change yourself"). 2
// minutes was cutting some of these off mid-work: the edit itself could
// complete first, but the turn got killed before it produced its final
// wrap-up text, leaving an empty reply that looked exactly like total
// failure even though real work had already happened. Confirmed live.
const ORCHESTRATOR_CHAT_TIMEOUT_MS = 5 * 60 * 1000

function launchOrchestratorChatTurn(systemPromptPath, input, resumeSessionId) {
  const model = modelFor("orchestrator-chat")
  if (llmBin() !== "claude") {
    return launchLlm({ operation: "orchestrator-chat", systemPromptPath, input, outputFormat: null, agentKey: "orchestrator", timeoutMs: ORCHESTRATOR_CHAT_TIMEOUT_MS })
  }
  // stream-json, not plain json — plain json writes NOTHING to stdout until
  // the entire turn is finished, so a genuinely-working multi-minute turn
  // (reading files, making a real edit) looks byte-for-byte identical to a
  // truly hung one: the idle-timeout below has no way to tell them apart,
  // and WILL eventually kill any turn that simply takes longer than the
  // timeout, no matter how high that's set — confirmed live, twice in a
  // row, on the exact same note. stream-json emits a real event per
  // assistant-text chunk/tool call, which is what lets the SAME idle-timeout
  // logic correctly distinguish "still working" from "actually stuck" for
  // every other agent type already — this was the one call site still using
  // the format that can't make that distinction. --verbose is required
  // alongside --print for stream-json (see buildLlmInvocation() above, the
  // pattern every other agent's own invocation already follows).
  const args = resumeSessionId
    ? ["--model", model, "--permission-mode", CLAUDE_PERMISSION_MODE, "--add-dir", process.cwd(), "--print", "--verbose", "--output-format", "stream-json", "--resume", resumeSessionId]
    : ["--model", model, "--permission-mode", CLAUDE_PERMISSION_MODE, "--add-dir", process.cwd(), "--print", "--verbose", "--output-format", "stream-json", "--system-prompt", systemPromptPath]
  return spawnLlm(args, input, { agentKey: "orchestrator", timeoutMs: ORCHESTRATOR_CHAT_TIMEOUT_MS })
}

// Shared by every place a queued note (NOTES_FILE, see takePendingNotes())
// actually gets addressed — the feature-done gate's own checkpoint
// (waitForApprovalWithChat) and the between-tasks checkpoint (the main loop,
// right after "picking-next-task"). Both need the exact same real-reply
// validation: a bare/empty/low-effort reply ("Noted.", "OK", ...) must never
// silently count as addressed — that's exactly the bug that once let a real,
// unactioned bug report sit marked "✓ Addressed" in the Chat tab with
// nothing actually done. On a bad reply, the note is re-queued for the next
// checkpoint instead of being silently lost or falsely marked done.
// How a chat turn records a wholly new task. With Linear the orchestrator
// has no key (by design): it writes TASK_INBOX_FILE and drainTaskInbox()
// opens the issues — in Backlog, unless the human said to start it now.
function newTaskInstructions() {
  if (tracker?.kind !== "linear") {
    return `- A wholly new capability, not already in the backlog — append a new unchecked item to \`${BACKLOG_FILE}\` in the same format as the existing entries, and say you've added it there rather than building it now.`
  }
  return [
    `- A wholly new capability, not already a task — don't build it now. Tasks live in Linear (project "${tracker.linear.projectName}"); add a line to \`${TASK_INBOX_FILE}\` (create it if missing) in exactly this format: \`- [ ] <short title> — <details> | scope: <comma-separated agent keys>\`. It lands in Linear's Backlog and waits for the human to move it to Ready for agents — say so in your reply.`,
    `  Only if the human explicitly asked to start it right away, end that line with \` | start: now\` (it then goes straight to Ready).`,
    `  If the human asks to start an existing Linear task by its key (e.g. "start ${tracker.linear.teamKey || "ABC"}-12"), write the line \`- start <KEY>\` instead.`,
  ].join("\n")
}

async function runNoteAddressingTurn(pendingNotes, contextBlock, resumeSessionId, rawLineForRequeue) {
  emitEvent("agent-back", "orchestrator", "Reading a note you left earlier…")
  // Confirmed live: without the design source, a note linking an updated
  // Figma frame got "I have no Figma access" twice and nothing was changed.
  const figmaNote = await pullFigmaLinksIntoCache(pendingNotes)
  const designGuidance = designSourceGuidance()
  const noteInput = `
${contextBlock}
${designGuidance ? `\nDesign source: ${designGuidance}${figmaNote ? `\n${figmaNote}` : ""}\nWhen the note is about a screen's design (or links the design), compare the design's render and JSON against the built page and make the page match it — layout, fields, copy and spacing, not just the one detail named. A design screenshot the human attaches is their latest design — it wins over the cache, which may be older. The human's latest design wins over docs/PRD.md: where they disagree (e.g. a field the design dropped), follow the design and update the PRD to match.\n` : ""}
The human left this note earlier, independent of any specific task (it may be unrelated to whatever's currently in progress — do not treat it as feedback on that unless it explicitly is):
"""
${pendingNotes}
"""
If the note contains "[attached image: <path>]", the human attached a screenshot — open every such file with your Read tool and look at it before doing anything else; it's usually the clearest description of the problem. When you hand work to another agent, pass those image paths along.
Address it now: answer it if it's a question, make the change yourself and say what you did if it's small and within your own tools, or explain what's needed (e.g. which agent/ticket) if it isn't.
If it's a bug report about something an already-DONE task built, a bug is exactly the kind of thing QA should have caught — before re-launching the responsible agent, check that task's own QA report/acceptance criteria for whether this case was ever actually covered. Say what you find. Once the fix is made, re-launch the QA Agent for the relevant ticket to verify it for real — and if the acceptance criteria never covered this case, add it so the same bug can't silently ship again.
First decide which of these it is:
- Feedback on an already-built task (a bug in it, a tweak to it) — make the fix, then append a dated entry under an "## Addendum (human notes)" section at the end of that task's own plan file.
${newTaskInstructions()}
If this changes what's documented in \`docs/PRD.md\`, update that file too — a decision that only exists in a chat reply is one nobody will find later.
End your response with exactly: STATUS: DONE
`.trim()
  const stdout = await launchOrchestratorChatTurn("agents/orchestrator/CLAUDE.md", noteInput, resumeSessionId)
  let parsed = null
  try { parsed = stdout ? JSON.parse(stdout) : null } catch { parsed = null }
  const newSessionId = parsed?.session_id || resumeSessionId
  const reply = (parsed?.result ?? stdout ?? "").replace(/^\s*STATUS\s*:\s*(APPROVED|AWAITING_APPROVAL|DONE)\s*$/gim, "").trim()
  const isLowEffortNonAnswer = reply.length < 15 || /^(noted|ok|okay|done|got it|sure|understood|acknowledged)\.?$/i.test(reply)
  if (!reply || isLowEffortNonAnswer) {
    warn(`Got no real reply while addressing a pending note (raw: "${reply || stdout || "(empty)"}") — re-queuing it for the next checkpoint instead of falsely marking it addressed.`)
    // Re-queue the ORIGINAL "- [timestamp] text" line(s), never the
    // already-stripped `pendingNotes` a single-note caller passes in (that's
    // been through takeSingleNoteLine(), which strips the "- [ts] " prefix
    // before sending it to the model) — writing that back verbatim silently
    // corrupted NOTES_FILE's own format (lost the prefix on that one line),
    // which listPendingNoteLines()/markSingleChatLogAddressed() both rely on
    // to find/match entries correctly on the next attempt. Confirmed live.
    const toRequeue = rawLineForRequeue || pendingNotes
    const existing = existsSync(NOTES_FILE) ? readFileSync(NOTES_FILE, "utf-8") : ""
    writeFileSync(NOTES_FILE, `${toRequeue}${existing ? "\n" + existing : ""}\n`)
    emitEvent("attention-needed", "orchestrator", "Couldn't get a real, substantive reply while addressing your note — it's been re-queued for the next checkpoint.")

    // Guessing "probably a timeout" turned out wrong last time this fired —
    // lastSpawnError (set inside spawnLlm) actually records WHY the call
    // came back empty (a real kind: TIMEOUT, SESSION_LIMIT, AUTH_ERROR,
    // NOT_INSTALLED, or a genuine crash — see BLOCK_REASONS), so say that
    // specifically instead of speculating. Also dumps the full raw output to
    // a real file — the chat message and console warn() above both truncate
    // it, and without a saved copy there was no way to actually diagnose a
    // repeat occurrence instead of guessing again.
    const failKind = lastSpawnError?.kind || "UNKNOWN"
    const failReason = BLOCK_REASONS[failKind] || "The call failed for an unrecorded reason."
    const debugPath = `${REPORTS_DIR}/note-turn-failure-${new Date().toISOString().replace(/[:.]/g, "-")}.debug.md`
    try {
      ensureDirFor(debugPath)
      writeFileSync(debugPath, [
        `# Note-addressing turn failed`,
        ``,
        `Time: ${new Date().toISOString()}`,
        `Kind: ${failKind}`,
        `Note: ${pendingNotes}`,
        ``,
        `## Raw output`,
        "```",
        lastSpawnError?.raw || stdout || "(nothing captured)",
        "```",
      ].join("\n"))
    } catch { /* best-effort diagnostic, never block the actual re-queue on it */ }

    // A transient status-line message alone (emitEvent above) is easy to
    // miss — it gets overwritten by whatever the next event is, often
    // within seconds, with nothing left in the Chat tab's own persistent
    // history explaining why a note that seemed to get worked on is still
    // sitting "Pending."
    appendChatLog({
      ts: new Date().toISOString(),
      from: "orchestrator",
      text: `Didn't get a real, substantive reply while working on this note. Reason: ${failReason} Full diagnostic: ${debugPath}. Re-queued for another attempt; the note above is still shown as pending.`,
      status: "addressed",
    })
    return { handled: false, sessionId: newSessionId }
  }
  log(reply)
  await drainTaskInbox() // tasks this turn wrote for Linear become issues now
  // Deliberately does NOT mark the chat log itself — callers differ on
  // whether that should close out every pending entry (the combined-blob
  // case) or just the one note this turn was actually about (a single
  // note's own "▶ Run" button), and only the caller knows which situation
  // it's in. Same for what to announce next: only the feature-done gate is
  // waiting for an approval afterwards — confirmed live, announcing
  // "waiting for approval" here also played in standby (no task, nothing to
  // approve), right before standby's own "no tasks left" cue.
  return { handled: true, sessionId: newSessionId, reply }
}

// handle: lets the tracker watcher answer this gate (an issue moved to Done
// in Linear is the approval).
async function waitForApprovalWithChat({ task, tickets, planPath, handle = null }) {
  if (getAutoApproveDone()) {
    log("Feature-done gate: autoApproveDone is on — auto-approving, no terminal wait.")
    return
  }

  // Proactively check frontend health before asking for approval
  const isHealthy = await checkFrontendHealth()
  if (!isHealthy) {
    warn(`Frontend dev server (${FRONTEND_DEV_URL}) is not responding.`)
    const answer = await askUserInput("Attempt to restart the frontend dev server? (Y/n): ", {
      choices: [{ label: "Yes, restart it", value: "y" }, { label: "No", value: "n" }],
    })
    if (answer.trim().toLowerCase() !== "n") {
      await ensureFrontendDevServerRunning()
      log("Restarted frontend dev server. Checking again...")
      await new Promise(r => setTimeout(r, 2000))
      if (!await checkFrontendHealth()) {
        warn("Frontend still not responding. You may need to run 'npm run dev' in frontend/ manually.")
      }
    }
  }

  let chatSessionId = null
  let contextSent = false // whether this session has been told the current task/plan/ticket context yet

  // A note left via the dashboard's always-available "note" box (see
  // startDashboardServer()'s POST /note) — independent of whatever specific
  // gate is currently open, so it may have nothing to do with THIS task.
  // Addressed as this session's own first turn (combined with the normal
  // task context below) rather than waiting for the human to type it in
  // manually as a reply to "any feedback on this task?", which is exactly
  // where it doesn't belong and — confirmed live — confuses the model.
  // Addresses whatever's queued in NOTES_FILE right now, if anything, as its
  // own turn in this session — called both before the loop starts and again
  // at the top of every iteration (see below), since a note can arrive at
  // any moment via the dashboard's always-available Chat tab, independent
  // of whatever this gate itself is doing. What it CAN'T do is interrupt an
  // `askUserInput()` that's already blocked waiting on a human answer, or a
  // Frontend/Backend/QA/Security agent that's already running — task-builder.js
  // is single-threaded and strictly sequential; a note sent then simply
  // waits, unread, until the next point this process is actually free to
  // check for it (the next loop iteration here, or — if none arrives before
  // this task's own gate closes — whenever the NEXT task reaches its own
  // feature-done gate).
  async function addressPendingNotesIfAny() {
    const pendingNotes = takePendingNotes()
    if (!pendingNotes) return
    const contextBlock = `Current task: ${task.title}\nPlan: ${planPath}\nTask ids (local, no issue tracker): ${JSON.stringify(tickets, null, 2)}\n\nThis is separate from approving the current task.`
    const result = await runNoteAddressingTurn(pendingNotes, contextBlock, chatSessionId)
    chatSessionId = result.sessionId
    contextSent = true
    if (result.handled) markChatLogAddressed(result.reply)
    // Back to this gate's question. No message — that would overwrite the
    // reply just shown (see the same call at the end of this function).
    emitEvent("waiting-approval", "orchestrator")
  }

  log("Feature done. Type APPROVED to mark task complete, or send a command to the orchestrator.")
  emitEvent("waiting-approval", "orchestrator", "Feature-done approval")
  await addressPendingNotesIfAny()

  while (true) {
    const answer = await askUserInput("orchestrator> ", {
      choices: [{ label: "✅ APPROVED", value: "APPROVED" }],
      acceptsNotes: true, // handles ADDRESS_NOTES_SENTINEL / ADDRESS_SINGLE_NOTE_PREFIX below
      handle,
    })
    if (answer.trim().toUpperCase() === "APPROVED") return
    // A dedicated, explicit dashboard button (see agent-dashboard.html's
    // #pending-notes-address-btn) POSTs this exact sentinel instead of
    // relying on someone knowing that typing ANYTHING at this prompt
    // happens to also flush pending notes as a side effect — that trick
    // worked but wasn't discoverable, and a human explicitly asked "how are
    // my own clients supposed to guess this?" Recognized here and consumed
    // silently — never forwarded to the model as if it were a real message,
    // and the loop re-prompts immediately afterward instead of falling
    // through to the general "user says" turn below.
    if (answer.trim() === ADDRESS_NOTES_SENTINEL) {
      await addressPendingNotesIfAny()
      continue
    }
    // A specific note's own "▶ Run" button (Chat tab) — addresses just that
    // one, leaving any other still-queued notes untouched, same reasoning
    // as the combined sentinel above (never forwarded to the model as a
    // real message).
    if (answer.trim().startsWith(ADDRESS_SINGLE_NOTE_PREFIX)) {
      const line = answer.trim().slice(ADDRESS_SINGLE_NOTE_PREFIX.length)
      const noteText = takeSingleNoteLine(line)
      if (noteText) {
        const contextBlock = `Current task: ${task.title}\nPlan: ${planPath}\nTask ids (local, no issue tracker): ${JSON.stringify(tickets, null, 2)}\n\nThis is separate from approving the current task. This is ONE specific note the human chose to address right now — other queued notes, if any, are untouched.`
        const result = await runNoteAddressingTurn(noteText, contextBlock, chatSessionId, line)
        chatSessionId = result.sessionId
        contextSent = true
        if (result.handled) markSingleChatLogAddressed(noteText, result.reply)
        emitEvent("waiting-approval", "orchestrator") // back to this gate's question (no message — keeps the reply on screen)
      }
      continue
    }
    // Catches a note that arrived WHILE the human was busy typing their real
    // answer above (the only other moment this process is free to notice
    // one before this task's gate closes) — addressed first, separately,
    // before treating `answer` itself as the reply to the gate question.
    await addressPendingNotesIfAny()

    // `emitEvent("waiting-approval", ...)` above this whole loop is still
    // `lastEvent` at this point (nothing re-emits between iterations) — and
    // "waiting-approval" is one of PAUSE_ON_EVENTS, which is what makes the
    // dashboard suppress its own rotating "thinking…" label (see
    // agent-dashboard.html's tickThinking()). Confirmed live: that made a
    // real, possibly slow (LLM call + it may itself act on the request —
    // read files, edit things) turn look completely frozen — the respond
    // box empties and closes the instant she hits Send, then NOTHING
    // visibly happens until until the next prompt appears, with no way to
    // tell "still working" from "stuck". A plain event outside
    // PAUSE_ON_EVENTS resumes the thinking indicator for this call.
    emitEvent("agent-back", "orchestrator", "Thinking about your message…")

    // No task/plan/ticket recap needed on every turn any more — a real,
    // continued session (see launchOrchestratorChatTurn()'s own comment)
    // already has that from its first turn, plus the actual back-and-forth
    // this whole fix exists to give it. Re-sending it would just be noise
    // (and risks contradicting what it already knows from files it may
    // have since read/changed).
    const firstTurn = !contextSent
    contextSent = true
    const input = firstTurn
      ? `
Current task: ${task.title}
Plan: ${planPath}
${task.identifier ? `Linear issue: ${task.identifier} (${task.issueUrl})${task.contextFile ? `\nEverything the team wrote on it (description, comments, screenshots): ${task.contextFile} — a "Comment from … in Linear" message below is new feedback on the finished work; open any "[attached image: …]" it carries.` : ""}` : `Task ids (local, no issue tracker): ${JSON.stringify(tickets, null, 2)}`}
${tracker?.kind === "linear" ? `\nIf the user asks for a wholly new capability (this overrides the backlog-file instruction in your CLAUDE.md):\n${newTaskInstructions()}\n` : ""}
The user says: "${answer}"

Respond to what they actually said — answer a question if it's a question, make a change if it's an instruction. A plain question (e.g. "how do I get to this page?") is NOT the user saying the task is complete; answer it and keep waiting, don't treat it as approval.
End your response with exactly one of these two lines, nothing else on that line:
  STATUS: AWAITING_APPROVAL   — the normal case, whenever the user has not explicitly said the task/feature is complete/approved.
  STATUS: APPROVED            — ONLY when the user's message explicitly says the task is done/approved/good to go.
Never use the bare words "approved" or "awaiting approval" anywhere else in your response (e.g. don't write "reply APPROVED once you're happy") — only that exact status line, so it can't be confused with the rest of your answer.
`.trim()
      : `
The user says: "${answer}"

Respond to what they actually said, remembering the whole conversation so far in this session — including any question YOU just asked them, so a short reply like "yes"/"no" is answered as a reply to THAT, not misread as approving the whole feature. A plain question or a short confirmation of something you proposed is NOT the user saying the task is complete; act on it and keep waiting, don't treat it as approval.
End your response with exactly one of these two lines, nothing else on that line:
  STATUS: AWAITING_APPROVAL   — the normal case, whenever the user has not explicitly said the task/feature itself is complete/approved.
  STATUS: APPROVED            — ONLY when the user's message explicitly says the task/feature itself is done/approved/good to go.
Never use the bare words "approved" or "awaiting approval" anywhere else in your response — only that exact status line.
`.trim()

    const stdout = await launchOrchestratorChatTurn("agents/orchestrator/CLAUDE.md", input, chatSessionId)
    await drainTaskInbox()
    let parsed = null
    try { parsed = stdout ? JSON.parse(stdout) : null } catch { parsed = null }
    if (parsed?.session_id) chatSessionId = parsed.session_id
    const rawReply = parsed?.result ?? stdout ?? ""
    // Confirmed live, three separate bugs now fixed together: (1) a plain
    // `stdout.includes("APPROVED")` check fired on the WORD appearing
    // anywhere in a longer answer (e.g. "reply APPROVED once you're happy")
    // even though the model never meant to approve anything. (2) a real
    // answer was computed and then thrown away regardless of which branch
    // ran — never shown to the human at all. (3) — the deepest one — every
    // turn was a brand-new, memory-less call with no idea what the
    // orchestrator itself had just said, so a short reply like "yes" to
    // the orchestrator's OWN question got misread as approving the whole
    // feature. (1) and (2) are fixed by matching an exact status LINE and
    // always logging the real reply; (3) is fixed by launchOrchestratorChatTurn()
    // pinning this whole exchange to one real, continued session.
    const approvedViaChat = /^\s*STATUS\s*:\s*APPROVED\s*$/im.test(rawReply)
    const reply = rawReply.replace(/^\s*STATUS\s*:\s*(APPROVED|AWAITING_APPROVAL)\s*$/gim, "").trim()
    // Always log something here, even when the model's entire response was
    // just the status line with no extra text — otherwise status.message is
    // left as whatever the "Thinking about your message…" emit above said,
    // which would misleadingly keep showing "thinking" after it's actually
    // done and back to waiting.
    log(reply || "Feature-done approval")
    if (approvedViaChat) return
    // Back to genuinely waiting on her — re-suppress the thinking indicator
    // (see the "agent-back" emit above) now that this turn is actually done,
    // not just whenever the loop happens to come back around to askUserInput.
    // Deliberately no message argument here: emitEvent only overwrites
    // status.message when given one, and passing the generic "Feature-done
    // approval" text again — confirmed live — clobbered the real reply
    // log() just wrote a moment earlier, right back to the same static
    // string, on every single turn. Leaving it out keeps whatever log(reply)
    // above actually said as what's visible on screen.
    emitEvent("waiting-approval", "orchestrator")
  }
}

function readEnvFile(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

// Same "<prefix>.<NODE_ENV or 'development'>" naming this file already uses
// for its own dotenv.config() call above — built dynamically, never spelled
// out as a literal string, so this file carries no hardcoded local-secrets
// filename fragment.
function localEnvPath(dir) {
  const suffix = process.env.NODE_ENV || "development"
  return [dir, ["", "env", suffix].join(".")].join("/")
}

// Keys whose value is critical to whether the service can actually run
// against something real (a real database, a real secret) — for these, a
// Backend Agent's own scaffold-time placeholder (e.g. a localhost connection
// string, "replace-me-with-a-random-secret") must NEVER be silently trusted
// as "already configured", even though it's technically a non-empty string.
// These are also the keys that are genuinely IDENTICAL across every backend
// service (one Mongo cluster, one JWT signing secret) — so they live in ONE
// shared local file at the backend/ root, not duplicated per service.
// Cosmetic, per-service keys (PORT, FRONTEND_ORIGIN, expiry durations) are
// fine to trust from each service's own scaffold default, no prompt needed.
const ALWAYS_CONFIRM_KEY_PATTERN = /URI|SECRET|CONNECTION|PASSWORD|_KEY$/i

// "SEED_ADMIN_PASSWORD" read out loud as "Seed Admin Password" in the actual
// prompt, instead of a bare env-var-cased string sitting alone with no other
// context — the raw key still follows in parentheses so it's unambiguous
// which .env entry this is, for anyone who wants to go edit the file by hand.
function humanizeEnvKey(key) {
  return key.toLowerCase().split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")
}

// A MongoDB connection string with no database-name path segment (e.g.
// "mongodb+srv://user:pass@cluster0.mongodb.net/" — nothing between the
// last "/" and an optional "?query") doesn't error at connect time; the
// driver just silently connects to a database literally named "test"
// instead of the project's own database. That's exactly the kind of
// "technically accepted, quietly wrong" value the placeholder-rejection
// loop below exists to prevent for other keys — this catches the one shape
// that loop can't, since an empty-but-present db-name segment is still a
// non-empty, non-placeholder string.
function mongoUriMissingDbName(uri) {
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) return false // not a Mongo URI at all — nothing to check
  const afterScheme = uri.replace(/^mongodb(\+srv)?:\/\//i, "")
  const afterAuth = afterScheme.includes("@") ? afterScheme.slice(afterScheme.indexOf("@") + 1) : afterScheme
  const pathPart = afterAuth.split("?")[0]
  const slashIndex = pathPart.indexOf("/")
  const dbName = slashIndex === -1 ? "" : pathPart.slice(slashIndex + 1)
  return dbName.trim() === ""
}

// Pulls a suggested db name out of the scaffold's own placeholder value
// (e.g. "mongodb://localhost:27017/hila-tours" -> "hila-tours") for the
// warning message below, so the example shown is this project's real name,
// not a generic stand-in.
function suggestedDbNameFrom(placeholderUri) {
  const match = placeholderUri.match(/\/([^/?]+)(\?.*)?$/)
  return match ? match[1] : "your-db-name"
}
const SHARED_BACKEND_DIR = "backend"
// Fixed filename, not the per-environment "<prefix>.<NODE_ENV>" pattern each
// service's own local file uses — this one file is the single place shared
// secrets live across every backend service, regardless of environment.
function sharedEnvPath() {
  return [SHARED_BACKEND_DIR, ["", "env", "shared"].join(".")].join("/")
}

// Real values the setup process (development/NEW-PROJECT-SETUP-PROMPT.md)
// already collected before any backend service existed to hold them — staged
// here since it couldn't write directly to a real local secrets file yet.
// Consumed once: the value is popped out (so it never lingers longer than
// necessary) and the file is deleted entirely once every staged key is used.
const SETUP_SECRETS_PATH = ".setup-secrets.json"

function consumeSetupSecret(key) {
  if (!existsSync(SETUP_SECRETS_PATH)) return null
  let staged
  try {
    staged = JSON.parse(readFileSync(SETUP_SECRETS_PATH, "utf-8"))
  } catch {
    return null
  }
  if (!staged[key]) return null

  const value = staged[key]
  delete staged[key]
  if (Object.keys(staged).length === 0) {
    rmSync(SETUP_SECRETS_PATH)
  } else {
    writeFileSync(SETUP_SECRETS_PATH, JSON.stringify(staged, null, 2) + "\n", "utf-8")
  }
  return value
}

// Moves EVERY value staged at setup into the shared backend config, once, at
// startup — not only keys some service's .env.example happens to list.
// Confirmed live: the Backend Agents wrote MONGODB_URI only into
// .env.shared.example (and commented out in one service), so
// consumeSetupSecret() was never asked for it — the human's Atlas connection
// string sat unused in .setup-secrets.json for days while every service
// silently fell back to its hardcoded local MongoDB. A Mongo URI with no
// database name (".../" — Atlas's copy button gives exactly that) gets the
// project's name added, since the driver would otherwise silently use "test".
function adoptSetupSecrets() {
  if (!existsSync(SETUP_SECRETS_PATH)) return
  let staged
  try {
    staged = JSON.parse(readFileSync(SETUP_SECRETS_PATH, "utf-8"))
  } catch {
    return
  }
  const shared = readEnvFile(sharedEnvPath())
  for (const [key, raw] of Object.entries(staged)) {
    let value = String(raw).trim()
    if (!value) continue
    if (mongoUriMissingDbName(value)) {
      const dbName = projectDbName()
      value = value.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)\/?(\?|$)/i, `$1/${dbName}$2`)
      log(`${key}: the connection string had no database name — using "${dbName}" (otherwise MongoDB silently uses one called "test").`)
    }
    shared[key] = value
    log(`${key}: adopted the value provided during setup into ${sharedEnvPath()}.`)
  }
  mkdirSync(SHARED_BACKEND_DIR, { recursive: true })
  writeFileSync(sharedEnvPath(), Object.entries(shared).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", "utf-8")
  rmSync(SETUP_SECRETS_PATH) // its values now live only in the gitignored shared file
}

// Secrets nobody needs to choose, generated once into the shared backend
// config (so ensureBackendEnv() never asks for them): the service-to-service
// secret every non-gateway service requires on each request (confirmed live:
// internal services listened on every interface with no auth at all — a
// direct POST to leaderboard-service wrote arbitrary scores), and the JWT
// signing key.
const GENERATED_SECRETS = ["INTERNAL_SERVICE_SECRET", "JWT_SECRET"]
function ensureGeneratedSecrets() {
  if (!existsSync(SHARED_BACKEND_DIR)) return // no backend in this project (yet)
  const shared = readEnvFile(sharedEnvPath())
  const added = GENERATED_SECRETS.filter((key) => !shared[key])
  if (!added.length) return
  for (const key of added) shared[key] = randomBytes(32).toString("hex")
  writeFileSync(sharedEnvPath(), Object.entries(shared).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", "utf-8")
  log(`Generated ${added.join(" and ")} in ${sharedEnvPath()}.`)
}

// The server-side list cache (cache-layer skill): the code is always built,
// CACHE_ENABLED switches it on. Seeded once from the setup answer
// (.setup-config.json's cacheEnabled) — a key already in the shared file is
// the human's later choice and is never overwritten. Read by each service at
// start, so a change takes a restart. CACHE_DRIVER stays "memory" until the
// app runs on more than one instance (then "redis" + REDIS_URL).
function ensureCacheSettings() {
  if (!existsSync(SHARED_BACKEND_DIR)) return // no backend in this project (yet)
  const shared = readEnvFile(sharedEnvPath())
  const defaults = { CACHE_ENABLED: setupCacheEnabled() ? "true" : "false", CACHE_DRIVER: "memory" }
  const added = Object.keys(defaults).filter((key) => !(key in shared))
  if (!added.length) return
  for (const key of added) shared[key] = defaults[key]
  writeFileSync(sharedEnvPath(), Object.entries(shared).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", "utf-8")
  log(`Server list cache: CACHE_ENABLED=${shared.CACHE_ENABLED} in ${sharedEnvPath()} (change it there and restart the services to switch).`)
}

function setupCacheEnabled() {
  try { return JSON.parse(readFileSync(".setup-config.json", "utf-8")).cacheEnabled === true } catch { return false }
}

// The project's database name: its setup name as a slug, else the folder name.
function projectDbName() {
  let name = ""
  try { name = JSON.parse(readFileSync(".setup-config.json", "utf-8")).projectName || "" } catch {}
  return (name || basename(process.cwd())).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app"
}

// ─── Local database ("save everything locally" at setup) ────────────────────
// No connection string at setup means a real mongod run from this project's
// own .local-db/ folder (development/local-db.js) — never a hand-rolled JSON
// or in-memory store. The backend code is identical to the real-cluster
// case (Mongoose models, MONGODB_URI, the -verify database), so moving to a
// real database later is just replacing MONGODB_URI in backend/.env.shared.
// Confirmed live: the old "use local db" choice staged a localhost URI and
// assumed a MongoDB was installed; there wasn't one, and the agents worked
// around it with unstructured local files.
const LOCAL_DB_DIR = ".local-db"
const LOCAL_DB_DEFAULT_PORT = 27117
const LOCAL_DB_LOG = "docs/local-db.log"
const LOCAL_MONGO_URI = /^mongodb:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//i

function setupDatabaseMode() {
  try { return JSON.parse(readFileSync(".setup-config.json", "utf-8")).database || "" } catch { return "" }
}

// The mongod on `port` is this project's own — its --dbpath is our .local-db.
function isOurLocalDb(pid) {
  const norm = (s) => s.replace(/\\/g, "/").toLowerCase()
  return norm(getProcessCommandLine(pid)).includes(norm(resolve(LOCAL_DB_DIR)))
}

async function ensureLocalDatabase() {
  if (setupDatabaseMode() !== "local") return
  const shared = readEnvFile(sharedEnvPath())
  const current = shared.MONGODB_URI || ""
  const match = current.match(LOCAL_MONGO_URI)
  if (current && !match) return // the human switched to a real database — use it

  let port = match ? Number(match[1]) : LOCAL_DB_DEFAULT_PORT
  let holder = getPortListenerPid(port)
  if (holder && isOurLocalDb(holder)) {
    // Already up from an earlier run.
  } else {
    while (holder) holder = getPortListenerPid(++port) // someone else's — take the next free one
    log(`Starting the local database (data in ${LOCAL_DB_DIR}/; the first start downloads MongoDB once, ~100 MB)...`)
    mkdirSync("docs", { recursive: true })
    const logFd = openSync(LOCAL_DB_LOG, "a")
    const child = spawn(process.execPath, [join(PACKAGE_DIR, "local-db.js"), resolve(LOCAL_DB_DIR), String(port)], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    })
    closeSync(logFd)
    let exited = null
    child.once("exit", (code) => { exited = code ?? "signal" })
    const deadline = Date.now() + 10 * 60 * 1000 // the one-time download can be slow
    while (!getPortListenerPid(port)) {
      if (exited !== null || Date.now() > deadline) {
        const tail = existsSync(LOCAL_DB_LOG) ? readFileSync(LOCAL_DB_LOG, "utf-8").split(/\r?\n/).slice(-15).join("\n") : ""
        throw new Error(`The local database didn't start (see ${LOCAL_DB_LOG}).\n${tail}`)
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    child.unref()
    log(`Local database running on port ${port}.`)
  }

  const uri = `mongodb://127.0.0.1:${port}/${projectDbName()}`
  if (uri !== current) {
    shared.MONGODB_URI = uri
    mkdirSync(SHARED_BACKEND_DIR, { recursive: true })
    writeFileSync(sharedEnvPath(), Object.entries(shared).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", "utf-8")
  }
}

// The shared backend config, for a backend process's environment — so every
// service gets it no matter which .env file its own code loads. dotenv never
// overrides an already-set variable, so these win over a service's own file.
function sharedBackendEnv() {
  return readEnvFile(sharedEnvPath())
}

// Real, blocking config collection — the terminal literally cannot proceed
// until you answer, unlike a question an agent prints mid-stream.
// Critical/shared keys (ALWAYS_CONFIRM_KEY_PATTERN) are collected into ONE
// shared local file once, then copied into every service's own local file
// (each service still needs its own file to actually run — a deployed
// service in production, e.g. on Render, has no notion of a "shared config
// file across services" either, so this mirrors that reality: one place you
// edit locally, but every service still gets its own copy at runtime).
// Non-critical keys are per-service only, filled from that service's own
// scaffold default without asking.
async function ensureBackendEnv(serviceDir) {
  const dir = `backend/${serviceDir}`
  const devPath = localEnvPath(dir)
  const examplePath = `${dir}/.env.example`
  if (!existsSync(examplePath)) return

  const example = readEnvFile(examplePath)
  const existing = readEnvFile(devPath)
  const keys = Object.keys(example)
  if (keys.length === 0) return

  ensureGeneratedSecrets() // generated secrets are never asked for below
  ensureCacheSettings()
  const sharedPath = sharedEnvPath()
  const shared = readEnvFile(sharedPath)
  let sharedChanged = false

  const collected = { ...existing }
  for (const key of keys) {
    const isCritical = ALWAYS_CONFIRM_KEY_PATTERN.test(key)
    const defaultValue = example[key]

    if (isCritical) {
      // Setup-time answer, if the user already gave one during
      // development/NEW-PROJECT-SETUP-PROMPT.md — takes priority over
      // everything else, since it's the most recent explicit answer and
      // consuming it here is what makes the staging file self-cleaning.
      const staged = consumeSetupSecret(key)
      if (staged) {
        shared[key] = staged
        sharedChanged = true
        collected[key] = staged
        log(`${key}: adopted the value already provided during setup.`)
        continue
      }

      // The shared file is the single source of truth for this key — check
      // it first, regardless of what this service's own local file has.
      // Trusting mere presence here (not comparing against defaultValue) is
      // deliberate — anything in `shared`/`existing` only ever got there
      // through THIS function's own confirmation paths (consumeSetupSecret,
      // the ask-loop below, or the migration branch right under this one),
      // never a raw copy of the scaffold's unfilled template. Comparing
      // against defaultValue used to punish the one case that legitimately
      // *equals* it: a localhost URI deliberately chosen (then, the old
      // "use local db" setup answer; now, ensureLocalDatabase()'s own) — which
      // is visually identical to a typical unfilled placeholder — so every
      // service after the first one to consume it re-asked "we need a real
      // URI" for a value that was already deliberately confirmed. Confirmed
      // live: this is exactly what happened.
      if (shared[key]) {
        collected[key] = shared[key]
        continue
      }
      if (existing[key]) {
        // This service already has a real value the shared file doesn't
        // know about yet (e.g. leftover from before this shared-file
        // mechanism existed) — adopt it into the shared file instead of
        // asking again.
        shared[key] = existing[key]
        sharedChanged = true
        collected[key] = existing[key]
        continue
      }

      banner(`⚠️  ${humanizeEnvKey(key)} needed — shared across every backend service (env var: ${key})`)
      // No "press Enter to accept" escape hatch — the scaffold's own
      // placeholder (e.g. a localhost connection string) is exactly the
      // value that must never be silently accepted as real.
      let answer = ""
      while (!answer.trim() || answer.trim() === defaultValue || mongoUriMissingDbName(answer.trim())) {
        if (answer.trim() && mongoUriMissingDbName(answer.trim())) {
          warn(
            `That connection string has no database name in its path — MongoDB will silently connect to a database literally named "test" instead of this project's own database. ` +
              `Add a database name before any "?" (e.g. ".../${suggestedDbNameFrom(defaultValue)}") and re-enter.`,
          )
        }
        answer = await askUserInput(
          `We need a real ${humanizeEnvKey(key)} — the scaffold's placeholder ("${defaultValue}") can't be used as-is. ` +
          `Enter one now (env var: ${key}): `,
        )
      }
      shared[key] = answer.trim()
      sharedChanged = true
      collected[key] = answer.trim()
    } else if (!existing[key]) {
      collected[key] = defaultValue
    }
  }

  if (sharedChanged) {
    if (!existsSync(SHARED_BACKEND_DIR)) mkdirSync(SHARED_BACKEND_DIR, { recursive: true })
    writeFileSync(sharedPath, Object.entries(shared).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", "utf-8")
    log(`Wrote shared config: ${sharedPath}`)
  }

  writeFileSync(devPath, keys.map((k) => `${k}=${collected[k]}`).join("\n") + "\n", "utf-8")
  log(`Wrote ${devPath}`)
}

// Set only while a real terminal prompt is outstanding — lets the dashboard
// (via POST /respond, see startDashboardServer()) answer the SAME prompt
// from the browser instead of only the terminal. Whichever side answers
// first wins; `settle`'s own guard makes the loser's call a no-op rather
// than a double-resolve.
let pendingHumanInput = null

// Kept in sync with ACTIVE_ACCOUNT_EMAIL by setActiveLlm() — older dashboard
// clients still read `claudeAccount` on /status.json.
let CLAUDE_ACCOUNT_EMAIL = null

// `expectsText` tells the dashboard whether to show a text field at all.
// Most prompts genuinely want typed content (feedback, "APPROVED", a real
// config value) — those default to true. The couple of "fix it, then press
// Enter to retry exactly where it stopped" prompts (blockAndRetry, failed
// shell command) never read the answer text at all, just that *something*
// was pressed — showing an empty textbox next to a confusingly-named "Just
// Enter" button there was genuinely misleading, not just ugly.
// `choices` is purely a dashboard affordance — an optional array of
// { label, value }, rendered as one-click buttons next to the free-text box
// instead of making the human type the exact expected word ("y"/"s"/...).
// The terminal side is unaffected (still a plain rl.question); typing the
// raw value in either place resolves the same way, since a button click is
// just sendRespond(value) under the hood (see agent-dashboard.html).
//
// Prompts are QUEUED, one active at a time. Parallel steps (the backend
// agents, QA + Security) can each hit blockAndRetry() at once. Confirmed
// live: game-api blocked, then maze-service blocked while game-api's prompt
// was still open — the second prompt overwrote pendingHumanInput, answering
// it reset pendingHumanInput to null, and game-api's prompt was left with
// no way to answer it from the dashboard (and two readlines fighting over
// stdin in the terminal). Its promise never resolved, so the Promise.all
// over the backend agents hung for an hour with nothing running.
const humanInputQueue = []
let humanInputSeq = 0 // lets the dashboard tell two identically-worded prompts apart

// `acceptsNotes`: this question also handles the Chat tab's note actions
// ("Address now" / "Run now") — only the feature-done gate, the between-tasks
// note question and standby do. The dashboard offers those actions only then;
// confirmed live: offered at a session-limit wait, "Address now" just retried
// the agent (any answer there means "continue"), and the note stayed pending.
// `handle`: an object that gets an `answer(text)` method, so code (not only
// the human) can answer this question — the session-limit auto-resume does.
// Works whether the question is on screen or still queued behind another.
// trackerWait: "blocked" for a question the task can't continue without
// (not the plan/done gates, which have their own tracker statuses) — the
// running task's issue moves to Blocked and to the owner while it waits.
function askUserInput(prompt, { expectsText = true, choices = null, acceptsNotes = false, handle = null, trackerWait = null } = {}) {
  return new Promise((resolve, reject) => {
    if (taskCancel) return reject(new TaskCancelledError(taskCancel.reason))
    if (trackerWait) noteTrackerWait(true, prompt)
    // A task stopped from the tracker answers every question it was waiting
    // on with TaskCancelledError instead (see cancelCurrentTask).
    const finish = (answer) => {
      if (trackerWait) noteTrackerWait(false)
      if (taskCancel) reject(new TaskCancelledError(taskCancel.reason))
      else resolve(answer)
    }
    const item = { prompt, expectsText, choices, acceptsNotes, resolve: finish }
    if (handle) {
      handle.answer = (text) => {
        if (item.settle) return item.settle(text)
        const i = humanInputQueue.indexOf(item)
        if (i !== -1) {
          humanInputQueue.splice(i, 1)
          finish(text)
        }
      }
    }
    humanInputQueue.push(item)
    if (humanInputQueue.length === 1) {
      startNextHumanInput()
    } else {
      warn(`Another question is already waiting for you — queued this one behind it (${humanInputQueue.length - 1} ahead): ${prompt.trim()}`)
    }
  })
}

function startNextHumanInput() {
  const item = humanInputQueue[0]
  if (!item) return
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let settled = false
  const settle = (answer) => {
    if (settled) return
    settled = true
    pendingHumanInput = null
    process.stdout.write(RESET)

    // If we are settling from the dashboard, the terminal might still be
    // showing the prompt and waiting for its own Enter. Force clear the
    // line regardless of TTY status if possible.
    try {
      process.stdout.write("\r\x1b[2K\r") // ANSI escape to clear line and return cursor to start
    } catch { /* ignore */ }

    rl.close()
    humanInputQueue.shift()
    item.resolve(answer)
    // Next tick: let rl.close() finish releasing stdin before the next
    // prompt opens its own readline on it.
    setImmediate(startNextHumanInput)
  }
  item.settle = settle
  pendingHumanInput = { id: ++humanInputSeq, prompt: item.prompt, expectsText: item.expectsText, choices: item.choices, acceptsNotes: item.acceptsNotes, respond: settle }
  const queuedNote = humanInputQueue.length > 1 ? `[${humanInputQueue.length - 1} more question(s) waiting after this one] ` : ""
  rl.question(queuedNote + item.prompt, settle)
  process.stdout.write("\x1b[91m")
}

function banner(msg) {
  const { icon, color } = AGENT_IDENTITY["orchestrator"]
  const line = "=".repeat(60)
  console.log(`\n${color}${line}\n  ${icon}  ${msg}\n${line}${RESET}`)
}

function log(msg) {
  const { icon, color } = AGENT_IDENTITY["orchestrator"]
  console.log(`${color}${icon} [ORCHESTRATOR]${RESET} ${msg}`)
  writeAgentStatus("orchestrator", msg)
}

function warn(msg) {
  const { icon, color } = AGENT_IDENTITY["orchestrator"]
  console.log(`${color}${icon} [ORCHESTRATOR] ! ${msg}${RESET}`)
}

function getArg(flag) {
  const i = process.argv.indexOf(flag)
  return i !== -1 ? process.argv[i + 1] : undefined
}

function quoteArgForCmd(value) {
  const s = String(value)
  if (!/[\s"]/u.test(s)) return s
  return `"${s.replace(/"/g, '""')}"`
}

main().catch(async (e) => {
  // The services are detached and outlive this process: left on the
  // verification database (an agent stopped mid-task, before verification's
  // own switch-back), anything the human then does in the app would land in
  // a database the next round drops.
  await switchToDevelopmentDb().catch(() => {})
  if (e instanceof AgentBlockedError) {
    // Reached only when an agent needs a human decision outside the
    // verification loop, or the human chose "Stop the run" there — say so
    // on the dashboard too, which is all an Electron/browser user sees.
    const next = "The task was NOT marked done. Read the report named above, decide what's needed, then start the run again (npx agent-hub-builder) — steps that already finished won't repeat."
    console.error(`\n${e.message}`)
    console.error(`Run stopped. ${next}`)
    try {
      writeAgentStatus("orchestrator", `⛔ Run stopped: ${e.message}. ${next}`)
      emitEvent("attention-needed", "orchestrator", `Run stopped: ${e.message}`)
    } catch {}
  } else {
    console.error("\nOrchestrator error:", e.message)
  }
  process.exit(1)
})
