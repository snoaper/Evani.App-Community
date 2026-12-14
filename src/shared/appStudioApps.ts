// App Studio for EXISTING apps: the review-before-release stage. An app that
// already lives in a project (a web app, a static HTML site, a Capacitor or
// Cordova app with an Android shell...) is "attached" to App Studio: Evani.App
// keeps a note of where it is, how to start its preview, where it ships to and
// what its live version is. Nothing in the project is copied, moved or changed.
//
// Then a review shows it twice, side by side in device frames:
//   Before  the live version: the production URL (in an isolated view), or a
//           git ref (the last release tag, main, the last commit) exported with
//           `git archive` into a temporary folder in Evani.App's app data and
//           served on its own port;
//   After   the working copy (the uncommitted or unreleased changes), served by
//           the app's own dev server; or another git ref.
// with a "What changed" list, Approve / Request changes / Reject, and Ship
// (publish the web version with the project's own deploy command, and/or the
// Android build), which stays off until the current version is approved.
//
// Pure (no runtime imports): the main process, the window and the tests share
// it. Detection is src/main/appStudioDetect.ts, git and servers are
// appStudioTree.ts / appStudioServe.ts, the wiring is appStudioReview.ts.

// ---- What an app is ----

export type AppFramework = 'vite' | 'next' | 'astro' | 'cra' | 'sveltekit' | 'nuxt' | 'angular' | 'parcel' | 'static' | 'other'

export const FRAMEWORK_LABELS: Record<AppFramework, string> = {
  vite: 'Vite web app',
  next: 'Next.js web app',
  astro: 'Astro site',
  cra: 'React (Create React App)',
  sveltekit: 'SvelteKit app',
  nuxt: 'Nuxt app',
  angular: 'Angular app',
  parcel: 'Parcel web app',
  static: 'HTML site',
  other: 'Web app'
}

export type ReleaseTarget = 'web' | 'android'
export const RELEASE_TARGETS: readonly ReleaseTarget[] = ['web', 'android']
export const TARGET_LABELS: Record<ReleaseTarget, string> = { web: 'Web', android: 'Android' }

// How the preview runs.
//   vite    the app's own Vite (its dev script is plain `vite ...`), run with a
//           small wrapper config kept in Evani.App's app data so caches don't
//           land in the project (falls back to the plain command)
//   script  `npm run <script>` with the port passed the framework's way
//   static  Evani.App serves the folder itself (plain HTML sites)
export type PreviewMode = 'vite' | 'script' | 'static'

export interface PreviewSpec {
  mode: PreviewMode
  script?: string // vite / script: the package.json script (e.g. "dev")
  args?: string[] // vite: extra arguments from that script (never host or port)
  dir?: string // static: the folder to serve, relative to the app ('' = the app folder)
  port?: number // a fixed port the app needs (e.g. for sign-in redirects); otherwise a free one
  path?: string // the page to open, e.g. "/app/" (default "/")
}

export interface AndroidShell {
  kind: 'capacitor' | 'cordova' | 'native'
  appId?: string
  remoteUrl?: string // Capacitor server.url: the shell loads this live site instead of a bundled build
  folder: boolean // there's an android/ project
}

// What the detector found (read-only) and suggests attaching.
export interface AppCandidate {
  rel: string // the app's folder relative to the project ('' = the project folder), forward slashes
  name: string
  framework: AppFramework
  preview: PreviewSpec | null // null: no way to preview it was found
  targets: ReleaseTarget[]
  liveUrls: { url: string; from: string }[] // possible production URLs, best first
  deployScript?: string // the project's own web deploy command (a package.json script)
  deployCommand?: string // what that script runs (for the plan)
  android?: AndroidShell
  androidScript?: string // the project's own Android build script
  pwa: boolean
  cloudflare?: { kind: 'pages' | 'worker'; name?: string }
  reasons: string[] // why it's an app, in plain words
  score: number // higher first
}

// Compare against (the default "before" of a new review).
export type BeforeDefault = 'live' | 'head' | 'release' | 'main' | 'thread'

export const BEFORE_LABELS: Record<BeforeDefault, string> = {
  live: 'The live site',
  head: 'The last commit',
  release: 'The last release tag',
  main: 'The main branch',
  thread: 'Before the latest threads’ changes'
}

// An app attached to App Studio (kept in Evani.App's app data, per project).
export interface StudioApp {
  id: string // a short slug, unique in the project
  name: string
  rel: string // folder relative to the project ('' = the project folder)
  framework: AppFramework
  preview: PreviewSpec
  targets: ReleaseTarget[]
  live: { url?: string; ref?: string } // the production URL; the commit/tag the live version was built from
  beforeDefault: BeforeDefault
  deployScript?: string
  deployCommand?: string
  android?: AndroidShell
  androidScript?: string
  pwa?: boolean
  addedAt: number
  addedBy: 'user' | 'orchestrator' | 'tess'
}

