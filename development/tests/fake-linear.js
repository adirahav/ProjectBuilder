// An in-memory Linear for tests: answers the GraphQL queries and mutations
// linear-client.js sends, from a small model of one workspace. Not a GraphQL
// server — it dispatches on the operation name in the query text, which is
// all linear-client.js needs.

export function createFakeLinear({ teams, projects, states, members, issues = [], viewer } = {}) {
  const db = {
    teams: teams || [{ id: "t1", key: "TET", name: "Tetris" }],
    projects: projects || [{ id: "p1", name: "TETRIS", teamId: "t1" }, { id: "p2", name: "Other", teamId: "t1" }],
    states: states || [
      { id: "s-backlog", name: "Backlog", type: "backlog", position: 0, teamId: "t1" },
      { id: "s-todo", name: "Todo", type: "unstarted", position: 1, teamId: "t1" },
      { id: "s-ready", name: "Ready for Agents", type: "unstarted", position: 2, teamId: "t1" },
      { id: "s-progress", name: "In Progress", type: "started", position: 3, teamId: "t1" },
      { id: "s-blocked", name: "Blocked", type: "started", position: 4, teamId: "t1" },
      { id: "s-review", name: "In Review", type: "started", position: 5, teamId: "t1" },
      { id: "s-done", name: "Done", type: "completed", position: 6, teamId: "t1" },
      { id: "s-canceled", name: "Canceled", type: "canceled", position: 7, teamId: "t1" },
    ],
    members: members || [
      { id: "u-owner", name: "Adi", displayName: "adi", email: "owner@example.com", active: true },
      { id: "u-orch", name: "Orchestrator Agent", displayName: "orchestrator", email: "orch@example.com", active: true },
      { id: "u-fe", name: "Frontend Agent", displayName: "frontend", email: "fe@example.com", active: true },
      { id: "u-be", name: "Backend Agent", displayName: "backend", email: "be@example.com", active: true },
      { id: "u-qa", name: "QA Agent", displayName: "qa", email: "qa@example.com", active: true },
      { id: "u-sec", name: "Security Agent", displayName: "security", email: "sec@example.com", active: true },
    ],
    issues: issues.map((i) => ({ ...i })),
    comments: [],
    labels: [],
    calls: [],
  }
  const me = viewer || db.members[0]
  let nextNumber = Math.max(0, ...db.issues.map((i) => i.number || 0)) + 1

  const stateOf = (id) => db.states.find((s) => s.id === id)
  const view = (issue) => ({
    id: issue.id,
    identifier: `TET-${issue.number}`,
    title: issue.title,
    url: `https://linear.app/tet/issue/TET-${issue.number}`,
    description: issue.description || "",
    priority: issue.priority || 0,
    sortOrder: issue.sortOrder ?? issue.number,
    state: (({ id, name, type }) => ({ id, name, type }))(stateOf(issue.stateId)),
    assignee: issue.assigneeId ? { id: issue.assigneeId, name: issue.assigneeId } : null,
    project: issue.projectId ? { id: issue.projectId, name: db.projects.find((p) => p.id === issue.projectId)?.name } : null,
    labels: page((issue.labelIds || []).map((id) => db.labels.find((l) => l.id === id)).filter(Boolean).map(({ id, name }) => ({ id, name }))),
  })
  const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } })

  function matches(issue, f = {}) {
    const s = stateOf(issue.stateId)
    if (f.team?.id?.eq && s.teamId !== f.team.id.eq) return false
    if (f.project?.id?.eq && issue.projectId !== f.project.id.eq) return false
    if (f.state?.id?.eq && issue.stateId !== f.state.id.eq) return false
    if (f.state?.type?.eq && s.type !== f.state.type.eq) return false
    if (f.state?.type?.nin && f.state.type.nin.includes(s.type)) return false
    if (f.number?.eq && issue.number !== f.number.eq) return false
    if (f.title?.containsIgnoreCase && !issue.title.toLowerCase().includes(f.title.containsIgnoreCase.toLowerCase())) return false
    return true
  }

  function handle(query, v) {
    const op = query.match(/\{\s*(\w+)/g)?.map((m) => m.replace(/[{\s]/g, "")).find((w) => w !== "query" && w !== "mutation") || ""
    db.calls.push({ op, variables: v })
    switch (op) {
      case "viewer": return { viewer: me }
      case "teams": return { teams: page(db.teams) }
      case "team": {
        const team = db.teams.find((t) => t.id === v.id)
        if (!team) return { team: null }
        if (/projects\(/.test(query)) return { team: { projects: page(db.projects.filter((p) => p.teamId === team.id).map(({ id, name }) => ({ id, name }))) } }
        if (/states\(/.test(query)) return { team: { states: page(db.states.filter((s) => s.teamId === team.id)) } }
        if (/members\(/.test(query)) return { team: { members: page(db.members) } }
        return { team: null }
      }
      case "issues": return { issues: page(db.issues.filter((i) => matches(i, v.filter)).map(view)) }
      case "issue": {
        const issue = db.issues.find((i) => i.id === v.id)
        if (issue && /comments\(/.test(query)) {
          return { issue: { comments: page(db.comments.filter((c) => c.issueId === issue.id).map(({ id, body, createdAt, user }) => ({ id, body, createdAt, user }))) } }
        }
        return { issue: issue ? view(issue) : null }
      }
      case "issueCreate": {
        const issue = { id: `i${nextNumber}`, number: nextNumber++, ...v.input }
        db.issues.push(issue)
        return { issueCreate: { success: true, issue: view(issue) } }
      }
      case "issueUpdate": {
        const issue = db.issues.find((i) => i.id === v.id)
        Object.assign(issue, v.input)
        return { issueUpdate: { success: true, issue: view(issue) } }
      }
      case "commentCreate": {
        const comment = { id: `c${db.comments.length + 1}`, ...v.input, auth: db.lastAuth, createdAt: new Date(Date.now() + db.comments.length).toISOString(), user: { id: me.id, name: me.name, displayName: me.displayName } }
        db.comments.push(comment)
        return { commentCreate: { success: true, comment: { id: comment.id } } }
      }
      case "issueLabels": {
        const name = v.filter?.name?.eq
        return { issueLabels: page(db.labels.filter((l) => !name || l.name === name).map(({ id, name, teamId }) => ({ id, name, team: teamId ? { id: teamId } : null }))) }
      }
      case "issueLabelCreate": {
        const label = { id: `l${db.labels.length + 1}`, ...v.input }
        db.labels.push(label)
        return { issueLabelCreate: { success: true, issueLabel: { id: label.id, name: label.name } } }
      }
      case "workflowStateCreate": {
        const state = { id: `s-new-${db.states.length}`, position: db.states.length, ...v.input }
        db.states.push(state)
        return { workflowStateCreate: { success: true, workflowState: state } }
      }
      case "projectCreate": {
        const project = { id: `p-new-${db.projects.length}`, name: v.input.name, teamId: v.input.teamIds[0] }
        db.projects.push(project)
        return { projectCreate: { success: true, project: { id: project.id, name: project.name } } }
      }
      default: throw new Error(`fake Linear: unhandled operation "${op}"`)
    }
  }

  // A person's comment, as if typed in Linear (not through the API key).
  db.addHumanComment = (issueId, body, author = "Dana") => {
    const comment = { id: `c${db.comments.length + 1}`, issueId, body, createdAt: new Date(Date.now() + db.comments.length).toISOString(), user: { id: "u-dana", name: author, displayName: author } }
    db.comments.push(comment)
    return comment
  }
  // Files "uploaded" to Linear: url → { data, contentType }. Downloading needs the key.
  db.uploads = {}

  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith("https://uploads.linear.app/")) {
      const file = db.uploads[url]
      if (!init.headers?.Authorization) return { ok: false, status: 401, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) }
      if (!file) return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) }
      return { ok: true, status: 200, headers: new Map([["content-type", file.contentType]]), arrayBuffer: async () => file.data }
    }
    const { query, variables } = JSON.parse(init.body)
    db.lastAuth = init.headers.Authorization
    const data = handle(query, variables || {})
    return { ok: true, status: 200, json: async () => ({ data }) }
  }
  return { db, fetchImpl }
}
