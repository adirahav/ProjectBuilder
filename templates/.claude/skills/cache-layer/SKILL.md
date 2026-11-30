---
name: cache-layer
description: Use this skill when a backend service returns a list (or any read-mostly query result) that could be served from cache, when adding a Mongoose model whose data is cached, or when touching backend/<service>/api/lib/cache.ts. Covers the CACHE_ENABLED flag, cache keys per filter and caller scope, invalidation on every write, TTL, the memory/Redis drivers, ETag/304, and the tests every cached endpoint needs.
references:
  - @.rule/database-rules.md
  - @.rule/testing-rules.md
  - @backend-service-layer/SKILL.md
  - @mongoose-models-layer/SKILL.md
---

<!--
TEMPLATE — generic as-is: no placeholders, nothing to ask the user. The on/off
answer was collected by the setup wizard (.setup-config.json's cacheEnabled)
and the orchestrator writes it into backend/.env.shared as CACHE_ENABLED.
Delete this comment block when copying the file to its root path.
-->

# Cache Layer
*Goal:* A list that hasn't changed is served without touching the database — keyed by its exact filter and by who is asking, dropped the moment any write changes the entity, and never older than its TTL.

## The flag — the code is always written, the cache is switched on by config
- `CACHE_ENABLED` (`true` / `false`, default `false`) — one flag for the whole app, in `backend/.env.shared`. Set at setup; changing it needs a restart of the services. There is no runtime toggle and no per-entity flag.
- `CACHE_DRIVER` (`memory` / `redis`, default `memory`) — `memory` for a single instance (every local/dev run); `redis` once the service runs on more than one instance, because an invalidation in one process never reaches another process's memory.
- `REDIS_URL` — only read when `CACHE_DRIVER=redis` (a managed Redis in production). Never hardcode it.

**Write the cache calls whether the flag is on or off.** With `CACHE_ENABLED=false`, `cached()` just runs the query and returns its result — no store, no Redis connection — so turning the cache on later is a config change, never a code change. Never branch on the flag in service code.

## What may be cached
- **Yes:** list and read endpoints whose data is read far more often than written — catalog-style lists, reference data, phrases (`GET /api/phrases?lang=`), dashboards' counts.
- **Never:**
  - The contested entity (if `.rule/database-rules.md` names one) — its status is always read from the database, and its writes stay single atomic updates (`resource-concurrency-layer`).
  - Anything read inside a write flow (check-then-act, a transaction, a permission/ownership check, auth/login).
  - A response that includes data fetched from **another service** — this service can't see that service's writes, so it can't invalidate.
  - Anything per-request by nature (a random pick, "now"-relative results that the TTL would freeze).

## The helper — `backend/<service>/api/lib/cache.ts`
Copy this file as-is into every service that caches anything (set `SERVICE` to the service's name). Add `redis` to that service's dependencies (`npm install redis`) — it's only loaded when `CACHE_DRIVER=redis`, but the import must resolve.

```typescript
// backend/<service>/api/lib/cache.ts
// Query cache for read-mostly lists. Off unless CACHE_ENABLED=true (restart to change).
// Keys: entity + every version it depends on + caller scope + normalized query.
// Invalidation: every write bumps the entity's version (Mongoose plugin below),
// so all its keys — whatever the filter — stop matching at once; old entries
// just expire. A startup bump does the same for anything cached before a
// period with the cache off.
import { createHash } from 'crypto'
import type { Request, Response } from 'express'
import type { Schema } from 'mongoose'

const SERVICE = '<service-name>'
const DEFAULT_TTL_SEC = 300
const MAX_MEMORY_ENTRIES = 5000
const STARTUP = '__startup__' // pseudo-entity bumped once per process start

export type CacheStatus = 'HIT' | 'MISS' | 'OFF' | 'BYPASS'
export interface CacheResult<T> { value: T; tag: string | null; status: CacheStatus }
export interface CacheOptions {
  entity: string            // the model whose writes invalidate this result, e.g. 'tour'
  deps?: string[]           // other models (same service) whose data is in the result, e.g. ['bus']
  scope: string             // who it's for: 'public', `org:${orgId}`, `user:${userId}`, `org:${orgId}:role:${role}`
  query: unknown            // everything that shapes the result: filter, sort, page, limit, projection, lang...
  ttlSec?: number
}

interface Store {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSec: number): Promise<void>
  incr(key: string): Promise<number>
  getNums(keys: string[]): Promise<number[]>
}

const isEnabled = () => process.env.CACHE_ENABLED === 'true' // read per call so tests can switch it

function createMemoryStore(): Store {
  const entries = new Map<string, { value: string; expiresAt: number }>() // insertion order = LRU order
  const versions = new Map<string, number>()
  return {
    async get(key) {
      const entry = entries.get(key)
      if (!entry) return null
      entries.delete(key)
      if (entry.expiresAt <= Date.now()) return null
      entries.set(key, entry) // most recently used goes last
      return entry.value
    },
    async set(key, value, ttlSec) {
      entries.delete(key)
      entries.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 })
      while (entries.size > MAX_MEMORY_ENTRIES) entries.delete(entries.keys().next().value as string)
    },
    async incr(key) {
      const next = (versions.get(key) ?? 0) + 1
      versions.set(key, next)
      return next
    },
    async getNums(keys) {
      return keys.map((k) => versions.get(k) ?? 0)
    },
  }
}

// Never blocks a request on Redis: commands fail at once while it's unreachable
// (the caller then reads the database) and the client reconnects on its own.
async function createRedisStore(): Promise<Store> {
  const { createClient } = await import('redis')
  const client = createClient({
    url: process.env.REDIS_URL,
    disableOfflineQueue: true,
    socket: { connectTimeout: 3000, reconnectStrategy: (retries: number) => Math.min(500 * 2 ** retries, 30000) },
  })
  let down = false
  client.on('error', (e: Error) => {
    if (!down) console.error(`[cache] redis unreachable — serving from the database until it's back: ${e.message}`)
    down = true
  })
  // On every (re)connect: writes made while Redis was unreachable couldn't
  // bump their versions — drop everything cached before.
  client.on('ready', () => {
    down = false
    client.incr(versionKey(STARTUP)).catch(() => {})
  })
  client.connect().catch(() => {}) // keeps retrying in the background
  return {
    get: (key) => client.get(key),
    async set(key, value, ttlSec) { await client.set(key, value, { EX: ttlSec }) },
    incr: (key) => client.incr(key),
    async getNums(keys) { return (await client.mGet(keys)).map((v) => Number(v ?? 0)) },
  }
}

