#!/usr/bin/env node
/**
 * Browser-based replacement for the (now-removed) Electron shell. Serves one
 * page, ported directly from electron/renderer/{index.html,renderer.js}'s
 * own #step-config (the setup-wizard.js equivalent form) and #step-chat (the
 * NEW-PROJECT-SETUP-PROMPT.md interview) — same markup/CSS/behavior, wired
 * to plain HTTP endpoints here instead of Electron IPC:
 *
 *   1) Config form — all questions live in the DOM at once behind
 *      Back/Next, exactly like the original; submitted as one JSON blob at
 *      the end (mirrors main.js's old write-setup-config handler).
 *   2) Setup chat  — a real `claude --print` session on
 *      NEW-PROJECT-SETUP-PROMPT.md, one turn per browser message. Ends once
 *      the session itself writes orchestrator.config.json (its own final
 *      step).
 *   3) Dashboard    — spawns task-builder.js and, once its
 *      dashboard HTTP server reports itself ready (same stdout banner
 *      Electron used to scrape), redirects the browser straight to it.
 */

import { execSync, spawn } from "child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs"
import http from "http"
import { tmpdir } from "os"
import { createInterface } from "readline"
import { dirname, join, relative, resolve as resolvePath } from "path"
import { fileURLToPath } from "url"
import { designSourceFileCount, importDesignSource } from "./design-import.js"
import { checkFigmaToken } from "./figma-cache.js"
import { LINEAR_ENV_PATH, STATE_ROLES, createLinearClient, readLinearKeys } from "./linear-client.js"
import {
  CREATABLE_STATES,
  MEMBER_ROLE_LABELS,
  SETUP_REQUIRED_STATE_ROLES,
  STATE_ROLE_LABELS,
  applyLinearSetup,
  checkLinearKey,
  loadTeamDetails,
  memberRoles,
} from "./linear-setup.js"

// __dirname_ is this package's own development/ folder (engine files: UI,
// prompt, task-builder.js, dashboard assets); __projectRoot is the project
// being built. Installed as a package, cli.js runs these straight from
// node_modules and passes the project via AGENT_HUB_PROJECT_ROOT, so the
// engine is never copied into the project (a copy goes stale the moment the
// package is updated). Unset — running inside this repo — they're siblings.
const __dirname_ = dirname(fileURLToPath(import.meta.url))
const __projectRoot = process.env.AGENT_HUB_PROJECT_ROOT || join(__dirname_, "..")
process.chdir(__projectRoot)

// Temporary, until an official release: every crash so far (claude turn
// timeouts, task-builder.js's startup exceptions) was only ever visible in
// whatever terminal happened to still be open and scrolled to the right
// spot — several were only diagnosed because someone happened to still have
// it up. Tee everything to a plain log file instead, so a crash is always
// recoverable after the fact, terminal or no terminal. Remove this (or
// replace it with real structured logging) once this package has an actual
// release process.
const LOG_PATH = join(__projectRoot, "dev-server.log")
appendFileSync(LOG_PATH, `\n\n─── dev-server started ${new Date().toISOString()} ───\n`, "utf-8")
for (const stream of [process.stdout, process.stderr]) {
  const originalWrite = stream.write.bind(stream)
  stream.write = (chunk, ...args) => {
    try {
      appendFileSync(LOG_PATH, chunk)
    } catch {
      // best-effort — a logging failure must never take down the server itself
    }
    return originalWrite(chunk, ...args)
  }
}

// Resolved from this file's own location, not process.cwd() — correct
// regardless of where this server is launched from.
const SETUP_PROMPT_PATH = join(__dirname_, "NEW-PROJECT-SETUP-PROMPT.md")

// A generated project's `.gitignore` (whatever the frontend scaffolding tool
// wrote, e.g. Vite's default) has no idea this package's own setup process
// exists, so it never excludes the files that process writes — including
// `.setup-secrets.json`, which stages the user's real DB connection string
// (with an embedded password) in plain text. Confirmed live: this was one
// `git add .`/`git add -A` away from committing a real MongoDB credential.
// Kept in sync with task-builder.js's own copy of this same list/function —
// there's no shared module between the two separate processes.
const REQUIRED_GITIGNORE_PATTERNS = [
  ".setup-secrets.json",
  ".setup-config.json",
  ".setup-config.draft.json",
  ".setup-progress.md",
  ".setup-chat-session-id",
  ".models-submitted",
  ".task-builder.lock",
  "dev-server.log",
  // Local env files at any depth (backend/.env.shared holds the real DB
  // password) — never the committed *.example templates.
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.*.example",
  // The Android release signing key and its password.
  "*.keystore",
  "*.jks",
  "keystore.properties",
  // Apple signing material.
  "*.p8",
  "*.p12",
  "*.mobileprovision",
  // task-builder.js's runtime state — keep in sync with its RUNTIME_GIT_PATHS.
  // Ignored from the very first commit, so the dashboard feed never gets
  // tracked and then blocks a later branch switch.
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
  "docs/cost/.cost-log.json",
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
  writeFileSync(".gitignore", `${existing}${separator}\n# Setup-time secrets/bookkeeping (added by dev-server.js) — never committed\n${missing.join("\n")}\n`, "utf-8")
}

const PORT = Number(process.env.DEV_SERVER_PORT) || 7070

// No template bootstrap here by design — templates/ (the real, tracked
// template source) is never bulk-copied to root. NEW-PROJECT-SETUP-PROMPT.md's
// Part 2 reads each file from templates/<relpath> and writes only the
// finished, filled-in result to <relpath> itself, one file at a time, as its
// own processing order reaches it — see that file's "How to fill each one".
// Root starts with none of these files present at all.

// ─── Config form submit ─────────────────────────────────────────────────────
// Mirrors setup-wizard.js / electron's write-setup-config handler exactly —
// same side effects, just invoked once with the whole assembled config
// instead of readline/IPC.

// Same file task-builder.js reads (its FIGMA_ENV_PATH) — built, not spelled out.
const FIGMA_ENV_PATH = ["", "env", "figma"].join(".")

let wizardSubmitted = existsSync(".setup-config.json")
const WIZARD_DRAFT_PATH = ".setup-config.draft.json"

const SETUP_SECRETS_PATH = ".setup-secrets.json"
// task-builder.js's sharedEnvPath() — where adoptSetupSecrets() moves the
// connection string (deleting .setup-secrets.json) on its first run.
const SHARED_ENV_PATH = ["backend", ["", "env", "shared"].join(".")].join("/")

function readEnvValue(path, key) {
  if (!existsSync(path)) return ""
  const m = readFileSync(path, "utf-8").match(new RegExp(`^${key}=(.*)$`, "m"))
  return m ? m[1].trim() : ""
}

