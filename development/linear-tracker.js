// The Linear backend of task-builder.js's task tracker: where tasks come
// from and where their progress is shown, when the project's tracker is
// Linear. (The other backend is the .plan/000-backlog.md checklist, kept
// inside task-builder.js.)
//
// Rules this implements:
//  - Agents take issues ONLY from the "ready" status of the project's own
//    Linear project — moving an issue there is the human's green light.
//    Anything new (from the board, the chat, or the engine itself) starts
//    in Backlog unless the human explicitly said to start it.
//  - While a task runs, its issue moves through inProgress → (blocked while
//    waiting on the human) → inReview, and is assigned to the Linear user of
//    whichever agent is working on it right now.
//  - Only a person closes an issue: finished work waits in inReview, the
//    owner's, labeled "Human review". Sent back to Ready, it's a fix round.
//  - The orchestration details agents need (which agents run, a command to
//    run) ride along as plain "agent-hub <key>: <value>" lines at the end of
//    the description — visible, so a human editing the issue sees them.

import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { dirname, join } from "path"
import { createLinearClient } from "./linear-client.js"

// Files people upload to Linear (screenshots pasted into a description or a
// comment) live here and need the API key to download.
const LINEAR_UPLOAD_RE = /https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g
const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" }

// Put on an issue the agents finished and handed to a person to check, so
// the board shows at a glance that it waits on a human, not on an agent.
export const HUMAN_REVIEW_LABEL = "Human review"
const HUMAN_REVIEW_COLOR = "#eb5757"

const META_RE = /^agent-hub (scope|cmd|url):\s*(.+?)\s*$/i

export function parseTaskMeta(description = "") {
  const meta = { scope: "", cmd: "", url: "" }
  const body = []
  for (const line of String(description || "").split(/\r?\n/)) {
    const m = line.match(META_RE)
    if (m) meta[m[1].toLowerCase()] = m[2]
    else body.push(line)
  }
  // formatTaskDescription's "---" separator isn't part of the human's text.
  return { ...meta, body: body.join("\n").trim().replace(/\n*-{3,}$/, "").trim() }
}

export function formatTaskDescription({ body = "", scope = "", cmd = "", url = "" } = {}) {
  const meta = [
    scope ? `agent-hub scope: ${scope}` : "",
    cmd ? `agent-hub cmd: ${cmd}` : "",
    url ? `agent-hub url: ${url}` : "",
  ].filter(Boolean)
  return [body.trim(), meta.length ? `---\n${meta.join("\n")}` : ""].filter(Boolean).join("\n\n")
}

// One backlog checklist line ("- [ ] Title — details | scope: a,b | cmd: x")
// → its parts. The title is cut at the first " — " so Linear gets a short
// title and the details go to the description.
export function parseBacklogLine(line) {
  const m = String(line).trim().match(/^-\s*\[( |x|X)\]\s*(.+)$/)
  if (!m) return null
  const parts = m[2].split("|").map((p) => p.trim()).filter(Boolean)
  const meta = { scope: "", cmd: "", url: "" }
  for (const p of parts.slice(1)) {
    const idx = p.indexOf(":")
    if (idx === -1) continue
    const key = p.slice(0, idx).trim().toLowerCase()
    if (key in meta) meta[key] = p.slice(idx + 1).trim()
  }
  const full = parts[0] || ""
  const dash = full.indexOf(" — ")
  const title = (dash === -1 ? full : full.slice(0, dash)).trim()
  const body = dash === -1 ? "" : full.slice(dash + 3).trim()
  return { done: m[1].toLowerCase() === "x", title, body, ...meta }
}

// The states an issue may be in while the engine works on it. Anywhere
// else (Backlog, Todo, Canceled, Done before the review gate...) means a
// human pulled it back — the engine stops.
const ACTIVE_ROLES = new Set(["ready", "inProgress", "blocked", "inReview"])

