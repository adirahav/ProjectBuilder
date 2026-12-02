// A local fake Linear over HTTP, for running task-builder.js end-to-end
// without a real workspace:
//   node development/tests/fake-linear-server.js 4990
//   AGENT_HUB_LINEAR_API_URL=http://localhost:4990/graphql node development/task-builder.js
// Besides /graphql it has two endpoints for playing the human:
//   GET  /db                         → the whole fake workspace (issues, comments, ...)
//   POST /move {"number":1,"stateId":"s-backlog"}  → drag an issue to another status
//   POST /comment {"number":1,"body":"...","author":"Dana"} → a person comments in Linear
import http from "http"
import { createFakeLinear } from "./fake-linear.js"

const port = Number(process.argv[2]) || 4990
const { db, fetchImpl } = createFakeLinear()

function body(req) {
  return new Promise((resolve) => {
    let data = ""
    req.on("data", (c) => (data += c))
    req.on("end", () => resolve(data))
  })
}

http.createServer(async (req, res) => {
  const send = (obj) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(obj))
  }
  if (req.method === "POST" && req.url === "/graphql") {
    const raw = await body(req)
    try {
      const reply = await fetchImpl(req.url, { body: raw, headers: { Authorization: req.headers.authorization } })
      return send(await reply.json())
    } catch (e) {
      return send({ errors: [{ message: e.message }] })
    }
  }
  if (req.method === "GET" && req.url === "/db") return send(db)
  if (req.method === "POST" && req.url === "/comment") {
    const { number, body: text, author } = JSON.parse(await body(req))
    return send(db.addHumanComment(`i${number}`, text, author))
  }
  if (req.method === "POST" && req.url === "/move") {
    const { number, stateId } = JSON.parse(await body(req))
    const issue = db.issues.find((i) => i.number === number)
    if (issue) issue.stateId = stateId
    return send({ ok: Boolean(issue) })
  }
  res.writeHead(404)
  res.end()
}).listen(port, () => console.log(`fake Linear on http://localhost:${port}/graphql`))