// ---- Before and after ----

export type BeforeSpec = { kind: 'url'; url: string } | { kind: 'ref'; ref: string; label?: string }
export type AfterSpec = { kind: 'working' } | { kind: 'ref'; ref: string }

// What a review compares (kept with it).
export interface AppReview {
  id: string
  projectId: string
  appId: string
  before: BeforeSpec
  after: AfterSpec
  note?: string
  createdAt: number
  updatedAt: number
  requestedBy: 'user' | 'orchestrator' | 'tess'
  toolUseId?: string // the studio_review call (its card sits right after it in the chat)
  open: boolean // closed: its temporary folder is cleaned up
  // The owner acted on this review's card (Open in Browser, Open in App Studio or Dismiss): that card is handled and is
  // never put back or posted again for the same changes. A studio_review call about new changes still posts a new card.
  handled?: ReviewCardHandled
}

export type ReviewCardHow = 'browser' | 'studio' | 'dismissed'
export interface ReviewCardHandled {
  how: ReviewCardHow
  at: number
  call: string // the studio_review call whose card it was (the review's toolUseId then, else its updatedAt)
  fingerprint?: string | null // the after-version's changes then: the same changes never get a new card
}
// The call a review's latest card belongs to.
export const reviewCall = (r: Pick<AppReview, 'toolUseId' | 'updatedAt'>): string => r.toolUseId ?? String(r.updatedAt)
// The words of a handled card's one line.
export const HANDLED_WORDS: Record<ReviewCardHow, string> = {
  browser: 'Opened in the Browser',
  studio: 'Opened in App Studio',
  dismissed: 'Dismissed'
}

// ---- Decisions (approval per app and after-version) ----

export type ReviewStatus = 'pending' | 'approved' | 'changes' | 'rejected'
export const STATUS_LABELS: Record<ReviewStatus, string> = {
  pending: 'Waiting for review',
  approved: 'Approved',
  changes: 'Changes requested',
  rejected: 'Rejected'
}

export interface ReviewDecision {
  status: Exclude<ReviewStatus, 'pending'> | 'override'
  fingerprint: string // the after-version decided on
  at: number
  comment?: string
  reviewId?: string
  screenshot?: boolean
  target?: ReleaseTarget // 'override': shipped without approval to this target
}

export interface ReviewState {
  status: ReviewStatus
  decision?: ReviewDecision // the decision in force (same fingerprint)
  changedSince?: ReviewDecision // the last decision, made on an earlier version
}

// The status for the current after-version: the latest decision made on this
// very version; anything decided on an earlier version no longer counts (new
// changes reset it to pending). Overrides are logged but aren't decisions.
export function reviewStateFor(decisions: readonly ReviewDecision[] | undefined, fingerprint: string | null): ReviewState {
  const real = (decisions ?? []).filter((d) => d.status !== 'override')
  const last = real[real.length - 1]
  if (!fingerprint) return { status: 'pending', ...(last ? { changedSince: last } : {}) }
  for (let i = real.length - 1; i >= 0; i--) {
    if (real[i].fingerprint === fingerprint) return { status: real[i].status as Exclude<ReviewStatus, 'pending'>, decision: real[i] }
  }
  return { status: 'pending', ...(last ? { changedSince: last } : {}) }
}

// ---- Ship gating ----

export interface ShipGate {
  allowed: boolean
  needsOverride: boolean // not approved: shipping needs an explicit "ship anyway"
  reason: string
}

export function shipGate(state: Pick<ReviewState, 'status'>, override = false): ShipGate {
  if (state.status === 'approved') return { allowed: true, needsOverride: false, reason: 'Approved: this version can ship.' }
  const why =
    state.status === 'rejected'
      ? 'This version was rejected.'
      : state.status === 'changes'
        ? 'Changes were requested on this version.'
        : 'This version hasn’t been approved yet.'
  if (override) return { allowed: true, needsOverride: true, reason: `${why} Shipping anyway, as you confirmed.` }
  return { allowed: false, needsOverride: true, reason: `${why} Approve it first, or ship anyway with an extra confirmation.` }
}

// ---- Ship plans ----

export interface AppShipPlan {
  target: ReleaseTarget
  available: boolean
  command?: string // what runs, e.g. "npm run deploy:pages"
  script?: string
  steps: string[]
  notes: string[]
  question: string // the first confirmation
  confirm: string // the second, explicit one
  missing?: string // why it isn't available
  url?: string // where the web version goes
}

const appLabel = (app: Pick<StudioApp, 'name'>) => app.name || 'the app'

