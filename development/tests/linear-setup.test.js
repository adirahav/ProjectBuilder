// Run: npm test
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createLinearClient } from "../linear-client.js"
import { CREATE, NEW_PROJECT, applyLinearSetup, checkLinearKey, ensureKeyFileIgnored, loadTeamDetails, memberRoles, validateLinearChoice } from "../linear-setup.js"
import { createFakeLinear } from "./fake-linear.js"

// Linear's default board: no Ready-for-agents and no Blocked column yet.
const DEFAULT_BOARD = [
  { id: "s-backlog", name: "Backlog", type: "backlog", position: 0, teamId: "t1" },
  { id: "s-todo", name: "Todo", type: "unstarted", position: 1, teamId: "t1" },
  { id: "s-progress", name: "In Progress", type: "started", position: 2, teamId: "t1" },
  { id: "s-review", name: "In Review", type: "started", position: 3, teamId: "t1" },
  { id: "s-done", name: "Done", type: "completed", position: 4, teamId: "t1" },
  { id: "s-canceled", name: "Canceled", type: "canceled", position: 5, teamId: "t1" },
]

const fullMembers = { owner: "u-owner", orchestrator: "u-orch", frontend: "u-fe", backend: "u-be", qa: "u-qa", security: "u-sec" }

function choice(overrides = {}) {
  return {
    teamId: "t1",
    projectId: "p1",
    states: { backlog: "s-backlog", ready: CREATE, inProgress: "s-progress", inReview: "s-review", done: "s-done", blocked: CREATE, canceled: "s-canceled" },
    members: { ...fullMembers },
    ...overrides,
  }
}

test("loadTeamDetails proposes the mapping and offers to create Ready/Blocked", async () => {
  const fake = createFakeLinear({ states: DEFAULT_BOARD })
  const client = createLinearClient("lin_api_x", { fetchImpl: fake.fetchImpl })
  const details = await loadTeamDetails(client, "t1", { viewerId: "u-owner" })
  assert.equal(details.proposal.mapping.ready, CREATE)
  assert.equal(details.proposal.mapping.blocked, CREATE)
  assert.equal(details.proposal.mapping.inProgress, "s-progress")
  assert.equal(details.memberGuess.owner, "u-owner")
  assert.equal(details.memberGuess.frontend, "u-fe") // "Frontend Agent" matched by name
  assert.equal(details.memberGuess.qa, "u-qa")
  assert.deepEqual(details.projects.map((p) => p.name), ["TETRIS", "Other"])
})

test("memberRoles never asks for a Designer user — it never works on a Linear issue", () => {
  assert.ok(!memberRoles().includes("designer"))
  assert.ok(!memberRoles({ designerAgent: true }).includes("designer"))
})

test("validateLinearChoice: complete choice passes", () => {
  assert.equal(validateLinearChoice(choice()), null)
})

test("validateLinearChoice: missing pieces are named", () => {
  assert.match(validateLinearChoice(choice({ projectId: "" })), /project/)
  assert.match(validateLinearChoice(choice({ states: { ...choice().states, inReview: "" } })), /In review/)
  assert.match(validateLinearChoice(choice({ members: { ...fullMembers, qa: "" } })), /QA agent/)
  assert.match(validateLinearChoice(choice({ members: { ...fullMembers, owner: "" } })), /owner/)
})

