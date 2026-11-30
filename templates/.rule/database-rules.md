# Database Rules

<!--
TEMPLATE — fill during project setup. Placeholders:
  {{PROJECT_NAME}}, {{SERVICES_AND_PORTS}}, {{ENTITIES}}, {{MODEL_OWNERSHIP}}
  {{ROLE_NAME}}, {{ROLES_LIST}}, {{PERMISSION_KEYS}} — every project has these; a fixed two-role app still fills them in, just with a short list
  {{CONTESTED_ENTITY}}, {{STATUS_VALUES}}, {{STATUS_TRANSITIONS}} — if a contested entity exists
  {{REQUIRED_INDEXES}}
Ask the user: "What are your core data entities and their key fields?" "Is there a stateful/contested entity requiring atomic concurrency-safe transitions?" "What roles does this product have, and what does each one grant?" — never "do you need role-based permissions" framed as opt-in; every project gets the `roles`/`permissions` collection shape below regardless of how few roles it has.
Delete this comment block once filled.
-->

## Purpose
- Define database source-of-truth expectations, migration behavior, and bootstrap guidance.
- Project: {{PROJECT_NAME}} — one-line description of the domain.

## Source of Truth
- Mongoose models are the source of truth for collection structure and validation.
- `api/scripts/seed.ts` (per-service, run via `npm run seed`) is a standalone bootstrap script: idempotent upserts of reference data (e.g. roles/permissions, if used). It never touches core business-entity data.

## Identity — internal `_id`, external `uuid` (fixed, every collection)
A fixed architecture rule, not a per-project choice: never ask about it, and never deviate unless the human explicitly asks for something else.

**Two identities, two worlds:**
- `_id` (Mongo ObjectId) — **internal only.** Used for every reference between collections and for querying. Never serialized to a client, never accepted from one.
- `uuid` (String, `crypto.randomUUID()`, required, unique, indexed) — **external only.** The only identity a client ever sees or sends, exposed as `id` in every API response, used in every URL param and request body.