export function webShipPlan(app: Pick<StudioApp, 'name' | 'deployScript' | 'deployCommand' | 'live' | 'rel'>): AppShipPlan {
  const where = app.rel ? ` in ${app.rel}/` : ''
  if (!app.deployScript) {
    return {
      target: 'web',
      available: false,
      steps: [],
      notes: ['Add a deploy script to the app’s package.json (or set the publish command in the app’s settings), then it shows here.'],
      question: '',
      confirm: '',
      missing: 'No publish command was found for the web version.'
    }
  }
  const url = app.live.url
  const command = `npm run ${app.deployScript}`
  return {
    target: 'web',
    available: true,
    command,
    script: app.deployScript,
    steps: [`Run the project’s own publish command${where}: ${command}`, 'Show every line it prints here'],
    notes: [
      'Evani.App doesn’t publish anything itself: this is the project’s own command, using its own sign-ins.',
      ...(app.deployCommand ? [`It runs: ${clip(app.deployCommand, 200)}`] : []),
      ...(url ? [`It updates the live site, ${url}, for everyone.`] : [])
    ],
    question: `Publish the web version of ${appLabel(app)}${url ? ` to ${url}` : ''}? It runs ${command}.`,
    confirm: `Really publish ${appLabel(app)} now? This changes the live site${url ? ` (${hostOf(url)})` : ''} for everyone who uses it.`,
    ...(url ? { url } : {})
  }
}

export function androidShipPlan(app: Pick<StudioApp, 'name' | 'android' | 'androidScript' | 'rel' | 'targets'>, o: { hasBuildScript: boolean }): AppShipPlan {
  const remote = app.android?.remoteUrl
  const notes: string[] = []
  if (remote) {
    notes.push(
      `The Android app is a shell that loads the live web app (${remote}). Publishing the web version updates what Android users see; build a new Android app only for changes to the shell itself (permissions, plugins, icons, version).`
    )
  }
  if (!app.android) {
    return { target: 'android', available: false, steps: [], notes, question: '', confirm: '', missing: 'This app has no Android project (Capacitor, Cordova or an android folder).' }
  }
  if (app.androidScript) {
    const command = `npm run ${app.androidScript}`
    return {
      target: 'android',
      available: true,
      command,
      script: app.androidScript,
      steps: [`Run the project’s own Android build: ${command}`, 'Show every line it prints here'],
      notes: [...notes, 'It uses the project’s own signing set-up. Nothing is uploaded to Google Play unless that command does so itself.'],
      question: `Build the Android app of ${appLabel(app)} with ${command}?`,
      confirm: `Really start the Android build of ${appLabel(app)} now?`
    }
  }
  if (app.android.kind !== 'capacitor') {
    return {
      target: 'android',
      available: false,
      steps: [],
      notes,
      question: '',
      confirm: '',
      missing: 'Add an Android build script to the app’s package.json (e.g. "android:build"), then it shows here.'
    }
  }
  return {
    target: 'android',
    available: true,
    command: 'npm run build, then cap sync android, then gradlew assembleDebug',
    steps: [
      ...(o.hasBuildScript ? ['Build the web part (npm run build)'] : []),
      'Copy it into the Android project (cap sync android)',
      'Build a test APK (gradlew assembleDebug) you can install on your phone'
    ],
    notes: [...notes, 'A test (debug) build: for a signed Play build, add the project’s own release script.'],
    question: `Build a test APK of ${appLabel(app)} from the approved version?`,
    confirm: `Really start the Android build of ${appLabel(app)} now?`
  }
}

// ---- Parsing the studio_review tool's before / after ----

export type BeforeRequest = { kind: 'url'; url: string } | { kind: 'keyword'; which: BeforeDefault } | { kind: 'ref'; ref: string }

const REF_RE = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\-/^~]{1,200}$/

export function validRef(ref: string): boolean {
  const r = String(ref ?? '').trim()
  return REF_RE.test(r) && !r.startsWith('-') && !r.endsWith('.lock') && !r.endsWith('/') && !r.endsWith('.')
}