// deps: { slugify, parseScope, backendServiceKeys: () => string[], fetchImpl,
//         ownCommentsPath: where the ids of the engine's own comments are kept,
//         handoffsPath: where the issues handed to a person for review are kept }
export function createLinearTracker(linear, keys, deps) {
  const { slugify, parseScope, backendServiceKeys = () => [], fetchImpl, ownCommentsPath = null, handoffsPath = null } = deps
  const owner = createLinearClient(keys.owner, { fetchImpl })

  // Issues the agents finished and handed to a person: issue id →
  // { identifier, url, title, round, planPath, handedOffAt, labeled }.
  // Kept until the issue is Done or Canceled, so an issue sent back to Ready
  // — even after a detour through Backlog — is picked up as a fix round.
  let handoffs = {}
  try {
    if (handoffsPath && existsSync(handoffsPath)) handoffs = JSON.parse(readFileSync(handoffsPath, "utf-8"))
  } catch {}
  function saveHandoffs() {
    if (!handoffsPath) return
    mkdirSync(dirname(handoffsPath), { recursive: true })
    writeFileSync(handoffsPath, JSON.stringify(handoffs, null, 2))
  }

  let reviewLabelId = null
  async function reviewLabel() {
    if (reviewLabelId) return reviewLabelId
    const found = await owner.labelsNamed(HUMAN_REVIEW_LABEL)
    const usable = found.find((l) => l.team?.id === linear.teamId) || found.find((l) => !l.team)
    reviewLabelId = usable ? usable.id : (await owner.createLabel({ teamId: linear.teamId, name: HUMAN_REVIEW_LABEL, color: HUMAN_REVIEW_COLOR })).id
    return reviewLabelId
  }
  async function setReviewLabel(issueId, on) {
    const id = await reviewLabel()
    const current = ((await owner.issue(issueId)).labels?.nodes || []).map((l) => l.id)
    if (on === current.includes(id)) return
    await owner.updateIssue(issueId, { labelIds: on ? [...current, id] : current.filter((x) => x !== id) })
  }

  // The engine's own comments are posted with the owner's key too, so they
  // look like the owner's — told apart by the ids recorded when posting.
  let ownCommentIds = new Set()
  try {
    if (ownCommentsPath && existsSync(ownCommentsPath)) ownCommentIds = new Set(JSON.parse(readFileSync(ownCommentsPath, "utf-8")))
  } catch {}
  function rememberOwnComment(id) {
    if (!id) return
    ownCommentIds.add(id)
    if (!ownCommentsPath) return
    mkdirSync(dirname(ownCommentsPath), { recursive: true })
    writeFileSync(ownCommentsPath, JSON.stringify([...ownCommentIds]))
  }
  const isEngineComment = (c) => ownCommentIds.has(c.id) || /^\*\*\[(orchestrator|[\w-]+ agent)\]\*\*/.test(c.body || "")

  // Downloads every Linear-hosted file the text links to into dir and
  // replaces each link with "[attached image: <path>]" — the same marker a
  // screenshot attached in the dashboard chat gets, which agents know to open.
  async function withLocalImages(text, dir) {
    const urls = [...new Set(String(text || "").match(LINEAR_UPLOAD_RE) || [])]
    let out = String(text || "")
    for (const url of urls) {
      try {
        const { data, contentType } = await owner.downloadFile(url)
        const ext = IMAGE_EXT[contentType.split(";")[0].trim()] || (url.match(/\.(png|jpe?g|gif|webp|svg)(?:\?|$)/i)?.[1] || "bin").toLowerCase()
        const path = join(dir, `${createHash("sha1").update(url).digest("hex").slice(0, 12)}.${ext}`)
        mkdirSync(dir, { recursive: true })
        writeFileSync(path, data)
        const marker = `[attached image: ${path.split("\\").join("/")}]`
        // A markdown image ![alt](url) becomes the marker; a bare link too.
        out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`, "g"), marker).split(url).join(marker)
      } catch (e) {
        out = out.split(url).join(`${url} (couldn't download: ${e.message})`)
      }
    }
    return out
  }
  const agentClients = new Map()
  const roleOfState = new Map(Object.entries(linear.states || {}).map(([role, id]) => [id, role]))

  // Every backend service works as the "backend" user (and key) unless it has its own.
  function memberRole(agentKey) {
    if (!agentKey) return "owner"
    if (linear.members?.[agentKey]) return agentKey
    if (backendServiceKeys().includes(agentKey)) return "backend"
    return agentKey
  }

  function clientFor(agentKey) {
    const role = memberRole(agentKey)
    const key = keys.agents?.[agentKey] || keys.agents?.[role]
    if (!key) return { client: owner, ownKey: false }
    if (!agentClients.has(key)) agentClients.set(key, createLinearClient(key, { fetchImpl }))
    return { client: agentClients.get(key), ownKey: true }
  }

  function toTask(issue) {
    const meta = parseTaskMeta(issue.description)
    return {
      id: issue.id,
      identifier: issue.identifier,
      issueUrl: issue.url,
      title: issue.title,
      description: meta.body,
      slug: `${issue.identifier.toLowerCase()}-${slugify(issue.title)}`,
      scope: parseScope(meta.scope),
      cmd: meta.cmd || null,
      url: meta.url || null,
    }
  }

  const tracker = {
    kind: "linear",
    linear,

    // Everything the mapping points at must still exist. Returns problems
    // (empty when fine) — the engine refuses to start on a stale mapping.
    async validate() {
      const problems = []
      const [projects, states, members] = await Promise.all([
        owner.teamProjects(linear.teamId),
        owner.teamStates(linear.teamId),
        owner.teamMembers(linear.teamId),
      ])
      if (!projects.some((p) => p.id === linear.projectId)) problems.push(`the Linear project "${linear.projectName}" no longer exists in team ${linear.teamName}`)
      const stateIds = new Set(states.map((s) => s.id))
      for (const [role, id] of Object.entries(linear.states || {})) {
        if (!stateIds.has(id)) problems.push(`the status mapped to "${role}" no longer exists on the board`)
      }
      for (const role of ["backlog", "ready", "inProgress", "inReview", "done", "blocked"]) {
        if (!linear.states?.[role]) problems.push(`no status is mapped to "${role}"`)
      }
      const memberIds = new Set(members.filter((m) => m.active !== false).map((m) => m.id))
      for (const [role, id] of Object.entries(linear.members || {})) {
        if (!memberIds.has(id)) problems.push(`the Linear user mapped to "${role}" is no longer an active member of team ${linear.teamName}`)
      }
      if (!linear.members?.owner) problems.push(`no Linear user is mapped to the owner`)
      return problems
    },

    // The next issue the human green-lit, by priority then column order.
    async next() {
      await tracker.sweepHandoffs().catch(() => {})
      const ready = await owner.issuesInState({ teamId: linear.teamId, projectId: linear.projectId, stateId: linear.states.ready })
      return ready.length ? toTask(ready[0]) : null
    },

    // { role, name } of the issue's status right now ("role" is null for a
    // status the mapping doesn't name — e.g. "Todo").
    async status(task) {
      const issue = await owner.issue(task.id)
      return { role: roleOfState.get(issue.state.id) || null, name: issue.state.name, type: issue.state.type }
    },

    isActiveRole(role) {
      return ACTIVE_ROLES.has(role)
    },

    async moveTo(task, role) {
      const stateId = linear.states[role]
      if (!stateId) return
      await owner.updateIssue(task.id, { stateId })
    },

    // agentKey: an engine agent key ("frontend", a backend service, "qa"),
    // "orchestrator", or "owner" for the human.
    async assign(task, agentKey) {
      const userId = linear.members?.[agentKey === "owner" ? "owner" : memberRole(agentKey)] || linear.members?.owner
      if (userId) await owner.updateIssue(task.id, { assigneeId: userId })
    },

    async comment(task, body, agentKey = "orchestrator") {
      const { client, ownKey } = clientFor(agentKey)
      const label = agentKey === "orchestrator" ? "orchestrator" : `${agentKey} agent`
      const created = await client.createComment(task.id, ownKey ? body : `**[${label}]** ${body}`)
      rememberOwnComment(created?.id)
    },

    // Comments people wrote (never the engine's own), oldest first, with
    // their screenshots downloaded into dir.
    async humanComments(task, dir) {
      const comments = (await owner.issueComments(task.id)).filter((c) => !isEngineComment(c))
      const out = []
      for (const c of comments) {
        out.push({ id: c.id, author: c.user?.displayName || c.user?.name || "someone", createdAt: c.createdAt, body: await withLocalImages(c.body, dir) })
      }
      return out
    },

    // Everything people wrote on the issue — title, description, every
    // comment, screenshots downloaded next to it — as one file the planner
    // and every agent read. Returns { path, commentIds }.
    async writeIssueContext(task, dir) {
      const issue = await owner.issue(task.id)
      const description = await withLocalImages(parseTaskMeta(issue.description).body, dir)
      const comments = await tracker.humanComments(task, dir)
      const lines = [
        `# ${issue.identifier}: ${issue.title}`,
        ``,
        `Linear: ${issue.url}`,
        `This is what the team wrote on the task in Linear. It is part of the requirements. Open every "[attached image: …]" file — screenshots usually show the problem better than the words.`,
        ``,
        `## Description`,
        ``,
        description || "(no description)",
        ``,
        `## Comments`,
        ``,
        ...(comments.length
          ? comments.flatMap((c) => [`### ${c.author} — ${String(c.createdAt).slice(0, 16).replace("T", " ")}`, ``, c.body, ``])
          : ["(no comments)", ""]),
      ]
      const path = join(dir, "issue.md")
      mkdirSync(dir, { recursive: true })
      writeFileSync(path, lines.join("\n"), "utf-8")
      return { path: path.split("\\").join("/"), commentIds: comments.map((c) => c.id) }
    },

    // ready: true only when the human explicitly asked to start it now.
    async add({ title, body = "", scope = "", cmd = "", url = "", ready = false, sortOrder }) {
      const issue = await owner.createIssue({
        teamId: linear.teamId,
        projectId: linear.projectId,
        stateId: ready ? linear.states.ready : linear.states.backlog,
        title,
        description: formatTaskDescription({ body, scope, cmd, url }),
        sortOrder,
      })
      return { identifier: issue.identifier, url: issue.url, ready }
    },

    // Green-light an existing issue by its key ("TET-12"), the way the human
    // would by dragging it to Ready.
    async startExisting(identifier) {
      const [issue] = await owner.issues({ project: { id: { eq: linear.projectId } }, number: { eq: Number(identifier.split("-").pop()) }, team: { id: { eq: linear.teamId } } })
      if (!issue) return null
      await owner.updateIssue(issue.id, { stateId: linear.states.ready })
      return { identifier: issue.identifier, url: issue.url }
    },

    // The agents are finished; a person checks it. In Review, assigned to the
    // owner, labeled "Human review", with a comment saying what to do.
    async requestHumanReview(task, body) {
      await tracker.moveTo(task, "inReview")
      await tracker.assign(task, "owner")
      await setReviewLabel(task.id, true)
      await tracker.comment(task, body)
    },

    async clearHumanReview(task) {
      await setReviewLabel(task.id, false)
      if (handoffs[task.id]) {
        handoffs[task.id].labeled = false
        saveHandoffs()
      }
    },

    // Called when the agents moved on without waiting for the person's
    // verdict (autoApproveDone) — the issue stays theirs to close.
    recordHandoff(task, { planPath }) {
      handoffs[task.id] = {
        identifier: task.identifier,
        url: task.issueUrl,
        title: task.title,
        round: task.rework?.round || 1,
        planPath,
        handedOffAt: new Date().toISOString(),
        labeled: true,
      }
      saveHandoffs()
    },

    // A handed-off issue that came back to Ready: the person sent it back
    // with comments → a fix round. null for any other issue.
    reworkInfo(task) {
      const h = handoffs[task.id]
      return h ? { round: h.round + 1, previousPlanPath: h.planPath, handedOffAt: h.handedOffAt } : null
    },

    // Handed-off issues still waiting for the person (for the dashboard).
    awaitingReview() {
      return Object.values(handoffs).filter((h) => h.labeled).map(({ identifier, url, title }) => ({ identifier, url, title }))
    },

    // Done or Canceled → forgotten. Moved anywhere else but In Review → the
    // "Human review" label comes off (it no longer waits on the person), but
    // it's remembered, so a later move to Ready still means a fix round.
    async sweepHandoffs() {
      for (const [issueId, h] of Object.entries(handoffs)) {
        let issue
        try {
          issue = await owner.issue(issueId)
        } catch (e) {
          if (e.kind === "not-found") {
            delete handoffs[issueId]
            saveHandoffs()
          }
          continue
        }
        const closed = issue.state.type === "completed" || issue.state.type === "canceled"
        const inReview = roleOfState.get(issue.state.id) === "inReview"
        if (h.labeled && !inReview) {
          await setReviewLabel(issueId, false).catch(() => {})
          h.labeled = false
        }
        if (closed) delete handoffs[issueId]
        saveHandoffs()
      }
    },

    async hasOpenTask(titleIncludes) {
      const open = await owner.issues({
        project: { id: { eq: linear.projectId } },
        title: { containsIgnoreCase: titleIncludes },
        state: { type: { nin: ["completed", "canceled"] } },
      })
      return open.length > 0
    },

    async doneCount() {
      return (await owner.issues({ project: { id: { eq: linear.projectId } }, state: { type: { eq: "completed" } } })).length
    },

    // For the dashboard's task list and --export-backlog: every issue in the
    // project, oldest first.
    async overview() {
      const all = await owner.issues({ project: { id: { eq: linear.projectId } } })
      return all
        .map((issue) => ({ issue, task: toTask(issue) }))
        .sort((a, b) => a.issue.identifier.localeCompare(b.issue.identifier, undefined, { numeric: true }))
        .map(({ issue, task }) => ({
          ...task,
          done: issue.state.type === "completed",
          canceled: issue.state.type === "canceled",
          stateName: issue.state.name,
          role: roleOfState.get(issue.state.id) || null,
        }))
    },

    describe(task) {
      return task?.identifier ? { identifier: task.identifier, url: task.issueUrl } : null
    },
  }
  return tracker
}
