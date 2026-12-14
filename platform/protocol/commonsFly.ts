// Evani.commons: a scene's fly-around site, as Evani.App checks it and Evani.app keeps it for the owner's approval page
// (docs/commons-scene-fly.md; the owner's confirmed brief "Free-fly camera for every published scene", 2026-12-07, Bible
// REPO-09). Shared by the app (src/main/commons/fly.ts) and the server (platform/server/src/commonsFly.ts): one list of
// names, caps and content types, one reader of the site's own stamp and of the check record a send carries.
//
// The site is the engine's own build of the submitted package (Evani.Dev `cargo xtask commons fly`, docs/SCENES.md
// "Free-fly", the contract for Evani.App). It travels beside the package as a stored ZIP, never inside it.

export const FLY_SITE_FORMAT = 'evani-fly-site/1'
export const FLY_STAMP_FILE = 'evani-fly.json'
export const FLY_ENTRY = 'index.html'
// Caps, the same on both sides. A file is at most what the website's function can hand back in one answer.
export const FLY_MAX_ZIP_BYTES = 32 * 1024 * 1024
export const FLY_MAX_FILES = 200
export const FLY_MAX_FILE_BYTES = 4 * 1024 * 1024
// How long the page has to reach the engine's ready marker once it has loaded (measured 3.4 s on the owner's PC).
export const FLY_READY_MS = 45_000

// The names a fly site may hold, with the type each is served as. Anything else is refused, never guessed.
export const FLY_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  json: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  ktx2: 'image/ktx2',
  glb: 'model/gltf-binary',
  bin: 'application/octet-stream',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8'
}
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,79}$/
export const SHA256_HEX = /^[0-9a-f]{64}$/
const CONTENT_HASH = /^sha256:[0-9a-f]{64}$/

export const flyExtOf = (rel: string): string => (/\.([A-Za-z0-9]{1,8})$/.exec(rel)?.[1] ?? '').toLowerCase()
export const flyTypeOf = (rel: string): string | null => FLY_TYPES[flyExtOf(rel)] ?? null

// Why `rel` can't be a file of a fly site, or null: a plain relative path of up to 6 parts of letters, digits and . _ -,
// none of them only dots, with a known extension.
export function flyPathProblem(rel: unknown): string | null {
  const folder = flyFolderProblem(rel)
  if (folder !== null) return folder
  if (flyTypeOf(rel as string) === null) return `${(rel as string).slice(0, 80)} is not a kind of file a fly site holds`
  return null
}
// The same for a folder's own name (a ZIP's folder entry): plain parts only.
export function flyFolderProblem(rel: unknown): string | null {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 200) return 'a name that is empty or too long'
  const parts = rel.split('/')
  if (parts.length > 6) return `${rel.slice(0, 80)} is nested too deep`
  for (const p of parts) if (!SEGMENT_RE.test(p) || /^\.+$/.test(p) || p.includes('..')) return `${rel.slice(0, 80)} is not a plain relative name`
  return null
}

// The site's own stamp (`evani-fly.json`, written by the engine beside index.html), read against the package it was built
// from. Null: it holds up.
export function flyStampProblem(raw: unknown, contentHash: string): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'its evani-fly.json can’t be read'
  const s = raw as Record<string, any>
  if (s.format !== FLY_SITE_FORMAT) return `its evani-fly.json is not ${FLY_SITE_FORMAT}`
  if (s.entry !== FLY_ENTRY) return `its entry is not ${FLY_ENTRY}`
  if (s.mode !== 'free-fly') return 'it does not open in free-fly'
  if (s.character !== false) return 'it opens with a character'
  const pkg = s.package
  if (typeof pkg !== 'object' || pkg === null || pkg.content_hash !== contentHash) return 'it was not built from this package'
  return null
}

