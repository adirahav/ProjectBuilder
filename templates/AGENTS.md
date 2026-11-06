# Agent Instructions

<!--
TEMPLATE — this file is nearly project-agnostic already. Confirm the directory names below match this project's convention ({{RULES_DIR}}, {{DOCS_DIR}}) and adjust if different.
Delete this comment block once confirmed.
-->

## Security
- Never commit or expose secrets (tokens, API keys, passwords, cluster credentials, secret values).

## Coding Style
- Follow the repository coding style defined in `.rule/coding-rules.md`.

## Naming Conventions
- Follow as defined in `.rule/naming-rules.md`.

## Glossary and Terms
- Use canonical domain terms from `.doc/glossary.md`.
- Keep new shared terms documented there before broad usage.

## Architecture and Database Docs
- Architecture overview: `.doc/architecture.md`.
- Database schema, external identity (uuid vs `_id`), and RBAC rules: `.rule/database-rules.md`.
- Keep these docs updated when API routes, auth/org boundaries, or schema/migrations change.

## API Docs
- `docs/api-contract/api-contract.<service>.yaml` — the contract: what goes in and out (OpenAPI).
- `docs/api-behavior/api-behavior.<service>.md` — what happens in between: auth, side effects, business rules, failure and concurrency, one `### METHOD /path` section per contract endpoint. Behavior, never a retelling of the code.
- Both change in the same change as the endpoint they describe.

## Planning
- Follow as defined in `.rule/planning-rules.md`.

## Versioning
- Follow as defined in `.rule/versioning-rules.md`.

## Product Definition
- Follow as defined in `.doc/product-definition.md`.

## Error Handling
- Follow as defined in `.rule/error-handling-rules.md`.

## Testing
- Follow as defined in `.rule/testing-rules.md`.

## UI and Styling
- UI-specific guidance: `.rule/ui-rules.md`.
- CSS and styling guidance: `.rule/style-rules.md`.