let storePromise: Promise<Store> | null = null
function getStore(): Promise<Store> {
  // Memory starts empty with the process; Redis bumps STARTUP on connect, so
  // nothing cached before this start (or before an outage) is ever served.
  storePromise ??= (process.env.CACHE_DRIVER === 'redis' ? createRedisStore() : Promise.resolve(createMemoryStore()))
    .catch((e) => {
      storePromise = null // e.g. the redis package isn't installed — retry on the next call
      throw e
    })
  return storePromise
}

const versionKey = (entity: string) => `${SERVICE}:ver:${entity}`
const hash = (s: string) => createHash('sha256').update(s).digest('base64url').slice(0, 32)

// Same filter in a different key order → same key. RegExp kept (JSON.stringify would turn it into {}).
function normalize(value: unknown): unknown {
  if (value instanceof RegExp) return `/${value.source}/${value.flags}`
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const obj = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, normalize(obj[k])]))
  }
  return value // Date / ObjectId serialize through their own toJSON
}

let warned = false
function bypassWarning(e: unknown) {
  if (warned) return
  warned = true
  console.error(`[cache] store unavailable — serving from the database: ${(e as Error).message}`)
}

const inFlight = new Map<string, Promise<unknown>>()

/** Serve `load()`'s result from cache when nothing it depends on changed. `load` must return the exact JSON response body. */
export async function cached<T>(opts: CacheOptions, load: () => Promise<T>): Promise<CacheResult<T>> {
  if (!isEnabled()) return { value: await load(), tag: null, status: 'OFF' }

  let store: Store
  let versions: number[]
  const entities = [...new Set([STARTUP, opts.entity, ...(opts.deps ?? [])])].sort()
  try {
    store = await getStore()
    versions = await store.getNums(entities.map(versionKey)) // read BEFORE the query — see "Why versions" below
  } catch (e) {
    bypassWarning(e)
    return { value: await load(), tag: null, status: 'BYPASS' }
  }

  const id = hash(JSON.stringify({ v: entities.map((e, i) => `${e}=${versions[i]}`), scope: opts.scope, q: normalize(opts.query) }))
  const key = `${SERVICE}:c:${opts.entity}:${id}`
  const tag = `"${id}"`

  try {
    const hit = await store.get(key)
    if (hit !== null) return { value: JSON.parse(hit) as T, tag, status: 'HIT' }
  } catch (e) {
    bypassWarning(e)
    return { value: await load(), tag: null, status: 'BYPASS' }
  }

  // Single flight: concurrent misses on the same key share one database query.
  let pending = inFlight.get(key) as Promise<T> | undefined
  if (!pending) {
    pending = (async () => {
      const value = await load()
      const ttl = Math.round((opts.ttlSec ?? DEFAULT_TTL_SEC) * (0.9 + Math.random() * 0.2)) // jitter
      await store.set(key, JSON.stringify(value), Math.max(ttl, 1)).catch(bypassWarning)
      return value
    })().finally(() => inFlight.delete(key))
    inFlight.set(key, pending)
  }
  return { value: await pending, tag, status: 'MISS' }
}

