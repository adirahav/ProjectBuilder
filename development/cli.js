#!/usr/bin/env node
/**
 * Entry point when this package is installed into ANOTHER project
 * (`npm install <path-to-this-repo>`) and run there via `npx agent-hub-builder`.
 *
 * The engine (dev-server.js, task-builder.js, the dashboard, the setup
 * prompt) runs straight from this package in node_modules — it is never
 * copied into the target project. Every engine script resolves its own files
 * from its own location and the project from AGENT_HUB_PROJECT_ROOT (set
 * below), with the project as cwd. An earlier version copied `development/`
 * into the project instead, which meant the project always held a second,
 * possibly stale copy of the engine — updating the package didn't update
 * what was actually running until the next resync.
 *
 * `templates/` is still RE-SYNCED (deleted and recopied) on EVERY run: the
 * setup chat reads `templates/<relpath>` from inside the project. It's pure
 * template source, never a place per-run state lives (that all lives at the
 * target project's root: .setup-config.json, .setup-progress.md,
 * orchestrator.config.json, model-config.json, ...), so there is nothing to
 * lose by overwriting it.
 *
 * This one command is also how you "run the agents again" after closing the
 * browser tab or restarting your machine — dev-server.js itself already
 * resumes from whatever phase (wizard/models/chat/dashboard) the target
 * project's own root-level files say it's at.
 */
import { cpSync, existsSync, rmSync } from "fs"
import { execFileSync, spawn } from "child_process"
import { dirname, join } from "path"
import { fileURLToPath } from "url"

const engineDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(engineDir, "..")
const targetRoot = process.cwd()

if (packageRoot === targetRoot) {
  console.error("Run this from a DIFFERENT project directory than this package's own — inside this repo, use `npm run dev` instead.")
  process.exit(1)
}

console.log(`[agent-hub-builder] Syncing templates/ from ${packageRoot} into ${targetRoot}...`)
const templatesDest = join(targetRoot, "templates")
rmSync(templatesDest, { recursive: true, force: true })
cpSync(join(packageRoot, "templates"), templatesDest, { recursive: true })

// One-time migration from the old copy-the-engine layout: keep the user's
// own model choices (now a project-root file), then drop the stale engine
// copy. Only removed when it's recognizably ours — a project's own,
// unrelated development/ folder is left alone.
const legacyEngineDir = join(targetRoot, "development")
if (existsSync(join(legacyEngineDir, "dev-server.js")) && existsSync(join(legacyEngineDir, "task-builder.js"))) {
  const legacyModelConfig = join(legacyEngineDir, "model-config.json")
  const projectModelConfig = join(targetRoot, "model-config.json")
  if (existsSync(legacyModelConfig) && !existsSync(projectModelConfig)) {
    cpSync(legacyModelConfig, projectModelConfig)
    console.log("[agent-hub-builder] Moved your development/model-config.json to the project root.")
  }
  rmSync(legacyEngineDir, { recursive: true, force: true })
  console.log("[agent-hub-builder] Removed the old development/ engine copy — the engine now runs from node_modules.")
}

const devServerPath = join(engineDir, "dev-server.js")
if (!existsSync(devServerPath)) {
  console.error(
    `[agent-hub-builder] ${devServerPath} doesn't exist — this package's own development/ folder ` +
    `looks incomplete (missing dev-server.js). This is a bug in the package itself, not something to fix in the target project.`
  )
  process.exit(1)
}

const engineEnv = { ...process.env, AGENT_HUB_PROJECT_ROOT: targetRoot }

// Frees the setup/dashboard ports before launching — a leftover process
// from a previous run holding one of them used to make dev-server.js crash
// on EADDRINUSE right at startup, which from the outside looked exactly
// like "it only copied files and stopped."
const killPortsPath = join(engineDir, "kill-ports.js")
if (existsSync(killPortsPath)) {
  try {
    execFileSync(process.execPath, [killPortsPath], { cwd: targetRoot, env: engineEnv, stdio: "inherit" })
  } catch {
    // Best-effort — if this fails for some reason, dev-server.js's own
    // EADDRINUSE message still explains what to do manually.
  }
}

console.log(`\n[agent-hub-builder] Starting in ${targetRoot}...\n`)
const child = spawn(process.execPath, [devServerPath], {
  cwd: targetRoot,
  env: engineEnv,
  stdio: "inherit",
})
child.on("error", (err) => {
  console.error(`[agent-hub-builder] Failed to launch dev-server.js: ${err.message}`)
  process.exit(1)
})
child.on("exit", (code) => process.exit(code ?? 0))
