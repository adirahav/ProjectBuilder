#!/usr/bin/env node
/**
 * Setup Wizard — collects every closed-form/technical answer
 * NEW-PROJECT-SETUP-PROMPT.md needs (approval mode, design source, issue
 * tracker, DB connection string, ...) via plain deterministic prompts,
 * before any LLM agent is involved.
 *
 * Why this exists: none of these questions need judgment or interpretation
 * — each has a small fixed set of valid answers (or a short literal string
 * like a connection string). Asking them through an LLM conversation burns
 * tokens and risks misreading a typed answer ("s" vs "switch", "y" vs
 * "yes") for zero benefit over a numbered menu.
 *
 * What's deliberately NOT here, even though it might look closed-form on
 * the surface: anything that requires understanding the product's own
 * domain to answer correctly — the actual product description (what the
 * app is, its users, its entities), whether a contested/limited resource
 * exists, and how the backend decomposes into services. A blind y/n from
 * someone who hasn't described the product yet is worse than not asking at
 * all — those stay in NEW-PROJECT-SETUP-PROMPT.md's Part 1 Q1-3+, asked by
 * the LLM once it has that context to reason with.
 *
 * Run this FIRST, before opening NEW-PROJECT-SETUP-PROMPT.md with a coding
 * agent. It writes .setup-config.json (read by the prompt in place of
 * re-asking the questions below) and, where a concrete decision already
 * fully determines a file's fate (e.g. web-only -> no native-navigation-layer),
 * makes that filesystem change itself instead of leaving it for the agent
 * to redo.
 */

import { execSync } from "child_process"
import { createInterface } from "readline"
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs"
import { dirname, join } from "path"
import { fileURLToPath } from "url"
import { DESIGN_SOURCE_DIR, importDesignSource } from "./design-import.js"
import { FIGMA_TOKEN_STEPS, checkFigmaToken } from "./figma-cache.js"
import { runLinearSetupInTerminal } from "./linear-setup.js"

// Same project-root resolution as dev-server.js: AGENT_HUB_PROJECT_ROOT when
// run from the installed package, otherwise this repo's own root.
const __projectRoot = process.env.AGENT_HUB_PROJECT_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(__projectRoot)

const rl = createInterface({ input: process.stdin, output: process.stdout })
function ask(prompt) {
  return new Promise((resolve) => rl.question(prompt, resolve))
}

async function askChoice(prompt, options) {
  const list = options.map((o, i) => `  ${i + 1}) ${o}`).join("\n")
  for (;;) {
    const answer = (await ask(`${prompt}\n${list}\n> `)).trim()
    const idx = Number(answer) - 1
    if (Number.isInteger(idx) && idx >= 0 && idx < options.length) return options[idx]
    console.log(`Please enter a number from 1 to ${options.length}.`)
  }
}

async function askYesNo(prompt, defaultYes = false) {
  const answer = (await ask(`${prompt} (y/n) [${defaultYes ? "y" : "n"}]: `)).trim().toLowerCase()
  if (!answer) return defaultYes
  return answer.startsWith("y")
}

// A blank answer just re-asks instead of silently accepting an empty
// value — used for fields that don't have a sensible default (a Figma
// URL, a real connection string, ...) and would otherwise let someone
// blow past a required parameter with a bare Enter.
async function askRequired(prompt) {
  for (;;) {
    const answer = (await ask(prompt)).trim()
    if (answer) return answer
    console.log("  This can't be blank.")
  }
}