function writeMongoUri(uri) {
  const existing = existsSync(SETUP_SECRETS_PATH) ? JSON.parse(readFileSync(SETUP_SECRETS_PATH, "utf-8")) : {}
  existing.MONGODB_URI = uri
  writeFileSync(SETUP_SECRETS_PATH, JSON.stringify(existing, null, 2) + "\n", "utf-8")
}

function forgetStagedMongoUri() {
  if (!existsSync(SETUP_SECRETS_PATH)) return
  const staged = JSON.parse(readFileSync(SETUP_SECRETS_PATH, "utf-8"))
  delete staged.MONGODB_URI
  if (Object.keys(staged).length) writeFileSync(SETUP_SECRETS_PATH, JSON.stringify(staged, null, 2) + "\n", "utf-8")
  else rmSync(SETUP_SECRETS_PATH)
}

// The wizard's draft never holds a secret, so after a reinstall/refresh it
// only learns WHETHER one is already saved (never the value) — the field
// then shows "saved, leave blank to keep it". A localhost URI is the local
// database's own (task-builder.js's ensureLocalDatabase()), not one the
// human typed.
function savedSecrets() {
  let staged = ""
  try {
    staged = existsSync(SETUP_SECRETS_PATH) ? JSON.parse(readFileSync(SETUP_SECRETS_PATH, "utf-8")).MONGODB_URI || "" : ""
  } catch {}
  const mongoUri = staged || readEnvValue(SHARED_ENV_PATH, "MONGODB_URI")
  return {
    mongoUri: Boolean(mongoUri) && !/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/i.test(mongoUri),
    figmaToken: Boolean(readEnvValue(FIGMA_ENV_PATH, "FIGMA_API_KEY")),
  }
}

// Secrets typed into the wizard are saved straight to their gitignored
// files as they're typed (never into the draft), so they survive a refresh
// or reinstall before Continue is pressed.
function saveWizardSecrets({ mongoUri, figmaToken } = {}) {
  if (mongoUri) writeMongoUri(mongoUri)
  if (figmaToken) writeFileSync(FIGMA_ENV_PATH, `FIGMA_API_KEY=${figmaToken}\n`, "utf-8")
}

async function submitConfig(config) {
  // Linear first: it can fail (key revoked, a status deleted meanwhile), and
  // nothing else should be saved for a submit that's about to be refused.
  // Creates the project/statuses the human asked for and stores only ids.
  if (config.issueTracker === "Linear") {
    config.linear = await applyLinearSetup(createLinearClient(readLinearKeys().owner), config.linearChoice || {}, {
      projectName: config.projectName,
      designerAgent: config.designSource === "Designer agent",
    })
  }
  delete config.linearChoice
  delete config.linearTeamId // the old free-text field — superseded by config.linear
  const alreadySaved = savedSecrets()
  if (config.mongoUri) writeMongoUri(config.mongoUri)
  // The connection string (password included) lives ONLY in
  // .setup-secrets.json — confirmed live: it also sat in plain text in
  // .setup-config.json, which nothing reads it from. A blank one means
  // "keep the saved one".
  config = { ...config, databaseConfigured: config.database === "local" || Boolean(config.mongoUri) || alreadySaved.mongoUri }
  // A string typed earlier and then switched to "save locally" must not be
  // adopted later — it'd silently win over the local database.
  if (config.database === "local") forgetStagedMongoUri()
  delete config.mongoUri
  // The Figma token goes to its own gitignored env file (covered by ".env.*"),
  // never the config — task-builder.js hands it to the Figma MCP server.
  if (config.figmaToken) writeFileSync(FIGMA_ENV_PATH, `FIGMA_API_KEY=${config.figmaToken}\n`, "utf-8")
  delete config.figmaToken
  // No native-navigation-layer/designer cleanup here —
  // none of these are copied to root up front anymore, so there's nothing
  // to remove; NEW-PROJECT-SETUP-PROMPT.md's Part 2 simply never writes a
  // conditionally-skipped file to its root path in the first place.
  // The wizard uploads each spec's text (not a path); it's written to its
  // contract file here and kept out of .setup-config.json.
  config.externalApis = (config.externalApis || []).map(({ spec, specFileName, ...api }) => {
    if (spec) {
      mkdirSync("docs/api-contract/external", { recursive: true })
      writeFileSync(`docs/api-contract/external/${api.slug}.yaml`, spec, "utf-8")
    }
    return api
  })
  writeFileSync(".setup-config.json", JSON.stringify(config, null, 2) + "\n", "utf-8")
  wizardSubmitted = true
}

// ─── AI models step (Step 3) ────────────────────────────────────────────────
// Mirrors electron's read-model-config/write-model-config/list-cursor-models
// handlers — edits the exact file task-builder.js's own modelFor() reads.

// A dedicated marker file, not existsSync("orchestrator.config.json") (that
// only gets created once the CHAT step finishes, so it was never actually
// true right after Models — meaning a server restart mid-chat, which
// happens constantly during development, silently bounced back to Models
// every single time even though it was already done). The package's default
// model config always exists, so it can't be used as the "was this
// submitted" signal either — hence a separate empty marker, written on
// submit exactly like .setup-config.json.
const MODELS_SUBMITTED_MARKER = ".models-submitted"
let modelsSubmitted = existsSync(MODELS_SUBMITTED_MARKER)
// The project's own choices live at its root; the package's copy is only the
// default until the user saves, since it's replaced on every package update.
const MODEL_CONFIG_PATH = "model-config.json"
const DEFAULT_MODEL_CONFIG_PATH = join(__dirname_, "model-config.json")

function readModelConfig() {
  for (const path of [MODEL_CONFIG_PATH, DEFAULT_MODEL_CONFIG_PATH]) {
    try {
      return JSON.parse(readFileSync(path, "utf-8"))
    } catch {
      // missing/corrupt — try the next one
    }
  }
  return { claude: {}, cursor: {} }
}

function writeModelConfig(config) {
  writeFileSync(MODEL_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8")
}

function listCursorModels() {
  return memoized("cursorModels", () => {
    try {
      const stdout = execSync("agent models", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], shell: true })
      const models = []
      for (const line of stdout.split("\n")) {
        const match = line.match(/^([^\s]+)\s+-\s+(.+)$/)
        if (match) models.push({ id: match[1].trim(), label: match[2].trim() })
      }
      return models
    } catch {
      return null
    }
  })
}

// Every one of these shells out to a real CLI (agent/claude) — each spawn
// costs real wall-clock time (proc startup, and for `agent models`/`agent
// status`, a genuine network round-trip), and login state doesn't change
// mid-session. Memoized so the Models step is only ever slow on its FIRST
// load per server run — every later visit (Back then Continue again, a
// page reload once already past it, ...) reads the cached result instead
// of re-spawning the same CLI calls all over again.
const cliMemo = new Map()
function memoized(key, compute) {
  if (!cliMemo.has(key)) cliMemo.set(key, compute())
  return cliMemo.get(key)
}