test("validateLinearChoice: two stages can't share one status", () => {
  const problem = validateLinearChoice(choice({ states: { ...choice().states, ready: "s-todo", backlog: "s-todo" } }))
  assert.match(problem, /can't be the same Linear status/)
})

test("applyLinearSetup creates Ready/Blocked and returns ids only", async () => {
  const fake = createFakeLinear({ states: DEFAULT_BOARD })
  const client = createLinearClient("lin_api_x", { fetchImpl: fake.fetchImpl })
  const block = await applyLinearSetup(client, choice())
  const ready = fake.db.states.find((s) => s.name === "Ready for Agents")
  const blocked = fake.db.states.find((s) => s.name === "Blocked")
  assert.equal(ready.type, "unstarted")
  assert.equal(blocked.type, "started")
  assert.deepEqual(block, {
    teamId: "t1", teamKey: "TET", teamName: "Tetris", projectId: "p1", projectName: "TETRIS",
    states: { backlog: "s-backlog", ready: ready.id, inProgress: "s-progress", inReview: "s-review", done: "s-done", blocked: blocked.id, canceled: "s-canceled" },
    members: fullMembers,
  })
})

test("applyLinearSetup run twice never duplicates statuses or projects", async () => {
  const fake = createFakeLinear({ states: DEFAULT_BOARD })
  const client = createLinearClient("lin_api_x", { fetchImpl: fake.fetchImpl })
  const withNewProject = choice({ projectId: NEW_PROJECT, newProjectName: "Tetris Mobile" })
  const first = await applyLinearSetup(client, withNewProject)
  const second = await applyLinearSetup(client, withNewProject)
  assert.deepEqual(second, first)
  assert.equal(fake.db.states.filter((s) => s.name === "Ready for Agents").length, 1)
  assert.equal(fake.db.projects.filter((p) => p.name === "Tetris Mobile").length, 1)
})

test("applyLinearSetup refuses a status or user that isn't on the team", async () => {
  const fake = createFakeLinear({ states: DEFAULT_BOARD })
  const client = createLinearClient("lin_api_x", { fetchImpl: fake.fetchImpl })
  await assert.rejects(applyLinearSetup(client, choice({ states: { ...choice().states, done: "s-gone" } })), /no longer exists/)
  await assert.rejects(applyLinearSetup(client, choice({ members: { ...fullMembers, qa: "u-stranger" } })), /isn't a member/)
})

test("ensureKeyFileIgnored adds the key file to a .gitignore that doesn't cover it", () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-ignore-"))
  const gitignorePath = join(dir, ".gitignore")
  writeFileSync(gitignorePath, "node_modules\n.env\n")
  assert.equal(ensureKeyFileIgnored({ gitignorePath }), null)
  assert.match(readFileSync(gitignorePath, "utf-8"), /^\.env\.linear$/m)
  const once = readFileSync(gitignorePath, "utf-8")
  ensureKeyFileIgnored({ gitignorePath }) // idempotent
  assert.equal(readFileSync(gitignorePath, "utf-8"), once)
})

test("ensureKeyFileIgnored leaves a .gitignore with .env.* alone, and creates one if missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-ignore-"))
  const covered = join(dir, "covered")
  writeFileSync(covered, ".env.*\n")
  ensureKeyFileIgnored({ gitignorePath: covered })
  assert.equal(readFileSync(covered, "utf-8"), ".env.*\n")
  const fresh = join(dir, "fresh")
  ensureKeyFileIgnored({ gitignorePath: fresh })
  assert.match(readFileSync(fresh, "utf-8"), /^\.env\.linear$/m)
})

test("ensureKeyFileIgnored tells the human what to add when it can't write", () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-ignore-"))
  const message = ensureKeyFileIgnored({ gitignorePath: join(dir, "no-such-dir", ".gitignore") })
  assert.match(message, /Add this line to the project's \.gitignore yourself.*\.env\.linear/)
})

test("checkLinearKey: no file → instructions, never a prompt for the key", async () => {
  const result = await checkLinearKey({ path: join(tmpdir(), "no-such-env-linear") })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "missing")
  assert.ok(result.steps.some((s) => s.includes("LINEAR_API_KEY=")))
  assert.ok(result.steps.some((s) => /Never paste the key into the chat/.test(s)))
})

test("checkLinearKey: a working key reports who it belongs to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-key-"))
  const path = join(dir, "keys")
  writeFileSync(path, "LINEAR_API_KEY=lin_api_x\n")
  const fake = createFakeLinear()
  const result = await checkLinearKey({ path, fetchImpl: fake.fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.viewer.id, "u-owner")
})
