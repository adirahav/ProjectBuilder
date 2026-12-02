// Read-only check of the Linear connection against the real API:
//   npm run linear-check            (run from the project root)
// Uses the key in .env.linear, lists what the setup wizard will offer
// (teams, projects, statuses, members) and the proposed status mapping.
// Changes nothing in Linear, and never prints the key.

import { LINEAR_ENV_PATH, LINEAR_TOKEN_STEPS, createLinearClient, proposeStateMapping, readLinearKeys } from "./linear-client.js"

const keys = readLinearKeys()
if (!keys.owner) {
  console.log(`No Linear key found in ${LINEAR_ENV_PATH} (looked in ${process.cwd()}).\n`)
  console.log(LINEAR_TOKEN_STEPS.join("\n"))
  process.exit(1)
}

async function check(label, key) {
  const client = createLinearClient(key)
  const me = await client.viewer()
  console.log(`✔ ${label} key works — logged in as ${me.name}${me.email ? ` <${me.email}>` : ""}`)
  return client
}

try {
  const client = await check("Owner", keys.owner)
  for (const [agent, key] of Object.entries(keys.agents)) {
    try {
      await check(`Agent "${agent}"`, key)
    } catch (e) {
      console.log(`✘ Agent "${agent}" key: ${e.message} (${e.kind})`)
    }
  }

  const teams = await client.teams()
  console.log(`\nTeams (${teams.length}):`)
  for (const team of teams) {
    console.log(`\n■ ${team.name} [${team.key}]  id=${team.id}`)
    const [projects, states, members] = await Promise.all([
      client.teamProjects(team.id),
      client.teamStates(team.id),
      client.teamMembers(team.id),
    ])
    console.log(`  Projects: ${projects.length ? projects.map((p) => p.name).join(", ") : "(none)"}`)
    console.log(`  Members:  ${members.filter((m) => m.active).map((m) => m.displayName || m.name).join(", ") || "(none)"}`)
    console.log(`  Statuses: ${[...states].sort((a, b) => a.position - b.position).map((s) => `${s.name} (${s.type})`).join(", ")}`)
    const { mapping, confirm, missing } = proposeStateMapping(states)
    const nameOf = (id) => states.find((s) => s.id === id)?.name
    console.log(`  Proposed mapping:`)
    for (const [role, id] of Object.entries(mapping)) {
      const flag = missing.includes(role) ? "  ← missing" : confirm.includes(role) ? "  ← to confirm" : ""
      console.log(`    ${role.padEnd(10)} → ${id ? nameOf(id) : "—"}${flag}`)
    }
  }
} catch (e) {
  console.log(`✘ ${e.message} (${e.kind || "error"})`)
  if (e.kind === "bad-token") console.log(`\n${LINEAR_TOKEN_STEPS.join("\n")}`)
  process.exit(1)
}