function cliOnPath(bin) {
  return memoized(`cliOnPath:${bin}`, () => {
    try {
      execSync(`${bin} --version`, { stdio: "ignore" })
      return true
    } catch {
      return false
    }
  })
}
function getLoggedInClaudeAccountEmail() {
  return memoized("claudeEmail", () => {
    try {
      const out = execSync("claude auth status --json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
      const parsed = JSON.parse(out)
      return parsed?.loggedIn ? (parsed.email || null) : null
    } catch {
      return null
    }
  })
}
function getLoggedInCursorAccountEmail() {
  return memoized("cursorEmail", () => {
    try {
      const out = execSync("agent status --format json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
      const parsed = JSON.parse(out)
      return parsed?.isAuthenticated ? (parsed.userInfo?.email || null) : null
    } catch {
      return null
    }
  })
}

// ─── Setup chat (Claude turns) ──────────────────────────────────────────────

// A fixed model, not whatever the human's CLI defaults to — confirmed live: a
// setup session on the CLI default ignored the master prompt's fixed-stack
// rule and offered React Native/Flutter. model-config.json's claude
// "setup-chat" overrides it.
const DEFAULT_SETUP_CHAT_MODEL = "claude-opus-5-5"
function setupChatModel() {
  return readModelConfig()?.claude?.["setup-chat"] || DEFAULT_SETUP_CHAT_MODEL
}
function setupChatArgs() {
  return ["--print", "--permission-mode", "bypassPermissions", "--model", setupChatModel()]
}
const CLAUDE_TURN_TIMEOUT_MS = 8 * 60 * 1000

// The master prompt says this too (Part 1, 6b), but buried in a long system
// prompt it lost to the model's own instinct to "help" — confirmed live: told
// the app targets Android TV and a watch, the session offered React Native,
// Expo and Flutter as choices. Repeated where it carries weight: the first
// message, and every Part 1 turn.
const STACK_RULE =
  "Fixed tech stack — never ask the user to choose technologies and never offer alternatives: React + Vite + TypeScript + Tailwind for the UI, Node.js + Express + Mongoose + MongoDB microservices behind api-gateway for the backend, and Capacitor (the same React app, wrapped) for Android/iOS. This builder can't build anything else — not React Native, Expo, Flutter, Next.js, Kotlin/Swift, or Wear OS / Android TV / watch apps. If the user asks for one of those, say plainly it isn't supported, offer what is, and record the unsupported part as out of scope in .doc/product-definition.md."

const SETUP_CHAT_FIRST_MESSAGE = [
  "Let's begin. Start with Part 1's questions.",
  STACK_RULE,
  "Note: there is no interactive question tool available in this session — ask every question as plain text in your response, never attempt to invoke one.",
  'Whenever a question has a small fixed set of options (e.g. a yes/no or A-vs-B choice), end your response with one extra line in exactly this format: CHOICES: Option one | Option two | Option three (2-6 options, each a short label in the same language as your question, no markdown formatting on that line). Omit the CHOICES line entirely for open-ended questions with no fixed options.',
  "Hard constraint, confirmed at the start of every turn: this session only ever fills in template files (Phase 0 through E, ending in orchestrator.config.json and .plan/000-backlog.md) — it never writes real application code (no server/, src/, models, routes, or any other project source file) and never starts any server or long-running process (no npm run dev, no background tasks). The actual build happens later, in a separate session that this app starts on its own once every file in .setup-progress.md is approved or skip — never tell the user to run task-builder.js or any command to start it. If you find yourself about to write a source file or run a server, stop — that's a sign you've drifted out of this process's scope.",
].join(" ")

let chatHistory = [] // [{ role: "assistant"|"user", text, choices? }]
let chatSessionId = null
let chatBusy = false
// Setup is complete only when there's evidence of it, not merely because
// orchestrator.config.json exists — confirmed live: the setup session wrote
// that file early (and invalid) in the middle of Part 1, so every start went
// straight to the dashboard and task-builder.js crashed on a missing
// docs/PRD.md. Complete = the config, plus Part 1 confirmed and every file
// approved in .setup-progress.md, plus the files task-builder.js can't run without.
// With Linear, task-builder.js moves the backlog's tasks into Linear on its
// first run and deletes the file — its absence then means "imported", not
// "setup unfinished".
function tasksLiveInLinear() {
  try {
    const config = JSON.parse(readFileSync("orchestrator.config.json", "utf-8"))
    return Boolean(config.linear) && config.linearEnabled !== false
  } catch {
    return false
  }
}

function setupIsComplete() {
  if (!existsSync("orchestrator.config.json")) return false
  const required = ["docs/PRD.md", ".setup-progress.md", ...(tasksLiveInLinear() ? [] : [".plan/000-backlog.md"])]
  if (!required.every((p) => existsSync(p))) return false
  const progress = readFileSync(".setup-progress.md", "utf-8")
  if (!/^## Part 1 answers \(confirmed/m.test(progress)) return false
  const files = progress.split(/^## Files\s*$/m)[1]
  if (files === undefined) return false
  return !/\b(pending|drafted)\b/i.test(files.split(/^## /m)[0])
}
let setupComplete = setupIsComplete()
if (!setupComplete && existsSync("orchestrator.config.json")) {
  console.log("[dev-server] orchestrator.config.json exists, but setup isn't finished yet (see .setup-progress.md) — continuing the setup, not the build.")
}

// ─── Chat session persistence ───────────────────────────────────────────────
// Every dev-server.js restart used to always open a brand-new claude session
// with no memory of anything already discussed, relying entirely on the
// agent itself having faithfully written .setup-progress.md as it went —
// nothing here ever verified that actually happened. Confirmed live: it
// didn't, and a restart lost an entire completed Part 1 interview. Persisting
// the session id lets a restart --resume the SAME claude session instead —
// its conversational memory is intact on the CLI side regardless of what
// got written to disk.
const SETUP_CHAT_SESSION_PATH = ".setup-chat-session-id"
function persistChatSessionId(id) {
  if (!id) return
  try {
    writeFileSync(SETUP_CHAT_SESSION_PATH, id, "utf-8")
  } catch {
    // best-effort — worst case, the next restart starts fresh instead of resuming
  }
}
function readSavedChatSessionId() {
  try {
    return existsSync(SETUP_CHAT_SESSION_PATH) ? readFileSync(SETUP_CHAT_SESSION_PATH, "utf-8").trim() || null : null
  } catch {
    return null
  }
}
function clearSavedChatSessionId() {
  try {
    if (existsSync(SETUP_CHAT_SESSION_PATH)) rmSync(SETUP_CHAT_SESSION_PATH)
  } catch {
    // fine — an unreadable/already-gone file needs no cleanup
  }
}

// ─── Code-verified template progress ────────────────────────────────────────
// A second, independent check on top of .setup-progress.md — that file is
// only ever written by the agent itself, on its own initiative, so it's
// exactly as reliable as the agent's adherence to its own instructions (see
// the app-code-writing drift above). This instead looks at the filesystem
// directly: every file under templates/<relpath> that now also exists at
// root <relpath> is genuinely done, no matter what any markdown file claims.
function scanTemplateProgress() {
  const templatesRoot = join(__projectRoot, "templates")
  const done = []
  const pending = []
  if (!existsSync(templatesRoot)) return { done, pending }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
        continue
      }
      const relPath = relative(templatesRoot, abs).split("\\").join("/") // POSIX-style even on Windows, matching the master prompt's own path style
      ;(existsSync(join(__projectRoot, relPath)) ? done : pending).push(relPath)
    }
  }
  walk(templatesRoot)
  return { done, pending }
}

// ─── Overall setup progress (Step 3's progress bar) ─────────────────────────
// Two measurable stages: the Part 1 interview (answers the agent records in
// .setup-progress.md) and Part 2's template filling (scanTemplateProgress,
// verified on disk). Part 1 is a handful of questions against dozens of
// files, so it gets a small fixed share of the bar.
// The agent decides how many Part 1 questions it actually asks (confirmed
// live: 13 recorded answers against a nominal 11), so this is only a pacing
// guide — the label shows a plain count, never "n/11", and the stage stops
// short of its full share until Part 1 is confirmed, so the bar never reads
// "done" while questions are still coming.
const PART1_EXPECTED_ANSWERS = 11
const PART1_MAX_SHARE_BEFORE_CONFIRM = 0.9
const PART1_WEIGHT = 0.15

function setupProgress() {
  if (setupComplete) return { percent: 100, label: "Setup complete", current: null }
  let progressText = ""
  try {
    if (existsSync(".setup-progress.md")) progressText = readFileSync(".setup-progress.md", "utf-8")
  } catch {
    // unreadable mid-write — treat as no progress recorded yet this poll
  }

  const filesSection = progressText.split(/^## Files\b.*$/m)[1]
  if (filesSection === undefined) {
    const part1Section = progressText.split(/^## Part 1 answers\b.*$/m)[1] ?? ""
    const answered = (part1Section.match(/^\d+\.\s/gm) || []).length
    const share = Math.min(answered / PART1_EXPECTED_ANSWERS, PART1_MAX_SHARE_BEFORE_CONFIRM)
    return {
      percent: Math.round(PART1_WEIGHT * 100 * share),
      // "Stage n of 2" makes it explicit that the counter belongs to the
      // current stage — it restarts at stage 2 while the percent keeps going.
      label: `Stage 1 of 2 · Project description · ${answered} ${answered === 1 ? "answer" : "answers"}`,
      current: null,
    }
  }

  const { done, pending } = scanTemplateProgress()
  const total = done.length + pending.length
  const fileShare = total ? done.length / total : 0
  // The Files list is in processing order; the first one not on disk yet is
  // the one being worked on. Agent-written, so only used for this hint.
  const current = filesSection
    .split("\n")
    .map((line) => line.match(/^- \[.\] (\S+)/)?.[1])
    .find((relPath) => relPath && !existsSync(join(__projectRoot, relPath))) ?? null
  return {
    // Capped below 100: conditionally deleted templates never land at root,
    // so only setupComplete means truly done.
    percent: Math.min(99, Math.round((PART1_WEIGHT + (1 - PART1_WEIGHT) * fileShare) * 100)),
    label: `Stage 2 of 2 · Project files · ${done.length}/${total}`,
    filesDone: done.length,
    filesTotal: total,
    current,
  }
}

// The master prompt already says to record each Part 1 answer in
// .setup-progress.md as it's given, but confirmed live the agent only wrote
// the file once, at Part 1's confirmation — leaving the progress bar at 0
// for the whole interview. Re-stated on every turn until the Files section
// exists (i.e. Part 1 is confirmed); sent to the agent only, never shown in
// the chat.
function part1ProgressReminder() {
  let progressText = ""
  try {
    if (existsSync(".setup-progress.md")) progressText = readFileSync(".setup-progress.md", "utf-8")
  } catch {
    // unreadable — still remind
  }
  if (/^## Files\b/m.test(progressText)) return ""
  return "\n\n(Bookkeeping, never mention it: if this message answers a Part 1 question, record that answer in .setup-progress.md under `## Part 1 answers (in progress)` now, before replying — one numbered line per question, as the master prompt's Resuming section specifies. Reminder — " + STACK_RULE + ")"
}

// Appended to the first message of a fresh or resumed session, but only when
// there's real prior progress to report — an actually-fresh project has
// nothing worth cross-checking and this would just be noise.
function progressNote() {
  const { done, pending } = scanTemplateProgress()
  if (done.length === 0) return ""
  return ` Before doing anything else, also cross-check this against the actual filesystem (independent of whatever .setup-progress.md may or may not say): these root paths already exist, verified on disk — treat them as done, do not recreate or re-ask about them: ${done.join(", ")}. These templates/ sources have no corresponding root file yet: ${pending.join(", ")}. This specific cross-check is bookkeeping for you only — never describe it or this message to the user. This does NOT apply to your normal per-file progress narration (stating which file you just finished and what's next, per the master prompt's own instructions) — keep doing that exactly as instructed, mentioning real file names, for every file.`
}

function quoteArgForCmd(value) {
  const s = String(value)
  if (!/[\s"]/u.test(s)) return s
  return `"${s.replace(/"/g, '""')}"`
}

function killProcessTree(child) {
  if (!child || child.killed) return
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: "ignore" })
    } catch {
      // already gone
    }
  } else {
    child.kill()
  }
}

// Last ~2KB of stderr, appended to a timeout message — without this, a
// timeout error says only "timed out," throwing away the one piece of
// evidence (claude's own stderr) that usually explains why: not logged in,
// a usage limit, or a crash before the first stream-json event.
function withStderrTail(message, stderrText) {
  const tail = stderrText.trim().slice(-2000)
  return tail ? `${message}\n\nstderr (last ${tail.length} chars):\n${tail}` : message
}

const STARTUP_TIMEOUT_MS = 60 * 1000

// Called with the running assistant text so far every time a new text block
// streams in during a turn — a single Part 2 turn can write dozens of files
// over several minutes, and the master prompt itself is instructed to state
// which file it just finished after each one (see NEW-PROJECT-SETUP-PROMPT.md's
// "How to fill each one," step 6), so there IS real progress text arriving
// throughout the turn; without this, it all sat in one accumulated string
// that only reached the UI once the entire turn closed, leaving a static
// "Thinking…" for however long the whole turn took with no visibility into
// whether it was still moving or already stuck.
function runClaudeTurn(args, inputText, onText, onToolUse) {
  return new Promise((resolve) => {
    const streamArgs = [...args, "--verbose", "--output-format", "stream-json"]
    const commandString = ["claude", ...streamArgs.map(quoteArgForCmd)].join(" ")

    const child =
      process.platform === "win32"
        ? spawn(commandString, { stdio: ["pipe", "pipe", "pipe"], shell: true, windowsHide: true })
        : spawn("claude", streamArgs, { stdio: ["pipe", "pipe", "pipe"], shell: false })

    let assistantText = ""
    let resultText = null
    let err = ""
    let settled = false
    let sawFirstEvent = false
    let capturedSessionId = null
    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let timer
    // Two different timeouts, not one: a silent process (never even prints
    // the stream-json `init` event — no login, workspace trust the CLI
    // itself skips in --print mode anyway, or a usage limit) fails fast in
    // STARTUP_TIMEOUT_MS with a distinct, actionable message, rather than
    // waiting the full multi-minute inactivity budget for something that
    // was never going to respond at all.
    const armTimer = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        killProcessTree(child)
        const message = sawFirstEvent
          ? `Timed out after ${CLAUDE_TURN_TIMEOUT_MS / 1000}s with no response.`
          : `claude produced no output at all within ${STARTUP_TIMEOUT_MS / 1000}s. Run 'claude' interactively once in this directory to check login, workspace trust, or a usage limit.`
        settle({ out: "", err: withStderrTail(message, err), code: -1 })
      }, ms)
    }
    armTimer(STARTUP_TIMEOUT_MS)

    const rl = createInterface({ input: child.stdout })
    rl.on("line", (line) => {
      if (settled || !line.trim()) return
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      sawFirstEvent = true
      armTimer(CLAUDE_TURN_TIMEOUT_MS)
      if (event.session_id) capturedSessionId = event.session_id
      if (event.type === "assistant" && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block.type === "text" && block.text) {
            assistantText += block.text + "\n"
            onText?.(assistantText)
          } else if (block.type === "tool_use") {
            onToolUse?.(block.name, block.input)
          }
        }
      }
      if (event.type === "result") resultText = event.result ?? assistantText
    })

    child.stderr.on("data", (d) => {
      err += d.toString()
    })
    child.on("close", (code) => {
      // Every text block of the turn, not just the final one (`result`) —
      // confirmed live: the Phase 0 review summary was written mid-turn,
      // the turn went on to Phase A, and only its last line ever reached the
      // chat; the summary had flashed by as live text and vanished.
      const out = (assistantText.trim() || resultText || "").trim()
      settle({ out, err: err.trim(), code: resultText !== null ? 0 : code, sessionId: capturedSessionId })
    })
    child.on("error", (e) => settle({ out: "", err: e.message, code: -1 }))
    child.stdin.write(inputText)
    child.stdin.end()
  })
}

