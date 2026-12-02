// Run: npm test
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createLinearTracker, formatTaskDescription, parseBacklogLine, parseTaskMeta } from "../linear-tracker.js"
import { createFakeLinear } from "./fake-linear.js"

const slugify = (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
const parseScope = (v) => (!v ? null : v.trim().toLowerCase() === "none" ? new Set() : new Set(v.split(",").map((s) => s.trim()).filter(Boolean)))

const LINEAR = {
  teamId: "t1", teamKey: "TET", teamName: "Tetris", projectId: "p1", projectName: "TETRIS",
  states: { backlog: "s-backlog", ready: "s-ready", inProgress: "s-progress", inReview: "s-review", done: "s-done", blocked: "s-blocked", canceled: "s-canceled" },
  members: { owner: "u-owner", orchestrator: "u-orch", frontend: "u-fe", backend: "u-be", qa: "u-qa", security: "u-sec" },
}

function setup({ issues = [], keys = { owner: "lin_api_owner", agents: {} }, linear = LINEAR, ownCommentsPath = null } = {}) {
  const fake = createFakeLinear({ issues })
  const tracker = createLinearTracker(linear, keys, { slugify, parseScope, backendServiceKeys: () => ["orders-service"], fetchImpl: fake.fetchImpl, ownCommentsPath })
  return { fake, tracker }
}

const issue = (number, title, stateId, extra = {}) => ({ id: `i${number}`, number, title, stateId, projectId: "p1", ...extra })

// ─── parsing ──────────────────────────────────────────────────────────────────

test("parseBacklogLine splits title, details and fields", () => {
  assert.deepEqual(parseBacklogLine("- [ ] Login screen — email + password, remember me | scope: frontend,qa | cmd: npm i"), {
    done: false, title: "Login screen", body: "email + password, remember me", scope: "frontend,qa", cmd: "npm i", url: "",
  })
  assert.equal(parseBacklogLine("- [x] Done thing").done, true)
  assert.equal(parseBacklogLine("# Prioritized Backlog"), null)
})

test("task meta round-trips through the issue description", () => {
  const description = formatTaskDescription({ body: "Build the board.", scope: "frontend,qa", cmd: "npm test" })
  assert.match(description, /agent-hub scope: frontend,qa/)
  assert.deepEqual(parseTaskMeta(description), { scope: "frontend,qa", cmd: "npm test", url: "", body: "Build the board." })
})

// ─── pickup ───────────────────────────────────────────────────────────────────

test("next() takes only Ready issues of this project, by priority", async () => {
  const { tracker } = setup({ issues: [
    issue(1, "In backlog", "s-backlog"),
    issue(2, "Ready, low", "s-ready", { priority: 4 }),
    issue(3, "Ready, urgent", "s-ready", { priority: 1 }),
    issue(4, "Ready, other project", "s-ready", { projectId: "p2", priority: 1 }),
    issue(5, "Todo", "s-todo", { priority: 1 }),
  ] })
  const task = await tracker.next()
  assert.equal(task.identifier, "TET-3")
  assert.equal(task.slug, "tet-3-ready-urgent")
})

test("next() is null when nothing is in Ready (Backlog alone never starts)", async () => {
  const { tracker } = setup({ issues: [issue(1, "Waiting", "s-backlog")] })
  assert.equal(await tracker.next(), null)
})

test("a task's scope and description come from the issue", async () => {
  const { tracker } = setup({ issues: [issue(1, "Score board", "s-ready", { description: formatTaskDescription({ body: "Top 10 scores.", scope: "frontend,orders-service,qa" }) })] })
  const task = await tracker.next()
  assert.deepEqual([...task.scope], ["frontend", "orders-service", "qa"])
  assert.match(task.description, /Top 10 scores/)
})

test("an issue a human created without agent-hub lines has no scope (the plan decides)", async () => {
  const { tracker } = setup({ issues: [issue(1, "Pause button", "s-ready", { description: "Pause with P." })] })
  assert.equal((await tracker.next()).scope, null)
})

// ─── moving and assigning ─────────────────────────────────────────────────────

test("moveTo/assign update the issue; a backend service works as the backend user", async () => {
  const { fake, tracker } = setup({ issues: [issue(1, "Task", "s-ready")] })
  const task = await tracker.next()
  await tracker.moveTo(task, "inProgress")
  await tracker.assign(task, "orders-service")
  assert.equal(fake.db.issues[0].stateId, "s-progress")
  assert.equal(fake.db.issues[0].assigneeId, "u-be")
  await tracker.assign(task, "owner")
  assert.equal(fake.db.issues[0].assigneeId, "u-owner")
})

test("an agent without a Linear user falls back to the owner", async () => {
  const { fake, tracker } = setup({ issues: [issue(1, "Task", "s-ready")], linear: { ...LINEAR, members: { owner: "u-owner" } } })
  await tracker.assign(await tracker.next(), "frontend")
  assert.equal(fake.db.issues[0].assigneeId, "u-owner")
})

test("status() names the role; anything outside the agents' statuses isn't active", async () => {
  const { fake, tracker } = setup({ issues: [issue(1, "Task", "s-progress")] })
  const task = { id: "i1" }
  assert.deepEqual(await tracker.status(task), { role: "inProgress", name: "In Progress", type: "started" })
  fake.db.issues[0].stateId = "s-backlog"
  assert.equal(tracker.isActiveRole((await tracker.status(task)).role), false)
  fake.db.issues[0].stateId = "s-todo" // not mapped to any role
  assert.equal(tracker.isActiveRole((await tracker.status(task)).role), false)
  for (const role of ["ready", "inProgress", "blocked", "inReview"]) assert.equal(tracker.isActiveRole(role), true)
})

test("comments use the agent's own key when there is one, else the owner's with a label", async () => {
  const { fake, tracker } = setup({ issues: [issue(1, "Task", "s-progress")], keys: { owner: "lin_api_owner", agents: { qa: "lin_api_qa" } } })
  await tracker.comment({ id: "i1" }, "QA passed.", "qa")
  await tracker.comment({ id: "i1" }, "Frontend done.", "frontend")
  assert.deepEqual(fake.db.comments.map((c) => [c.auth, c.body]), [
    ["lin_api_qa", "QA passed."],
    ["lin_api_owner", "**[frontend agent]** Frontend done."],
  ])
})

// ─── adding tasks ─────────────────────────────────────────────────────────────

test("add() puts a new task in Backlog unless it's explicitly started", async () => {
  const { fake, tracker } = setup()
  const waiting = await tracker.add({ title: "High scores", body: "Keep top 10", scope: "frontend,qa" })
  const started = await tracker.add({ title: "Fix crash", ready: true })
  assert.equal(waiting.ready, false)
  assert.equal(fake.db.issues[0].stateId, "s-backlog")
  assert.equal(fake.db.issues[0].projectId, "p1")
  assert.match(fake.db.issues[0].description, /agent-hub scope: frontend,qa/)
  assert.equal(started.ready, true)
  assert.equal(fake.db.issues[1].stateId, "s-ready")
})

test("startExisting() green-lights an issue by its key", async () => {
  const { fake, tracker } = setup({ issues: [issue(7, "Waiting", "s-backlog")] })
  const result = await tracker.startExisting("TET-7")
  assert.equal(result.identifier, "TET-7")
  assert.equal(fake.db.issues[0].stateId, "s-ready")
  assert.equal(await tracker.startExisting("TET-99"), null)
})

test("hasOpenTask() ignores done and canceled issues", async () => {
  const { tracker } = setup({ issues: [issue(1, "Fix the Android APK build", "s-done"), issue(2, "Something else", "s-backlog")] })
  assert.equal(await tracker.hasOpenTask("Fix the Android APK build"), false)
  const { tracker: t2 } = setup({ issues: [issue(1, "Fix the Android APK build", "s-backlog")] })
  assert.equal(await t2.hasOpenTask("fix the android apk build"), true)
})

// ─── comments and screenshots ─────────────────────────────────────────────────

const PNG = Buffer.from("89504e470d0a1a0a", "hex")

test("humanComments() skips the engine's own comments, keeps people's, oldest first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-comments-"))
  const { fake, tracker } = setup({ issues: [issue(1, "Bug", "s-progress")], ownCommentsPath: join(dir, "own.json") })
  fake.db.addHumanComment("i1", "It crashes on rotate.")
  await tracker.comment({ id: "i1" }, "Picked up by the agents.") // posted with the owner's key — looks like the owner
  fake.db.addHumanComment("i1", "Only on the I piece.", "Adi")
  const comments = await tracker.humanComments({ id: "i1" }, dir)
  assert.deepEqual(comments.map((c) => [c.author, c.body]), [["Dana", "It crashes on rotate."], ["Adi", "Only on the I piece."]])
  // Remembered across restarts.
  const again = setup({ issues: [], ownCommentsPath: join(dir, "own.json") })
  again.fake.db.issues.push(...fake.db.issues)
  again.fake.db.comments.push(...fake.db.comments)
  assert.equal((await again.tracker.humanComments({ id: "i1" }, dir)).length, 2)
})