// The check record a send carries beside its trust record (never inside it: the trust record's fields are fixed on both sides).
// `site_sha256`: the fly site's stored ZIP; `carried`: whether that ZIP goes with the send, or why not (over the caps, or a
// file the website would not serve).
export type FlyCarried = 'yes' | 'too-big' | 'bad-names'
export const FLY_CARRIED: readonly FlyCarried[] = ['yes', 'too-big', 'bad-names']
export interface FlyCheck {
  v: 1
  passed: true
  site_sha256: string
  size: number
  files: number
  ready_ms: number
  checked_at: string
  carried: FlyCarried
}
export function readFlyCheck(raw: unknown): FlyCheck | null | string {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'The send’s free-fly check record can’t be read.'
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) if (!['v', 'passed', 'site_sha256', 'size', 'files', 'ready_ms', 'checked_at', 'carried'].includes(k)) return `The send’s free-fly check record has a field it can’t have (“${k.slice(0, 40)}”).`
  if (o.v !== 1 || o.passed !== true) return 'The send’s free-fly check record does not say the check passed.'
  if (typeof o.site_sha256 !== 'string' || !SHA256_HEX.test(o.site_sha256)) return 'The send’s free-fly check record names no site hash.'
  const n = (v: unknown, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max
  if (!n(o.size, 4 * FLY_MAX_ZIP_BYTES) || !n(o.files, 100_000) || !n(o.ready_ms, 10 * 60_000)) return 'The send’s free-fly check record’s numbers can’t be read.'
  if (typeof o.checked_at !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(o.checked_at)) return 'The send’s free-fly check record’s time can’t be read.'
  if (!(FLY_CARRIED as readonly unknown[]).includes(o.carried)) return 'The send’s free-fly check record doesn’t say whether its site goes with it.'
  return { v: 1, passed: true, site_sha256: o.site_sha256, size: o.size as number, files: o.files as number, ready_ms: o.ready_ms as number, checked_at: o.checked_at, carried: o.carried as FlyCarried }
}
export const isContentHash = (s: unknown): s is string => typeof s === 'string' && CONTENT_HASH.test(s)

// ---- How the page is framed and served: one text for the website and for Evani.App's own check ----
// The website serves a waiting scene's page with these headers in this frame (platform/server/src/commonsFly.ts), and the
// app's hidden check opens the local copy the same way (src/main/commons/flyBrowser.ts), so a page that passes on the maker's
// PC opens on the owner's approval page (the free-fly review, 2026-12-08). Exactly the homepage games' frame
// (platform/site/pages.js) and the engine's contract (Evani.Dev docs/SCENES.md).
export const FLY_SANDBOX = 'allow-scripts allow-pointer-lock'
export const FLY_ALLOW = 'fullscreen; gamepad; autoplay'
// `own`: the page's own folder as an absolute address ending in "/"; `framer`: the origin of the page that frames it.
// Sandboxed (an opaque origin, also opened on its own), able to fetch only its own folder's files, framed only by `framer`,
// never indexed or kept.
// An SVG file (second review, N4) is only ever a picture to a scene, and a picture never runs scripts: opened as a page of its
// own (a browser that doesn't say how it asked), it gets a sandbox with no scripts at all, so its own <script> or form never
// runs on the scene pages' address.
export const FLY_SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
export function flyFrameHeaders(own: string, framer: string, type: string): Record<string, string> {
  return {
    'content-type': type,
    'content-security-policy': type.startsWith('image/svg+xml')
      ? FLY_SVG_CSP
      : `sandbox ${FLY_SANDBOX}; default-src 'none'; script-src ${own} 'unsafe-inline' 'wasm-unsafe-eval'; connect-src ${own}; img-src ${own} data: blob:; media-src ${own} data: blob:; font-src ${own}; style-src ${own} 'unsafe-inline'; worker-src ${own} blob:; manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors ${framer}`,
    // A sandboxed page has no origin of its own, so its scripts, wasm and pictures are fetched cross-origin (never with credentials).
    'access-control-allow-origin': '*',
    'cross-origin-resource-policy': 'cross-origin',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
    'cache-control': 'private, no-store'
  }
}