**References between collections are ALWAYS `_id`.** A field that points at another document (`userId`, `mazeId`, ...) is `ObjectId`, holding that document's `_id` — never its `uuid`, never any other field. This holds across services too: a reference to another service's entity is still that entity's `_id`, stored as a plain ObjectId (no populate across databases).
- Wrong: `mazeId: "d44069d8-9d63-…"` (the maze's uuid stored as a reference).
- Right: `mazeId: ObjectId("6714…")` (the maze's `_id`).

**At the API boundary, translate — in both directions:**
- **In:** a client sends uuids. Resolve each to its `_id` before any query or write — `Model.findOne({ uuid })` for this service's own entities. Never store or query by a client's uuid as a reference.
- **Out:** a response never contains an `_id`. The entity's own identity goes out as `id` (its uuid); a reference field goes out as the referenced entity's uuid (`mazeId: "<maze uuid>"`), resolved from the stored `_id`.
- Enforce the entity's own `_id`→`id` mapping at the schema level (`toJSON` transform: drop `_id`/`__v`, rename `uuid` → `id`) — never rely on every controller remembering it. See the `mongoose-models-layer` skill.

**Across services — the owning service resolves, internally:** another service can't look up an entity it doesn't own, so the owning service exposes two **internal-only** endpoints for each entity other services reference:
- `GET /internal/<entity>/by-uuid/:uuid` → `{ _id }` — uuid → `_id`, used on the way **in** (before storing a reference).
- `POST /internal/<entity>/uuids` with `{ ids: [<_id>, ...] }` → `{ "<_id>": "<uuid>", ... }` — `_id` → uuid in one batch, used on the way **out** (before responding).
- `/internal/**` is service-to-service only: the gateway never proxies it, and services call each other directly by their internal URLs.

## Core Collections
List every collection here, one subsection per entity in {{ENTITIES}}, following this shape:

### <entity>  *(owned by <service>)* — collection name is the entity name lowercased and singular (`User` -> `user`, never `users`); pass it as the explicit third argument to `model(...)` (see `mongoose-models-layer` skill) since Mongoose otherwise auto-pluralizes
- `_id` — ObjectId (auto-generated, internal only — never sent to clients)
- `uuid` — String (auto-generated, unique, indexed — this is the `id` clients see)
- `<other>Id` — ObjectId, the referenced document's `_id` (never its uuid) — one per reference
- ...domain fields...
- `createdAt` — Date, default: Date.now
- `deletedAt` — Date, default: null (soft delete — omit if this entity isn't soft-deleted)

If a contested entity exists, describe its status field here:
### {{CONTESTED_ENTITY}}
- `status` — String, required, enum: {{STATUS_VALUES}}, default: `<initial value>`
- Other fields tracking who/what triggered the current state (e.g. requester info, timestamps, who last modified it).

## Status Rules (fill in if {{CONTESTED_ENTITY}} exists)
- `status` must always be one of the canonical values above — never store any other string.
- Valid transitions (enforced in the owning service's `<entity>.service.ts`, not just at the DB layer): {{STATUS_TRANSITIONS}}
- **Concurrency:** any transition away from the "available"/initial state must use an atomic, condition-checked update (e.g. Mongoose `findOneAndUpdate({ _id, status: '<expected>' }, { $set: { status: '<next>', ... } })`) so two simultaneous requests for the same resource can't both succeed. Never read-then-write the status in two separate steps. See `resource-concurrency-layer` skill for the full pattern.

## Phrases (UI text — always present, owned by `phrases-service`)
Every project has a `phrases-service` holding all user-facing text, even a single-language app (frontend usage: `.rule/ui-rules.md` → UI Text). It's a regular backend service behind the gateway; only its one read endpoint is public.

### phrase  *(owned by phrases-service)*
```json
{ "_id": ObjectId, "key": "splash_loading", "value": { "he": "טוען... אנא המתן" } }
```
- `key` — String, required, unique, indexed. Format per `.rule/naming-rules.md` → Phrase Keys.
- `value` — Map of String: ISO 639-1 language code → text. A single-language project still uses the map, with one entry.
- Collection name `phrase` — singular like every other collection, not one of the exceptions below: `model('Phrase', phraseSchema, 'phrase')`, never `phrases`.
- **Exceptions to this file's general rules, on purpose:** no `uuid` (clients never see a phrase's identity — only its `key`, which is already unique and stable), no `createdAt`, and no soft delete (a phrase that's no longer used is simply deleted).
- **API:** `GET /api/phrases?lang=<code>` → `{ phrases: { [key]: string } }` with each phrase's text in that language, falling back to the project's primary language when a phrase has no translation for it. The gateway lets this one route through **without** JWT verification — it's needed before login.
- **Seeding:** `backend/phrases-service/api/data/phrases.json` (`{ "<key>": { "<lang>": "<text>" } }`) is loaded on every service start, inserting only keys that don't exist yet (`updateOne({ key }, { $setOnInsert: { key, value } }, { upsert: true })`). The DB is the source of truth: a text edited in the DB is never overwritten by the file. Changing an existing phrase's text or adding a language to it means a DB update (a migration script, per Migration Rules below), not an edit to the file.

## Roles & Permissions (RBAC — always present, even for a fixed, small role set)
Every project has this, unconditionally — never a single `role: String` enum field and never deleted as "not needed here." A project with exactly two fixed roles and one with a full admin permission matrix use the exact same shape below; the only thing that varies per project is how many roles/permissions actually get seeded, never whether these collections exist at all. Confirmed live: a project skipped this (plain `role: String`, no `roles`/`permissions` collections) because its role set looked simple and fixed at setup time — and simple, fixed role sets are exactly the ones most likely to stop being fixed later (a second role added to an account, an admin-only feature added after launch), which is a real schema migration under the single-string design and a pure data change (seed a new role/permission document) under this one.
- List the roles here: {{ROLES_LIST}} (as few as two is fine — this section's shape doesn't scale with how many there are).
- An account's `roles` field is an **array** of role keys, never a single string — even a project where every account genuinely has exactly one role today still uses `roles: [String]` with one entry, so adding a second role to an account later is a data change, not a schema/migration change.
- `role` and `permission` are real collections (singular names, per this file's own naming convention above — not a hardcoded enum/constant), each document with its own `uuid` per the External Identity rule above:
  - `role`: `key` (String, unique, e.g. `"owner"`), `name` (display label), `permissionKeys` (array of permission keys this role grants).
  - `permission`: `key` (String, unique, `<category>:<action>` shape — e.g. {{PERMISSION_KEYS}}), `description`.
- The seed script must create baseline role/permission documents on first run — the app should never start with zero roles defined, regardless of how few roles the product has.
- List which routes remain fully public — the permission system governs everything else, not just admin-only routes; a project with only two roles still checks membership in `roles`/looks up `permissionKeys`, it just has a short list to check against.

## Migration Rules
- Migrations are managed via Mongoose model changes.
- Additive changes (new fields) are preferred over destructive ones.
- Migration scripts live in `scripts/migrations/` and must be idempotent.
- When backfilling existing documents, use a dedicated migration script.

## Bootstrap
- The seed script upserts reference data — core business-entity collections start empty and are created only through the app itself.
- Required indexes: {{REQUIRED_INDEXES}}

## Soft Delete
- Documents are never permanently deleted — set `deletedAt` to current timestamp, for every entity marked as soft-deleted above.
- All queries must filter: `{ deletedAt: null }`.
- Use Mongoose `pre('find')` middleware to exclude soft-deleted documents automatically.
- Any entity excluded from soft-delete should say so explicitly here, along with why (e.g. deleted/recreated with its parent, or small admin-managed reference data).

## Operational Notes
- Each service owns its own collections — never access another service's collections directly ({{MODEL_OWNERSHIP}}).
- Do not store in-memory state between requests — especially any contested-entity status, which must always be read from the DB, never cached in a way that could serve a stale value during a status check.
- The one exception is the list cache in the `cache-layer` skill (`api/lib/cache.ts`, behind `CACHE_ENABLED`): read-mostly query results, keyed by filter and caller scope, invalidated by every write through the model. Never cache the contested entity, anything read inside a write flow, or a response containing another service's data — and never hand-roll another cache next to it.
- Define indexes in Mongoose schemas (`index: true` or `unique: true`).

## Open Questions / TBD
- List anything still undecided about the schema, indexing, or audit-log needs here.
