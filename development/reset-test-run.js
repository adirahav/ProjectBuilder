#!/usr/bin/env node
/**
 * Deletes every file/folder a test run of `npm run dev` generates at the
 * project root — the finished files NEW-PROJECT-SETUP-PROMPT.md's Part 2
 * wrote there one at a time (.claude/, .doc/, .rule/, agents/, AGENTS.md,
 * docs/PRD.md, .plan/, team-members.json, backend/.env.shared.example)
 * plus everything the wizard/chat/orchestrator write on top of it.
 * templates/ (the real, tracked source Part 2 reads from) is never
 * touched or written to. The "AI models" step's choices live in the
 * project's own root model-config.json, so they're deleted along with the
 * rest; development/model-config.json is the untouched package default.
 *
 * Run this any time you want the next `npm run dev` to start completely
 * fresh, as if the repo were just cloned.
 */
import { execSync } from "child_process"
import { existsSync, readdirSync, rmSync } from "fs"
import { dirname, join, resolve } from "path"
import { fileURLToPath } from "url"

// Same project-root resolution as dev-server.js: AGENT_HUB_PROJECT_ROOT when
// run from the installed package, otherwise this repo's own root.
const __projectRoot = process.env.AGENT_HUB_PROJECT_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(__projectRoot)

// The files NEW-PROJECT-SETUP-PROMPT.md's Part 2 writes to root, one at a time, as it processes each template under templates/.
const GENERATED_PATHS = [
  ".claude",
  ".doc",
  ".rule",
  "agents",
  "AGENTS.md",
  "docs", // whole dir — PRD.md is bootstrap-copied template content, everything else under docs/ (agent-reports/, cost/, design/, task-state/, LAST_PLAN.md, api-contract/, ...) is pure build output, never template content
  ".plan",
  "team-members.json",
  "backend/.env.shared.example",
  "frontend/.env.example",
  // Everything setup/build writes on top of the bootstrapped template.
  "orchestrator.config.json",
  "model-config.json",
  ".setup-config.json",
  ".setup-config.draft.json",
  ".models-submitted",
  ".setup-secrets.json",
  ".setup-progress.md",
  ".setup-chat-session-id",
  "dev-server.log",
  "docs/agent-status.json",
  "docs/frontend-dev-server.port",
  ".task-builder.lock",
  ".local-db", // the "save everything locally" database (development/local-db.js)
  // Build/install artifacts left behind in the generated app folders.
  "frontend/dist",
  "frontend/node_modules",
  // Local env files a test run writes/collects — all gitignored (see
  // .gitignore), never the tracked frontend/.env.example.
  ".env",
  "frontend/.env.development",
  "frontend/.env.production",
  "backend/.env.development",
  "backend/.env.production",
  "backend/.env.shared",
]

// The local database's mongod holds its files open (Windows won't delete
// them) — stop it, and its local-db.js launcher, first.
function stopLocalDb() {
  const dbPath = resolve(".local-db")
  if (!existsSync(dbPath)) return
  try {
    if (process.platform === "win32") {
      const needle = dbPath.replace(/\\/g, "/").toLowerCase().replace(/'/g, "''")
      const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\','/').ToLower().Contains('${needle}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
      execSync(`powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`, { stdio: "ignore" })
    } else {
      execSync(`pkill -f ${JSON.stringify(dbPath)}`, { stdio: "ignore" })
    }
  } catch {}
}
stopLocalDb()

for (const relPath of GENERATED_PATHS) {
  if (existsSync(relPath)) {
    // Retries: a just-stopped mongod's files stay locked for a moment (EBUSY).
    rmSync(relPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    console.log(`Deleted ${relPath}`)
  }
}

// Per-service backend env files, e.g. backend/<service>/.env.development.
if (existsSync("backend")) {
  for (const entry of readdirSync("backend", { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    for (const name of [".env.development", ".env.production"]) {
      const relPath = `backend/${entry.name}/${name}`
      if (existsSync(relPath)) {
        rmSync(relPath, { force: true })
        console.log(`Deleted ${relPath}`)
      }
    }
  }
}

console.log("\nDone — next `npm run dev` starts fresh from templates/.")
