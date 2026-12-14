// Signed over-the-air updates of Evani.App's built-in tabs (Evani.commons first): the bundle format shared by the
// server (server/src/tabBundles.ts), Evani.App (src/main/tabBundlesCore.ts) and the owner's offline signing tool
// (scripts/tab-bundle-sign.mjs). docs/tab-bundle-updates.md is the contract; Bible REPO-19 is the rule.
//
// The approach is borrowed from the Expo Updates protocol (https://docs.expo.dev/technical-specs/expo-updates-1/: a
// manifest that lists every file with its SHA-256, a signature checked before anything is downloaded, a minimum host
// version, a "use the shipped copy" directive, a short cache for the manifest and an immutable one for the files) and
// from Tauri's updater and minisign (https://github.com/jedisct1/minisign): an ed25519 key whose public half is built
// into the Rust shell, the manifest signed offline on the owner's PC, and no version taken unless it is higher than any
// taken before. No code is copied from either; the signature itself is checked by minisign-verify in the shell
// (rust-shell/shell/src/tab_sign.rs).
//
// The manifest (signed byte for byte as the server stores it; the signature is a minisign signature of those bytes):
//   {
//     "format": "evani-tab-bundle/1",
//     "tab": "evani-commons",            only a tab in UPDATABLE_TABS
//     "version": "1.5.16",               higher than the shipped copy and than any version this PC took before
//     "min_host": "0.2.40",              the lowest Evani.App it runs on (a newer tab never runs on an older app)
//     "created_at": "2026-11-07T12:00:00.000Z",
//     "entry": "index.html",
//     "declares": { "permissions": {...}, "abilities": {...} },   its tab.json's, exactly: they must be the shipped
//                                        tab's (reasons aside), or the bundle waits for a full app update
//     "files": [{ "path": "index.html", "sha256": "<64 hex>", "size": 6162 }, ...]   every file, tab.json included
//   }
// Files are addressed by their SHA-256 (<files_base>/<sha256>), so an address can't hold anything else and each can
// be cached for a year.

export const TAB_BUNDLE_FORMAT = 'evani-tab-bundle/1'
// The built-in tabs that may be updated this way (src/shared/commons.ts BUILTIN_TAB_IDS).
export const UPDATABLE_TABS: readonly string[] = ['evani-commons']
export const MAX_MANIFEST_BYTES = 256 * 1024
export const MAX_SIGNATURE_BYTES = 4 * 1024
// The same limits as any custom tab (src/shared/customTabs.ts MAX_TAB_FILES, MAX_TAB_BYTES, MAX_TAB_FILE_BYTES).
export const BUNDLE_MAX_FILES = 300
export const BUNDLE_MAX_BYTES = 10 * 1024 * 1024
export const BUNDLE_MAX_FILE_BYTES = 2 * 1024 * 1024
// The file kinds a tab may hold (scripts/commons-tab-sync.mjs TYPES, platform/protocol/tabZip.ts).
export const BUNDLE_FILE_TYPES: readonly string[] = ['html', 'htm', 'css', 'js', 'mjs', 'json', 'map', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'mp4', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'm4a', 'txt', 'csv', 'xml', 'wasm', 'glb', 'gltf', 'bin', 'hdr', 'ktx2']
// The tab must say it loaded (window.evani.loaded()) within this long of its page being served, or Evani.App goes back
// to the last good or the shipped copy and never tries that bundle again (src/main/tabBundlesCore.ts).
export const READY_TIMEOUT_MS = 10_000

export const SHA256_RE = /^[0-9a-f]{64}$/
export const VERSION_RE = /^\d{1,6}(\.\d{1,6}){1,3}$/
const PATH_PART_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/

export interface BundleFile {
  path: string
  sha256: string
  size: number
}
export interface BundleDeclares {
  permissions: { tools: string[]; network: string[] }
  abilities: Record<string, unknown>
}
export interface TabBundleManifest {
  format: typeof TAB_BUNDLE_FORMAT
  tab: string
  version: string
  min_host: string
  created_at: string
  entry: string
  declares: BundleDeclares
  files: BundleFile[]
}

