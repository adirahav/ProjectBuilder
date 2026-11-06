#!/usr/bin/env node
/**
 * Kills whatever is listening on the setup server's port (7070, or
 * DEV_SERVER_PORT if set) and the orchestrator dashboard's port (4949, or
 * DASHBOARD_PORT if set) — including each process's full child tree, not
 * just the top-level listener. Run this any time a leftover `npm run dev`/
 * dashboard process from an earlier session is stuck holding a port (the
 * classic symptom: a fresh `npm run dev` immediately logs
 * "EADDRINUSE" for one of these two ports).
 */
import { execSync } from "child_process"

const PORTS = [Number(process.env.DEV_SERVER_PORT) || 7070, Number(process.env.DASHBOARD_PORT) || 4949]

function pidsOnPort(port) {
  if (process.platform !== "win32") {
    try {
      return execSync(`lsof -ti tcp:${port}`, { encoding: "utf-8" }).split("\n").filter(Boolean)
    } catch {
      return []
    }
  }
  try {
    const out = execSync(`netstat -ano`, { encoding: "utf-8" })
    const pids = new Set()
    for (const line of out.split("\n")) {
      if (!line.includes(`:${port} `) && !line.includes(`:${port}\r`)) continue
      if (!line.includes("LISTENING")) continue
      const match = line.trim().match(/(\d+)\s*$/)
      if (match) pids.add(match[1])
    }
    if (pids.size === 0) {
      // Some Windows builds leave listeners out of netstat (see
      // windowsListenerPidFallback in task-builder.js): the row with no remote end.
      const script = `Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue | Where-Object { $_.RemotePort -eq 0 -and ($_.RemoteAddress -eq '0.0.0.0' -or $_.RemoteAddress -eq '::') } | Select-Object -ExpandProperty OwningProcess`
      const ps = execSync(`powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`, { encoding: "utf-8" })
      for (const pid of ps.split(/\r?\n/).map((s) => s.trim()).filter((s) => Number(s) > 0)) pids.add(pid)
    }
    return [...pids]
  } catch {
    return []
  }
}

function killTree(pid) {
  try {
    if (process.platform === "win32") execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" })
    else execSync(`kill -9 ${pid}`, { stdio: "ignore" })
    console.log(`Killed PID ${pid} (and its child processes).`)
  } catch {
    console.log(`PID ${pid} was already gone.`)
  }
}

let killedAny = false
for (const port of PORTS) {
  const pids = pidsOnPort(port)
  if (pids.length === 0) {
    console.log(`Port ${port}: nothing listening.`)
    continue
  }
  console.log(`Port ${port}: killing ${pids.join(", ")}`)
  pids.forEach(killTree)
  killedAny = true
}

console.log(killedAny ? "\nDone." : "\nNothing to kill — both ports were already free.")