// ---- A live scene's public fly-around page (docs/commons-public-fly.md; the owner's words in Evani.Dev's chat, 2026-12-08:
// "I think you need to go live on the website and allow some of the scenes to be flown around.") ----
// Served to anyone at /commons-play/<asset>/<style>/<version>/<site12>/<file>, only for an item's live version, only once
// the owner approved that very site (platform/server/src/commonsFlyPublic.ts). The same frame, the same sandbox and the same
// own-folder-only policy as his approval page; only how long a copy may be kept differs.
export const FLY_PUBLIC_PREFIX = '/commons-play/'
// The owner's own look at a site that waits for his OK to be shown in public (a ticket, as the approval page's).
export const FLY_WAIT_PREFIX = '/commons-fly-wait/'
// A site's own id is the SHA-256 (hex) of its sorted file list; its first 12 hex name it in its address.
export const SITE12_RE = /^[0-9a-f]{12}$/
export const flySiteListText = (files: readonly { path: string; sha256: string; size: number }[]): string =>
  [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\t${f.sha256}\t${f.size}\n`)
    .join('')
// The public frame's permissions: no full screen for the scene itself (the box's own Full screen button is enough, and the
// warning line stays on top of the box), so a scene can never cover the page, not even briefly (review 2026-12-08, M5).
export const FLY_PUBLIC_ALLOW = 'gamepad; autoplay'
// What the public page's policy adds to the approval page's (flyFrameHeaders): no frame of any kind, no nested browsing
// context by an older name, and no DNS look-ups ahead of time. A frame's own navigation can't be limited by its own policy
// (navigate-to never shipped in any browser): the website's frame-src limits it (platform/site/_headers, written per
// stage by the site deploy scripts), and the website's player stops a frame that loads a second page (review S1).
export const FLY_PUBLIC_CSP_EXTRA = "child-src 'none'; fenced-frame-src 'none'"
// The public answer's headers: the approval page's (flyFrameHeaders) plus FLY_PUBLIC_CSP_EXTRA, framed only by the public
// website's own origins. The entry page is checked again with the server on every load (no-cache, with its ETag), so a
// version that stops being live stops opening at once; its other files never change under their address (the site's id,
// the SHA-256 of its file list with every file's own SHA-256, is in it), so a browser keeps them for good. `private`: no
// shared cache keeps any of it (none sits in front today; one put there later needs its own review, M9).
export function flyPublicHeaders(own: string, framers: string, type: string, entry: boolean): Record<string, string> {
  const base = flyFrameHeaders(own, framers, type)
  return {
    ...base,
    'content-security-policy': `${base['content-security-policy']}; ${FLY_PUBLIC_CSP_EXTRA}`,
    'x-dns-prefetch-control': 'off',
    'cache-control': entry ? 'private, no-cache' : 'private, max-age=31536000, immutable'
  }
}
// The owner's own look at a page that waits for his OK (commonsFlyPublic.ts): the same policy as the public page, framed by
// his approval page only, never kept.
export function flyWaitHeaders(own: string, framer: string, type: string): Record<string, string> {
  return { ...flyPublicHeaders(own, framer, type, true), 'cache-control': 'private, no-store' }
}

// What a public site's stamp must also say (beyond flyStampProblem): the item it is of, and the engine it was built on.
const ENGINE_COMMIT = /^[0-9a-f]{7,40}$/
export function flyStampEngine(raw: unknown): { version: string; commit: string } | null {
  const e = typeof raw === 'object' && raw !== null ? (raw as Record<string, any>).engine : null
  if (typeof e !== 'object' || e === null || typeof e.version !== 'string' || e.version.length < 1 || e.version.length > 40 || !/^[\x20-\x7e]+$/.test(e.version) || typeof e.commit !== 'string' || !ENGINE_COMMIT.test(e.commit)) return null
  return { version: e.version, commit: e.commit }
}
export function flyStampItemProblem(raw: unknown, asset: string, style: string): string | null {
  const it = typeof raw === 'object' && raw !== null ? (raw as Record<string, any>).item : null
  if (typeof it !== 'object' || it === null || it.key !== asset || it.style !== style) return `its evani-fly.json is not of ${asset}@${style}`
  return null
}

// ---- The page is its round's own scene, starting at its render picture's camera (docs/commons-fly-from-round.md) ----
// The owner, 2026-12-09: "The render that took the image should be what we released in the fly around, and I would expect the
// starting position of the camera to be the starting position of that rendered image." And: "the trusted reviewers in Evani
// Commons set all this up and pass it on to the site. Our framework here is that the server does as little as possible."
// So Evani.App, in the trusted round, compares a page with its package (flyRoundProblem) and sends what it found
// (`fly_round`, readFlyRound); the server only reads that record's form and that the page's stamp says the same.
export type FlyVec3 = [number, number, number]
// A camera (world metres): where it stands, what it looks at, straight up, its vertical field of view and the picture's shape.
export interface FlyCamera {
  position: FlyVec3
  target: FlyVec3
  up: FlyVec3
  fov_y_deg: number
  aspect: number
}
// The scene a page says it draws: the render app, the round's scene feature, the engine commit and the patch's SHA-256 (null:
// the round changed no code).
export interface FlyScene {
  app: string
  feature: string
  engine_commit: string
  patch_sha256: string | null
}
const FEATURE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const APP_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/
// A render app is a folder of the engine checkout, named from its top: never absolute, never `.` or `..`, no empty part (the build
// joins it under its own scratch copy; the security review of 2026-12-09).
const appPathOk = (app: unknown): app is string => typeof app === 'string' && APP_RE.test(app) && app.split('/').every((p) => p !== '' && p !== '.' && p !== '..')
const COMMIT40 = /^[0-9a-f]{40}$/
const vec3 = (x: unknown): x is FlyVec3 => Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1_000_000)
// A camera, or why it can't be one. Only the five fields are kept (anything else the record holds, such as `from`, is not).
export function readFlyCamera(raw: unknown): FlyCamera | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'its start camera can’t be read'
  const c = raw as Record<string, unknown>
  if (!vec3(c.position) || !vec3(c.target) || !vec3(c.up)) return 'its start camera needs a position, a target and up (three numbers each)'
  if (typeof c.fov_y_deg !== 'number' || !(c.fov_y_deg >= 5 && c.fov_y_deg <= 150)) return 'its start camera’s fov_y_deg must be 5 to 150'
  if (typeof c.aspect !== 'number' || !(c.aspect >= 0.2 && c.aspect <= 5)) return 'its start camera’s aspect must be 0.2 to 5'
  const [p, t, u] = [c.position, c.target, c.up]
  if (Math.hypot(t[0] - p[0], t[1] - p[1], t[2] - p[2]) < 1e-3) return 'its start camera’s position and target are the same point'
  const len = Math.hypot(...u)
  if (len < 0.9 || len > 1.1) return 'its start camera’s up must be one unit long'
  return { position: [p[0], p[1], p[2]], target: [t[0], t[1], t[2]], up: [u[0], u[1], u[2]], fov_y_deg: c.fov_y_deg, aspect: c.aspect }
}
// The same camera: the same place within 1 mm, the same direction of view within 0.01 degree, the same up within 0.01 degree,
// the same field of view within 0.01 degree and the same shape within 0.1%. A target is only a direction (the engine may report
// it at another distance). `aspect: false`: the shape isn't compared (a pose the page reports names none).
export const FLY_CAMERA_TOLERANCE = { metres: 1e-3, degrees: 0.01, shape: 1e-3 } as const
export function sameFlyCamera(a: Omit<FlyCamera, 'aspect'> & { aspect?: number }, b: Omit<FlyCamera, 'aspect'> & { aspect?: number }, o: { aspect?: boolean } = {}): boolean {
  const unit = (v: FlyVec3): FlyVec3 => {
    const l = Math.hypot(...v) || 1
    return [v[0] / l, v[1] / l, v[2] / l]
  }
  const angle = (x: FlyVec3, y: FlyVec3): number => (Math.acos(Math.min(1, Math.max(-1, x[0] * y[0] + x[1] * y[1] + x[2] * y[2]))) * 180) / Math.PI
  const dir = (c: { position: FlyVec3; target: FlyVec3 }): FlyVec3 => unit([c.target[0] - c.position[0], c.target[1] - c.position[1], c.target[2] - c.position[2]])
  const T = FLY_CAMERA_TOLERANCE
  if (Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]) > T.metres) return false
  if (angle(dir(a), dir(b)) > T.degrees || angle(unit(a.up), unit(b.up)) > T.degrees) return false
  if (Math.abs(a.fov_y_deg - b.fov_y_deg) > T.degrees) return false
  if (o.aspect === false) return true
  return typeof a.aspect === 'number' && typeof b.aspect === 'number' && Math.abs(a.aspect / b.aspect - 1) <= T.shape
}
// The page's stamp's `scene`, or why it can't be read.
export function readFlyScene(raw: unknown): FlyScene | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'its evani-fly.json doesn’t say which scene it draws (scene)'
  const s = raw as Record<string, unknown>
  if (!appPathOk(s.app)) return 'its scene names no render app'
  if (typeof s.feature !== 'string' || !FEATURE_RE.test(s.feature)) return 'its scene names no round scene (feature)'
  if (typeof s.engine_commit !== 'string' || !COMMIT40.test(s.engine_commit)) return 'its scene names no engine commit'
  if (s.patch_sha256 !== null && (typeof s.patch_sha256 !== 'string' || !SHA256_HEX.test(s.patch_sha256))) return 'its scene’s patch_sha256 can’t be read'
  return { app: s.app, feature: s.feature, engine_commit: s.engine_commit, patch_sha256: s.patch_sha256 as string | null }
}
// The round-scene part of a page's stamp (`scene` and `start`), or why it has none: a form check only. A page without it was
// put together apart from its round (every page before 2026-12-09) and is never offered to visitors.
export function flyStampRound(raw: unknown): { scene: FlyScene; start: FlyCamera } | string {
  const s = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const scene = readFlyScene(s.scene)
  if (typeof scene === 'string') return scene
  const start = readFlyCamera(s.start)
  if (typeof start === 'string') return start
  return { scene, start }
}

// What made a package's pictures, as its manifest (commons.json) says: its render app, the round scene it names (when it does),
// its engine commit, its patch's SHA-256 (null: no code), and the camera its view 0 was set up with (when it recorded one).
export interface FlyRender {
  app: string
  feature: string | null
  engine_commit: string
  patch_sha256: string | null
  camera: FlyCamera | null
}
export function flyRenderOf(manifest: unknown): FlyRender | string {
  const m = typeof manifest === 'object' && manifest !== null ? (manifest as Record<string, any>) : null
  if (!m) return 'its package can’t be read'
  const app = m.render?.app
  if (!appPathOk(app)) return 'its package doesn’t name the app that made its pictures (render.app)'
  const commit = m.engine?.commit
  if (typeof commit !== 'string' || !COMMIT40.test(commit)) return 'its package names no engine commit'
  const feature = typeof m.render?.scene_feature === 'string' && FEATURE_RE.test(m.render.scene_feature) ? m.render.scene_feature : null
  const code = m.code?.sha256
  const patch = typeof code === 'string' && SHA256_HEX.test(code) ? code : null
  const pose = m.staging?.setup?.camera?.pose
  const cam = pose === undefined || pose === null ? null : readFlyCamera(pose)
  if (typeof cam === 'string') return `its package’s recorded view-0 camera can’t be read (${cam})`
  return { app, feature, engine_commit: commit, patch_sha256: patch, camera: cam }
}

// Evani.App's own check, in the trusted round, before anything is sent: the page's stamp names the very scene its package's
// pictures were made in, starts at the render camera, and the page really starts there. `camera`: the render camera recorded
// for the picture (the package's own, else the one recorded for the round); `reported`: the view-0 pose the page itself
// reported in the hidden browser before any input (null: it reported none). Null: it holds.
export function flyRoundProblem(stamp: unknown, render: FlyRender, o: { camera: FlyCamera | null; reported: Omit<FlyCamera, 'aspect'> | null }): string | null {
  const r = flyStampRound(stamp)
  if (typeof r === 'string') return r
  const s = r.scene
  if (s.app !== render.app) return `it was built from ${s.app}, not ${render.app}, the app that made its render picture`
  if (s.engine_commit !== render.engine_commit) return `it was built on engine ${s.engine_commit.slice(0, 12)}, not ${render.engine_commit.slice(0, 12)}, the engine that made its render picture`
  const built = flyStampEngine(stamp)
  if (!built || !render.engine_commit.startsWith(built.commit)) return `its own engine (${built?.commit.slice(0, 12) ?? 'unnamed'}) isn’t ${render.engine_commit.slice(0, 12)}, the engine that made its render picture`
  if (s.patch_sha256 !== render.patch_sha256) return 'it wasn’t built with its version’s own code change (patch)'
  if (render.feature !== null && s.feature !== render.feature) return `it draws the scene ${s.feature}, not ${render.feature}, the one that made its render picture`
  if (o.camera && !sameFlyCamera(r.start, o.camera)) return 'its start camera isn’t the camera its render picture was taken from'
  if (!o.reported) return 'the page didn’t report where its camera starts, so its start can’t be checked'
  if (!sameFlyCamera(r.start, o.reported, { aspect: false })) return 'the page doesn’t start where its stamp says (its own reported view-0 camera differs)'
  return null
}

// The Evani loading screen: the stamp names the loader (`loader`), the page holds it, and index.html loads it before any other
// script (Evani.Dev docs/SCENES.md: "Every scene carries the Evani loading screen ... first in the page"). Null: it does.
export function flyLoaderProblem(stamp: unknown, indexHtml: string, has: (name: string) => boolean): string | null {
  const loader = typeof stamp === 'object' && stamp !== null ? (stamp as Record<string, unknown>).loader : null
  if (typeof loader !== 'string' || flyPathProblem(loader) !== null || !loader.endsWith('.js')) return 'its evani-fly.json names no Evani loading screen (loader)'
  if (!has(loader)) return `its loading screen ${loader.slice(0, 80)} isn’t in the page`
  const first = /<script\b[^>]*>/i.exec(indexHtml)?.[0] ?? ''
  const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(first)
  const named = (src?.[1] ?? src?.[2] ?? src?.[3] ?? '').replace(/^\.\//, '')
  if (named !== loader) return 'its page doesn’t load the Evani loading screen first'
  return null
}

// The look: the round's trusted reviewer compared the page's first frame with its render picture (src/main/commons/flyLook.ts).
// `by`: the model that answered, as the call's own usage record named it; `differences`: what differs at the renderer level, in
// plain words ("" when nothing does).
export interface FlyLookRecord {
  by: string
  same: true
  differences: string
  at: string
}
// The first frame travels inside the page's ZIP under this name (a picture: no script runs from it).
export const FLY_START_FILE = 'evani-fly-start.jpg'
// The record a send carries beside fly_check (`fly_round`, evani-fly-round/1): what Evani.App found in the trusted round.
export const FLY_ROUND_FORMAT = 'evani-fly-round/1'
export type FlyCameraFrom = 'package' | 'view0'
export interface FlyRound {
  format: typeof FLY_ROUND_FORMAT
  site_sha256: string
  scene: FlyScene
  start: FlyCamera
  render_camera: FlyCamera & { from: FlyCameraFrom }
  picture: { view: 0; sha256: string }
  first_frame: { file: typeof FLY_START_FILE; sha256: string; width: number; height: number }
  look: FlyLookRecord
}
const ISO_RE = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/
const plain = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v) ? v : null)
// The record's form, read strictly: every field, nothing else. `trusted`: whether a model name is on the trusted list (the
// server passes protocol/commonsTrust.ts trustedReviewer). A form check only: the server never compares it with the package.
export function readFlyRound(raw: unknown, trusted: (model: string) => boolean): FlyRound | null | string {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'The send’s fly-around record can’t be read.'
  const o = raw as Record<string, any>
  const only = (x: Record<string, unknown>, keys: string[], what: string): string | null => {
    for (const k of Object.keys(x)) if (!keys.includes(k)) return `The send’s fly-around record has a field it can’t have (${what}“${k.slice(0, 40)}”).`
    return null
  }
  const extra = only(o, ['format', 'site_sha256', 'scene', 'start', 'render_camera', 'picture', 'first_frame', 'look'], '')
  if (extra) return extra
  if (o.format !== FLY_ROUND_FORMAT) return `The send’s fly-around record is not ${FLY_ROUND_FORMAT}.`
  if (typeof o.site_sha256 !== 'string' || !SHA256_HEX.test(o.site_sha256)) return 'The send’s fly-around record names no page hash.'
  if (typeof o.scene === 'object' && o.scene !== null && only(o.scene, ['app', 'feature', 'engine_commit', 'patch_sha256'], 'scene.')) return only(o.scene, ['app', 'feature', 'engine_commit', 'patch_sha256'], 'scene.')
  const scene = readFlyScene(o.scene)
  if (typeof scene === 'string') return `The send’s fly-around record: ${scene}.`
  const CAMERA_KEYS = ['position', 'target', 'up', 'fov_y_deg', 'aspect']
  if (typeof o.start === 'object' && o.start !== null && only(o.start, CAMERA_KEYS, 'start.')) return only(o.start, CAMERA_KEYS, 'start.')
  const start = readFlyCamera(o.start)
  if (typeof start === 'string') return `The send’s fly-around record: ${start}.`
  const rc = o.render_camera
  if (typeof rc === 'object' && rc !== null && only(rc, [...CAMERA_KEYS, 'from'], 'render_camera.')) return only(rc, [...CAMERA_KEYS, 'from'], 'render_camera.')
  const camera = readFlyCamera(rc)
  if (typeof camera === 'string') return `The send’s fly-around record’s render camera: ${camera}.`
  if (rc.from !== 'package' && rc.from !== 'view0') return 'The send’s fly-around record doesn’t say where its render camera came from.'
  if (!sameFlyCamera(start, camera)) return 'The send’s fly-around record says the page doesn’t start at its render camera.'
  const p = o.picture
  if (typeof p !== 'object' || p === null || only(p, ['view', 'sha256'], 'picture.') || p.view !== 0 || typeof p.sha256 !== 'string' || !SHA256_HEX.test(p.sha256)) return 'The send’s fly-around record doesn’t name the render picture it was compared with.'
  const f = o.first_frame
  const dim = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 64 && n <= 4096
  if (typeof f !== 'object' || f === null || only(f, ['file', 'sha256', 'width', 'height'], 'first_frame.') || f.file !== FLY_START_FILE || typeof f.sha256 !== 'string' || !SHA256_HEX.test(f.sha256) || !dim(f.width) || !dim(f.height)) return 'The send’s fly-around record doesn’t name the page’s first frame.'
  const l = o.look
  if (typeof l !== 'object' || l === null || only(l, ['by', 'same', 'differences', 'at'], 'look.')) return 'The send’s fly-around record has no look by a trusted reviewer.'
  const by = plain(l.by, 120)
  if (!by || !trusted(by)) return `The send’s fly-around record’s look wasn’t by a model on the trusted list (${String(l.by ?? 'none').slice(0, 60)}).`
  if (l.same !== true) return 'The send’s fly-around record’s look didn’t find the page the same as its render picture.'
  const differences = plain(l.differences, 1200)
  if (differences === null) return 'The send’s fly-around record’s look can’t be read.'
  if (typeof l.at !== 'string' || !ISO_RE.test(l.at)) return 'The send’s fly-around record’s look has no time.'
  return {
    format: FLY_ROUND_FORMAT,
    site_sha256: o.site_sha256,
    scene,
    start,
    render_camera: { ...camera, from: rc.from },
    picture: { view: 0, sha256: p.sha256 },
    first_frame: { file: FLY_START_FILE, sha256: f.sha256, width: f.width, height: f.height },
    look: { by, same: true, differences, at: l.at }
  }
}
// A page's files against the record that came with it, form only: its stamp says the record's scene and start, and its first
// frame is there, a JPEG with the record's SHA-256 (`sha256`: the caller's hash, hex). Null: they agree.
export function flyRoundSiteProblem(files: readonly { path: string; body: Uint8Array }[], round: FlyRound, sha256: (b: Uint8Array) => string): string | null {
  const byName = new Map(files.map((f) => [f.path, f.body] as const))
  let stamp: unknown = null
  try {
    const raw = byName.get(FLY_STAMP_FILE)
    stamp = raw ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) : null
  } catch {
    stamp = null
  }
  const why = flyStampRoundMismatch(stamp, round)
  if (why) return why
  const frame = byName.get(FLY_START_FILE)
  if (!frame) return 'its first frame isn’t in the page'
  if (!(frame.length > 3 && frame[0] === 0xff && frame[1] === 0xd8 && frame[2] === 0xff)) return 'its first frame isn’t a JPEG picture'
  if (sha256(frame) !== round.first_frame.sha256) return 'its first frame isn’t the one its record names'
  return null
}
// The page's stamp against the record that came with it (both Evani.App's own words; the server reads no package): the same
// scene and the same start. Null: they agree.
export function flyStampRoundMismatch(stamp: unknown, round: FlyRound): string | null {
  const r = flyStampRound(stamp)
  if (typeof r === 'string') return r
  const a = r.scene
  const b = round.scene
  if (a.app !== b.app || a.feature !== b.feature || a.engine_commit !== b.engine_commit || a.patch_sha256 !== b.patch_sha256) return 'its evani-fly.json names another scene than the record that came with it'
  if (!sameFlyCamera(r.start, round.start)) return 'its evani-fly.json starts somewhere else than the record that came with it'
  return null
}

// Addresses in a site's files that would leave its own folder: refused where they would load something (an HTML or SVG
// attribute, CSS url() and @import, a script's import, importScripts, a worker, fetch, a socket, a beacon, a navigation),
// and listed for the owner anywhere else in a script or JSON (they can't load anything there by themselves). The page's
// policy blocks every one of them at run time anyway (it fetches nothing outside its own folder); this check says so before
// anyone flies it. Leaving the folder: another host (http:, https:, ws:, wss:, ftp:, file:, //host, /\host, \\host) or the
// server's root (/path). Relative addresses, #fragments, data: and blob: stay inside.
export function flyAddressLeaves(raw: string): boolean {
  const u = raw.trim().replace(/^['"]|['"]$/g, '').trim()
  if (u === '' || u.startsWith('#') || u.startsWith('?')) return false
  if (/^(?:[a-z][a-z0-9+.-]*):/i.test(u)) return !/^(?:data|blob|javascript|about|mailto):/i.test(u)
  return /^[\\/]/.test(u)
}
const W3_NAMESPACE = /^https?:\/\/www\.w3\.org\//i
const Q = `(?:"([^"]*)"|'([^']*)'|\`([^\`]*)\`)`
const HTML_ATTR = /<[a-z][^>]*?\s(?:src|href|action|formaction|poster|data|background|manifest|ping|cite|longdesc|xlink:href|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
// Refused wherever they stand in markup: a <base>, a meta refresh, and any element that makes a frame or an embedded page
// (the page's policy has frame-src, child-src and object-src 'none'; a scene never needs one: review S1).
const HTML_ALWAYS = [/<base\b[^>]*>/gi, /<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, /<(?:iframe|frame|frameset|object|embed|portal|fencedframe)\b[^>]*>/gi, /<[a-z][^>]*?\ssrcdoc\s*=[^>]*>/gi]
const CSS_LOADS = [/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi, /@import\s+(?:"([^"]*)"|'([^']*)')/gi]
const JS_LOADS = [
  /\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?(?:"([^"]*)"|'([^']*)')/g,
  /\bexport\s*[\w$*{}\s,]*?\s*from\s*(?:"([^"]*)"|'([^']*)')/g,
  // Loads, and every way a page sends its own frame (or a new one) to another address: location.assign/replace, window.open,
  // the Navigation API (review S1).
  ...['\\bimport\\s*\\(', '\\bimportScripts\\s*\\(', '\\bnew\\s+(?:Shared)?Worker\\s*\\(', '\\bfetch\\s*\\(', '\\bnew\\s+(?:WebSocket|EventSource|WebTransport)\\s*\\(', '\\bsendBeacon\\s*\\(', '\\.(?:src|href|action)\\s*=', '\\blocation(?:\\.href)?\\s*=', '\\blocation\\.(?:assign|replace)\\s*\\(', '\\bopen\\s*\\(', '\\bnavigation\\.navigate\\s*\\('].map((lead) => new RegExp(`${lead}\\s*${Q}`, 'g'))
]
// Named anywhere in a script or page: refused whatever they are given. A peer connection reaches the internet past every
// policy (no browser lets a page's policy stop WebRTC); WebTransport likewise; a srcdoc frame is a page with no file of its
// own. A scene never needs them. Text can be disguised, so this stops the plain use only: the sandbox, the separate
// host and the warning line are what keep visitors safe (docs/commons-public-fly.md, review M6).
const JS_ALWAYS = [/\b(?:webkit)?RTCPeerConnection\b/g, /\bRTCDataChannel\b/g, /\bWebTransport\b/g, /\.srcdoc\s*=/g]
export function flyOutsideAddresses(path: string, text: string): { refuse: string[]; warn: string[] } {
  const ext = flyExtOf(path)
  const markup = ext === 'html' || ext === 'svg'
  const refuse = new Set<string>()
  const scan = (re: RegExp, whole = false) => {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (whole) {
        refuse.add(m[0].slice(0, 80))
        continue
      }
      const value = m.slice(1).find((x) => x !== undefined) ?? ''
      // srcset: "a.png 1x, b.png 2x": each address is the first word of each part.
      const values = /srcset\s*=/i.test(m[0]) ? value.split(',').map((x) => x.trim().split(/\s+/)[0] ?? '') : [value]
      for (const v of values) if (flyAddressLeaves(v) && !W3_NAMESPACE.test(v.trim())) refuse.add(v.trim().slice(0, 120))
    }
  }
  if (markup) {
    scan(HTML_ATTR)
    for (const re of HTML_ALWAYS) scan(re, true)
  }
  if (markup || ext === 'css') for (const re of CSS_LOADS) scan(re)
  if (markup || ext === 'js' || ext === 'mjs') {
    for (const re of JS_LOADS) scan(re)
    for (const re of JS_ALWAYS) scan(re, true)
  }
  const warn = new Set<string>()
  if (markup || ext === 'js' || ext === 'mjs' || ext === 'json') {
    const re = /\b(?:https?|wss?):\/\/[^\s'"`)<>\\]{1,200}/gi
    for (let m = re.exec(text); m && warn.size < 20; m = re.exec(text)) {
      const hit = m[0]
      if (!W3_NAMESPACE.test(hit) && ![...refuse].some((r) => r.includes(hit))) warn.add(hit.slice(0, 120))
    }
  }
  return { refuse: [...refuse].slice(0, 20), warn: [...warn] }
}