// A reply that asks the user to pick a tech stack, or offers an unsupported
// technology as a choice, never reaches them: the session is told why and
// rewrites it, once. Plain mentions ("React Native isn't supported") pass —
// only a stack question or an unsupported option in the CHOICES line trips it.
const UNSUPPORTED_TECH = /\b(react[\s-]?native|expo|flutter|next\.?js|kotlin|swift(?:ui)?|ionic|cordova|xamarin|maui|vue|angular|svelte|wear\s?os)\b/i
const STACK_QUESTION = /\b(which|what)\b[^?\n]{0,80}\b(stack|technolog(?:y|ies))\b[^?\n]*\?/i
function stackDrift(out) {
  const { text, choices } = parseChoices(out)
  if (choices?.some((c) => UNSUPPORTED_TECH.test(c))) return "it offered an unsupported technology as a choice"
  if (STACK_QUESTION.test(text)) return "it asked the user to choose the tech stack"
  return null
}

async function runSetupTurn(args, inputText) {
  const result = await runClaudeTurn(args, inputText, onChatText, onChatToolUse)
  const drift = result.code === 0 && stackDrift(result.out)
  if (!drift || !result.sessionId) return result
  chatLiveText = ""
  const correction = await runClaudeTurn(
    [...setupChatArgs(), "--resume", result.sessionId],
    `(From the setup system, not the user — they never saw your last reply because ${drift}.) ${STACK_RULE} Write your reply again without asking about the stack: if the user asked for something unsupported, tell them so and move on to the next question.`,
    onChatText, onChatToolUse
  )
  return correction.code === 0 ? { ...correction, sessionId: correction.sessionId || result.sessionId } : result
}