// An http(s) address (no credentials, no other schemes), normalised; null otherwise.
export function cleanUrl(raw: string): string | null {
  const text = String(raw ?? '').trim()
  if (!/^https?:\/\//i.test(text)) return null
  try {
    const u = new URL(text)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null
    return u.toString()
  } catch {
    return null
  }
}

export const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

// Hosts that are never an app's own live site: AI chats, code hosts and this PC (the README scan skips them too:
// appStudioDetect.ts README_SKIP). A saved live address on one of them is ignored when a review picks its "before".
const NOT_A_LIVE_SITE = /(^|\.)(claude\.ai|anthropic\.com|openai\.com|chatgpt\.com|github\.com|gitlab\.com|bitbucket\.org|localhost|127\.0\.0\.1)$/i
export function isNotALiveSite(url: string): boolean {
  try {
    return NOT_A_LIVE_SITE.test(new URL(url).hostname)
  } catch {
    return false
  }
}

// "live", "production", "release", "main", "head", a URL or a git ref.
export function parseBefore(raw: string | undefined | null): BeforeRequest | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const url = cleanUrl(text)
  if (url) return { kind: 'url', url }
  const w = text.toLowerCase()
  if (/^(live|production|prod|the live (site|version)|deployed|published)$/.test(w)) return { kind: 'keyword', which: 'live' }
  if (/^(release|last release|latest release|release tag|last tag|tag)$/.test(w)) return { kind: 'keyword', which: 'release' }
  if (/^(main|master|main branch|the main branch|trunk)$/.test(w)) return { kind: 'keyword', which: 'main' }
  if (/^(thread|threads|before (this|the) threads?'?s? changes|last commit before (the|this) threads?'?s? changes|before the changes)$/.test(w)) return { kind: 'keyword', which: 'thread' }
  if (/^(head|last commit|latest commit|committed)$/.test(w)) return { kind: 'keyword', which: 'head' }
  if (validRef(text)) return { kind: 'ref', ref: text }
  return null
}

export function parseAfter(raw: string | undefined | null): AfterSpec | null {
  const text = String(raw ?? '').trim()
  if (!text || /^(working|working copy|working tree|worktree|current|uncommitted|local)$/i.test(text)) return { kind: 'working' }
  return validRef(text) ? { kind: 'ref', ref: text } : null
}

// The facts the before-source is resolved from (worked out in the main process from git).
export interface BeforeFacts {
  head: string | null // HEAD's commit
  releaseTag: string | null // the newest release-looking tag reachable from HEAD
  mainRef: string | null // origin/main, origin/master, main or master (whichever exists first)
  refExists: (ref: string) => boolean
  // The last commit before the recent threads that changed this app started (Threads), if any.
  threadBase?: { commit: string; task: string } | null
}

export type BeforeResolution = { ok: true; before: BeforeSpec; note?: string } | { ok: false; error: string }

// Which "before" a review shows: the one asked for, else the app's default,
// falling back step by step (live site -> last release -> main -> last commit)
// when that one isn't there.
export function resolveBefore(request: BeforeRequest | null, app: Pick<StudioApp, 'live' | 'beforeDefault'>, facts: BeforeFacts): BeforeResolution {
  const byKeyword = (which: BeforeDefault, strict: boolean): BeforeResolution | null => {
    if (which === 'live') {
      // An address saved before the detector learned better (Evani.App's own card said "The live site (claude.ai)"):
      // an AI chat, a code host or this PC is never an app's live site, so it counts as no address.
      if (app.live.url && !isNotALiveSite(app.live.url)) return { ok: true, before: { kind: 'url', url: app.live.url } }
      if (strict) return { ok: false, error: 'This app has no live site address yet. Give the address (before: "https://…"), or a git ref.' }
      return null
    }
    if (which === 'release') {
      if (facts.releaseTag) return { ok: true, before: { kind: 'ref', ref: facts.releaseTag, label: `release ${facts.releaseTag}` } }
      if (strict) return { ok: false, error: 'No release tag was found in this repository. Give a git ref instead.' }
      return null
    }
    if (which === 'thread') {
      if (facts.threadBase) return { ok: true, before: { kind: 'ref', ref: facts.threadBase.commit, label: `before “${clip(facts.threadBase.task, 60)}”` } }
      if (facts.head) return { ok: true, before: { kind: 'ref', ref: 'HEAD', label: 'the last commit' }, note: 'No recent thread changed this app, so it compares with the last commit.' }
      if (strict) return { ok: false, error: 'This folder has no commits yet, so there is no "before" to compare with.' }
      return null
    }
    if (which === 'main') {
      if (facts.mainRef) return { ok: true, before: { kind: 'ref', ref: facts.mainRef, label: facts.mainRef } }
      if (strict) return { ok: false, error: 'There is no main (or master) branch. Give a git ref instead.' }
      return null
    }
    if (facts.head) return { ok: true, before: { kind: 'ref', ref: 'HEAD', label: 'the last commit' } }
    if (strict) return { ok: false, error: 'This folder has no commits yet, so there is no "before" to compare with.' }
    return null
  }
  if (request?.kind === 'url') return { ok: true, before: { kind: 'url', url: request.url } }
  if (request?.kind === 'ref') {
    if (!facts.refExists(request.ref)) return { ok: false, error: `There is no git ref "${request.ref}" in this repository.` }
    return { ok: true, before: { kind: 'ref', ref: request.ref } }
  }
  if (request?.kind === 'keyword') return byKeyword(request.which, true)!
  const order: BeforeDefault[] = [app.beforeDefault, 'live', 'release', 'main', 'head']
  for (const which of [...new Set(order)]) {
    const r = byKeyword(which, false)
    if (!r || !r.ok) continue
    if (which === app.beforeDefault) return r
    return { ...r, note: `${BEFORE_LABELS[app.beforeDefault]} isn’t available, so it shows ${beforeLabel(r.before).toLowerCase()} instead.` }
  }
  return { ok: false, error: 'There is nothing to compare with yet: no live site address and no commits.' }
}