// Same detection task-builder.js's own checkLlmAccount()/probeLoggedInProviders()
// use at runtime (getLoggedInClaudeAccountEmail/getLoggedInCursorAccountEmail)
// — duplicated here rather than imported since this script has to run
// standalone, before the rest of the engine is necessarily even in
// place. Kept in sync intentionally: same commands, same parsing.
function cliOnPath(bin) {
  try {
    execSync(`${bin} --version`, { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function getLoggedInClaudeAccountEmail() {
  try {
    const out = execSync("claude auth status --json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    const parsed = JSON.parse(out)
    return parsed?.loggedIn ? (parsed.email || null) : null
  } catch {
    return null
  }
}

function getLoggedInCursorAccountEmail() {
  try {
    const out = execSync("agent status --format json", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    const parsed = JSON.parse(out)
    return parsed?.isAuthenticated ? (parsed.userInfo?.email || null) : null
  } catch {
    return null
  }
}

// Returns a GitHub *username*, not an email — Copilot CLI itself
// (`copilot`) has no `auth status`/JSON output at all (its only documented
// login is an interactive `/login` typed inside its own REPL); `gh auth
// status --json hosts` is the only scriptable identity signal available,
// and Copilot CLI does honor gh's stored credentials (GH_TOKEN/GITHUB_TOKEN
// precedence, documented). Confirmed shape: {"hosts":{"github.com":[{
// "active":true,"login":"...","state":"error"|absent-when-healthy,...}]}}.
// Detection only — task-builder.js does NOT run agents through Copilot CLI
// (no documented headless/print mode to invoke it non-interactively, unlike
// Claude's `-p` or Cursor's `agent -p`), so this is never offered as
// something to pin as expectedLlmProvider, only shown for reference.
function getLoggedInGithubCopilotAccount() {
  try {
    const out = execSync("gh auth status --json hosts", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
    const entries = JSON.parse(out)?.hosts?.["github.com"] || []
    const active = entries.find((e) => e.active)
    return active && !active.error && active.state !== "error" ? (active.login || null) : null
  } catch {
    return null
  }
}

// The file key is the path segment after /design/, /file/ or /proto/ in a
// Figma share link — same parsing as dev-server-ui.html's figmaFileKeyFromUrl.
function figmaFileKeyFromUrl(url) {
  const m = /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)/.exec(url)
  return m ? m[1] : null
}

// Total count of main (top-level) questions below — every call to next()
// advances one step of this total. Conditional follow-ups (the design-source
// sub-questions, MongoDB's own value prompt, ...) stay unnumbered/indented
// under their parent question instead of consuming their own slot, since
// whether they're asked at all depends on the parent's answer.
const TOTAL_QUESTIONS = 11
let questionIndex = 0
function next(prompt) {
  questionIndex += 1
  return `\n[${questionIndex}/${TOTAL_QUESTIONS}] ${prompt}`
}

async function main() {
  console.log("=== Setup Wizard — configuration questions (no LLM needed for these) ===")

  const config = {}

  // Two DIFFERENT gates, deliberately not derived from one another — one
  // for standing up the infrastructure (PRD, .rule/*.md, skills, agents/*.md
  // — NEW-PROJECT-SETUP-PROMPT.md's own file-by-file drafting), one for
  // building the actual product afterward (development/task-builder.js's
  // per-task plan approval, once real features start getting built). A
  // project can reasonably want a human reviewing every scaffolding file
  // yet let routine feature tasks fly through unattended, or the reverse —
  // conflating them into a single answer was the earlier version's mistake.
  const infraChoice = await askChoice(
    next("SETUP PHASE — before any code is written, this process drafts 4 core product documents one at a time (what the product is, its entities, its architecture, its screens). After each one is drafted, do you want to…"),
    ["Stop and let me approve it before moving to the next one (gated)", "Keep going and let me review everything together at the end (ungated)"]
  )
  config.approvalMode = infraChoice.startsWith("Stop") ? "gated" : "ungated"

  const buildChoice = await askChoice(
    next("BUILD PHASE — once setup is done, the AI agents start actually building your product, one feature/task at a time. Before each task's work begins, do you want to…"),
    ["Stop and let me approve the plan first (gated)", "Let it proceed automatically without waiting for me (ungated)"]
  )
  config.buildApprovalMode = buildChoice.startsWith("Stop") ? "gated" : "ungated"

  // Its own question, not implied by the one above: skipping plan reviews
  // doesn't mean skipping the final sign-off on finished work.
  const doneChoice = await askChoice(
    "  And when a task's agents finish and it passes QA and Security, do you want to…",
    ["Stop and let me approve it before it's marked done (gated)", "Don't wait for me — go on to the next task (ungated; with Linear it still waits in In Review for my check)"]
  )
  config.doneApprovalMode = doneChoice.startsWith("Stop") ? "gated" : "ungated"

  config.projectName = await askRequired(next("Project name (used for the default database name): "))

  config.direction = await askChoice(next("Primary direction for the product's own UI:"), ["LTR", "RTL"])

  config.platforms = await askChoice(
    next("Platform targets:"),
    ["Web only", "Web + Android", "Web + iOS", "Web + Android + iOS", "Android + iOS (no web)"]
  )
  config.targetsNative = config.platforms !== "Web only"
  config.targetsWeb = config.platforms !== "Android + iOS (no web)"
  if (!config.targetsWeb) {
    console.log(
      "  Note: this template's native support is Capacitor, which wraps an existing React web app — " +
      "there's no separate native-only build path. \"Android + iOS (no web)\" still means a full React " +
      "web app gets built, just with no route to visit it directly outside the wrapped app. Flag this " +
      "to whoever runs NEW-PROJECT-SETUP-PROMPT.md next in case that's not actually what's wanted."
    )
  }

  // Deliberately NOT asked here, even though it's a y/n on the surface:
  // whether a contested resource exists, and how the backend actually
  // decomposes into services, both require understanding the product's own
  // domain (what entities exist, what they mean) — that's exactly what
  // Part 1 Q1-3's conversational interview is for. A blind y/n from someone
  // who hasn't described the product yet is worse than not asking at all.
  // NEW-PROJECT-SETUP-PROMPT.md asks both once it has that context.

  config.designSource = await askChoice(
    next("Design source of truth:"),
    ["Design files", "Figma", "Designer agent", "No design source"]
  )
  if (config.designSource === "Design files") {
    console.log(`  An export from any tool (AI Studio, v0, Lovable, a Figma export, HTML/images) — imported into ${DESIGN_SOURCE_DIR}/.`)
    for (;;) {
      const sourcePath = (await ask("  Path to the .zip file or folder: ")).trim().replace(/^["']|["']$/g, "")
      if (!sourcePath) continue
      try {
        const files = importDesignSource(sourcePath)
        console.log(`  Imported ${files} file(s) into ${DESIGN_SOURCE_DIR}/.`)
        break
      } catch (e) {
        console.log(`  ${e.message} — try again.`)
      }
    }
  } else if (config.designSource === "Figma") {
    const askFigmaUrl = async () => {
      for (;;) {
        const url = await askRequired("  Figma URL (Share → Copy link): ")
        const key = figmaFileKeyFromUrl(url)
        if (key) {
          config.figmaUrl = url
          config.figmaFileKey = key
          return
        }
        console.log("  That doesn't look like a Figma file URL (https://www.figma.com/design/...) — try again.")
      }
    }
    await askFigmaUrl()
    console.log("  The design is read through Figma's API and kept as a local copy the agents build from.")
    for (const line of FIGMA_TOKEN_STEPS) console.log(`  ${line}`)
    let token
    // Checked right here, not on the first run hours later.
    for (;;) {
      token = await askRequired("  Figma access token (figd_...): ")
      const problem = await checkFigmaToken(token, config.figmaFileKey)
      if (!problem) {
        console.log("  Token works — it can open the file.")
        break
      }
      if (problem === "bad-token") {
        console.log("  Figma rejected that token (invalid or expired) — check you copied all of it, or generate a new one.")
        continue
      }
      if (problem === "no-file") {
        console.log("  The token works, but it can't open that file — the link may be wrong, or the token belongs to an account without access to it.")
        if (await askYesNo("  Enter the Figma URL again?", true)) await askFigmaUrl()
        continue
      }
      if (problem === "no-metadata-scope") {
        console.log("  The token works, but it doesn't have read access to \"File metadata\" — without it, design changes aren't picked up automatically (you'd press 🎨 Refresh Design on the dashboard after each change).")
        if (await askYesNo("  Use this token anyway?", false)) break
        continue
      }
      console.log(problem === "rate-limited"
        ? "  Couldn't check the token right now (Figma's rate limit) — saving it; the first run checks it again."
        : "  Couldn't reach Figma to check the token — saving it; the first run checks it again.")
      break
    }
    // Its own gitignored env file (".env.*"), never .setup-config.json —
    // task-builder.js uses it to keep the local design cache. Same path as its FIGMA_ENV_PATH.
    writeFileSync(["", "env", "figma"].join("."), `FIGMA_API_KEY=${token}\n`, "utf-8")
  } else if (config.designSource === "Designer agent") {
    config.autoApproveDesign = !(await askYesNo(
      "  Stop and wait for your approval (or feedback for a revision) after the Designer agent produces mockups, before the build continues?",
      true
    ))
  }

  config.issueTracker = await askChoice(next("Issue tracker:"), ["Linear", "Jira", "GitHub Issues", "None"])
  // Linear is the only tracker task-builder.js actually works with: tasks
  // live on the board, agents take them only from the "Ready for agents"
  // status, and move/assign them as they go. The key is never typed here —
  // the human saves it in .env.linear and this reads it from there
  // (linear-setup.js). Jira and GitHub Issues are still only recorded;
  // picking them wires up nothing, and the build runs from the backlog file.
  if (config.issueTracker === "Linear") {
    config.linear = await runLinearSetupInTerminal(
      { ask, choose: async (prompt, labels) => labels.indexOf(await askChoice(`  ${prompt}`, labels)) },
      { projectName: config.projectName, designerAgent: config.designSource === "Designer agent" },
    )
  } else if (config.issueTracker === "Jira") {
    config.jiraProjectKey = await askRequired("  Jira project key: ")
  } else if (config.issueTracker === "GitHub Issues") {
    config.githubRepo = await askRequired("  GitHub repo (owner/repo): ")
  }

  const dbChoice = await askChoice(
    next("Database:"),
    ["I have a MongoDB connection string", "Save everything locally on this computer"]
  )
  // "local": no connection string — the orchestrator runs the project's own
  // MongoDB from .local-db/ (development/local-db.js).
  config.database = dbChoice === "I have a MongoDB connection string" ? "external" : "local"
  if (config.database === "external") config.mongoUri = await askRequired("  MongoDB connection string: ")
  // A follow-up of the database question, not its own numbered one. The
  // cache code is written either way (cache-layer skill); this only sets
  // CACHE_ENABLED in backend/.env.shared — changeable there later, with a
  // restart of the services.
  config.cacheEnabled = await askYesNo(
    "  Cache lists on the server (unchanged lists are served without a database query; dropped on every change)?",
    false
  )

  // `.git` is a filesystem fact, not a preference — checked the same way
  // task-builder.js's own GIT_ENABLED does (existsSync(".git")), not asked as a
  // question the user could get wrong or that could go stale the moment
  // they run `git init` a minute later. When it's missing, the two
  // branching questions below are skipped entirely rather than asked about
  // a git workflow that doesn't exist yet — createBranchPerTask/
  // autoMergeTasks are simply never consulted by task-builder.js without a repo
  // (see "Version control is optional" in NEW-PROJECT-SETUP-PROMPT.md), so
  // asking them here would be asking about nothing.
  const gitEnabled = existsSync(".git")
  if (!gitEnabled) {
    console.log(
      next("No .git found here — every git-specific setting below is skipped; run 'git init' before or after this setup if you want version control (local only — no GitHub/GitLab account or remote needed; see NEW-PROJECT-SETUP-PROMPT.md's \"Version control is optional\").")
    )
    config.createBranchPerTask = false
    config.autoMergeTasks = false
  } else {
    const branchStrategy = await askChoice(
      next("Git branching for this project:"),
      ["Everything on one branch (no per-task branches)", "Each task gets its own branch"]
    )
    config.createBranchPerTask = branchStrategy === "Each task gets its own branch"
    config.autoMergeTasks = config.createBranchPerTask
      ? await askYesNo("  Automatically merge each finished task branch into the base branch, with no approval stop?", false)
      : false
  }

  // Independent of whether this project HAS its own backend (that question
  // stays conversational — see Q7 in NEW-PROJECT-SETUP-PROMPT.md, since
  // deciding it needs product context) — a project can call external APIs
  // either way (Stripe from a self-built backend, or straight from the
  // frontend if there's no owned backend at all). One YAML file per API
  // under docs/api-contract/external/, same convention as the per-service
  // contract files the Frontend Agent already writes for owned services —
  // so agents read a real file, not a link they'd have to go fetch (and
  // that could change/go stale) each time.
  const wantsExternalApis = await askYesNo(
    next("Does this project call any external/third-party APIs (payment, SMS, maps, ...) the agents should know about?"),
    false
  )
  const externalApis = []
  if (wantsExternalApis) {
    console.log("  Enter each one (blank name to finish):")
    for (;;) {
      const name = (await ask(`  API name (e.g. "Stripe", "Twilio") — blank to finish: `)).trim()
      if (!name) break
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `api-${externalApis.length + 1}`
      const specPath = (await ask(`    Path to its OpenAPI/YAML spec file (blank to add docs/api-contract/external/${slug}.yaml yourself later): `)).trim()
      if (specPath) {
        try {
          mkdirSync("docs/api-contract/external", { recursive: true })
          writeFileSync(`docs/api-contract/external/${slug}.yaml`, readFileSync(specPath, "utf-8"), "utf-8")
          console.log(`    Copied to docs/api-contract/external/${slug}.yaml`)
        } catch (e) {
          console.log(`    Could not read that file (${e.message}) — add docs/api-contract/external/${slug}.yaml yourself later.`)
        }
      }
      externalApis.push({ name, slug })
    }
  }
  config.externalApis = externalApis

  // Detects whoever's ALREADY logged in (claude auth status / agent status)
  // — this never launches a login flow itself (that's real interactive
  // OAuth, which belongs to task-builder.js's checkLlmAccount()/attemptLogin()
  // at build time, with dashboard support under Electron; a plain wizard
  // question isn't the place for a browser popup). If nothing's detected,
  // or the human doesn't want to pin one yet, this is simply left unset —
  // task-builder.js's own first run asks then, exactly as it already does for
  // a project with no wizard-set value at all.
  const claudeEmail = cliOnPath("claude") ? getLoggedInClaudeAccountEmail() : null
  const cursorEmail = cliOnPath("agent") ? getLoggedInCursorAccountEmail() : null
  if (claudeEmail || cursorEmail) {
    const options = []
    if (claudeEmail) options.push(`Claude (${claudeEmail})`)
    if (cursorEmail) options.push(`Cursor (${cursorEmail})`)
    options.push("Don't pin one now — ask at build time")
    const choice = await askChoice(next("Pin which LLM account this project's agents run through?"), options)
    if (choice.startsWith("Claude")) {
      config.expectedLlmProvider = "claude"
      config.expectedLlmAccount = claudeEmail
    } else if (choice.startsWith("Cursor")) {
      config.expectedLlmProvider = "cursor"
      config.expectedLlmAccount = cursorEmail
    }
  } else {
    console.log(next("No LLM account (Claude or Cursor) detected as logged in — skipped; you'll be asked the first time a build starts."))
  }

  // GitHub Copilot is detected but never offered as a pin above — unlike
  // Claude/Cursor, task-builder.js has no way to actually RUN agents through it
  // (see getLoggedInGithubCopilotAccount()'s comment), so pinning it as
  // expectedLlmProvider would silently mean something different from what
  // it says. Stored separately, reference-only.
  const githubCopilotAccount = cliOnPath("gh") ? getLoggedInGithubCopilotAccount() : null
  if (githubCopilotAccount) {
    config.githubCopilotAccount = githubCopilotAccount
    console.log(`  (Also detected: GitHub Copilot as ${githubCopilotAccount} — reference only, agents can't run through it.)`)
  }

  rl.close()

  // .setup-secrets.json is the only place a real secret value is allowed to
  // land during setup (gitignored) — same rule NEW-PROJECT-SETUP-PROMPT.md's
  // Part 1 Q11 already documented; this script just performs it directly
  // instead of leaving it for the agent to redo from the same answer.
  if (config.mongoUri) {
    const secretsPath = ".setup-secrets.json"
    const existing = existsSync(secretsPath) ? JSON.parse(readFileSync(secretsPath, "utf-8")) : {}
    existing.MONGODB_URI = config.mongoUri
    writeFileSync(secretsPath, JSON.stringify(existing, null, 2) + "\n", "utf-8")
    console.log(`\nWrote MONGODB_URI to ${secretsPath}.`)
  }

  // Deterministic file deletions — these follow mechanically from a single
  // closed-form answer above, with no product judgment involved, so there's
  // no reason to make the LLM agent re-derive and re-confirm them.
  // resource-concurrency-layer is NOT deleted here — whether a contested
  // resource exists needs the product interview (Part 1 Q1-3), which this
  // wizard deliberately doesn't do; NEW-PROJECT-SETUP-PROMPT.md's Phase B
  // item 13 still owns that deletion once it actually knows the answer.
  if (!config.targetsNative && existsSync(".claude/skills/native-navigation-layer")) {
    rmSync(".claude/skills/native-navigation-layer", { recursive: true, force: true })
    console.log("Deleted .claude/skills/native-navigation-layer/ (web-only).")
  }
  if (config.designSource !== "Designer agent" && existsSync("agents/designer/CLAUDE.md")) {
    rmSync("agents/designer/CLAUDE.md", { force: true })
    console.log("Deleted agents/designer/CLAUDE.md (design source isn't the Designer agent).")
  }
  // Which Linear user each agent works as now lives in config.linear.members.
  if (existsSync("team-members.json")) {
    rmSync("team-members.json", { force: true })
    console.log("Deleted team-members.json (Linear users are kept in the config's linear.members).")
  }

  // The connection string (password included) lives ONLY in .setup-secrets.json.
  config.databaseConfigured = Boolean(config.mongoUri) || config.database === "local"
  delete config.mongoUri
  writeFileSync(".setup-config.json", JSON.stringify(config, null, 2) + "\n", "utf-8")
  console.log(
    "\nWrote .setup-config.json.\n" +
    `Now open ${join(dirname(fileURLToPath(import.meta.url)), "NEW-PROJECT-SETUP-PROMPT.md")} with your coding agent — it reads this file ` +
    "instead of re-asking these questions, and only interviews you on the actual product " +
    "(what the app is, its users, its domain entities)."
  )
}

main()
