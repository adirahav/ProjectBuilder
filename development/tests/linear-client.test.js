// Run: npm test   (node's built-in runner — no network, no real Linear key)
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import {
  LinearApiError,
  createLinearClient,
  proposeStateMapping,
  readLinearKeys,
  sortForPickup,
} from "../linear-client.js"

const FAKE_KEY = "lin_api_TESTKEY_never_real"

// A fetch that answers each call with the next queued response and records
// what was sent.
function fakeFetch(...responses) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    const next = responses.shift()
    if (next instanceof Error) throw next
    const { status = 200, json } = next
    return { ok: status >= 200 && status < 300, status, json: async () => json }
  }
  return { impl, calls }
}

const page = (nodes, hasNextPage = false, endCursor = null) => ({ nodes, pageInfo: { hasNextPage, endCursor } })

// ─── readLinearKeys ───────────────────────────────────────────────────────────

test("readLinearKeys reads the owner key and per-agent keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-keys-"))
  const path = join(dir, "keys")
  writeFileSync(path, [
    "# comment",
    "LINEAR_API_KEY=lin_api_owner",
    "LINEAR_API_KEY_FRONTEND = \"lin_api_fe\"",
    "LINEAR_API_KEY_ORDERS_SERVICE=lin_api_orders",
    "LINEAR_API_KEY_QA=",
    "OTHER=1",
  ].join("\r\n"))
  assert.deepEqual(readLinearKeys(path), {
    owner: "lin_api_owner",
    agents: { frontend: "lin_api_fe", "orders-service": "lin_api_orders" },
  })
})

test("readLinearKeys returns no keys when the file doesn't exist", () => {
  assert.deepEqual(readLinearKeys(join(tmpdir(), "no-such-linear-file")), { owner: null, agents: {} })
})

// ─── request / errors ─────────────────────────────────────────────────────────

test("sends the key as-is in Authorization, without Bearer", async () => {
  const { impl, calls } = fakeFetch({ json: { data: { viewer: { id: "u1", name: "Adi", email: "a@x" } } } })
  const viewer = await createLinearClient(FAKE_KEY, { fetchImpl: impl }).viewer()
  assert.equal(viewer.id, "u1")
  assert.equal(calls[0].url, "https://api.linear.app/graphql")
  assert.equal(calls[0].init.headers.Authorization, FAKE_KEY)
})

test("no key → bad-token before any request", () => {
  assert.throws(() => createLinearClient(""), (e) => e instanceof LinearApiError && e.kind === "bad-token")
})

const errorCases = [
  ["authentication error (400)", { status: 400, json: { errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] } }, "bad-token"],
  ["rate limited (400 + code)", { status: 400, json: { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] } }, "rate-limited"],
  ["forbidden", { status: 200, json: { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] } }, "forbidden"],
  ["other GraphQL error", { status: 200, json: { errors: [{ message: "Argument Validation Error" }] } }, "graphql"],
  ["plain 401 without body", { status: 401, json: null }, "bad-token"],
  ["plain 500", { status: 500, json: null }, "error"],
]
for (const [label, response, kind] of errorCases) {
  test(`error mapping: ${label} → ${kind}`, async () => {
    const { impl } = fakeFetch(response)
    await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).viewer(), (e) => e.kind === kind)
  })
}

test("network failure → unreachable", async () => {
  const { impl } = fakeFetch(new Error("getaddrinfo ENOTFOUND"))
  await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).viewer(), (e) => e.kind === "unreachable")
})

test("the key never appears in an error message", async () => {
  for (const response of [errorCases[0][1], errorCases[5][1], new Error(`boom ${"x"}`)]) {
    const { impl } = fakeFetch(response)
    await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).viewer(), (e) => !e.message.includes(FAKE_KEY))
  }
})

test("userPresentableMessage is preferred over the raw message", async () => {
  const { impl } = fakeFetch({ status: 400, json: { errors: [{ message: "raw", extensions: { code: "INVALID_INPUT", userPresentableMessage: "Title is required" } }] } })
  await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).viewer(), /Title is required/)
})

// ─── pagination / lookups ─────────────────────────────────────────────────────

test("teams() walks every page", async () => {
  const { impl, calls } = fakeFetch(
    { json: { data: { teams: page([{ id: "t1", key: "A", name: "Alpha" }], true, "c1") } } },
    { json: { data: { teams: page([{ id: "t2", key: "B", name: "Beta" }]) } } },
  )
  const teams = await createLinearClient(FAKE_KEY, { fetchImpl: impl }).teams()
  assert.deepEqual(teams.map((t) => t.id), ["t1", "t2"])
  assert.equal(calls[1].body.variables.after, "c1")
})

test("a team that doesn't exist → not-found", async () => {
  const { impl } = fakeFetch({ json: { data: { team: null } } })
  await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).teamStates("nope"), (e) => e.kind === "not-found")
})

test("issuesInState filters by team, project and state, and sorts for pickup", async () => {
  const { impl, calls } = fakeFetch({
    json: { data: { issues: page([
      { id: "a", priority: 0, sortOrder: 1 },
      { id: "b", priority: 3, sortOrder: 5 },
      { id: "c", priority: 1, sortOrder: 9 },
      { id: "d", priority: 3, sortOrder: 2 },
    ]) } },
  })
  const issues = await createLinearClient(FAKE_KEY, { fetchImpl: impl }).issuesInState({ teamId: "t1", projectId: "p1", stateId: "s-ready" })
  assert.deepEqual(issues.map((i) => i.id), ["c", "d", "b", "a"])
  assert.deepEqual(calls[0].body.variables.filter, {
    team: { id: { eq: "t1" } }, project: { id: { eq: "p1" } }, state: { id: { eq: "s-ready" } },
  })
})

