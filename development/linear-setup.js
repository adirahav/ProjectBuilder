// Linear setup shared by the terminal wizard (setup-wizard.js), the browser
// wizard (dev-server.js), and the standalone remap command:
//   node <agent-hub>/development/linear-setup.js
// which rewrites orchestrator.config.json's "linear" block for a project
// that already exists (e.g. after a status was renamed or removed in Linear).
//
// What it decides, and where it ends up (no secrets — the key stays in
// .env.linear):
//   linear: {
//     teamId, teamKey, teamName, projectId, projectName,
//     states:  { backlog, ready, inProgress, inReview, done, blocked, canceled } → state ids
//     members: { owner, orchestrator, frontend, backend, qa, security } → user ids
//   }

import { existsSync, readFileSync, writeFileSync } from "fs"
import { resolve } from "path"
import { createInterface } from "readline"
import { fileURLToPath } from "url"
import {
  LINEAR_ENV_PATH,
  LINEAR_TOKEN_STEPS,
  REQUIRED_STATE_ROLES,
  STATE_ROLES,
  createLinearClient,
  proposeStateMapping,
  readLinearKeys,
} from "./linear-client.js"

// Every role the engine moves an issue through must be set, not just the
// ones Linear's types settle — the engine needs a Review and a Blocked
// column to stop in.
export const SETUP_REQUIRED_STATE_ROLES = [...REQUIRED_STATE_ROLES, "inReview", "blocked"]

export const STATE_ROLE_LABELS = {
  backlog: "Backlog — new tasks wait here; agents never take them",
  ready: "Ready for agents — the green light: agents take tasks only from here",
  inProgress: "In progress — an agent is working on it",
  inReview: "In review — finished, waiting for your approval",
  done: "Done",
  blocked: "Blocked — waiting for an answer from you",
  canceled: "Canceled (optional)",
}

// What "create it" makes for a role the board doesn't have yet.
export const CREATABLE_STATES = {
  backlog: { name: "Backlog", type: "backlog", color: "#bec2c8" },
  ready: { name: "Ready for Agents", type: "unstarted", color: "#26b5ce" },
  inReview: { name: "In Review", type: "started", color: "#0f783c" },
  blocked: { name: "Blocked", type: "started", color: "#eb5757" },
}

export const CREATE = "__create__"
export const NEW_PROJECT = "__new__"

// Which Linear user each agent works as. Every backend service shares
// "backend" (the services themselves are only named later in setup). No
// Designer: it runs once before the first task, never on a Linear issue,
// so it's never assigned and never comments.
export function memberRoles() {
  return ["owner", "orchestrator", "frontend", "backend", "qa", "security"]
}

export const MEMBER_ROLE_LABELS = {
  owner: "You (the owner) — tasks waiting for your approval or answer are assigned here",
  orchestrator: "Orchestrator agent",
  frontend: "Frontend agent",
  backend: "Backend agents (every service)",
  qa: "QA agent",
  security: "Security agent",
}

// The key file must be gitignored before the human creates it — the project
// may already be a git repo whose .gitignore doesn't cover it yet. Adds the
// line itself; returns null when covered, else what the human has to do
// (only when .gitignore can't be written).
export function ensureKeyFileIgnored({ gitignorePath = ".gitignore", keyFile = LINEAR_ENV_PATH } = {}) {
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf-8") : ""
  const lines = existing.split(/\r?\n/).map((l) => l.trim())
  const covered = lines.includes(keyFile) || lines.includes(".env.*") || lines.includes(`/${keyFile}`)
  if (covered && !lines.includes(`!${keyFile}`)) return null
  try {
    const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
    writeFileSync(gitignorePath, `${existing}${separator}\n# Linear API key — never committed (added by agent-hub)\n${keyFile}\n`, "utf-8")
    return null
  } catch (e) {
    return `Couldn't add ${keyFile} to .gitignore (${e.message}). Add this line to the project's .gitignore yourself before creating the key file, so the key is never committed: ${keyFile}`
  }
}

// Owner key check + who it belongs to. Returns { ok, viewer } or { ok: false, kind, message, steps },
// plus gitignoreWarning when the key file couldn't be made gitignored.
export async function checkLinearKey({ path = LINEAR_ENV_PATH, fetchImpl, gitignorePath = ".gitignore" } = {}) {
  // Only for the real key file in the project folder (tests pass their own path).
  const gitignoreWarning = (path === LINEAR_ENV_PATH && ensureKeyFileIgnored({ gitignorePath })) || undefined
  const keys = readLinearKeys(path)
  if (!keys.owner) return { ok: false, kind: "missing", message: `No ${path} file with LINEAR_API_KEY=... in this project yet.`, steps: LINEAR_TOKEN_STEPS, gitignoreWarning }
  try {
    const viewer = await createLinearClient(keys.owner, { fetchImpl }).viewer()
    return { ok: true, viewer, gitignoreWarning }
  } catch (e) {
    return { ok: false, kind: e.kind || "error", message: e.message, steps: e.kind === "bad-token" ? LINEAR_TOKEN_STEPS : null, gitignoreWarning }
  }
}

