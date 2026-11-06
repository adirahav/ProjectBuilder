#!/usr/bin/env node
// PreToolUse guardrail: every Mongoose model must pass its collection name
// as an explicit third argument, equal to the model name with a lowercase
// first letter ('Phrase' -> 'phrase', 'PasswordResetCode' -> 'passwordResetCode').
// Without it Mongoose silently auto-pluralizes ('phrases') — see
// .rule/database-rules.md and the mongoose-models-layer skill. Confirmed
// live: a Phrase model written without the third argument created a
// 'phrases' collection next to the singular ones.

// model('Name', schema[, 'collection']) or mongoose.model<Doc>('Name', ...)
const MODEL_CALL = /\bmodel\s*(?:<[^>()]*>)?\s*\(\s*['"`](\w+)['"`]\s*,\s*([\w.]+)\s*(?:,\s*['"`]([^'"`]*)['"`]\s*)?\)/g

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
  const text = [toolInput.content, toolInput.new_string].filter(Boolean).join('\n')

  for (const [call, modelName, , collection] of text.matchAll(MODEL_CALL)) {
    const expected = modelName[0].toLowerCase() + modelName.slice(1)
    if (collection !== expected) {
      console.error(`[guardrail] Blocked: ${call.replace(/\s+/g, ' ')} — pass the singular collection name as the third argument: model('${modelName}', <schema>, '${expected}'). Mongoose otherwise auto-pluralizes it.`)
      process.exit(2) // exit code 2 = block the tool call
    }
  }

  process.exit(0)
})