function parseChoices(text) {
  const match = text.match(/\nCHOICES:\s*(.+)\s*$/)
  if (!match) return { text: text.trim(), choices: null }
  const choices = match[1].split("|").map((s) => s.trim()).filter(Boolean)
  return { text: text.slice(0, match.index).trim(), choices }
}

// Same pattern task-builder.js's own isSessionLimitError() uses to tell a
// real Claude usage-limit block apart from any other error — reused here so
// the setup chat's voice cue picks the right file (session-limit.mp3, not
// the generic waiting-approval one) for the same condition.
const SESSION_LIMIT_PATTERN = /hit your (?:\w+ )?limit|resets?\s+(?:[a-z]{3,9}\.?\s+\d{1,2},?\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i
function isSessionLimitError(text) {
  return Boolean(text) && SESSION_LIMIT_PATTERN.test(text)
}

let chatSessionLimitHit = false
// The current turn's assistant text so far, live — cleared once the turn
// settles and its final text has already landed in chatHistory instead.
// Exposed via GET /api/chat so the UI can show real progress (e.g. "Filled
// in .rule/coding-rules.md — moving to error-handling-rules.md next") while
// a long multi-file turn is still running, instead of a static spinner.
let chatLiveText = ""
// What the agent is doing right now, from its tool calls rather than its
// prose — a long Part 2 turn writes file after file with no text in between,
// so without this the UI showed a bare "Thinking" for many minutes. Only
// template-backed files are reported, so bookkeeping like .setup-progress.md
// never surfaces to the user.
let chatLiveActivity = null

function describeToolUse(name, input) {
  if (typeof input?.file_path !== "string") return null
  const relPath = relative(__projectRoot, resolvePath(input.file_path)).split("\\").join("/")
  if (name === "Read" && relPath.startsWith("templates/")) return `Preparing ${relPath.slice("templates/".length)}`
  if (["Write", "Edit", "MultiEdit"].includes(name) && existsSync(join(__projectRoot, "templates", relPath))) return `Writing ${relPath}`
  return null
}
function onChatText(text) {
  chatLiveText = text
  chatLiveActivity = null
}
function onChatToolUse(name, input) {
  chatLiveActivity = describeToolUse(name, input) ?? chatLiveActivity
}

async function startChat() {
  chatBusy = true
  chatSessionLimitHit = false
  chatLiveText = ""
  chatLiveActivity = null
  if (!existsSync(SETUP_PROMPT_PATH)) {
    chatBusy = false
    chatHistory.push({ role: "assistant", text: `Error starting the setup chat: ${SETUP_PROMPT_PATH} doesn't exist — the agent-hub-builder package looks incomplete.` })
    return
  }
  // --system-prompt-file, not --system-prompt — the latter takes literal
  // text, not a path, so it would set the system prompt to the literal
  // string "development/NEW-PROJECT-SETUP-PROMPT.md" instead of that file's
  // contents.
  const result = await runSetupTurn(
    [...setupChatArgs(), "--system-prompt-file", SETUP_PROMPT_PATH],
    SETUP_CHAT_FIRST_MESSAGE + progressNote()
  )
  chatBusy = false
  chatLiveText = ""
  chatLiveActivity = null
  if (result.code !== 0) {
    chatHistory.push({ role: "assistant", text: `Error starting the setup chat: ${result.err || `exit code ${result.code}`}` })
    chatSessionLimitHit = isSessionLimitError(result.err)
    return
  }
  chatSessionId = result.sessionId
  persistChatSessionId(chatSessionId)
  const { text, choices } = parseChoices(result.out)
  chatHistory.push({ role: "assistant", text, choices })
  chatSessionLimitHit = isSessionLimitError(text)
  if (setupIsComplete()) setupComplete = true
}

// A dev-server.js restart calls this instead of startChat() whenever a saved
// session id exists — --resume restores claude's own full memory of the
// conversation so far, so this never re-sends "Let's begin, Part 1" (which
// would be actively wrong for a session already well past Part 1). Falls
// back to a genuinely fresh startChat() if the saved session can't actually
// be resumed (expired, deleted, from an incompatible CLI version, ...)
// rather than getting permanently stuck on a dead session id.
async function resumeChat(savedSessionId) {
  chatBusy = true
  chatSessionLimitHit = false
  chatLiveText = ""
  chatLiveActivity = null
  const RESUME_MESSAGE =
    "Resuming this conversation after a dev-server.js restart — you have full memory of everything discussed so far in this session. Continue exactly where you left off; do not restart Part 1 or re-ask anything already answered. This restart is an implementation detail — don't mention it to the user; if anything, a brief plain-language 'picking up where we left off' is enough." +
    progressNote()
  const result = await runSetupTurn([...setupChatArgs(), "--resume", savedSessionId], RESUME_MESSAGE)
  chatBusy = false
  chatLiveText = ""
  chatLiveActivity = null
  if (result.code !== 0) {
    clearSavedChatSessionId()
    chatHistory.push({ role: "assistant", text: `Couldn't resume the previous setup session (${result.err || `exit code ${result.code}`}) — starting a fresh one instead.` })
    return startChat()
  }
  chatSessionId = result.sessionId || savedSessionId
  persistChatSessionId(chatSessionId)
  const { text, choices } = parseChoices(result.out)
  chatHistory.push({ role: "assistant", text, choices })
  chatSessionLimitHit = isSessionLimitError(text)
  if (setupIsComplete()) setupComplete = true
}

// The one place that decides whether to resume or start fresh — every
// trigger site below calls this instead of startChat() directly.
function ensureChatStarted() {
  if (chatBusy || chatHistory.length > 0) return
  const savedSessionId = readSavedChatSessionId()
  if (savedSessionId) resumeChat(savedSessionId) // fire and forget
  else startChat() // fire and forget
}

async function sendChatMessage(message) {
  chatHistory.push({ role: "user", text: message })
  chatBusy = true
  chatSessionLimitHit = false
  chatLiveText = ""
  chatLiveActivity = null
  const result = await runSetupTurn(
    [...setupChatArgs(), ...(chatSessionId ? ["--resume", chatSessionId] : ["--continue"])],
    message + part1ProgressReminder()
  )
  chatBusy = false
  chatLiveText = ""
  chatLiveActivity = null
  if (result.code !== 0) {
    chatHistory.push({ role: "assistant", text: `Error: ${result.err || `exit code ${result.code}`}` })
    chatSessionLimitHit = isSessionLimitError(result.err)
    return
  }
  chatSessionId = result.sessionId || chatSessionId
  persistChatSessionId(chatSessionId)
  const { text, choices } = parseChoices(result.out)
  chatHistory.push({ role: "assistant", text, choices })
  chatSessionLimitHit = isSessionLimitError(text)
  if (setupIsComplete()) setupComplete = true
}

// ─── Dashboard handoff ──────────────────────────────────────────────────────

const DASHBOARD_URL_PATTERN = /AGENT DASHBOARD — (http:\/\/localhost:\d+\/)/
let dashboardUrl = null
let dashboardStarting = false

function startDashboard() {
  if (dashboardStarting || dashboardUrl) return
  dashboardStarting = true
  const child = spawn(process.execPath, [join(__dirname_, "task-builder.js")], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, DEV_LOOP_NO_AUTO_OPEN: "1", AGENT_HUB_PROJECT_ROOT: __projectRoot },
  })
  const forward = (chunk) => {
    const text = chunk.toString()
    process.stdout.write(text)
    if (!dashboardUrl) {
      const match = text.match(DASHBOARD_URL_PATTERN)
      if (match) dashboardUrl = match[1]
    }
  }
  child.stdout.on("data", forward)
  child.stderr.on("data", forward)
  child.on("exit", (code) => {
    console.log(`[dev-server] task-builder.js exited with code ${code}`)
  })
}

