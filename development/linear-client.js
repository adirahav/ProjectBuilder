// Thin client for Linear's GraphQL API: queries and mutations only, no
// orchestration decisions. task-builder.js (the tracker's Linear backend) and
// the setup wizard decide what to do; this file only knows how to ask Linear.
//
// Keys live in the project's gitignored ".env.linear" (covered by ".env.*"):
//   LINEAR_API_KEY=lin_api_...             the owner's key — required
//   LINEAR_API_KEY_FRONTEND=lin_api_...    optional, one per agent, so that
//                                          agent's comments and status changes
//                                          show up under its own Linear user
// A key is never logged, never put in an error message, and never written
// anywhere by this file.

import { existsSync, readFileSync } from "fs"

// Built, not spelled out — same convention as FIGMA_ENV_PATH.
export const LINEAR_ENV_PATH = ["", "env", "linear"].join(".")
export const LINEAR_KEY_VAR = "LINEAR_API_KEY"
// Overridable only so the engine can be run end-to-end against a local fake
// Linear in tests (development/tests/fake-linear-server.js).
const API = process.env.AGENT_HUB_LINEAR_API_URL || "https://api.linear.app/graphql"
const PAGE_SIZE = 100

// Shown by the wizard and the setup UI. The human puts the key in the file
// themselves — it is never typed into the wizard or pasted into a chat.
export const LINEAR_TOKEN_STEPS = [
  `Create a personal API key: Linear → Settings → Security & access → Personal API keys → New key.`,
  `  - Give it a name you'll recognize (e.g. "agent-hub").`,
  `  - Permissions: Read and Write. Team access: the team this project's tasks will live in.`,
  `Put it in a file named ${LINEAR_ENV_PATH} at the project root, on its own line:`,
  `  ${LINEAR_KEY_VAR}=lin_api_...`,
  `That file is gitignored, so the key is never committed. Never paste the key into the chat.`,
  `Optional: give an agent its own key (created while logged in as that agent's Linear user) so its updates appear under its name:`,
  `  ${LINEAR_KEY_VAR}_FRONTEND=lin_api_...   (one line per agent: _ORCHESTRATOR, _FRONTEND, _BACKEND, _QA, _SECURITY — the Designer needs none)`,
]

export class LinearApiError extends Error {
  // kind: "bad-token" (key missing/invalid/revoked) | "forbidden" (valid key,
  // no access to that team/entity) | "rate-limited" | "not-found" |
  // "unreachable" | "graphql" (any other API-reported error) | "error"
  constructor(kind, status, message) {
    super(message)
    this.kind = kind
    this.status = status
  }
}