// What the server answers for GET /v1/public/tab-bundles/<tab>?host=<Evani.App version>.
export type TabBundleAnswer =
  | { manifest: string; signature: string; files_base: string | null; files_route: string }
  | { directive: 'use-shipped'; why: string }

// 1.5.10 > 1.5.9; a missing part counts as 0. Only for VERSION_RE strings.
export function compareVersions(a: string, b: string): number {
  const x = String(a).split('.').map((n) => Number(n) || 0)
  const y = String(b).split('.').map((n) => Number(n) || 0)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d < 0 ? -1 : 1
  }
  return 0
}

// The core of an app version ("0.2.41-beta.3" -> "0.2.41"), or null.
export function hostVersionOf(v: unknown): string | null {
  const m = /^(\d{1,6}(?:\.\d{1,6}){1,3})/.exec(String(v ?? '').trim())
  return m ? m[1] : null
}

// A safe path inside a tab: parts of letters, digits, dot, dash and underscore, none starting with a dot, never data/.
export function bundlePathProblem(p: unknown): string | null {
  if (typeof p !== 'string' || !p || p.length > 300) return 'a file path is missing or too long'
  const parts = p.split('/')
  if (parts.length > 6) return `${p}: too deep`
  if (!parts.every((x) => PATH_PART_RE.test(x) && x !== '.' && x !== '..')) return `${p}: not a plain path inside the tab`
  if (parts[0].toLowerCase() === 'data') return `${p}: a tab's storage isn't shipped`
  const ext = (/\.([a-z0-9]+)$/i.exec(p)?.[1] ?? '').toLowerCase()
  if (!BUNDLE_FILE_TYPES.includes(ext)) return `${p}: a tab can't hold a .${ext || '(no extension)'} file`
  return null
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const strList = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string' && s.length <= 200) && x.length <= 100

// Reads a manifest's text (never trusts it: every field is checked). The signature is checked BEFORE this is called.
export function readBundleManifest(text: string): { ok: true; manifest: TabBundleManifest } | { ok: false; why: string } {
  if (typeof text !== 'string' || !text || new TextEncoder().encode(text).length > MAX_MANIFEST_BYTES) return { ok: false, why: 'the manifest is missing or too big' }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, why: 'the manifest is not JSON' }
  }
  if (!isObj(raw)) return { ok: false, why: 'the manifest is not an object' }
  if (raw.format !== TAB_BUNDLE_FORMAT) return { ok: false, why: `the manifest's format isn't ${TAB_BUNDLE_FORMAT}` }
  if (typeof raw.tab !== 'string' || !UPDATABLE_TABS.includes(raw.tab)) return { ok: false, why: `"${String(raw.tab).slice(0, 40)}" isn't a tab Evani.App updates this way` }
  if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) return { ok: false, why: 'its version is missing or not like 1.5.16' }
  if (typeof raw.min_host !== 'string' || !VERSION_RE.test(raw.min_host)) return { ok: false, why: 'its min_host is missing or not like 0.2.40' }
  if (typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at))) return { ok: false, why: 'its created_at is missing' }
  if (typeof raw.entry !== 'string' || bundlePathProblem(raw.entry) || !/\.html?$/i.test(raw.entry)) return { ok: false, why: 'its entry page is missing or not an .html file' }
  const dec = raw.declares
  if (!isObj(dec) || !isObj(dec.permissions) || !strList(dec.permissions.tools) || !strList(dec.permissions.network) || !isObj(dec.abilities)) return { ok: false, why: 'it doesn’t declare its permissions and abilities' }
  if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > BUNDLE_MAX_FILES) return { ok: false, why: `its file list is empty or over ${BUNDLE_MAX_FILES} files` }
  const seen = new Set<string>()
  let total = 0
  const files: BundleFile[] = []
  for (const f of raw.files) {
    if (!isObj(f)) return { ok: false, why: 'a file entry is not an object' }
    const problem = bundlePathProblem(f.path)
    if (problem) return { ok: false, why: problem }
    const p = f.path as string
    if (seen.has(p.toLowerCase())) return { ok: false, why: `${p} is listed twice` }
    seen.add(p.toLowerCase())
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) return { ok: false, why: `${p}: its SHA-256 is missing` }
    if (!Number.isInteger(f.size) || (f.size as number) < 0 || (f.size as number) > BUNDLE_MAX_FILE_BYTES) return { ok: false, why: `${p}: its size is missing or over 2 MB` }
    total += f.size as number
    files.push({ path: p, sha256: f.sha256, size: f.size as number })
  }
  if (total > BUNDLE_MAX_BYTES) return { ok: false, why: 'its files are over 10 MB together' }
  if (!seen.has('tab.json')) return { ok: false, why: 'it has no tab.json' }
  if (!seen.has(raw.entry.toLowerCase())) return { ok: false, why: `its entry page ${raw.entry} isn't in its files` }
  return {
    ok: true,
    manifest: {
      format: TAB_BUNDLE_FORMAT,
      tab: raw.tab,
      version: raw.version,
      min_host: raw.min_host,
      created_at: raw.created_at,
      entry: raw.entry,
      declares: { permissions: { tools: [...dec.permissions.tools], network: [...dec.permissions.network] }, abilities: dec.abilities as Record<string, unknown> },
      files
    }
  }
}

