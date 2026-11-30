// Local copy of the project's Figma design, so agents never call the Figma
// API themselves. Confirmed live: on a Starter plan with a View/Collab seat,
// the content endpoints (files, nodes, images — "Tier 1") allow 20 calls a
// MONTH; agents reading the design through the Figma MCP server spent that
// in a few runs and the next task was blocked for two days.
//
// The orchestrator keeps docs/design/figma-cache/ in step with the file:
//  - a cheap version check (GET /files/:key/meta, Tier 3) before each task;
//  - only when the version changed: one nodes call, and image renders only
//    for the screens whose content actually changed (per-screen hash);
//  - when the check itself can't run (rate limit, missing scope, offline),
//    the existing cache is used as-is and the caller says so.
// The folder is committed with the project — a fresh clone starts with the
// design instead of spending quota on it.

import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs"
import { join } from "path"

export const FIGMA_CACHE_DIR = "docs/design/figma-cache"
const MANIFEST_PATH = join(FIGMA_CACHE_DIR, "manifest.json")
const INDEX_PATH = join(FIGMA_CACHE_DIR, "index.md")
const SCREENS_DIR = join(FIGMA_CACHE_DIR, "screens")
const ASSETS_DIR = join(FIGMA_CACHE_DIR, "assets")
const API = "https://api.figma.com/v1"
const MAX_ASSETS = 150
// Confirmed live: one render call for 36 web/mobile frames at 2x ran past the
// timeout and left every screen without a PNG (and no icons). Frames render
// in batches now, at 1x — agents view images downscaled anyway.
const RENDER_BATCH = 12
const RENDER_TIMEOUT_MS = 300000
const RENDER_RETRY_MS = 60 * 60 * 1000 // after a failed render, wait before spending quota on it again

export class FigmaApiError extends Error {
  // kind: "rate-limited" | "bad-token" (401: invalid/expired) | "forbidden"
  // (403: valid token without the endpoint's scope) | "no-file" | "unreachable" | "error"
  constructor(kind, status, message, { retryAfterSec = null, upgradeLink = null } = {}) {
    super(message)
    this.kind = kind
    this.status = status
    this.retryAfterSec = retryAfterSec
    this.upgradeLink = upgradeLink
  }
}