/** Drop every cached result that depends on `entity`. Called by the plugin on every write — rarely by hand. */
export async function invalidate(entity: string): Promise<void> {
  if (!isEnabled()) return
  try {
    await (await getStore()).incr(versionKey(entity))
  } catch (e) {
    bypassWarning(e) // the TTL still bounds how stale anything can get
  }
}

/** Mongoose plugin: every write through the model invalidates `entity`. Awaited, so the next read after a write is fresh. */
export function cacheInvalidation(entity: string) {
  return (schema: Schema) => {
    const bump = async () => { await invalidate(entity) }
    schema.post(['save', 'updateOne', 'deleteOne'], { document: true, query: false }, bump)
    schema.post(
      ['updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace', 'replaceOne'],
      { document: false, query: true },
      bump,
    )
    schema.post('insertMany', bump)
    schema.post('bulkWrite', bump)
  }
}

/** Controller side: ETag + 304, and an X-Cache header outside production. */
export function sendCached<T>(req: Request, res: Response, result: CacheResult<T>, status = 200) {
  if (process.env.NODE_ENV !== 'production') res.setHeader('X-Cache', result.status)
  if (result.tag) {
    res.setHeader('ETag', result.tag)
    res.setHeader('Cache-Control', 'private, no-cache') // the browser may keep it, but must revalidate
    if (req.headers['if-none-match'] === result.tag) return res.status(304).end()
  }
  return res.status(status).json(result.value)
}

/** Tests only: forget the store (memory driver starts empty again). */
export function resetCacheForTests() {
  storePromise = null
  inFlight.clear()
}
```

### Why versions, not deleting keys
One entity can have hundreds of cached keys (one per filter × page × scope). Finding and deleting them all is slow and easy to get wrong. Instead every key embeds the entity's current version; a write bumps the version, so the next read computes a new key and misses. Old entries are never read again and expire on their own TTL.

The version is read **before** the query runs. If a write lands in between, the result is stored under the old version — which nobody asks for anymore — so a stale result is never stored under a current key.

## Using it

**Model — register the plugin once per cached model** (before `model(...)`):
```typescript
import { cacheInvalidation } from '../lib/cache'
tourSchema.plugin(cacheInvalidation('tour'))
export const Tour = model('Tour', tourSchema, 'tour')
```
The entity name is the collection name. Every write must go through the Mongoose model (`save`, `create`, `updateOne`, `findOneAndUpdate`, `deleteMany`, `insertMany`, `bulkWrite`, soft delete included) — never `Model.collection.*` or raw driver calls, which skip the hooks.

**Service — wrap the read, return the `CacheResult`:**
```typescript
import { cached } from '../lib/cache'