// Everything the wizard shows for one team, plus a first guess for each choice.
export async function loadTeamDetails(client, teamId, { viewerId = null, designerAgent = false } = {}) {
  const [projects, states, members] = await Promise.all([
    client.teamProjects(teamId),
    client.teamStates(teamId),
    client.teamMembers(teamId),
  ])
  const sortedStates = [...states].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  const activeMembers = members.filter((m) => m.active !== false)
  const proposal = proposeStateMapping(sortedStates)
  // Offer "create it" instead of leaving a creatable role empty.
  for (const role of proposal.missing) if (CREATABLE_STATES[role]) proposal.mapping[role] = CREATE
  const memberGuess = {}
  for (const role of memberRoles({ designerAgent })) {
    if (role === "owner") {
      memberGuess.owner = activeMembers.some((m) => m.id === viewerId) ? viewerId : activeMembers[0]?.id || null
      continue
    }
    // A member named after the role ("Frontend Agent", "qa-bot") is the likely pick.
    const re = new RegExp(role === "qa" ? "\\bqa\\b" : role, "i")
    memberGuess[role] = activeMembers.find((m) => re.test(`${m.name} ${m.displayName} ${m.email}`))?.id || null
  }
  return { projects, states: sortedStates, members: activeMembers, proposal, memberGuess }
}

// Checks a choice before anything is created in Linear. Returns an error
// message, or null when it's complete.
export function validateLinearChoice(choice, { designerAgent = false } = {}) {
  if (!choice?.teamId) return "Choose the Linear team."
  if (!choice.projectId) return "Choose the Linear project (or create a new one)."
  const states = choice.states || {}
  for (const role of SETUP_REQUIRED_STATE_ROLES) {
    if (!states[role]) return `Choose the Linear status for "${STATE_ROLE_LABELS[role]}".`
  }
  const used = new Map()
  for (const role of SETUP_REQUIRED_STATE_ROLES) {
    const id = states[role]
    if (id === CREATE) continue
    if (used.has(id)) return `"${STATE_ROLE_LABELS[used.get(id)].split(" — ")[0]}" and "${STATE_ROLE_LABELS[role].split(" — ")[0]}" can't be the same Linear status — the agents tell the stages apart by status.`
    used.set(id, role)
  }
  if (!choice.members?.owner) return "Choose which Linear user is you (the owner)."
  for (const role of memberRoles({ designerAgent })) {
    if (role !== "owner" && !choice.members?.[role]) return `Choose the Linear user for the ${MEMBER_ROLE_LABELS[role]}.`
  }
  return null
}

// Creates whatever the choice asks to create (project, missing statuses) and
// returns the "linear" config block. Re-running it never creates duplicates:
// a project or status with the same name already in the team is reused.
export async function applyLinearSetup(client, choice, { projectName = "", designerAgent = false } = {}) {
  const problem = validateLinearChoice(choice, { designerAgent })
  if (problem) throw new Error(problem)

  const teams = await client.teams()
  const team = teams.find((t) => t.id === choice.teamId)
  if (!team) throw new Error("That Linear team no longer exists, or the key has no access to it.")

  let project
  if (choice.projectId === NEW_PROJECT) {
    const name = (choice.newProjectName || projectName || "").trim()
    if (!name) throw new Error("Give the new Linear project a name.")
    const existing = (await client.teamProjects(team.id)).find((p) => p.name.toLowerCase() === name.toLowerCase())
    project = existing || (await client.createProject({ teamId: team.id, name }))
  } else {
    project = (await client.teamProjects(team.id)).find((p) => p.id === choice.projectId)
    if (!project) throw new Error("That Linear project no longer exists in this team.")
  }

  const teamStates = await client.teamStates(team.id)
  const states = {}
  for (const role of STATE_ROLES) {
    const value = choice.states?.[role]
    if (!value) continue
    if (value === CREATE) {
      const spec = CREATABLE_STATES[role]
      if (!spec) throw new Error(`The "${role}" status can't be created automatically — choose an existing one.`)
      const existing = teamStates.find((s) => s.name.toLowerCase() === spec.name.toLowerCase())
      states[role] = (existing || (await client.createState({ teamId: team.id, ...spec }))).id
    } else {
      if (!teamStates.some((s) => s.id === value)) throw new Error(`A chosen status for "${role}" no longer exists in the team.`)
      states[role] = value
    }
  }

  const teamMembers = await client.teamMembers(team.id)
  const members = {}
  for (const [role, userId] of Object.entries(choice.members || {})) {
    if (!userId) continue
    if (!teamMembers.some((m) => m.id === userId)) throw new Error(`The Linear user chosen for "${role}" isn't a member of the team.`)
    members[role] = userId
  }

  return { teamId: team.id, teamKey: team.key, teamName: team.name, projectId: project.id, projectName: project.name, states, members }
}

