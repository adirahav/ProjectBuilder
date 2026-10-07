# UI Rules

<!--
TEMPLATE — fill during project setup. Placeholders:
  {{TOAST_LIBRARY}}, {{ICON_LIBRARY}}, {{ANIMATION_LIBRARY}}, {{CONTESTED_ENTITY}}
Ask the user: "Which UI libraries do you standardize on for toasts/icons/animation?"
Delete this comment block once filled.
-->

## Purpose
- Define default UI libraries for common interface elements.

## Library Choices
- Use `{{TOAST_LIBRARY}}` for toast messages.
- Use `{{ICON_LIBRARY}}` for icons.
- Use `{{ANIMATION_LIBRARY}}` for animations and transitions.

## UI Text — phrases from the DB (mandatory, every project)
Every user-facing string — labels, buttons, titles, placeholders, empty states, toasts, validation messages, `aria-label`s — comes from the `phrase` collection owned by `phrases-service` (schema and seeding: `.rule/database-rules.md` → Phrases). This holds even for a single-language app: text is data, editable in the DB without a deploy. **No user-facing string is ever hardcoded in JSX or in a service.**

- **Lookup:** components read text through `t('<key>')` from `frontend/src/hooks/usePhrases.ts`; loading/caching lives in `frontend/src/services/phrases.service.ts`. Keys follow `.rule/naming-rules.md` → Phrase Keys.
- **Fetch:** `GET /api/phrases?lang=<code>` (public, no auth — the splash screen needs it before login) returns `{ phrases: { [key]: string } }` for that one language.
- **Cache:** only the current language is stored, in `localStorage` under `phrases.<lang>` as `{ fetchedAt: <epoch ms>, phrases: {...} }` (on a native build, the same value through the native storage wrapper in `util.service.ts`). On app start: no cache, or `fetchedAt` older than 24 hours → fetch and replace it; otherwise use the cache with no request.
- **Stale cache vs. offline:** if a refresh fails and an older cache exists, keep using it — never blank the UI because the phrases request failed.
- **Missing key:** if `t()` is asked for a key the cache doesn't have (e.g. a phrase added after the cache was written), trigger one background refetch per page load regardless of the 24-hour window. Until it arrives (or if the key truly doesn't exist), render the key itself and log `console.warn('[PHRASES] missing key: <key>')` — a visible key is an easy-to-spot bug; an empty string is not.
- **First load:** before phrases exist at all (first visit, empty cache), the splash/loading screen shows only its visual loader, no text — the text itself is what's loading.
- **Current language:** the project's primary language (Part 1's language answer) as an ISO 639-1 code (e.g. `he`), unless the app offers a language switch — switching changes `<lang>` and loads that language's cache entry.
- **Adding a phrase:** any new user-facing text means a new entry in `backend/phrases-service/api/data/phrases.json` (`{ "<key>": { "<lang>": "<text>" } }`) in the same change that uses it — see `agents/frontend/CLAUDE.md`.

## Usage Notes
- Keep notifications concise and action-oriented — especially for any action on `{{CONTESTED_ENTITY}}` (e.g. "Item approved", "That item was just taken — pick another").
- Reuse icon names consistently across similar features (e.g. one consistent icon per status value across every view that shows it).
- Prefer `{{ANIMATION_LIBRARY}}` variants and transitions over CSS animations for interactive elements — this applies especially to any high-traffic, status-driven view, where state changes should animate rather than snap instantly.
