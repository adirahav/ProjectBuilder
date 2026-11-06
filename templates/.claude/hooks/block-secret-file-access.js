#!/usr/bin/env node
// PreToolUse guardrail: hard-blocks any tool access to known secret files,
// regardless of which tool is used to reach them (Read, Edit, Write, Bash,
// Grep, Glob...). permissions.deny only covers the exact tool+pattern listed
// and can't see inside a Bash command string - this hook inspects the actual
// tool_input for every call, so reading a real env file via cat, Read, or
// grep is all caught the same way.
//
// Runs even when CLAUDE_PERMISSION_MODE=bypassPermissions (task-builder.js's
// default for the FE/BE/QA sub-agents) - hooks are a separate enforcement
// layer from the permission system, which is exactly why this demo relies
// on them instead of permissions.deny alone.
//
// Wired in .claude/settings.json through $CLAUDE_PROJECT_DIR, never a
// relative path: a hook command runs in the agent's current directory, and
// a relative `node .claude/hooks/...` fails with "Cannot find module" once
// the agent has cd'd into a subfolder - a non-blocking error, so every guard
// silently switched off. Confirmed live: a QA agent in backend/user-service/
// read MONGODB_URI straight out of that service's env file and wrote test
// users into the human's own database.

// Matched as a suffix fragment (not a full path), so this covers every real
// secret-bearing env file regardless of which package it lives in - the
// repo root's, each backend service's, and the frontend's - without
// hardcoding every service's path. The .example template files carry no
// real secrets and are intentionally NOT matched here.
const SECRET_PATH_FRAGMENTS = [
  '.env.development',
  '.env.production'
  // backend/.env.shared — MONGODB_URI, JWT_SECRET and the rest every service shares.
  , '.env.shared'
]
// A fragment followed by ".example" is the placeholder template, not a match.
const fragmentPattern = fragment =>
  new RegExp(fragment.toLowerCase().replace(/\./g, '\\.') + '(?!\\.example)')

// The text an Edit/Write puts INTO a file, not where it goes - checking it
// blocked any file that merely mentions a secret file's name. Confirmed live:
// setup couldn't write backend/.env.shared.example because its own comment
// names backend/.env.shared, so setup never finished and the build never
// started. Bash's `command` stays checked: there the path is in the string.
const CONTENT_KEYS = ['content', 'old_string', 'new_string', 'edits', 'new_source']

let input = ''
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  let payload
  try {
    payload = JSON.parse(input)
  } catch {
    process.exit(0)
  }

  const toolInput = payload?.tool_input ?? {}
  const haystack = JSON.stringify(toolInput, (key, value) => (CONTENT_KEYS.includes(key) ? undefined : value)).toLowerCase()

  const match = SECRET_PATH_FRAGMENTS.find(fragment => fragmentPattern(fragment).test(haystack))

  if (match) {
    console.error(`[guardrail] Blocked ${payload?.tool_name ?? 'tool'} call touching secret file: ${match}`)
    process.exit(2)
  }

  process.exit(0)
})
