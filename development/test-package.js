#!/usr/bin/env node
/**
 * Packages this tool exactly the way a real consumer would install it
 * (`npm pack` -> tarball -> `npm install <tarball>`, never a raw local
 * path, which copies the whole working directory including whatever
 * project you're currently building with it — see cli.js's own comment)
 * and runs it inside sandbox/, a throwaway directory at the repo root,
 * gitignored, never mixed with this repo's own files.
 *
 * Use this instead of `npm run dev` whenever you want to test the
 * PACKAGED experience — sandbox/ is where test/example projects belong,
 * not this repo's own root.
 */
import { execSync } from "child_process"
import { existsSync, mkdirSync, readdirSync, unlinkSync } from "fs"
import { join } from "path"

const __projectRoot = process.cwd()
const SANDBOX_DIR = join(__projectRoot, "sandbox")

console.log("=== Packing ===")
execSync("npm pack", { stdio: "inherit" })
const tarball = readdirSync(__projectRoot).find((f) => f.endsWith(".tgz"))
if (!tarball) {
  console.error("npm pack didn't produce a .tgz — aborting.")
  process.exit(1)
}
const tarballPath = join(__projectRoot, tarball)

console.log(`\n=== Setting up sandbox/ ===`)
mkdirSync(SANDBOX_DIR, { recursive: true })
if (!existsSync(join(SANDBOX_DIR, "package.json"))) {
  execSync("npm init -y", { cwd: SANDBOX_DIR, stdio: "ignore" })
}

console.log("\n=== Installing the packaged tarball into sandbox/ ===")
execSync(`npm install "${tarballPath}"`, { cwd: SANDBOX_DIR, stdio: "inherit" })
unlinkSync(tarballPath) // was only needed for the install above — sandbox/ has its own copy in node_modules now

console.log("\n=== Running npx agent-hub-builder in sandbox/ ===\n")
execSync("npx agent-hub-builder", { cwd: SANDBOX_DIR, stdio: "inherit" })