// ─── HTTP server ────────────────────────────────────────────────────────────

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ""
    req.on("data", (c) => (data += c))
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"))
      } catch {
        resolve({})
      }
    })
  })
}

function currentState() {
  if (dashboardUrl) return { phase: "dashboard", dashboardUrl }
  if (setupComplete) {
    if (!dashboardStarting) startDashboard()
    return { phase: "launching" }
  }
  if (modelsSubmitted) return { phase: "chat" }
  if (wizardSubmitted) return { phase: "models" }
  return { phase: "wizard" }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)

  if (req.method === "GET" && url.pathname === "/") {
    const html = readFileSync(join(__dirname_, "dev-server-ui.html"), "utf-8")
    // This page gets edited live while a browser tab may already be open on
    // it — no-store keeps a hard refresh from ever serving a stale cached
    // copy of the JS mid-development.
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
    res.end(html)
    return
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    return sendJson(res, 200, currentState())
  }

  if (req.method === "GET" && url.pathname === "/api/wizard/init") {
    return sendJson(res, 200, {
      gitEnabled: existsSync(".git"),
      claudeEmail: cliOnPath("claude") ? getLoggedInClaudeAccountEmail() : null,
      cursorEmail: cliOnPath("agent") ? getLoggedInCursorAccountEmail() : null,
    })
  }

  if (req.method === "POST" && url.pathname === "/api/wizard/git-init") {
    if (existsSync(".git")) return sendJson(res, 200, { ok: true })
    try {
      execSync("git init", { stdio: "ignore" })
      // A bare `git init` leaves HEAD "unborn" until the first commit —
      // every git command task-builder.js depends on later (branch name,
      // diff, rev-parse) fails on that exactly as it would with no `.git`
      // at all. Confirmed live: this crashed task-builder.js on its very
      // first run, well after this step, with no indication the cause was
      // here. --allow-empty since this early in the wizard there may be
      // nothing on disk yet worth committing — the point is only to give
      // HEAD a real commit to point to, not to capture any particular
      // content.
      // See ensureGitignoreCoversSetupFiles's own comment (task-builder.js)
      // for why this must run before the very first `git add` — this
      // wizard step is the earliest point a repo could get an add/commit,
      // so it's also the earliest point a real secret could get swept in.
      ensureGitignoreCoversSetupFiles()
      execSync("git add -A", { stdio: "ignore" })
      execSync('git commit --allow-empty -m "initial commit from setup wizard"', { stdio: "ignore" })
      return sendJson(res, 200, { ok: true })
    } catch (e) {
      return sendJson(res, 200, { error: e.message })
    }
  }

  if (req.method === "POST" && url.pathname === "/api/wizard/submit") {
    const config = await readBody(req)
    try {
      await submitConfig(config)
    } catch (e) {
      return sendJson(res, 200, { error: e.message })
    }
    // Deliberately NOT deleting the draft here — going back to Step 1 from
    // Models/Chat then refreshing needs it to still be there to restore
    // from (confirmed live: deleting it on submit meant a refresh right
    // after going Back wiped every answer instead of restoring them).
    //
    // Resubmitting IS a real config change (that's the only reason to go
    // Back and hit Continue again) — the setup chat has to restart from
    // scratch against it, not keep replying on top of whatever it already
    // said against the OLD config. Without this, a chat that started with
    // a stale/wrong first turn (confirmed live: .setup-config.json didn't
    // exist yet the moment it first ran) stayed stuck on that turn forever,
    // even after going back and fixing the config that caused it — nothing
    // ever re-triggered startChat().
    chatHistory = []
    chatSessionId = null
    modelsSubmitted = false // route back through Models again, not straight past it to the now-empty chat
    if (existsSync(MODELS_SUBMITTED_MARKER)) rmSync(MODELS_SUBMITTED_MARKER)
    if (existsSync(".setup-progress.md")) rmSync(".setup-progress.md")
    clearSavedChatSessionId()
    return sendJson(res, 200, { ok: true })
  }

  // In-progress Step-1 answers, saved after every "Next" click so a page
  // refresh mid-questionnaire resumes exactly where it left off instead of
  // restarting from question 1. Separate from .setup-config.json (only
  // written once, on final submit) so autosaving a draft never itself
  // triggers the wizard->models phase transition early.
  if (req.method === "GET" && url.pathname === "/api/wizard/draft") {
    let draft = null
    try {
      if (existsSync(WIZARD_DRAFT_PATH)) draft = JSON.parse(readFileSync(WIZARD_DRAFT_PATH, "utf-8"))
    } catch {}
    return sendJson(res, 200, { ...draft, savedSecrets: savedSecrets() })
  }

  if (req.method === "POST" && url.pathname === "/api/wizard/draft") {
    const { secrets, ...draft } = await readBody(req)
    saveWizardSecrets(secrets)
    writeFileSync(WIZARD_DRAFT_PATH, JSON.stringify(draft), "utf-8")
    return sendJson(res, 200, { ok: true })
  }

  // "Design files" design source: the browser uploads the .zip as the raw
  // request body; it's extracted straight into design-source/ (not deferred
  // to submit, so a reload mid-wizard still shows it — see design-status).
  if (req.method === "POST" && url.pathname === "/api/wizard/design-upload") {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const zipPath = join(tmpdir(), `agent-hub-design-${Date.now()}.zip`)
    try {
      writeFileSync(zipPath, Buffer.concat(chunks))
      return sendJson(res, 200, { files: importDesignSource(zipPath) })
    } catch (e) {
      return sendJson(res, 200, { error: e.message })
    } finally {
      rmSync(zipPath, { force: true })
    }
  }

  // The wizard checks the Figma token as it's typed — one /meta call, which
  // doesn't count against the plan's content quota. The token is only used
  // for this call here; it's saved on submit (see the figmaToken handling).
  if (req.method === "POST" && url.pathname === "/api/wizard/figma-check") {
    const { fileKey, token } = (await readBody(req)) || {}
    if (!fileKey || !token) return sendJson(res, 400, { error: "fileKey and token are required." })
    return sendJson(res, 200, { problem: await checkFigmaToken(String(token).trim(), String(fileKey)) })
  }

  if (req.method === "GET" && url.pathname === "/api/wizard/design-status") {
    return sendJson(res, 200, { files: designSourceFileCount() })
  }

  // Linear: the key is read from the project's own .env.linear (the human
  // puts it there — the browser never sees or sends it), then the wizard
  // picks team → project → statuses → users from what Linear returns.
  if (req.method === "GET" && url.pathname === "/api/linear/status") {
    return sendJson(res, 200, { ...(await checkLinearKey()), envPath: LINEAR_ENV_PATH, projectRoot: __projectRoot })
  }

  if (req.method === "GET" && url.pathname === "/api/linear/teams") {
    try {
      return sendJson(res, 200, { teams: await createLinearClient(readLinearKeys().owner).teams() })
    } catch (e) {
      return sendJson(res, 200, { error: e.message, kind: e.kind })
    }
  }

  if (req.method === "GET" && url.pathname === "/api/linear/team") {
    try {
      const client = createLinearClient(readLinearKeys().owner)
      const viewer = await client.viewer()
      const details = await loadTeamDetails(client, url.searchParams.get("id"), {
        viewerId: viewer.id,
        designerAgent: url.searchParams.get("designer") === "1",
      })
      return sendJson(res, 200, {
        ...details,
        stateRoles: STATE_ROLES,
        requiredStateRoles: SETUP_REQUIRED_STATE_ROLES,
        stateRoleLabels: STATE_ROLE_LABELS,
        creatableStates: CREATABLE_STATES,
        memberRoles: memberRoles({ designerAgent: url.searchParams.get("designer") === "1" }),
        memberRoleLabels: MEMBER_ROLE_LABELS,
      })
    } catch (e) {
      return sendJson(res, 200, { error: e.message, kind: e.kind })
    }
  }

  if (req.method === "GET" && url.pathname === "/api/models/init") {
    const config = existsSync(".setup-config.json") ? JSON.parse(readFileSync(".setup-config.json", "utf-8")) : {}
    const agentOnPath = cliOnPath("agent")
    return sendJson(res, 200, {
      modelConfig: readModelConfig(),
      cursorModels: agentOnPath ? listCursorModels() : null,
      claudeEmail: cliOnPath("claude") ? getLoggedInClaudeAccountEmail() : null,
      cursorEmail: agentOnPath ? getLoggedInCursorAccountEmail() : null,
      expectedLlmProvider: config.expectedLlmProvider || null,
    })
  }

  if (req.method === "POST" && url.pathname === "/api/models/save") {
    const config = await readBody(req)
    writeModelConfig(config)
    modelsSubmitted = true
    writeFileSync(MODELS_SUBMITTED_MARKER, "", "utf-8")
    ensureChatStarted()
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === "GET" && url.pathname === "/api/chat") {
    return sendJson(res, 200, { history: chatHistory, busy: chatBusy, done: setupComplete, sessionLimitHit: chatSessionLimitHit, liveText: chatLiveText, liveActivity: chatLiveActivity, progress: setupProgress(), dataModelExists: existsSync("docs/data-model.md") })
  }

  if (req.method === "POST" && url.pathname === "/api/chat/message") {
    if (chatBusy) return sendJson(res, 409, { error: "Still waiting on the previous turn." })
    const body = await readBody(req)
    // Not awaited: a turn can run for many minutes, and the UI only starts
    // polling /api/chat (progress bar, live file activity) once this request
    // returns — awaiting here froze the page on a bare "Thinking" for the
    // whole turn. sendChatMessage() sets chatBusy synchronously, so the very
    // first poll already sees the turn as running.
    sendChatMessage(String(body.text || "")).catch((e) => console.error(`[dev-server] chat turn failed: ${e.message}`))
    return sendJson(res, 202, { history: chatHistory, busy: chatBusy, done: setupComplete, sessionLimitHit: chatSessionLimitHit })
  }

  if (req.method === "POST" && url.pathname === "/api/chat/restart") {
    if (chatBusy) return sendJson(res, 409, { error: "Still waiting on the previous turn." })
    chatHistory = []
    chatSessionId = null
    chatSessionLimitHit = false
    // Not a forced fresh start — ensureChatStarted() still tries the saved
    // session id first (the error that triggered Retry was often transient,
    // e.g. a timeout, not proof the session itself is dead) and only falls
    // back to a brand-new session if resuming that one actually fails.
    ensureChatStarted()
    return sendJson(res, 200, { ok: true })
  }

  // Lets the human actually inspect (and, if needed, correct) the files
  // Part 2 has written so far, instead of only ever seeing the chat's own
  // prose summary of what it wrote. Electron's own dashboard had a file
  // view/edit surface at this stage; the browser-based replacement never
  // grew one. Restricted to files scanTemplateProgress() already confirms
  // exist at a real templates/-derived root path — never an arbitrary path
  // — since this is a live read/write surface on the project's own files,
  // and the "done" list can only ever contain paths readdirSync actually
  // enumerated under templates/ (no "../" component is possible in it).
  if (req.method === "GET" && url.pathname === "/api/wizard/files") {
    const { done } = scanTemplateProgress()
    return sendJson(res, 200, { files: done })
  }

  if (req.method === "GET" && url.pathname === "/api/wizard/file") {
    const relPath = url.searchParams.get("path") || ""
    const { done } = scanTemplateProgress()
    if (!done.includes(relPath)) return sendJson(res, 404, { error: "Unknown file." })
    try {
      return sendJson(res, 200, { content: readFileSync(relPath, "utf-8") })
    } catch (e) {
      return sendJson(res, 500, { error: e.message })
    }
  }

  if (req.method === "POST" && url.pathname === "/api/wizard/file") {
    const body = await readBody(req)
    const relPath = String(body.path || "")
    const { done } = scanTemplateProgress()
    if (!done.includes(relPath)) return sendJson(res, 404, { error: "Unknown file." })
    try {
      writeFileSync(relPath, String(body.content ?? ""), "utf-8")
      return sendJson(res, 200, { ok: true })
    } catch (e) {
      return sendJson(res, 500, { error: e.message })
    }
  }

  if (req.method === "GET" && url.pathname === "/loader.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" })
    return res.end(readFileSync(join(__dirname_, "dev-server-loader.svg")))
  }

  // Same voice-cue audio files the dashboard (agent-dashboard.html) already
  // uses — reused as-is rather than duplicated, so Step 3's cues are
  // literally the same sound files/voice, not a re-recorded set.
  if (req.method === "GET" && url.pathname.startsWith("/assets/audio/")) {
    const fileName = url.pathname.slice("/assets/audio/".length)
    if (!/^[\w.-]+\.mp3$/.test(fileName)) {
      res.writeHead(400)
      return res.end("Bad file name")
    }
    const filePath = join(__dirname_, "agent-dashboard/assets/audio", fileName)
    if (!existsSync(filePath)) {
      res.writeHead(404)
      return res.end("Not found")
    }
    res.writeHead(200, { "Content-Type": "audio/mpeg" })
    return res.end(readFileSync(filePath))
  }

  // Agent avatars for the bubble loader — served from the dashboard's own
  // images folder, same reuse-don't-duplicate approach as the audio above.
  if (req.method === "GET" && url.pathname.startsWith("/assets/images/")) {
    const fileName = url.pathname.slice("/assets/images/".length)
    if (!/^[\w.-]+\.png$/.test(fileName)) {
      res.writeHead(400)
      return res.end("Bad file name")
    }
    const filePath = join(__dirname_, "agent-dashboard/assets/images", fileName)
    if (!existsSync(filePath)) {
      res.writeHead(404)
      return res.end("Not found")
    }
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=3600" })
    return res.end(readFileSync(filePath))
  }

  res.writeHead(404)
  res.end("Not found")
})