async function figmaGet(path, token, timeoutMs = 90000) {
  let res
  try {
    res = await fetch(API + path, { headers: { "X-Figma-Token": token }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    throw new FigmaApiError("unreachable", 0, e.message)
  }
  if (res.ok) return res.json()
  const body = (await res.text().catch(() => "")).slice(0, 300)
  if (res.status === 429) {
    throw new FigmaApiError("rate-limited", 429, body, {
      retryAfterSec: Number(res.headers.get("retry-after")) || null,
      upgradeLink: res.headers.get("x-figma-upgrade-link"),
    })
  }
  if (res.status === 401) throw new FigmaApiError("bad-token", 401, body)
  if (res.status === 403) throw new FigmaApiError("forbidden", 403, body)
  if (res.status === 404) throw new FigmaApiError("no-file", 404, body)
  throw new FigmaApiError("error", res.status, body)
}

async function download(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(90000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
}

// For the setup wizard: is this token usable for this file? One /meta call
// (Tier 3 — not counted against the scarce content quota). Returns null when
// it is, else "bad-token" | "no-metadata-scope" | "no-file" | "rate-limited" |
// "unreachable". "File content" can't be checked without spending a content
// call, so the first run is what confirms that one.
export async function checkFigmaToken(token, fileKey) {
  try {
    await figmaGet(`/files/${fileKey}/meta`, token)
    return null
  } catch (e) {
    if (e.kind === "forbidden") return "no-metadata-scope"
    if (e.kind === "bad-token" || e.kind === "no-file" || e.kind === "rate-limited") return e.kind
    return "unreachable"
  }
}

export const FIGMA_TOKEN_STEPS = [
  `Create a personal access token: Figma → Settings → Security → Personal access tokens → Generate new token.`,
  `  - Expiration: pick the longest option — when the token expires, the run stops until you paste a new one.`,
  `  - Scopes: "File content" → Read-only (the screens themselves — required)`,
  `            "File metadata" → Read-only (lets the run notice design changes with a call that doesn't count against your plan's API quota)`,
  `  - Everything else can stay "No access".`,
]

// "?node-id=2339-37" → ["2339:37"]. No node-id → [] (the whole file).
export function figmaNodeIdsFromUrl(url) {
  const raw = /[?&]node-id=([^&#]+)/.exec(url || "")?.[1]
  if (!raw) return []
  return decodeURIComponent(raw).split(",").map((id) => id.trim().replace("-", ":")).filter(Boolean)
}

export function readFigmaManifest() {
  try {
    return JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"))
  } catch {
    return null
  }
}

function writeManifest(manifest) {
  mkdirSync(FIGMA_CACHE_DIR, { recursive: true })
  writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf-8")
}

// The cache is for THIS link — a different file or frame in the config is a
// fresh start, not an update.
function manifestMatches(manifest, fileKey, rootIds) {
  return Boolean(manifest) && manifest.fileKey === fileKey && JSON.stringify(manifest.rootIds || []) === JSON.stringify(rootIds)
}

export function figmaCacheUsable(fileKey, rootIds) {
  const m = readFigmaManifest()
  return manifestMatches(m, fileKey, rootIds) && Array.isArray(m.screens) && m.screens.length > 0
}

// Is this node in the cache — a screen, or anything inside one?
export function figmaNodeCached(id) {
  const m = readFigmaManifest()
  if (!m?.screens) return false
  if (m.screens.some((s) => s.id === id)) return true
  const needle = `"id": "${id}"`
  return m.screens.some((s) => {
    try {
      return readFileSync(join(SCREENS_DIR, `${s.slug}.json`), "utf-8").includes(needle)
    } catch {
      return false
    }
  })
}

const SCREEN_TYPES = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE"])

// A page or a section holds screens; a frame IS a screen.
function screensUnder(node) {
  if (!node) return []
  if (node.type === "DOCUMENT") return (node.children || []).flatMap(screensUnder)
  if (node.type === "CANVAS" || node.type === "SECTION") {
    return (node.children || []).flatMap((c) => (c.type === "SECTION" ? screensUnder(c) : SCREEN_TYPES.has(c.type) ? [c] : []))
  }
  return SCREEN_TYPES.has(node.type) || node.type === "GROUP" ? [node] : []
}

function slugFor(name, id) {
  const base = String(name || "screen").normalize("NFKD").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase().slice(0, 50) || "screen"
  return `${base}-${id.replace(/[:;]/g, "_")}`
}

function hashOf(node) {
  return createHash("sha1").update(JSON.stringify(node)).digest("hex")
}

const ICON_NAME = /\b(icon|ic|logo|glyph|symbol)\b|^ic[_-]|icon/i

// Icons and logos (as SVG) and image fills (as PNG) inside a screen — what an
// agent can't redraw from the JSON alone. An icon used 30 times, on any number
// of screens, is one file: `registry` is shared by every screen in a refresh.
function collectAssets(screen, registry) {
  const svg = []
  const png = []
  const shared = (n, kind, list) => {
    const key = `${kind}:${n.componentId || n.id}`
    if (!registry.has(key)) registry.set(key, { id: n.id, name: n.name, kind })
    const asset = registry.get(key)
    if (!list.includes(asset)) list.push(asset)
  }
  const walk = (n, depth) => {
    if (!n || n.visible === false) return
    const box = n.absoluteBoundingBox
    const small = box && box.width <= 128 && box.height <= 128
    const exportable = Array.isArray(n.exportSettings) && n.exportSettings.length > 0
    const iconLike = small && ICON_NAME.test(n.name || "") && ["INSTANCE", "COMPONENT", "VECTOR", "BOOLEAN_OPERATION", "GROUP", "FRAME"].includes(n.type)
    if (depth > 0 && (exportable || iconLike)) {
      shared(n, "svg", svg)
      return // its children are part of the same asset
    }
    if (depth > 0 && Array.isArray(n.fills) && n.fills.some((f) => f.type === "IMAGE" && f.visible !== false)) {
      shared(n, "png", png)
    }
    for (const c of n.children || []) walk(c, depth + 1)
  }
  walk(screen, 0)
  return { svg, png }
}

// ─── Outline ─────────────────────────────────────────────────────────────────
// A screen's JSON runs to 200KB–1.4MB — more than an agent reads in one go.
// Confirmed live: building from a skimmed JSON dropped half a login screen
// (nav items, a stats card, the footer). The outline is the same tree, one
// line per visible element, small enough to read whole.

function hexOf(c, opacity = 1) {
  const to = (v) => Math.round(v * 255).toString(16).padStart(2, "0")
  const a = (c.a ?? 1) * opacity
  return `#${to(c.r)}${to(c.g)}${to(c.b)}${a < 0.995 ? to(a) : ""}`
}

function paintsOf(paints) {
  return (paints || []).filter((p) => p.visible !== false).map((p) => {
    if (p.type === "SOLID") return hexOf(p.color, p.opacity ?? 1)
    if (p.type?.startsWith("GRADIENT_")) return `${p.type.slice(9).toLowerCase()}-gradient(${(p.gradientStops || []).map((s) => hexOf(s.color)).join(" → ")})`
    return p.type.toLowerCase()
  }).join(" + ")
}

const num = (v) => +(+v || 0).toFixed(1)

function outlineLine(n, parent, root) {
  const parts = [n.type === "TEXT" ? `TEXT ${JSON.stringify((n.characters || "").replace(/\s+/g, " ").slice(0, 200))}` : `${n.type} "${n.name}"`]
  const b = n.absoluteBoundingBox
  if (b) parts.push(`${Math.round(b.width)}×${Math.round(b.height)}`)
  // Position only where the parent doesn't lay its children out itself.
  if (b && parent && (!parent.layoutMode || parent.layoutMode === "NONE") && root.absoluteBoundingBox) {
    parts.push(`at ${Math.round(b.x - root.absoluteBoundingBox.x)},${Math.round(b.y - root.absoluteBoundingBox.y)}`)
  }
  if (n.layoutMode && n.layoutMode !== "NONE") {
    const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map(num)
    parts.push(`${n.layoutMode === "HORIZONTAL" ? "row" : "column"} gap ${num(n.itemSpacing)}${pad.some(Boolean) ? ` pad ${pad.join("/")}` : ""}${n.primaryAxisAlignItems && n.primaryAxisAlignItems !== "MIN" ? ` justify ${n.primaryAxisAlignItems.toLowerCase()}` : ""}${n.counterAxisAlignItems && n.counterAxisAlignItems !== "MIN" ? ` align ${n.counterAxisAlignItems.toLowerCase()}` : ""}`)
  }
  if (n.type === "TEXT" && n.style) {
    const s = n.style
    parts.push(`${s.fontFamily || ""} ${num(s.fontSize)}px/${s.fontWeight || ""}${s.textAlignHorizontal && s.textAlignHorizontal !== "LEFT" ? ` ${s.textAlignHorizontal.toLowerCase()}` : ""}`.trim())
    const color = paintsOf(n.fills)
    if (color) parts.push(`color ${color}`)
  } else {
    const fill = paintsOf(n.fills)
    if (fill) parts.push(`fill ${fill}`)
  }
  const stroke = paintsOf(n.strokes)
  if (stroke && n.strokeWeight) parts.push(`border ${num(n.strokeWeight)}px ${stroke}`)
  if (n.cornerRadius) parts.push(`radius ${num(n.cornerRadius)}`)
  else if (n.rectangleCornerRadii?.some(Boolean)) parts.push(`radius ${n.rectangleCornerRadii.map(num).join("/")}`)
  const shadows = (n.effects || []).filter((e) => e.visible !== false && e.type.endsWith("SHADOW"))
  if (shadows.length) parts.push(`shadow ${shadows.map((e) => `${e.offset?.x || 0},${e.offset?.y || 0} ${e.radius || 0} ${hexOf(e.color)}`).join(", ")}`)
  if (n.opacity !== undefined && n.opacity < 1) parts.push(`opacity ${+n.opacity.toFixed(2)}`)
  return parts.join(" · ")
}

function screenOutline(screen) {
  const lines = []
  const walk = (n, parent, depth) => {
    if (!n || n.visible === false) return
    const box = n.absoluteBoundingBox
    const iconLike = depth > 0 && box && box.width <= 128 && box.height <= 128 && ICON_NAME.test(n.name || "")
    lines.push(`${"  ".repeat(depth)}- ${outlineLine(n, parent, screen)}${iconLike ? " (icon)" : ""}`)
    // An icon's or a shape's insides are paths — the SVG in assets/ has them.
    if (iconLike || ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "REGULAR_POLYGON"].includes(n.type)) return
    for (const c of n.children || []) walk(c, n, depth + 1)
  }
  walk(screen, null, 0)
  return [`# ${screen.name}  (id ${screen.id})`, ``, `One line per visible element, in layer order: size · layout · colors · type · text. Exact values are in the JSON.`, ``, ...lines, ``].join("\n")
}

function writeOutline(slug, node) {
  writeFileSync(join(SCREENS_DIR, `${slug}.md`), screenOutline(node), "utf-8")
}

function writeIndex(manifest) {
  const lines = [
    `# Figma design cache`,
    ``,
    `Source: ${manifest.url}`,
    `File: ${manifest.fileName || manifest.fileKey} · version ${manifest.version || "unknown"} · fetched ${manifest.fetchedAt}`,
    ``,
    `Kept in step with the Figma file by the orchestrator — never call the Figma API yourself; read from here.`,
    `For each screen: read the outline whole (every element, with size, layout, colors, typography and text — build all of`,
    `them), view the PNG (the visual truth), and look up exact values in the JSON when the outline isn't enough — it's too`,
    `big to read whole. Named color/text styles are in styles.json.`,
    figmaCacheHasSvgAssets(manifest)
      ? `Icons and logos are SVGs in assets/ — use them as-is, don't redraw them.`
      // Confirmed live: this line used to claim SVGs that weren't there.
      : `No icon or logo SVGs could be fetched yet (assets/ holds only image fills). Use the icon library's closest match for each icon.`,
    ``,
    `## Screens`,
    ``,
  ]
  for (const s of manifest.screens) {
    lines.push(`### ${s.name}  (id ${s.id})`)
    lines.push(`- outline: screens/${s.slug}.md`)
    lines.push(`- render: ${s.png ? `screens/${s.png}` : "not available yet (rendering failed or quota ran out) — the outline is the full screen; build every element in it"}${s.pngOutdated ? " (from an older version — the outline and JSON are current)" : ""}`)
    lines.push(`- data: screens/${s.slug}.json`)
    if (s.assets?.length) lines.push(`- assets: ${s.assets.map((a) => `assets/${a}`).join(", ")}`)
    lines.push(``)
  }
  writeFileSync(INDEX_PATH, lines.join("\n"), "utf-8")
}

// Records which screens a task was built from, with the screen's hash at that
// moment — lets a later version tell which built screens the designer changed.
export function recordFigmaBuild(taskSlug, screenIds) {
  const manifest = readFigmaManifest()
  if (!manifest || !screenIds.length) return
  const byId = new Map(manifest.screens.map((s) => [s.id, s]))
  const screens = screenIds.map((id) => byId.get(id)).filter(Boolean).map((s) => ({ id: s.id, name: s.name, hash: s.hash }))
  if (!screens.length) return
  manifest.builds = [...(manifest.builds || []).filter((b) => b.task !== taskSlug), { task: taskSlug, at: new Date().toISOString(), version: manifest.version, screens }]
  writeManifest(manifest)
}

// When a failed render may be tried again; null when nothing failed.
function renderRetryAt(error) {
  if (!error) return null
  return new Date(Date.now() + Math.max(RENDER_RETRY_MS, (error.retryAfterSec || 0) * 1000)).toISOString()
}

// Renders `targets` (screens with their `node`) to PNG and fetches the icons
// and images inside them; sets `png`/`assets`/`assetsMissing` on each target.
// A target that already has a current PNG (`png` set, not `changed`) is only
// checked for missing assets. Returns the last error, or null. A failed batch
// doesn't lose the others' renders.
async function renderScreens(targets, fileKey, token) {
  const registry = new Map()
  const assetsByScreen = new Map(targets.map((s) => [s.id, collectAssets(s.node, registry)]))
  const assetFile = (a, ext) => `${slugFor(a.name, a.id)}.${ext}`
  // Already downloaded on an earlier run: no quota spent on it again.
  for (const a of registry.values()) {
    const ext = a.kind === "svg" ? "svg" : "png"
    if (existsSync(join(ASSETS_DIR, assetFile(a, ext)))) a.file = assetFile(a, ext)
  }
  const svgAssets = [...registry.values()].filter((a) => a.kind === "svg" && !a.file).slice(0, MAX_ASSETS)
  const pngAssets = [...registry.values()].filter((a) => a.kind === "png" && !a.file).slice(0, MAX_ASSETS)
  const toRender = targets.filter((s) => !s.png || s.changed)
  // Every call here counts against the scarce content quota. The icons go
  // first, in one call: they're small, nothing else stands in for them (the
  // favicon and app icons come from the logo mark), and they used to go last.
  // Confirmed live: a 429 on an earlier call stopped the loop, the SVG call
  // never ran, and the project got no icons, logo or favicon at all.
  const calls = []
  if (svgAssets.length) calls.push({ format: "svg", items: svgAssets.map((a) => ({ id: a.id, asset: a })) })
  for (let i = 0; i < toRender.length; i += RENDER_BATCH) calls.push({ format: "png", items: toRender.slice(i, i + RENDER_BATCH).map((s) => ({ id: s.id, screen: s })) })
  if (pngAssets.length) calls.push({ format: "png", items: pngAssets.map((a) => ({ id: a.id, asset: a })) })
  let error = null
  for (const { format, items } of calls) {
    let res
    try {
      res = await figmaGet(`/images/${fileKey}?ids=${encodeURIComponent(items.map((x) => x.id).join(","))}&format=${format}${format === "png" ? "&scale=1" : ""}`, token, RENDER_TIMEOUT_MS)
    } catch (e) {
      error = e
      if (["rate-limited", "bad-token", "forbidden"].includes(e.kind)) break // the rest would fail the same way
      continue
    }
    for (const x of items) {
      const u = res.images?.[x.id]
      if (!u) continue
      if (x.screen) {
        await download(u, join(SCREENS_DIR, `${x.screen.slug}.png`)).then(() => { x.screen.png = `${x.screen.slug}.png`; x.screen.pngOutdated = false }).catch(() => {})
      } else {
        await download(u, join(ASSETS_DIR, assetFile(x.asset, format))).then(() => { x.asset.file = assetFile(x.asset, format) }).catch(() => {})
      }
    }
  }
  for (const s of targets) {
    const a = assetsByScreen.get(s.id)
    const all = [...a.svg, ...a.png]
    const files = all.map((x) => x.file).filter(Boolean)
    if (files.length) s.assets = files
    // Retried on later runs even when the file hasn't changed. Before, only a
    // missing screen render got a retry, so icons lost once stayed lost.
    s.assetsMissing = files.length < all.length
  }
  return error
}

// The cache holds at least one icon/logo as SVG.
export function figmaCacheHasSvgAssets(manifest) {
  return !!manifest?.screens?.some((s) => s.assets?.some((a) => a.endsWith(".svg")))
}

// Returns { status, manifest, error, changed, rendered }:
//  "fresh"   — cache matches the file (version unchanged, or nothing we keep changed);
//              renders that failed before are tried again (`rendered` lists the ones that landed)
//  "updated" — the changed screens were fetched again (`changed` lists them)
//  "stale"   — a cache exists but couldn't be checked or refreshed (`error` says why)
//  "none"    — no usable cache and it couldn't be built (`error` says why)
export async function syncFigmaCache({ token, fileKey, url, force = false }) {
  const rootIds = figmaNodeIdsFromUrl(url)
  const existing = readFigmaManifest()
  const prior = manifestMatches(existing, fileKey, rootIds) ? existing : null
  // A frame added to the link (same file) keeps what's already cached — its
  // unchanged screens aren't rendered again, and the build records stay.
  const sameFile = existing?.fileKey === fileKey ? existing : null
  const now = new Date().toISOString()

  let version = null
  let fileName = prior?.fileName || null
  let metaError = null
  try {
    const meta = await figmaGet(`/files/${fileKey}/meta`, token)
    version = meta?.file?.version ?? null
    fileName = meta?.file?.name || fileName
  } catch (e) {
    metaError = e
  }
  if (metaError?.kind === "no-file") return { status: prior ? "stale" : "none", manifest: prior, error: metaError }
  if (prior && !force) {
    if (version && version === prior.version) {
      // Caches made before outlines existed get them here — from disk, no API call.
      for (const s of prior.screens) {
        if (existsSync(join(SCREENS_DIR, `${s.slug}.md`))) continue
        try {
          writeOutline(s.slug, JSON.parse(readFileSync(join(SCREENS_DIR, `${s.slug}.json`), "utf-8")))
        } catch {}
      }
      // An unchanged file is no reason to leave failed renders failed.
      let rendered = []
      let renderError = null
      // `assetsMissing` undefined = a cache from before it was tracked: checked
      // once. Assets already on disk cost no API call, so that check is free.
      const unrendered = prior.screens.filter((s) => !s.png || s.assetsMissing !== false)
      if (unrendered.length && Date.now() >= new Date(prior.renderRetryAt || 0).getTime()) {
        const targets = unrendered.flatMap((s) => {
          try {
            return [{ ...s, node: JSON.parse(readFileSync(join(SCREENS_DIR, `${s.slug}.json`), "utf-8")) }]
          } catch {
            return []
          }
        })
        renderError = await renderScreens(targets, fileKey, token)
        rendered = targets.filter((t) => t.png).map((t) => t.name)
        const byId = new Map(targets.map((t) => [t.id, t]))
        prior.screens = prior.screens.map((s) => {
          const t = byId.get(s.id)
          return t ? { ...s, png: t.png, assets: t.assets, assetsMissing: t.assetsMissing } : s
        })
        prior.renderRetryAt = renderRetryAt(renderError)
      }
      writeManifest({ ...prior, checkedAt: now })
      writeIndex(prior) // older versions wrote "data: screens/undefined"
      return { status: "fresh", manifest: prior, rendered, error: renderError }
    }
    // Can't tell whether it changed — don't spend a scarce content call on a guess.
    if (!version) return { status: "stale", manifest: prior, error: metaError }
  }

  // ── Content: one call for every root node (or the whole file) ──
  let roots
  let styles = {}
  try {
    if (rootIds.length) {
      const data = await figmaGet(`/files/${fileKey}/nodes?ids=${encodeURIComponent(rootIds.join(","))}`, token)
      roots = rootIds.map((id) => data.nodes?.[id]?.document).filter(Boolean)
      for (const id of rootIds) Object.assign(styles, data.nodes?.[id]?.styles || {})
      fileName = data.name || fileName
      version = version || data.version || data.lastModified || null
      if (!roots.length) throw new FigmaApiError("no-file", 404, `none of the node ids ${rootIds.join(", ")} exist in the file`)
    } else {
      const data = await figmaGet(`/files/${fileKey}`, token)
      roots = [data.document]
      styles = data.styles || {}
      fileName = data.name || fileName
      version = version || data.version || data.lastModified || null
    }
  } catch (e) {
    return { status: prior ? "stale" : "none", manifest: prior, error: e }
  }

  const priorById = new Map((sameFile?.screens || []).map((s) => [s.id, s]))
  const screens = roots.flatMap(screensUnder).map((node) => {
    const old = priorById.get(node.id)
    const hash = hashOf(node)
    return {
      id: node.id,
      name: node.name,
      slug: old?.slug || slugFor(node.name, node.id),
      hash,
      node,
      changed: !old || old.hash !== hash,
      changedAt: !old || old.hash !== hash ? now : old.changedAt,
      png: old?.png || null,
      assets: old?.assets || [],
      assetsMissing: old?.assetsMissing,
    }
  })

  mkdirSync(SCREENS_DIR, { recursive: true })
  mkdirSync(ASSETS_DIR, { recursive: true })
  writeFileSync(join(FIGMA_CACHE_DIR, "styles.json"), JSON.stringify(styles, null, 1) + "\n", "utf-8")
  for (const s of screens) {
    if (s.changed || !existsSync(join(SCREENS_DIR, `${s.slug}.json`))) {
      writeFileSync(join(SCREENS_DIR, `${s.slug}.json`), JSON.stringify(s.node, null, 1) + "\n", "utf-8")
    }
    if (s.changed || !existsSync(join(SCREENS_DIR, `${s.slug}.md`))) writeOutline(s.slug, s.node)
  }
  // A screen deleted in Figma leaves the cache too.
  const keep = new Set(screens.flatMap((s) => [`${s.slug}.json`, `${s.slug}.md`, `${s.slug}.png`]))
  for (const f of readdirSync(SCREENS_DIR)) if (!keep.has(f)) rmSync(join(SCREENS_DIR, f), { force: true })

  // ── Renders: only for screens whose content changed ──
  const changed = screens.filter((s) => s.changed || !s.png || s.assetsMissing !== false)
  // Until a new render lands, an existing PNG shows the previous version.
  for (const s of changed) if (s.png && s.changed) s.pngOutdated = true
  const renderError = changed.length ? await renderScreens(changed, fileKey, token) : null

  const manifest = {
    fileKey,
    url,
    rootIds,
    fileName,
    version,
    fetchedAt: now,
    checkedAt: now,
    screens: screens.map(({ node, changed: _c, ...rest }) => rest),
    builds: sameFile?.builds || [],
    renderRetryAt: renderRetryAt(renderError),
  }
  writeManifest(manifest)
  writeIndex(manifest)
  const changedScreens = screens.filter((s) => s.changed).map((s) => s.name)
  const removed = [...priorById.values()].filter((s) => !screens.some((n) => n.id === s.id))
  return { status: prior && !changedScreens.length && !removed.length ? "fresh" : "updated", manifest, changed: changedScreens, removed, error: renderError }
}