// ─── Terminal flow ────────────────────────────────────────────────────────────
// `io` = { ask(prompt) → string, choose(prompt, labels) → index }. Loops on
// the key until it works, then walks team → project → statuses → users.
export async function runLinearSetupInTerminal(io, { projectName = "", designerAgent = false, fetchImpl } = {}) {
  // Before the human creates the file, so it's never committed.
  const ignoreProblem = ensureKeyFileIgnored()
  console.log("\nLinear needs an API key. It goes in a file — never type or paste it here:")
  for (const line of LINEAR_TOKEN_STEPS) console.log(`  ${line}`)
  if (ignoreProblem) console.log(`\n  ⚠ ${ignoreProblem}`)
  let check
  for (;;) {
    await io.ask(`\nPress Enter once ${LINEAR_ENV_PATH} is saved in ${process.cwd()} ... `)
    check = await checkLinearKey({ fetchImpl })
    if (check.ok) break
    console.log(`  ✘ ${check.message}`)
  }
  console.log(`  ✔ Connected to Linear as ${check.viewer.name}.`)
  const client = createLinearClient(readLinearKeys().owner, { fetchImpl })

  const teams = await client.teams()
  if (!teams.length) throw new Error("This key can't see any Linear team — give it access to the team the tasks will live in.")
  const team = teams[await io.choose("Linear team for this project's tasks:", teams.map((t) => `${t.name} [${t.key}]`))]
  const details = await loadTeamDetails(client, team.id, { viewerId: check.viewer.id, designerAgent })

  const newLabel = `Create a new project named "${projectName || "(project name)"}"`
  const projectIdx = await io.choose("Linear project:", [...details.projects.map((p) => p.name), newLabel])
  const projectId = projectIdx < details.projects.length ? details.projects[projectIdx].id : NEW_PROJECT
  let newProjectName = projectName
  if (projectId === NEW_PROJECT && !newProjectName) newProjectName = (await io.ask("  New project name: ")).trim()

  const states = { ...details.proposal.mapping }
  const stateName = (id) => (id === CREATE ? "(create it)" : details.states.find((s) => s.id === id)?.name || "—")
  console.log("\nHow your board's statuses map to the stages the agents move tasks through:")
  for (const role of STATE_ROLES) console.log(`  ${STATE_ROLE_LABELS[role].split(" — ")[0].padEnd(18)} → ${stateName(states[role])}`)
  const keep = (await io.choose("Use this mapping?", ["Yes", "No — let me choose each one"])) === 0
  for (const role of STATE_ROLES) {
    const mustAsk = !keep || (!states[role] && SETUP_REQUIRED_STATE_ROLES.includes(role))
    if (!mustAsk) continue
    const options = details.states.map((s) => ({ id: s.id, label: `${s.name} (${s.type})` }))
    if (CREATABLE_STATES[role]) options.push({ id: CREATE, label: `Create "${CREATABLE_STATES[role].name}"` })
    if (!SETUP_REQUIRED_STATE_ROLES.includes(role)) options.push({ id: null, label: "None" })
    states[role] = options[await io.choose(STATE_ROLE_LABELS[role], options.map((o) => o.label))].id
  }

  const members = {}
  const memberLabels = details.members.map((m) => `${m.displayName || m.name}${m.email ? ` <${m.email}>` : ""}`)
  console.log("\nWhich Linear user each one works as (tasks are assigned to them as they move):")
  for (const role of memberRoles({ designerAgent })) {
    const guess = details.members.findIndex((m) => m.id === details.memberGuess[role])
    const hint = guess !== -1 ? ` [suggested: ${memberLabels[guess]}]` : ""
    members[role] = details.members[await io.choose(`${MEMBER_ROLE_LABELS[role]}${hint}`, memberLabels)].id
  }

  const choice = { teamId: team.id, projectId, newProjectName, states, members }
  const block = await applyLinearSetup(client, choice, { projectName: newProjectName, designerAgent })
  console.log(`  ✔ Linear ready: team ${block.teamName}, project ${block.projectName}.`)
  console.log(`  Tip: turn on auto-archive for completed issues (Linear → team settings → Workflow), so finished tasks don't count against the free plan's issue limit.`)
  return block
}

// ─── Standalone: remap an existing project ────────────────────────────────────
async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = (prompt) => new Promise((resolve) => rl.question(prompt, resolve))
  const io = {
    ask,
    async choose(prompt, labels) {
      const list = labels.map((l, i) => `  ${i + 1}) ${l}`).join("\n")
      for (;;) {
        const idx = Number((await ask(`\n${prompt}\n${list}\n> `)).trim()) - 1
        if (Number.isInteger(idx) && idx >= 0 && idx < labels.length) return idx
        console.log(`Please enter a number from 1 to ${labels.length}.`)
      }
    },
  }
  const configPath = "orchestrator.config.json"
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf-8")) : {}
  try {
    const linear = await runLinearSetupInTerminal(io, {
      projectName: config.linear?.projectName || "",
      designerAgent: config.designSource === "DESIGNER_AGENT",
    })
    writeFileSync(configPath, JSON.stringify({ ...config, linearEnabled: true, linear }, null, 2) + "\n", "utf-8")
    console.log(`Saved to ${configPath}.`)
  } catch (e) {
    console.log(`✘ ${e.message}`)
    process.exitCode = 1
  } finally {
    rl.close()
  }
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isEntryPoint) main()