// DEV_SERVER_NO_AUTO_OPEN is for restarting this server to pick up a code
// change while a browser tab is already open on it — without this, every
// restart during active development popped a brand new tab (confirmed
// live: closing the old one didn't stop the next restart from opening yet
// another), piling up tabs instead of just letting the existing one
// reload. A genuine first-ever `npm run dev` still opens one normally,
// whether setup is already done (straight to the dashboard) or not
// (confirmed live: landing on an already-complete setup at startup used to
// open nothing at all, in either case — the wizard-still-in-progress
// branch was the only one that ever called this).
function openBrowserTab(url) {
  if (process.env.DEV_SERVER_NO_AUTO_OPEN) return
  const opener = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`
  try {
    execSync(opener, { stdio: "ignore" })
  } catch {
    console.log(`Open this URL yourself: ${url}`)
  }
}

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `\n[dev-server] Port ${PORT} is already in use — likely a previous run that didn't shut down cleanly.\n` +
      `Run \`node "${join(__dirname_, "kill-ports.js")}"\` to free it, then try again.\n` +
      `Or set DEV_SERVER_PORT to a different port and rerun.\n`
    )
  } else {
    console.error(`\n[dev-server] Failed to start: ${err.message}\n`)
  }
  process.exit(1)
})

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}/`
  console.log(`\n[dev-server] Setup UI — ${url}\n`)
  openBrowserTab(url)
  if (!setupComplete) {
    if (wizardSubmitted) ensureChatStarted()
  } else {
    startDashboard()
  }
})
