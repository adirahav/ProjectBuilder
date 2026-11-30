#!/usr/bin/env node
/**
 * The project's local MongoDB — the "save everything locally" database
 * choice in setup. A real mongod (downloaded once into the machine-wide
 * mongodb-memory-server cache), with its data on disk in the project's
 * `.local-db/` folder, so the backend runs exactly the code it would run
 * against a real cluster: same Mongoose models, same MONGODB_URI. Moving to
 * a real database later is a connection-string change (plus a
 * mongodump/mongorestore if the local data is worth keeping).
 *
 * Started detached by task-builder.js's ensureLocalDatabase(), like the
 * backend services, so it outlives an orchestrator restart instead of being
 * hard-killed with it (on Windows a kill skips mongod's clean shutdown).
 *
 * Usage: node local-db.js <dbPath> <port>
 */
import { mkdirSync } from "fs"
import { resolve } from "path"
import { MongoMemoryServer } from "mongodb-memory-server-core"

const dbPath = resolve(process.argv[2] || ".local-db")
const port = Number(process.argv[3])
if (!port) {
  console.error("usage: node local-db.js <dbPath> <port>")
  process.exit(2)
}
mkdirSync(dbPath, { recursive: true })

const server = await MongoMemoryServer.create({
  instance: { dbPath, port, ip: "127.0.0.1", storageEngine: "wiredTiger" },
})
console.log(`ready ${server.getUri()} (data in ${dbPath})`)

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  try { await server.stop({ doCleanup: false }) } catch {} // never delete the data folder
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
setInterval(() => {}, 1 << 30) // stay up until stopped