export function beforeLabel(b: BeforeSpec): string {
  // An address asked for by name on an AI chat, a code host or this PC is shown as that page, never as the app's live
  // site (Evani.App's card once said "Before: The live site (claude.ai)").
  if (b.kind === 'url') return isNotALiveSite(b.url) ? `The page at ${hostOf(b.url)}` : `The live site (${hostOf(b.url)})`
  if (b.label) return b.label.charAt(0).toUpperCase() + b.label.slice(1)
  return b.ref === 'HEAD' ? 'The last commit' : `Version ${b.ref}`
}

export function afterLabel(a: AfterSpec): string {
  return a.kind === 'working' ? 'Your working copy' : `Version ${a.ref}`
}

// ---- Finding the app a request or a thread's files are about ----

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

// The attached app a name or path names: its id, name, or folder (exact, then loose).
export function matchApp<T extends Pick<StudioApp, 'id' | 'name' | 'rel'>>(apps: readonly T[], query: string | undefined | null): T | null {
  const q = String(query ?? '').trim()
  if (!q) return apps.length === 1 ? apps[0] : null
  const rel = normalizeRel(q)
  const exact = apps.find((a) => a.id === q || a.name.toLowerCase() === q.toLowerCase() || (rel !== null && a.rel === rel))
  if (exact) return exact
  const s = squash(q)
  if (!s) return null
  const loose = apps.filter((a) => squash(a.name) === s || squash(a.id) === s || (a.rel && squash(a.rel.split('/').pop() ?? '') === s))
  if (loose.length === 1) return loose[0]
  const partial = apps.filter((a) => squash(a.name).includes(s) || s.includes(squash(a.name)))
  return partial.length === 1 ? partial[0] : null
}

