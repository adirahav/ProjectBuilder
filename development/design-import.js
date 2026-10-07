// Imports the "Design files" design source — an export from any tool (AI
// Studio, v0, Lovable, Bolt, a Figma export, a designer's HTML/images) — into
// one fixed folder the agents read. Fixed, not configurable: every place that
// names it (task-builder.js's designSourceGuidance(), the filled-in agent
// templates) then agrees by construction.
//
// Shared by setup-wizard.js (CLI: a path to a .zip or a folder) and
// dev-server.js (browser: an uploaded .zip).

import { execFileSync } from "child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "fs"
import { join } from "path"

export const DESIGN_SOURCE_DIR = "design-source"

// Node has no built-in unzip. bsdtar reads zip: it ships with Windows 10+
// (System32 — named explicitly, since Git for Windows puts a GNU tar earlier
// on PATH that can't) and is macOS's own tar. Linux's GNU tar can't, so
// `unzip` there. bsdtar refuses absolute and ".." entry paths by default.
function extractZip(zipPath, destDir) {
  if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    execFileSync(tar, ["-xf", zipPath, "-C", destDir], { stdio: "pipe", windowsHide: true })
  } else if (process.platform === "darwin") {
    execFileSync("tar", ["-xf", zipPath, "-C", destDir], { stdio: "pipe" })
  } else {
    execFileSync("unzip", ["-q", "-o", zipPath, "-d", destDir], { stdio: "pipe" })
  }
}

// Most tools zip one top-level folder ("my-app/..."); lift its contents so
// design-source/ holds the files directly. Also drops macOS zip metadata.
function tidyExtracted(dir) {
  rmSync(join(dir, "__MACOSX"), { recursive: true, force: true })
  const entries = readdirSync(dir)
  if (entries.length !== 1) return
  const only = join(dir, entries[0])
  if (!statSync(only).isDirectory()) return
  const tmp = `${dir}.__lift`
  renameSync(only, tmp)
  rmSync(dir, { recursive: true, force: true })
  renameSync(tmp, dir)
}

function countFiles(dir) {
  let n = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1
  }
  return n
}

// Replaces design-source/ with the given .zip or folder. Returns the number
// of files imported; throws with a readable message on failure. Imports into
// a staging folder first, so a failed re-upload keeps the previous files.
export function importDesignSource(sourcePath) {
  if (!existsSync(sourcePath)) throw new Error(`not found: ${sourcePath}`)
  const staging = `${DESIGN_SOURCE_DIR}.__import`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  let files
  try {
    if (statSync(sourcePath).isDirectory()) {
      cpSync(sourcePath, staging, {
        recursive: true,
        filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src),
      })
    } else if (/\.zip$/i.test(sourcePath)) {
      extractZip(sourcePath, staging)
      tidyExtracted(staging)
    } else {
      throw new Error("expected a .zip file or a folder")
    }
    files = countFiles(staging)
    if (!files) throw new Error("it contains no files")
  } catch (e) {
    rmSync(staging, { recursive: true, force: true })
    const detail = e.stderr?.toString().trim() || e.message
    throw new Error(`could not import the design files (${detail})`)
  }
  rmSync(DESIGN_SOURCE_DIR, { recursive: true, force: true })
  renameSync(staging, DESIGN_SOURCE_DIR)
  return files
}

// Files currently in design-source/ (0 if it doesn't exist) — lets the
// browser wizard show an upload that already happened after a page reload.
export function designSourceFileCount() {
  return existsSync(DESIGN_SOURCE_DIR) ? countFiles(DESIGN_SOURCE_DIR) : 0
}