test("issue() for a missing id → not-found", async () => {
  const { impl } = fakeFetch({ json: { data: { issue: null } } })
  await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).issue("x"), (e) => e.kind === "not-found")
})

// ─── mutations ────────────────────────────────────────────────────────────────

test("createIssue drops empty fields and returns the issue", async () => {
  const { impl, calls } = fakeFetch({ json: { data: { issueCreate: { success: true, issue: { id: "i1", identifier: "PRJ-1" } } } } })
  const issue = await createLinearClient(FAKE_KEY, { fetchImpl: impl }).createIssue({ teamId: "t1", projectId: "p1", stateId: "s1", title: "Login screen", description: "", assigneeId: undefined })
  assert.equal(issue.identifier, "PRJ-1")
  assert.deepEqual(calls[0].body.variables.input, { teamId: "t1", projectId: "p1", stateId: "s1", title: "Login screen" })
})

test("updateIssue sends only the fields given; null unassigns", async () => {
  const { impl, calls } = fakeFetch(
    { json: { data: { issueUpdate: { success: true, issue: { id: "i1" } } } } },
    { json: { data: { issueUpdate: { success: true, issue: { id: "i1" } } } } },
  )
  const client = createLinearClient(FAKE_KEY, { fetchImpl: impl })
  await client.updateIssue("i1", { stateId: "s2" })
  await client.updateIssue("i1", { assigneeId: null })
  assert.deepEqual(calls[0].body.variables.input, { stateId: "s2" })
  assert.deepEqual(calls[1].body.variables.input, { assigneeId: null })
})

test("a mutation that reports success: false is an error", async () => {
  const { impl } = fakeFetch({ json: { data: { commentCreate: { success: false, comment: null } } } })
  await assert.rejects(createLinearClient(FAKE_KEY, { fetchImpl: impl }).createComment("i1", "hi"), (e) => e.kind === "graphql")
})

test("createProject attaches the project to the team", async () => {
  const { impl, calls } = fakeFetch({ json: { data: { projectCreate: { success: true, project: { id: "p9", name: "Shop" } } } } })
  const project = await createLinearClient(FAKE_KEY, { fetchImpl: impl }).createProject({ teamId: "t1", name: "Shop" })
  assert.equal(project.id, "p9")
  assert.deepEqual(calls[0].body.variables.input, { name: "Shop", teamIds: ["t1"] })
})

// ─── sortForPickup ────────────────────────────────────────────────────────────

test("sortForPickup: urgent first, no priority last, then column order", () => {
  const sorted = sortForPickup([
    { id: "none", priority: 0, sortOrder: 0 },
    { id: "low", priority: 4, sortOrder: 0 },
    { id: "urgent-2", priority: 1, sortOrder: 2 },
    { id: "urgent-1", priority: 1, sortOrder: 1 },
  ])
  assert.deepEqual(sorted.map((i) => i.id), ["urgent-1", "urgent-2", "low", "none"])
})

// ─── proposeStateMapping ──────────────────────────────────────────────────────

const state = (id, name, type, position) => ({ id, name, type, position })

test("Linear's default team board: ready and blocked missing, rest mapped", () => {
  const result = proposeStateMapping([
    state("s-backlog", "Backlog", "backlog", 0),
    state("s-todo", "Todo", "unstarted", 1),
    state("s-progress", "In Progress", "started", 2),
    state("s-review", "In Review", "started", 3),
    state("s-done", "Done", "completed", 4),
    state("s-canceled", "Canceled", "canceled", 5),
    state("s-dup", "Duplicate", "canceled", 6),
  ])
  assert.deepEqual(result.mapping, {
    backlog: "s-backlog",
    ready: null,
    blocked: null,
    inReview: "s-review",
    inProgress: "s-progress",
    done: "s-done",
    canceled: "s-canceled",
  })
  assert.deepEqual(result.missing, ["ready", "blocked"])
  // ready/blocked always; inReview is a name guess; canceled had two candidates.
  assert.deepEqual(result.confirm, ["ready", "inReview", "blocked", "canceled"])
})

test("a board with Ready for Agents and Blocked columns maps them by name", () => {
  const result = proposeStateMapping([
    state("s-backlog", "Backlog", "backlog", 0),
    state("s-todo", "Todo", "unstarted", 1),
    state("s-ready", "Ready for Agents", "unstarted", 2),
    state("s-progress", "In Progress", "started", 3),
    state("s-blocked", "Blocked", "started", 4),
    state("s-qa", "Waiting for QA", "started", 5),
    state("s-done", "Done", "completed", 6),
  ])
  assert.equal(result.mapping.ready, "s-ready")
  assert.equal(result.mapping.blocked, "s-blocked")
  assert.equal(result.mapping.inProgress, "s-progress") // "Waiting for QA" is also started → ambiguous
  assert.equal(result.mapping.inReview, null) // no state named review
  assert.ok(result.confirm.includes("inProgress"))
  assert.deepEqual(result.missing, ["inReview", "canceled"])
})

test("custom names: picks by type and position when no name matches", () => {
  const result = proposeStateMapping([
    state("s2", "Icebox", "backlog", 1),
    state("s1", "Ideas", "backlog", 0),
    state("s3", "Doing", "started", 2),
    state("s4", "Shipped", "completed", 3),
  ])
  assert.equal(result.mapping.backlog, "s1") // lowest position
  assert.equal(result.mapping.inProgress, "s3")
  assert.equal(result.mapping.done, "s4")
  assert.ok(result.confirm.includes("backlog"))
})