// Reads every LINEAR_API_KEY* line. Agent keys come back under the agent's
// own key ("frontend", "orders-service"), the way task-builder.js names them.
export function readLinearKeys(path = LINEAR_ENV_PATH) {
  const keys = { owner: null, agents: {} }
  if (!existsSync(path)) return keys
  for (const line of readFileSync(path, "utf-8").split(/\r?\n/)) {
    const m = line.trim().match(/^LINEAR_API_KEY(?:_([A-Z0-9_]+))?\s*=\s*(.*)$/)
    if (!m) continue
    const value = m[2].trim().replace(/^["']|["']$/g, "")
    if (!value) continue
    if (m[1]) keys.agents[m[1].toLowerCase().replace(/_/g, "-")] = value
    else keys.owner = value
  }
  return keys
}

function errorKind(code, status) {
  const c = String(code || "").toUpperCase()
  if (c === "AUTHENTICATION_ERROR" || status === 401) return "bad-token"
  if (c === "FORBIDDEN" || status === 403) return "forbidden"
  if (c === "RATELIMITED" || status === 429) return "rate-limited"
  if (c === "ENTITY_NOT_FOUND" || c === "NOT_FOUND") return "not-found"
  return null
}

const ISSUE_FIELDS = `id identifier title url description priority sortOrder
  state { id name type } assignee { id name } project { id name }
  labels { nodes { id name } }`

// apiKey: the owner's key or an agent's. fetchImpl is injectable for tests.
export function createLinearClient(apiKey, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  if (!apiKey) throw new LinearApiError("bad-token", 0, `No Linear API key. Put ${LINEAR_KEY_VAR}=... in ${LINEAR_ENV_PATH}.`)

  async function request(query, variables = {}) {
    let res
    try {
      res = await fetchImpl(API, {
        method: "POST",
        // Personal API keys go in as-is — no "Bearer" prefix (that's for OAuth tokens).
        headers: { "Content-Type": "application/json", Authorization: apiKey },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      throw new LinearApiError("unreachable", 0, `Couldn't reach Linear: ${e.message}`)
    }
    let body = null
    try {
      body = await res.json()
    } catch {
      // Not JSON — fall through to the status check below.
    }
    // Linear reports most failures (bad key, rate limit) as GraphQL errors,
    // sometimes with a 200 and sometimes with a 400 — read the error code
    // first, then fall back to the HTTP status.
    const firstError = body?.errors?.[0]
    if (firstError) {
      const code = firstError.extensions?.code
      const message = firstError.extensions?.userPresentableMessage || firstError.message || "Linear returned an error."
      throw new LinearApiError(errorKind(code, res.status) || "graphql", res.status, message)
    }
    if (!res.ok) throw new LinearApiError(errorKind(null, res.status) || "error", res.status, `Linear returned HTTP ${res.status}.`)
    if (!body?.data) throw new LinearApiError("error", res.status, "Linear returned no data.")
    return body.data
  }

  // Walks a connection's pages. `pick` returns the connection from a response.
  async function all(query, variables, pick) {
    const nodes = []
    let after = null
    for (;;) {
      const conn = pick(await request(query, { ...variables, first: PAGE_SIZE, after }))
      if (!conn) throw new LinearApiError("not-found", 0, "Linear couldn't find what was asked for (it may have been deleted, or the key has no access to it).")
      nodes.push(...conn.nodes)
      if (!conn.pageInfo?.hasNextPage) return nodes
      after = conn.pageInfo.endCursor
    }
  }

  async function mutate(query, variables, field, resultKey) {
    const data = await request(query, variables)
    const payload = data[field]
    if (!payload?.success) throw new LinearApiError("graphql", 200, `Linear didn't apply ${field}.`)
    return payload[resultKey]
  }

  return {
    async viewer() {
      return (await request(`query { viewer { id name email } }`)).viewer
    },

    async teams() {
      return all(
        `query($first: Int, $after: String) { teams(first: $first, after: $after) { nodes { id key name } pageInfo { hasNextPage endCursor } } }`,
        {}, (d) => d.teams,
      )
    },

    async teamProjects(teamId) {
      return all(
        `query($id: String!, $first: Int, $after: String) { team(id: $id) { projects(first: $first, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } } } }`,
        { id: teamId }, (d) => d.team?.projects,
      )
    },

    async teamStates(teamId) {
      return all(
        `query($id: String!, $first: Int, $after: String) { team(id: $id) { states(first: $first, after: $after) { nodes { id name type position } pageInfo { hasNextPage endCursor } } } }`,
        { id: teamId }, (d) => d.team?.states,
      )
    },

    async teamMembers(teamId) {
      return all(
        `query($id: String!, $first: Int, $after: String) { team(id: $id) { members(first: $first, after: $after) { nodes { id name displayName email active } pageInfo { hasNextPage endCursor } } } }`,
        { id: teamId }, (d) => d.team?.members,
      )
    },

    // Issues in one state of one project, in the order agents should take
    // them: by priority (Urgent first, "No priority" last), then by their
    // manual order in the column.
    async issuesInState({ teamId, projectId, stateId }) {
      const issues = await all(
        `query($filter: IssueFilter, $first: Int, $after: String) { issues(filter: $filter, first: $first, after: $after) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { filter: { team: { id: { eq: teamId } }, project: { id: { eq: projectId } }, state: { id: { eq: stateId } } } },
        (d) => d.issues,
      )
      return sortForPickup(issues)
    },

    // Any IssueFilter (https://studio.apollographql.com/public/Linear-API) — every page.
    async issues(filter) {
      return all(
        `query($filter: IssueFilter, $first: Int, $after: String) { issues(filter: $filter, first: $first, after: $after) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { filter }, (d) => d.issues,
      )
    },

    async issue(id) {
      const found = (await request(`query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id })).issue
      if (!found) throw new LinearApiError("not-found", 0, `Linear issue ${id} doesn't exist (or the key has no access to it).`)
      return found
    },

    // sortOrder: position within the status column (lower = higher up).
    async createIssue({ teamId, projectId, stateId, title, description, assigneeId, sortOrder }) {
      return mutate(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { input: dropEmpty({ teamId, projectId, stateId, title, description, assigneeId, sortOrder }) },
        "issueCreate", "issue",
      )
    },

    // Only the fields passed are changed. assigneeId: null unassigns.
    // labelIds replaces the issue's whole label list.
    async updateIssue(id, { stateId, assigneeId, labelIds } = {}) {
      const input = {}
      if (stateId !== undefined) input.stateId = stateId
      if (assigneeId !== undefined) input.assigneeId = assigneeId
      if (labelIds !== undefined) input.labelIds = labelIds
      return mutate(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { id, input },
        "issueUpdate", "issue",
      )
    },

    // Every comment on an issue, oldest first.
    async issueComments(issueId) {
      const comments = await all(
        `query($id: String!, $first: Int, $after: String) { issue(id: $id) { comments(first: $first, after: $after) { nodes { id body createdAt user { id name displayName } } pageInfo { hasNextPage endCursor } } } }`,
        { id: issueId }, (d) => d.issue?.comments,
      )
      return comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    },

    // A file uploaded to Linear (a screenshot in a description or comment).
    // Those URLs need the key, so only this client can fetch them.
    async downloadFile(url) {
      let res
      try {
        res = await fetchImpl(url, { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(timeoutMs) })
      } catch (e) {
        throw new LinearApiError("unreachable", 0, `Couldn't download ${url}: ${e.message}`)
      }
      if (!res.ok) throw new LinearApiError(errorKind(null, res.status) || "error", res.status, `Linear returned HTTP ${res.status} for ${url}.`)
      return { data: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") || "" }
    },

    async createComment(issueId, body) {
      return mutate(
        `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`,
        { input: { issueId, body } },
        "commentCreate", "comment",
      )
    },

    // Labels with exactly this name — the team's own and workspace-wide ones
    // (team: null).
    async labelsNamed(name) {
      return (await request(
        `query($filter: IssueLabelFilter) { issueLabels(filter: $filter, first: 50) { nodes { id name team { id } } } }`,
        { filter: { name: { eq: name } } },
      )).issueLabels.nodes
    },

    async createLabel({ teamId, name, color }) {
      return mutate(
        `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id name } } }`,
        { input: { teamId, name, color } },
        "issueLabelCreate", "issueLabel",
      )
    },

    async createState({ teamId, name, type, color = "#f2c94c" }) {
      return mutate(
        `mutation($input: WorkflowStateCreateInput!) { workflowStateCreate(input: $input) { success workflowState { id name type position } } }`,
        { input: { teamId, name, type, color } },
        "workflowStateCreate", "workflowState",
      )
    },

    async createProject({ teamId, name }) {
      return mutate(
        `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { success project { id name } } }`,
        { input: { name, teamIds: [teamId] } },
        "projectCreate", "project",
      )
    },
  }
}

function dropEmpty(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ""))
}

// Linear priority: 0 = none, 1 = urgent … 4 = low. "None" goes last, not first.
export function sortForPickup(issues) {
  const rank = (p) => (p ? p : 5)
  return [...issues].sort((a, b) => rank(a.priority) - rank(b.priority) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
}

// The statuses the engine moves issues through. Each is mapped to one of the
// team's own workflow state ids during setup.
export const STATE_ROLES = ["backlog", "ready", "inProgress", "inReview", "done", "blocked", "canceled"]
export const REQUIRED_STATE_ROLES = ["backlog", "ready", "inProgress", "done"]

// A first guess at the mapping from the team's states, for the human to
// confirm. Linear's fixed state `type` settles most roles; names only break
// ties. Returns:
//   mapping — role → state id, or null when nothing fits
//   confirm — roles the human must look at: "ready" and "blocked" always
//             (Linear has no type for either), plus any role where several
//             states fit and one was picked
//   missing — roles left null (the wizard offers to create "ready"/"blocked")
export function proposeStateMapping(states) {
  const byPosition = [...states].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  const ofType = (type) => byPosition.filter((s) => s.type === type)
  const named = (list, re) => list.find((s) => re.test(s.name))
  const mapping = {}
  const confirm = new Set(["ready", "blocked"])

  function pick(role, candidates, preferred) {
    if (!candidates.length) {
      mapping[role] = null
      return
    }
    const choice = (preferred && named(candidates, preferred)) || candidates[0]
    mapping[role] = choice.id
    if (candidates.length > 1) confirm.add(role)
  }

  pick("backlog", ofType("backlog"), /backlog/i)

  const unstarted = ofType("unstarted")
  const readyMatch = named(unstarted, /ready|agent/i)
  mapping.ready = readyMatch ? readyMatch.id : null

  const started = ofType("started")
  const blockedMatch = named(byPosition.filter((s) => s.type !== "completed" && s.type !== "canceled"), /block/i)
  mapping.blocked = blockedMatch ? blockedMatch.id : null
  const reviewMatch = named(started, /review/i)
  mapping.inReview = reviewMatch ? reviewMatch.id : null
  if (reviewMatch) confirm.add("inReview")
  // In Progress: a "started" state that isn't the review or blocked one.
  pick("inProgress", started.filter((s) => s.id !== mapping.inReview && s.id !== mapping.blocked), /progress/i)

  pick("done", ofType("completed"), /done|complete/i)
  pick("canceled", ofType("canceled"), /cancel/i)

  const missing = STATE_ROLES.filter((role) => !mapping[role])
  return { mapping, confirm: STATE_ROLES.filter((role) => confirm.has(role)), missing }
}