// Every problem with a site's files before it may be shown to anyone: the names and kinds, the caps, the entry, its stamp
// (free-fly, no character, built from this very package, of this item, on a named engine) and addresses that leave its
// folder. `warnings`: what the owner is told but doesn't stop it (an address inside a script's text).
export function flySiteProblems(files: readonly { path: string; body: Uint8Array }[], o: { contentHash: string; asset: string; style: string }): { problems: string[]; warnings: string[] } {
  const problems: string[] = []
  const warnings: string[] = []
  if (files.length === 0) problems.push('it has no files')
  if (files.length > FLY_MAX_FILES) problems.push(`it has ${files.length} files (at most ${FLY_MAX_FILES})`)
  let total = 0
  const seen = new Set<string>()
  for (const f of files) {
    total += f.body.length
    const why = flyPathProblem(f.path)
    if (why) problems.push(why)
    if (seen.has(String(f.path).toLowerCase())) problems.push(`${String(f.path).slice(0, 80)} is there twice`)
    seen.add(String(f.path).toLowerCase())
    if (f.body.length > FLY_MAX_FILE_BYTES) problems.push(`${String(f.path).slice(0, 80)} is over ${FLY_MAX_FILE_BYTES / 1048576} MB`)
  }
  if (total > FLY_MAX_ZIP_BYTES) problems.push(`it is ${(total / 1048576).toFixed(1)} MB in all (at most ${FLY_MAX_ZIP_BYTES / 1048576} MB)`)
  const byName = new Map(files.map((f) => [f.path, f.body] as const))
  if (!byName.has(FLY_ENTRY)) problems.push(`it has no ${FLY_ENTRY}`)
  let stamp: unknown = null
  try {
    const raw = byName.get(FLY_STAMP_FILE)
    stamp = raw ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) : null
  } catch {
    stamp = null
  }
  const stampWhy = flyStampProblem(stamp, o.contentHash) ?? flyStampItemProblem(stamp, o.asset, o.style) ?? (flyStampEngine(stamp) ? null : 'its evani-fly.json names no engine version and commit')
  if (stampWhy) problems.push(stampWhy)
  for (const f of files) {
    const ext = flyExtOf(String(f.path))
    if (!['html', 'svg', 'css', 'js', 'mjs', 'json'].includes(ext)) continue
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(f.body)
    } catch {
      problems.push(`${f.path.slice(0, 80)} is not UTF-8 text`)
      continue
    }
    const a = flyOutsideAddresses(f.path, text)
    for (const r of a.refuse) problems.push(`${f.path.slice(0, 80)} loads from outside its own folder: ${r}`)
    for (const x of a.warn) warnings.push(`${f.path.slice(0, 80)} names ${x}`)
  }
  return { problems: [...new Set(problems)].slice(0, 40), warnings: [...new Set(warnings)].slice(0, 40) }
}