export function listTours(caller: Caller, params: { status?: string; page: number; limit: number }) {
  const filter = { orgId: caller.orgId, ...(params.status && { status: params.status }) }
  return cached(
    { entity: 'tour', deps: ['bus'], scope: `org:${caller.orgId}`, query: { filter, page: params.page, limit: params.limit, sort: '-startDate' } },
    async () => {
      const [items, total] = await Promise.all([
        Tour.find(filter).sort('-startDate').skip((params.page - 1) * params.limit).limit(params.limit).populate('busId', 'name').lean(),
        Tour.countDocuments(filter),
      ])
      return { items: items.map(toTourResponse), total } // the exact response body
    },
  )
}
```

**Controller — send it:**
```typescript
export async function list(req: Request, res: Response) {
  const result = await tourService.listTours(req.caller, parseListParams(req.query))
  return sendCached(req, res, result)
}
```

## Rules
- **Scope is a security boundary.** Everything the query filters by that comes from the caller (org, user, role, permission set) must be in `scope`. Two callers who could get different results must never share a key. When unsure, scope narrower (`user:<id>`), never wider.
- **`query` holds everything else that shapes the result** — filter, sort, page/cursor, limit, projection, language. A parameter missing from `query` means two different requests share one cached answer.
- **`load()` returns the final, JSON-ready response body** — `.lean()` + the `uuid`→`id` mapping already applied, no Mongoose documents, no `_id`. A cached value is JSON: Dates come back as strings.
- **`deps` lists every other model of this service whose data appears in the result** (`populate`, a lookup, a count). Miss one and a change to it is never seen until the TTL.
- **TTL:** default 300s for lists; reference data that changes rarely (phrases, settings) `ttlSec: 3600`. The TTL is the safety net for writes the hooks can't see (manual DB edits, scripts) — correctness comes from the versions.
- **Redis down = database, not an error.** The helper falls back to `load()` (`X-Cache: BYPASS`); never let a cache failure fail a request.
- Don't cache inside `api-gateway` — it has no data and no writes to see.

## Testing (required for every cached endpoint — see `.rule/testing-rules.md`)
Run the service's suite with `CACHE_ENABLED=false` and again with `CACHE_ENABLED=true` (memory driver) — results must be identical. Call `resetCacheForTests()` in `beforeEach`. Then, with the cache on:
- **Hit:** the same request twice → second response has `X-Cache: HIT` and the same body.
- **Invalidation:** list → create/update/soft-delete one item → list again → the change is there (`X-Cache: MISS`). Repeat for one write on each model in `deps`.
- **Filter keys:** two different filters return their own results, not each other's.
- **Scope isolation:** a caller from another org (or another user, for user-scoped lists) never receives the first caller's cached list.
- **ETag:** a repeat request with `If-None-Match: <previous ETag>` → `304`, no body.

## Implementation Checklist
- [ ] `api/lib/cache.ts` copied as-is, `SERVICE` set, `redis` in dependencies.
- [ ] Every cached model registers `cacheInvalidation('<collection>')`; no writes bypass the model.
- [ ] Every `cached()` call has a `scope` covering the caller, a complete `query`, and every `deps` model.
- [ ] Nothing contested, nothing read inside a write flow, nothing containing another service's data is cached.
- [ ] The controller sends with `sendCached()`.
- [ ] Tests above pass with the cache on and off.