// A folder inside the project, relative, forward slashes ('' for the project itself); null if it climbs out.
export function normalizeRel(raw: string): string | null {
  let t = String(raw ?? '').trim().replace(/\\/g, '/')
  if (t === '.' || t === './' || t === '/') return ''
  t = t.replace(/^\.\//, '').replace(/\/+$/, '')
  if (/^[a-zA-Z]:\//.test(t) || t.startsWith('/') || t.startsWith('~')) return null
  const parts = t.split('/').filter((p) => p && p !== '.')
  if (parts.some((p) => p === '..' || /[<>:"|?*]/.test(p))) return null
  return parts.join('/')
}

// Is a file (relative to the project, forward slashes) inside the app's folder?
export function appContains(appRel: string, fileRel: string): boolean {
  const f = fileRel.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!appRel) return !f.startsWith('../') && f !== '..'
  const a = appRel.toLowerCase()
  const fl = f.toLowerCase()
  return fl === a || fl.startsWith(`${a}/`)
}

// The app most of these files are in (the deepest folder wins), or null.
// An app App Studio reviews for release, so a ready-to-check card offers "Open in
// App Studio": one you added yourself, or one with a way out (a live site, a
// deploy script, an Android build). Not an app the orchestrator attached just to
// show a dev build once (e.g. a game checked on its dev server): that card
// offers the Browser tab instead.
export function isReleaseReviewApp(
  app: Pick<StudioApp, 'addedBy' | 'live' | 'deployScript' | 'android' | 'androidScript'>
): boolean {
  if (app.addedBy === 'user') return true
  return !!(app.live?.url || app.live?.ref || app.deployScript || app.android || app.androidScript)
}

export function appForFiles<T extends Pick<StudioApp, 'rel'>>(apps: readonly T[], files: readonly string[]): T | null {
  let best: { app: T; n: number } | null = null
  const sorted = [...apps].sort((a, b) => b.rel.length - a.rel.length)
  for (const app of sorted) {
    const n = files.filter((f) => appContains(app.rel, f) && !sorted.some((o) => o !== app && o.rel.length > app.rel.length && appContains(o.rel, f))).length
    if (n && (!best || n > best.n)) best = { app, n }
  }
  return best?.app ?? null
}

// A short id for an app, unique among `taken`.
export function appIdFor(name: string, rel: string, taken: readonly string[]): string {
  const base =
    String(name || rel.split('/').pop() || 'app')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'app'
  let id = base
  for (let i = 2; taken.includes(id); i++) id = `${base}-${i}`
  return id
}

// A new attached app from what the detector found.
export function appFromCandidate(c: AppCandidate, taken: readonly string[], now: number, addedBy: StudioApp['addedBy'] = 'user'): StudioApp {
  const url = c.liveUrls[0]?.url
  return {
    id: appIdFor(c.name, c.rel, taken),
    name: c.name,
    rel: c.rel,
    framework: c.framework,
    preview: c.preview ?? { mode: 'static', dir: '', path: '/' },
    targets: c.targets.length ? c.targets : ['web'],
    live: url ? { url } : {},
    beforeDefault: url ? 'live' : 'head',
    ...(c.deployScript ? { deployScript: c.deployScript } : {}),
    ...(c.deployCommand ? { deployCommand: c.deployCommand } : {}),
    ...(c.android ? { android: c.android } : {}),
    ...(c.androidScript ? { androidScript: c.androidScript } : {}),
    ...(c.pwa ? { pwa: true } : {}),
    addedAt: now,
    addedBy
  }
}

// The app's settings as edited in the window, checked.
export interface AppEdit {
  name?: string
  preview?: Partial<PreviewSpec>
  targets?: ReleaseTarget[]
  liveUrl?: string | null
  liveRef?: string | null
  beforeDefault?: BeforeDefault
  deployScript?: string | null
  androidScript?: string | null
}

export function applyAppEdit(app: StudioApp, edit: AppEdit): StudioApp {
  const next: StudioApp = { ...app, preview: { ...app.preview }, live: { ...app.live } }
  if (edit.name !== undefined) {
    // eslint-disable-next-line no-control-regex
    const name = String(edit.name).replace(/[\x00-\x1f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (!name) throw new Error('Give the app a name.')
    next.name = name
  }
  if (edit.preview) {
    const p = edit.preview
    if (p.mode !== undefined) {
      if (!['vite', 'script', 'static'].includes(p.mode)) throw new Error('Unknown way to start the preview.')
      next.preview.mode = p.mode
    }
    if (p.script !== undefined) {
      const s = String(p.script).trim()
      if (s && !/^[A-Za-z0-9:_.\-]{1,80}$/.test(s)) throw new Error('That isn’t a package.json script name.')
      if (s) next.preview.script = s
      else delete next.preview.script
    }
    if (p.dir !== undefined) {
      const d = normalizeRel(String(p.dir))
      if (d === null) throw new Error('The folder to serve has to be inside the app’s folder.')
      next.preview.dir = d
    }
    if (p.port !== undefined) {
      const n = Number(p.port)
      if (p.port === null || (p.port as unknown) === '' || n === 0) delete next.preview.port
      else if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('A port is a number from 1024 to 65535.')
      else next.preview.port = n
    }
    if (p.path !== undefined) next.preview.path = cleanPath(String(p.path))
    if ((next.preview.mode === 'vite' || next.preview.mode === 'script') && !next.preview.script) throw new Error('Say which package.json script starts the preview.')
  }
  if (edit.targets !== undefined) {
    const t = RELEASE_TARGETS.filter((x) => edit.targets!.includes(x))
    if (!t.length) throw new Error('Pick at least one place it ships to (Web or Android).')
    next.targets = t
  }
  if (edit.liveUrl !== undefined) {
    if (edit.liveUrl === null || !String(edit.liveUrl).trim()) delete next.live.url
    else {
      const url = cleanUrl(String(edit.liveUrl))
      if (!url) throw new Error('The live site address has to start with https:// (or http://).')
      next.live.url = url
    }
  }
  if (edit.liveRef !== undefined) {
    if (edit.liveRef === null || !String(edit.liveRef).trim()) delete next.live.ref
    else if (!validRef(String(edit.liveRef))) throw new Error('That isn’t a git ref (a tag, branch or commit).')
    else next.live.ref = String(edit.liveRef).trim()
  }
  if (edit.beforeDefault !== undefined) {
    if (!(edit.beforeDefault in BEFORE_LABELS)) throw new Error('Unknown “compare against”.')
    next.beforeDefault = edit.beforeDefault
  }
  for (const key of ['deployScript', 'androidScript'] as const) {
    const v = edit[key]
    if (v === undefined) continue
    if (v === null || !String(v).trim()) delete next[key]
    else if (!/^[A-Za-z0-9:_.\-]{1,80}$/.test(String(v).trim())) throw new Error('That isn’t a package.json script name.')
    else next[key] = String(v).trim()
  }
  if (edit.deployScript !== undefined) delete next.deployCommand // re-read from package.json
  return next
}

// "/app/" style: starts with a slash, no scheme or host.
export function cleanPath(raw: string): string {
  const t = String(raw ?? '').trim()
  if (!t) return '/'
  if (/^[a-z]+:/i.test(t) || t.startsWith('//')) throw new Error('The page to open is a path like /app/, not a full address.')
  return (t.startsWith('/') ? t : `/${t}`).slice(0, 300)
}

// ---- "What changed" (a cheap call; the facts come from git) ----

export interface ChangeFacts {
  base: string // what it's counted from, in words ("the last commit", "release v1.2")
  commits: { subject: string; body: string }[] // newest first, capped
  moreCommits: number
  files: { path: string; status: string }[] // changed files in the app (A/M/D/R/?), relative to the app
  diffStat: string
  diff: string // a trimmed unified diff of the text files
}

export interface ChangeGroup {
  screen: string // "Today screen", "Add family member dialog", "Everywhere"
  changes: string[]
}

export interface ChangeSummary {
  key: string
  groups: ChangeGroup[]
  source: 'ai' | 'fallback' | 'none'
  error?: string
  base: string
  fileCount: number
  commitCount: number
  at: number
}

export const CHANGES_SYSTEM = `You write the "What changed" list for an app review in Evani.App. The owner of the app is not technical and is about to compare the old and new versions of the app side by side before it goes live.
Describe what a person using the app will notice, in plain everyday words. No file names, no code, no jargon.
Group the changes by the screen or part of the app they're on (e.g. "Today screen", "Add family member dialog", "Settings"); use "Everywhere" for app-wide changes and "Behind the scenes" for changes nobody sees (tests, scripts, data fixes); put that group last.
Each change: at most 18 words, starting with what changed, e.g. "New reminder card after logging a meal" or "Family member names no longer get cut off".
Reply with JSON only: {"groups": [{"screen": "...", "changes": ["...", "..."]}]}. At most 6 groups and 12 changes in all.`

export const CHANGES_JSON_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: { type: 'object', properties: { screen: { type: 'string' }, changes: { type: 'array', items: { type: 'string' } } }, required: ['screen', 'changes'] }
    }
  },
  required: ['groups']
}

const MAX_CHANGE_PROMPT = 14_000

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function changesPrompt(app: Pick<StudioApp, 'name'>, f: ChangeFacts): string {
  const lines: string[] = [`App: ${app.name}`, `Changes counted from ${f.base}.`, '']
  lines.push(`Commits (${f.commits.length}${f.moreCommits ? ` of ${f.commits.length + f.moreCommits}` : ''}), newest first:`)
  if (!f.commits.length) lines.push('(none)')
  for (const c of f.commits.slice(0, 40)) lines.push(`- ${clip(c.subject, 200)}${c.body ? `\n  ${clip(c.body.replace(/\s*\n\s*/g, ' '), 300)}` : ''}`)
  lines.push('', `Changed files (${f.files.length}${f.diffStat ? `; ${f.diffStat}` : ''}):`)
  for (const file of f.files.slice(0, 80)) lines.push(`- ${file.status} ${file.path}`)
  if (f.files.length > 80) lines.push(`- … and ${f.files.length - 80} more`)
  const head = lines.join('\n')
  const room = MAX_CHANGE_PROMPT - head.length - 40
  return room > 400 && f.diff ? `${head}\n\nThe changes themselves (trimmed):\n${clip(f.diff, room)}` : clip(head, MAX_CHANGE_PROMPT)
}

const cleanChange = (t: string) => {
  let s = String(t ?? '').replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim()
  const words = s.split(' ')
  if (words.length > 22) s = words.slice(0, 22).join(' ') + '…'
  return s
}

// One `claude -p --output-format json` result: structured output, else JSON in the text.
export function parseChangesReply(stdout: string): ChangeGroup[] {
  const out = JSON.parse(stdout)
  if (out.is_error && !/structured/i.test(String(out.subtype ?? ''))) throw new Error(String(out.result || 'Claude reported an error'))
  let value: any = out.structured_output
  if (!value || typeof value !== 'object') {
    const text = String(out.result ?? '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('The list was not JSON.')
    value = JSON.parse(text.slice(start, end + 1))
  }
  if (!value || !Array.isArray(value.groups)) throw new Error('The list came back in the wrong shape.')
  const groups: ChangeGroup[] = []
  let total = 0
  for (const g of value.groups) {
    const screen = cleanChange(typeof g?.screen === 'string' ? g.screen : '').slice(0, 60) || 'Everywhere'
    const changes = (Array.isArray(g?.changes) ? g.changes : []).map((c: unknown) => cleanChange(typeof c === 'string' ? c : '')).filter(Boolean)
    const room = 12 - total
    if (!changes.length || room <= 0) continue
    groups.push({ screen, changes: changes.slice(0, room) })
    total += Math.min(changes.length, room)
    if (groups.length >= 6) break
  }
  return groups
}

// No call (or it failed): the commit subjects and the changed files, grouped by folder.
export function fallbackChanges(f: ChangeFacts): ChangeGroup[] {
  const groups: ChangeGroup[] = []
  if (f.commits.length) {
    const subjects = f.commits.slice(0, 8).map((c) => clip(c.subject, 120))
    if (f.commits.length + f.moreCommits > 8) subjects.push(`… and ${f.commits.length + f.moreCommits - 8} more commits`)
    groups.push({ screen: 'Saved changes (commits)', changes: subjects })
  }
  if (f.files.length) {
    const byFolder = new Map<string, number>()
    for (const file of f.files) {
      const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '(app folder)'
      byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1)
    }
    const lines = [...byFolder.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([folder, n]) => `${n} file${n === 1 ? '' : 's'} changed in ${folder}`)
    groups.push({ screen: 'Files changed', changes: lines })
  }
  return groups
}

export const hasChangeFacts = (f: ChangeFacts) => f.commits.length + f.moreCommits + f.files.length > 0

export async function summarizeChanges(app: Pick<StudioApp, 'name'>, f: ChangeFacts, key: string, ask: (prompt: string) => Promise<string>, now = Date.now()): Promise<ChangeSummary> {
  const base = { key, base: f.base, fileCount: f.files.length, commitCount: f.commits.length + f.moreCommits, at: now }
  if (!hasChangeFacts(f)) return { ...base, groups: [], source: 'none' }
  try {
    const groups = parseChangesReply(await ask(changesPrompt(app, f)))
    if (!groups.length) throw new Error('The list was empty.')
    return { ...base, groups, source: 'ai' }
  } catch (e) {
    return { ...base, groups: fallbackChanges(f), source: 'fallback', error: String((e as Error)?.message ?? e).slice(0, 300) }
  }
}

// ---- What the window shows ----

// A thread whose changes are in this review (Threads attribution).
export interface ReviewThread {
  agentId: string
  task: string
  state: string // its Threads state (review, verified, committed...)
  files: number
  endedAt?: number
}

// The review card in the project's chat (studio_review).
export interface StudioReviewCard {
  reviewId: string
  projectId: string
  appId: string
  appName: string
  before: string // label
  after: string // label
  note?: string
  createdAt: number
  // Where to look first (src/shared/reviewTarget.ts): a page, scene or game opens in
  // the Browser tab, a phone or tablet app's screens in App Studio. Cards from before
  // this was added have none: App Studio, as they always were.
  primary?: 'browser' | 'studio'
  call?: string // the studio_review call that posted it (reviewCall); cards from before this was added have none
}

export const studioReviewItemId = (reviewId: string) => `studio-review-${reviewId}`

// One app in the list, with where its review stands.
export interface StudioAppView extends StudioApp {
  state: ReviewState
  fingerprint: string | null
  review?: AppReview // the open review, if any
  path: string // full path
  missing?: boolean // the folder isn't there any more
}

// The servers and URLs of an open review.
export interface ReviewRun {
  reviewId: string
  before: { url: string; kind: 'url' | 'ref'; label: string; commit?: string }
  after: { url: string; kind: 'working' | 'ref'; label: string; commit?: string }
  fingerprint: string | null
  notes: string[]
}

export type ReviewProgress = { side: 'before' | 'after'; line: string }

// "What changed" as the window shows it.
export interface ReviewChanges {
  summary: ChangeSummary | null // null: not made yet (refresh to make it)
  files: { path: string; status: string }[]
  threads: ReviewThread[]
  base: string
  fingerprint: string | null
  noGit?: boolean
}

// The "Compare against" choices for one app.
export interface BeforeOptions {
  live?: string // the live site's address
  thread?: string // the recent thread whose changes "before the threads' changes" goes back past
  head?: string // the last commit (short)
  release?: string // the last release tag
  main?: string // origin/main, main...
}

// A publish or build of an attached app (streamed to the Ship panel).
export interface AppShipState {
  id: string
  appId: string
  target: ReleaseTarget
  phase: 'running' | 'done' | 'failed' | 'cancelled'
  command: string
  step: string
  startedAt: number
  endedAt?: number
  override?: boolean // shipped without approval (you confirmed)
  failure?: { summary: string; detail: string }
  artifact?: string // the APK, for a test build
}

export interface AppShipView {
  web?: AppShipPlan
  android?: AppShipPlan
  state: ReviewState
  gate: ShipGate
  fingerprint: string | null
  run: AppShipState | null
  log: string[]
}

// One of a review's two frames (src/main/appStudioPanes.ts), as the window shows it.
export type PaneSide = 'before' | 'after'

export interface PaneState {
  url: string
  title: string
  loading: boolean
  error?: string
  canGoBack: boolean
  canGoForward: boolean
  // Getting it ready (signed in to the demo, on the chosen screen): only for an app
  // with a preview settings file (src/shared/previewManifest.ts).
  prep?: { phase: 'running' | 'ready' | 'failed'; step: string; screen?: string /* the screen it was getting ready */; error?: string; shown?: boolean; shot?: string /* a small JPEG (base64) of where it ended up, when it failed */ }
}