test("screenshots in comments are downloaded with the key and become [attached image: …]", async () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-ctx-"))
  const { fake, tracker } = setup({ issues: [issue(5, "Score wrong", "s-ready", { description: "See ![shot](https://uploads.linear.app/a/b/desc.png)" })] })
  fake.db.uploads["https://uploads.linear.app/a/b/desc.png"] = { data: PNG, contentType: "image/png" }
  fake.db.uploads["https://uploads.linear.app/a/b/c2"] = { data: PNG, contentType: "image/png" }
  fake.db.addHumanComment("i5", "Still wrong after a tetris: https://uploads.linear.app/a/b/c2")
  fake.db.addHumanComment("i5", "And this one is gone: ![x](https://uploads.linear.app/a/b/missing.png)")

  const { path, commentIds } = await tracker.writeIssueContext({ id: "i5" }, dir)
  const text = readFileSync(path, "utf-8")
  assert.equal(commentIds.length, 2)
  assert.match(text, /# TET-5: Score wrong/)
  const images = [...text.matchAll(/\[attached image: ([^\]]+)\]/g)].map((m) => m[1]).filter((p) => p !== "…") // "…" is the instruction line
  assert.equal(images.length, 2) // description + first comment
  for (const image of images) assert.deepEqual(readFileSync(image), PNG)
  assert.doesNotMatch(text, /!\[shot\]/) // the markdown image itself is replaced
  assert.match(text, /missing\.png \(couldn't download: .*404/) // a failed download is said, not dropped
})

// ─── validation ───────────────────────────────────────────────────────────────

test("validate() passes on a matching board", async () => {
  const { tracker } = setup()
  assert.deepEqual(await tracker.validate(), [])
})

test("validate() names what no longer matches", async () => {
  const { tracker } = setup({ linear: { ...LINEAR, projectId: "gone", states: { ...LINEAR.states, ready: "s-deleted" }, members: { ...LINEAR.members, qa: "u-left" } } })
  const problems = await tracker.validate()
  assert.equal(problems.length, 3)
  assert.match(problems.join("\n"), /project "TETRIS" no longer exists/)
  assert.match(problems.join("\n"), /"ready" no longer exists/)
  assert.match(problems.join("\n"), /"qa" is no longer an active member/)
})

test("overview() lists the project's issues in key order with their status", async () => {
  const { tracker } = setup({ issues: [issue(10, "B", "s-done"), issue(2, "A", "s-ready"), issue(3, "C", "s-canceled")] })
  const items = await tracker.overview()
  assert.deepEqual(items.map((i) => [i.identifier, i.done, i.canceled, i.stateName]), [
    ["TET-2", false, false, "Ready for Agents"],
    ["TET-3", false, true, "Canceled"],
    ["TET-10", true, false, "Done"],
  ])
})
