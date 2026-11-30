//
// Orchestrator runs (no CLAUDE_AGENT_ROLE set) and interactive sessions are
// left unrestricted by this hook on purpose.
//
// TEMPLATE — only relevant if Part 1 Q9 says this project uses the
// multi-agent build workflow (agents/*/CLAUDE.md). If single-agent, this
// whole file (and its wiring in .claude/settings.json) should be deleted
// along with the agents/ directory.
// ALLOWED_WRITE_PREFIXES below encodes two things from Part 1:
//   - one entry per agent role actually used (Q9) — drop roles that don't apply.
//   - each role's prefixes must match the real backend topology (Q7): a single
//     backend/ folder for a monolith, or one prefix per microservice directory
//     (e.g. 'backend/user-management-service/') if multiple services exist,
//     so a backend agent scoped to one service can't write into another's.
//     Each service's entry also gets its own contract as an exact file,
//     'docs/api-contract/api-contract.<service>.yaml' — never the whole
//     docs/api-contract/ folder.
// Ask the user: "What are the final agent roles and their exact write-scoped directories?"
// Delete this comment block once confirmed.

import path from 'node:path'

const ALLOWED_WRITE_PREFIXES = {
  orchestrator:          ['.plan/'],
  // The orchestrator's docs fixes in a verification fix round — the only
  // writer of these files, which no implementing agent may touch.
  docs:                  ['.doc/', '.rule/', 'AGENTS.md', 'docs/agent-reports/'],
  // Only present if Part 1 Q9's design source is "Designer agent" — drop
  // this entry (and delete agents/designer/) otherwise, per that file's own
  // TEMPLATE comment block.
  designer:              ['docs/design/'],
  // The one backend file the frontend owns: the UI phrases it uses (see
  // .rule/ui-rules.md → UI Text) — an exact file, not a folder prefix.
  frontend:              ['frontend/', 'docs/api-contract/', 'docs/agent-reports/', 'backend/phrases-service/api/data/phrases.json'],
  // docs/data-model.md: the schema diagram backend keeps in sync (agents/backend/CLAUDE.md Step 3).
  // docs/api-behavior/: what each endpoint does beyond its contract (Step 4b).
  // docs/api-contract/: per service, only its own contract file (see above).
  backend:               ['backend/', 'docs/agent-reports/', 'docs/data-model.md', 'docs/api-behavior/', 'docs/api-contract/'],
  // tests/e2e/ holds QA's live smoke check (agents/qa/CLAUDE.md Step 6b).
  qa:                    ['tests/e2e/', 'docs/agent-reports/'],
  security:              ['docs/tests/security/', 'docs/agent-reports/'],
}

// Folders where a role may write test files only (*.test.ts / *.test.tsx /
// *.spec.ts …), never the source next to them. QA owns unit tests under
// frontend/ and backend/ (agents/qa/CLAUDE.md → "Allowed") but must not
// touch feature code, so a plain prefix in ALLOWED_WRITE_PREFIXES would be
// too wide. Confirmed live: QA was blocked from frontend/src/shell.test.ts,
// which its own instructions and the plan assigned to it.
const ALLOWED_TEST_FILE_PREFIXES = {
  qa:                    ['frontend/', 'backend/'],
}
const TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[jt]sx?$/

let input = ''
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  const role = process.env.CLAUDE_AGENT_ROLE
  const allowedPrefixes = role && ALLOWED_WRITE_PREFIXES[role]
  if (!allowedPrefixes) {
    process.exit(0) // no role set (orchestrator / interactive) - not this hook's job
  }

  let payload
  try {
    payload = JSON.parse(input)
  } catch {
    process.exit(0)
  }

  const rawPath = payload?.tool_input?.file_path ?? ''
  if (!rawPath) {
    process.exit(0)
  }

  // tool_input.file_path is absolute. Resolve it relative to the repo root
  // before comparing against the relative ALLOWED_WRITE_PREFIXES below —
  // comparing an absolute path against a relative prefix like "frontend/"
  // via startsWith() never matches. The root is CLAUDE_PROJECT_DIR, not
  // process.cwd(): the hook runs in the agent's current directory, which is
  // wherever its last `cd` left it (e.g. backend/user-service/).
  const repoRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const filePath = path.relative(repoRoot, rawPath).replace(/\\/g, '/').replace(/^\.\//, '')

  const testPrefixes = ALLOWED_TEST_FILE_PREFIXES[role] ?? []
  const isAllowed = allowedPrefixes.some(prefix => filePath.startsWith(prefix))
    || (TEST_FILE_PATTERN.test(filePath) && testPrefixes.some(prefix => filePath.startsWith(prefix)))
  if (!isAllowed) {
    const testNote = testPrefixes.length ? `; test files only under: ${testPrefixes.join(', ')}` : ''
    console.error(
      `[guardrail] "${role}" agent tried to write outside its allowed paths: "${filePath}". ` +
      `Allowed: ${allowedPrefixes.join(', ')}${testNote}`
    )
    process.exit(2)
  }

  process.exit(0)
})