// Sorted keys, so two equal objects give the same text.
function canonical(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canonical)
  if (isObj(x)) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canonical(x[k])]))
  return x
}

// What a tab may do, as one string: its permissions (tools and network hosts, in any order) and its abilities with
// their limits, without the reasons (the words shown on cards may change; nothing else may). Two tabs with the same key
// can do exactly the same things.
export function abilitiesKey(m: { permissions?: unknown; abilities?: unknown }): string {
  const perms = isObj(m.permissions) ? m.permissions : {}
  const tools = strList(perms.tools) ? [...perms.tools].sort() : []
  const network = strList(perms.network) ? [...perms.network].sort() : []
  const abilities: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(isObj(m.abilities) ? m.abilities : {})) {
    abilities[k] = isObj(v) ? canonical(Object.fromEntries(Object.entries(v).filter(([key]) => key !== 'reason'))) : canonical(v)
  }
  return JSON.stringify(canonical({ permissions: { tools, network }, abilities }))
}

// The plain difference between two tabs' abilities, for the log and the status (first few only).
export function abilitiesDifference(shipped: { permissions?: unknown; abilities?: unknown }, bundle: { permissions?: unknown; abilities?: unknown }): string[] {
  const a = JSON.parse(abilitiesKey(shipped)) as { permissions: { tools: string[]; network: string[] }; abilities: Record<string, unknown> }
  const b = JSON.parse(abilitiesKey(bundle)) as typeof a
  const out: string[] = []
  for (const t of b.permissions.tools) if (!a.permissions.tools.includes(t)) out.push(`a new tool: ${t}`)
  for (const t of a.permissions.tools) if (!b.permissions.tools.includes(t)) out.push(`a tool dropped: ${t}`)
  for (const h of b.permissions.network) if (!a.permissions.network.includes(h)) out.push(`a new network host: ${h}`)
  for (const h of a.permissions.network) if (!b.permissions.network.includes(h)) out.push(`a network host dropped: ${h}`)
  for (const k of Object.keys(b.abilities)) if (!(k in a.abilities)) out.push(`a new ability: ${k}`)
  for (const k of Object.keys(a.abilities)) if (!(k in b.abilities)) out.push(`an ability dropped: ${k}`)
  for (const k of Object.keys(b.abilities)) if (k in a.abilities && JSON.stringify(a.abilities[k]) !== JSON.stringify(b.abilities[k])) out.push(`the ${k} ability's limits changed`)
  return out.slice(0, 6)
}

// Where a bundle's files are kept: on the public file host (Cloudflare, platform/server/src/play.ts) and in the
// server's private store. The same SHA-256 always names the same bytes.
export const bundleHostKey = (tab: string, sha256: string): string => `tab-bundles/${tab}/${sha256}`
export const bundleStoreKey = (tab: string, sha256: string): string => `tab-bundles/${tab}/files/${sha256}`
export const bundleApiPath = (tab: string): string => `/v1/public/tab-bundles/${tab}`
