// App Studio: a voice-driven mobile app designer (the "App Studio" tab).
// Pure (no runtime imports), so the main process, the window and the tests
// share it: the device presets, the per-design release stage, the
// maturity-based ship plan ("EVANI AI, ship it"), the plain-language build
// failure summary and the types that cross the bridge.
//
// One design is one folder (default <project>/apps/<name>/): plain HTML, CSS
// and JavaScript built with Vite (hot reload in the studio's device frame)
// and wrapped by Capacitor, so the same source is what ships as an Android
// build. See src/main/appStudio.ts for how it all runs.

// ---- Devices ----

export interface DevicePreset {
  id: string
  label: string
  kind: 'phone' | 'tablet'
  width: number // CSS pixels, portrait
  height: number
}

// Also the Browser tab's device sizes (src/shared/browserViewport.ts): one list
// for both. The first is the fallback for an unknown id.
export const DEVICE_PRESETS: readonly DevicePreset[] = [
  { id: 'pixel-8', label: 'Pixel 8', kind: 'phone', width: 412, height: 915 },
  { id: 'small-phone', label: 'Small phone', kind: 'phone', width: 360, height: 640 },
  { id: 'iphone', label: 'iPhone-size', kind: 'phone', width: 390, height: 844 },
  { id: 'large-phone', label: 'Large phone', kind: 'phone', width: 448, height: 998 },
  { id: 'ipad-mini', label: 'iPad mini', kind: 'tablet', width: 744, height: 1133 },
  { id: 'tablet-10', label: '10" tablet', kind: 'tablet', width: 800, height: 1280 },
  { id: 'tablet-12', label: '12" tablet', kind: 'tablet', width: 1024, height: 1366 }
]
export const DEVICE_IDS = DEVICE_PRESETS.map((d) => d.id)
export const DEFAULT_DEVICE = 'pixel-8'

export type Orientation = 'portrait' | 'landscape'

export const devicePreset = (id?: string | null): DevicePreset => DEVICE_PRESETS.find((d) => d.id === id) ?? DEVICE_PRESETS[0]

// The viewport the app sees on a device, turned if it's landscape.
export function deviceViewport(id: string | null | undefined, orientation: Orientation): { width: number; height: number } {
  const d = devicePreset(id)
  return orientation === 'landscape' ? { width: d.height, height: d.width } : { width: d.width, height: d.height }
}

// Spoken or typed device names ("pixel", "small phone", "ten inch tablet") to a preset id.
export function matchDevice(words: string): string | null {
  const w = String(words ?? '').toLowerCase().replace(/[^a-z0-9" ]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!w) return null
  const exact = DEVICE_PRESETS.find((d) => d.id === w || d.label.toLowerCase() === w)
  if (exact) return exact.id
  if (/\bipad mini\b|\bmini tablet\b/.test(w)) return 'ipad-mini'
  if (/\biphone\b/.test(w)) return 'iphone'
  if (/\b(12|twelve)\b/.test(w) && /tablet|inch|"/.test(w)) return 'tablet-12'
  if (/\b(10|ten)\b/.test(w) && /tablet|inch|"/.test(w)) return 'tablet-10'
  if (/\btablet|ipad|pad\b/.test(w)) return 'tablet-10'
  if (/\bsmall|little|mini|compact\b/.test(w)) return 'small-phone'
  if (/\blarge|big|pro|max|plus\b/.test(w)) return 'large-phone'
  if (/\bpixel|phone|mobile\b/.test(w)) return 'pixel-8'
  return null
}

// ---- Release stage (recorded per design in its studio.json) ----

export type StudioStage = 'prototype' | 'internal' | 'released'
export const STUDIO_STAGES: readonly StudioStage[] = ['prototype', 'internal', 'released']
export const STAGE_LABELS: Record<StudioStage, { title: string; detail: string }> = {
  prototype: { title: 'Prototype', detail: 'Just trying it out on your own phone.' },
  internal: { title: 'Internal testing', detail: 'A few testers get it through Google Play’s internal testing.' },
  released: { title: 'Released on Google Play', detail: 'Anyone can install it from the Play Store.' }
}
export const stageOf = (v: unknown): StudioStage => (STUDIO_STAGES.includes(v as StudioStage) ? (v as StudioStage) : 'prototype')

// ---- Designs ----

// studio.json: what makes a folder a design (kept in the design folder, so it's committed with it).
export interface StudioManifest {
  vibedeckStudio: 1
  name: string
  appId: string // Android application id, e.g. com.vibedeck.coffeetimer
  stage: StudioStage
  version: string // versionName, e.g. 1.0.0
  versionCode: number // bumped on every release build
  createdAt: number
  description?: string
}

export interface StudioDesign {
  id: string // the folder name, unique within the designs folder
  name: string
  appId: string
  stage: StudioStage
  version: string
  versionCode: number
  rel: string // folder relative to the project, forward slashes (e.g. apps/coffee-timer)
  path: string // full path
  createdAt: number
  installed: boolean // node_modules is there
  android: boolean // the Android platform has been added (first ship)
  description?: string
}

export interface StudioList {
  folder: string // designs folder relative to the project (default "apps")
  designs: StudioDesign[]
}

export const DEFAULT_DESIGNS_FOLDER = 'apps'

// A folder name from a design name: lowercase letters, digits and dashes.
export function designSlug(name: string): string {
  const slug = String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return slug || 'my-app'
}

// A valid Android application id from a design name (each part a Java identifier).
export function appIdFor(name: string, prefix = 'com.vibedeck'): string {
  const part = designSlug(name).replace(/-/g, '')
  const safe = /^[a-z]/.test(part) ? part : `app${part}`
  return `${prefix}.${safe || 'myapp'}`
}

export function validAppId(id: string): boolean {
  const reserved = new Set(['abstract', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while', 'true', 'false', 'null'])
  const parts = String(id ?? '').split('.')
  return parts.length >= 2 && id.length <= 150 && parts.every((p) => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(p) && !reserved.has(p))
}

// A design name the user typed: one line, no control characters, a sensible length.
export function cleanDesignName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return String(name ?? '').replace(/[\x00-\x1f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
}

// ---- Screens (reported by the preview, see the scaffold's studio-bridge.js) ----

export interface StudioScreen {
  id: string
  title: string
}

// ---- Edits ----

export type EditSource = 'box' | 'tess' | 'dictation'

export interface EditRequest {
  text: string
  images?: import('./types').ImageAttachment[] // pictures from the Change box, sent as image blocks
  screen?: StudioScreen
  screens?: StudioScreen[]
  device?: string
  orientation?: Orientation
  source?: EditSource
}

// What the studio's status line shows for one design.
export type EditPhase = 'queued' | 'applying' | 'done' | 'failed' | 'cancelled' | 'nothing'

export interface EditStatus {
  id: string
  text: string
  phase: EditPhase
  startedAt: number
  doing?: string // "Editing styles.css"
  waiting?: number // edits queued behind this one
  ms?: number // total time
  firstChangeMs?: number // when the first file was saved (the preview updates then)
  costUsd?: number
  summary?: string // Claude's one-line answer
  error?: string
  changed?: string[] // files, relative to the design
  entryId?: string // the history entry it made
}

export const EDIT_MODEL = 'claude-sonnet-5-5'
export const EDIT_EFFORT = 'low' as const
export const EDIT_LABEL = 'Sonnet 5.5 · low'
export const EDIT_WORKER = 'app-studio' // AgentRun.worker for design edits in Threads

// "Done · 4.2 s"
export function seconds(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`
}

// ---- History ----

export interface HistoryEntry {
  id: string
  label: string // what was asked
  at: number
  source?: EditSource | 'restore'
  changed: string[]
  costUsd?: number
  ms?: number
  thumb?: string // data: URL (small PNG), when there is one
}

export interface StudioHistory {
  entries: HistoryEntry[] // oldest first
  position: number // how many entries are applied (entries[position - 1] is the latest one in effect)
  canUndo: boolean
  canRedo: boolean
}

// ---- Toolchain (Settings: what this computer has for Android builds) ----

export interface ToolCheck {
  id: 'node' | 'npm' | 'jdk' | 'sdk' | 'platform' | 'buildTools' | 'platformTools' | 'licenses' | 'gradle' | 'keytool'
  label: string
  ok: boolean
  found?: string // version or path
  fix?: string // what to install, in plain words
  optional?: boolean
}

export interface ToolchainStatus {
  ok: boolean // everything needed for a build is there
  checks: ToolCheck[]
  javaHome?: string
  androidHome?: string
  checkedAt: number
}

// ---- Shipping ----

export type ArtifactKind = 'debug-apk' | 'release-apk' | 'release-aab'
export type GradleTask = 'assembleDebug' | 'assembleRelease' | 'bundleRelease'
export type PlayTrack = 'internal' | 'production'

export interface ShipPlan {
  stage: StudioStage
  kind: ArtifactKind
  task: GradleTask
  signed: boolean
  needsKeystore: boolean
  blockers: string[] // what has to happen before this build can run
  steps: string[] // plain-language steps
  offerUpload: boolean // after the build, offer a Play upload (a second, explicit confirmation)
  track?: PlayTrack
  playReady: boolean // Play upload credentials are set up
  playNote?: string // when an upload is offered but can't happen yet
  question: string // the confirmation question before the build
  summary: string // one line
}

export interface ShipContext {
  name: string
  stage: StudioStage
  hasKeystore: boolean
  playConfigured: boolean
  androidAdded: boolean // the Android platform exists (otherwise it's added first)
  installed: boolean // node_modules exists
}

const ARTIFACT_WORDS: Record<ArtifactKind, string> = {
  'debug-apk': 'a test APK (debug build) you can install on your phone',
  'release-apk': 'a signed APK you can install on your phone',
  'release-aab': 'a signed app bundle (AAB) for Google Play'
}

export const artifactLabel = (kind: ArtifactKind) => ARTIFACT_WORDS[kind]

// What "ship it" does for a design at its stage:
//   prototype  a debug APK (or a signed release APK when it has a signing key); no upload
//   internal   a signed AAB, then offer an upload to Play's internal testing track
//   released   a signed AAB, then offer an upload to Play's production track (as a draft)
// A Play build without a signing key is blocked until you create one. Uploads
// are only offered, never done: they need their own explicit confirmation,
// and Play credentials that are already set up.
export function shipPlan(ctx: ShipContext): ShipPlan {
  const stage = stageOf(ctx.stage)
  const forPlay = stage !== 'prototype'
  const kind: ArtifactKind = forPlay ? 'release-aab' : ctx.hasKeystore ? 'release-apk' : 'debug-apk'
  const task: GradleTask = kind === 'debug-apk' ? 'assembleDebug' : kind === 'release-apk' ? 'assembleRelease' : 'bundleRelease'
  const signed = kind !== 'debug-apk'
  const needsKeystore = forPlay
  const blockers: string[] = []
  if (needsKeystore && !ctx.hasKeystore) {
    blockers.push('Google Play builds must be signed. Create a signing key first (Ship › Signing key). It is kept outside the project, never committed.')
  }
  const track: PlayTrack | undefined = stage === 'internal' ? 'internal' : stage === 'released' ? 'production' : undefined
  const steps = [
    ...(ctx.installed ? [] : ['Install the app’s building blocks (npm install)']),
    'Build the web part of the app',
    ...(ctx.androidAdded ? [] : ['Add the Android project (first time only)']),
    'Copy it into the Android project',
    `Build ${ARTIFACT_WORDS[kind]}`
  ]
  const playNote = track && !ctx.playConfigured ? 'Uploading to Google Play needs a one-time setup (a Play service account). Until then you upload the bundle in Play Console yourself.' : undefined
  if (track) steps.push(ctx.playConfigured ? `Then ask you before uploading it to Google Play (${track === 'internal' ? 'internal testing' : 'production, as a draft'})` : 'Then show you where the file is, to upload in Play Console')
  const name = ctx.name || 'the app'
  const what = kind === 'debug-apk' ? 'a test APK' : kind === 'release-apk' ? 'a signed APK' : 'a signed Play bundle'
  const question = `Shall I build ${what} of ${name}${track ? ` (${STAGE_LABELS[stage].title.toLowerCase()})` : ''}? Nothing is uploaded${track ? ' without asking you again' : ''}.`
  return {
    stage,
    kind,
    task,
    signed,
    needsKeystore,
    blockers,
    steps,
    offerUpload: !!track,
    ...(track ? { track } : {}),
    playReady: !!track && ctx.playConfigured,
    ...(playNote ? { playNote } : {}),
    question,
    summary: `${STAGE_LABELS[stage].title}: ${ARTIFACT_WORDS[kind]}${track ? `, then ${ctx.playConfigured ? 'offer' : 'explain'} the Play upload` : ''}`
  }
}

// One line for EVANI AI to say about the plan ("build a test APK you can install on your phone").
export function shipPlanSpoken(plan: ShipPlan, name: string): string {
  if (plan.blockers.length) return `${name} needs a signing key before a Play build. Create one in App Studio's Ship panel.`
  return `Shall I build ${ARTIFACT_WORDS[plan.kind]} of ${name}?${plan.offerUpload ? ' I’ll ask again before anything goes to Google Play.' : ''}`
}

// A design's signing key (kept in Evani.App's app data; the password encrypted).
export interface StudioSigning {
  exists: boolean
  alias?: string
  createdAt?: number
  canEncrypt: boolean // this computer can encrypt the password (safeStorage)
}

export type BuildPhase = 'idle' | 'running' | 'done' | 'failed' | 'cancelled'

export interface BuildArtifact {
  kind: ArtifactKind
  path: string
  size: number
  signed: boolean
}

export interface BuildState {
  id: string
  designId: string
  phase: BuildPhase
  plan: ShipPlan
  step: string // the step running now (plain words)
  stepIndex: number
  startedAt: number
  endedAt?: number
  artifact?: BuildArtifact
  failure?: { summary: string; detail: string; step: string }
  upload?: { phase: 'running' | 'done' | 'failed'; track: PlayTrack; message: string }
}

// ---- Build failures in plain words ----

const FAILURES: { re: RegExp; summary: string }[] = [
  { re: /JAVA_HOME is (not set|set to an invalid)|'java' is not recognized|No Java runtime|Unable to locate a Java Runtime/i, summary: 'Java (JDK 21) isn’t set up on this computer, so Android builds can’t run.' },
  { re: /Unsupported class file major version|requires Java (1[7-9]|2\d)|invalid source release: ?2\d|Android Gradle plugin requires Java/i, summary: 'The Java version is too old for this Android build. Install JDK 21 and point JAVA_HOME at it.' },
  { re: /SDK location not found|ANDROID_(HOME|SDK_ROOT).*(not|invalid)|sdk\.dir/i, summary: 'The Android SDK wasn’t found. Install Android Studio (or the command-line tools) and set ANDROID_HOME.' },
  { re: /licen[cs]es? for the following SDK|You have not accepted the license|licen[cs]e.*not (been )?accepted/i, summary: 'The Android SDK licences haven’t been accepted yet. Run "sdkmanager --licenses" once and accept them.' },
  { re: /Failed to install the following (Android SDK packages|SDK components)|Could not find (platform|build-tools)/i, summary: 'An Android SDK part this app needs is missing (a platform or build tools), and it couldn’t be installed automatically.' },
  { re: /Keystore was tampered with|password was incorrect|keystore password|Failed to read key .* from store|Cannot recover key/i, summary: 'The signing key’s password didn’t work, so the build couldn’t be signed.' },
  { re: /Could not (resolve|download|GET|HEAD)|UnknownHostException|Connection (timed out|refused|reset)|Read timed out|services\.gradle\.org|dl\.google\.com.*(failed|error)|getaddrinfo|ETIMEDOUT|ECONNRESET/i, summary: 'The build couldn’t download what it needs (Gradle or Android libraries). Check the internet connection and try again.' },
  { re: /ENOSPC|There is not enough space|No space left on device/i, summary: 'The disk is full, so the build couldn’t finish.' },
  { re: /EBUSY|EPERM|being used by another process|resource busy or locked/i, summary: 'A file was locked by another program (often Android Studio or an Explorer window). Close it and try again.' },
  { re: /\[vite\]|error during build|Rollup failed|Transform failed|RolldownError|Build failed with \d+ error|SyntaxError|Unexpected token|is not exported by|Could not resolve ["']/i, summary: 'The app’s own code has an error, so its web part didn’t build.' },
  { re: /npm (ERR!|error)|ERESOLVE|code E\d{3}/i, summary: 'Installing the app’s building blocks (npm) failed.' },
  { re: /Execution failed for task|BUILD FAILED|FAILURE: Build failed/i, summary: 'The Android build failed.' }
]

// Lines worth showing as "what went wrong".
const ERROR_LINE = /\b(error|failed|failure|exception|cannot|could not|not found|denied|invalid)\b|^\s*>|^e:|ERR!/i

export function summariseBuildFailure(log: string, step = ''): { summary: string; detail: string } {
  const text = String(log ?? '')
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim())
  const match = FAILURES.find((f) => f.re.test(text))
  const errors = lines.filter((l) => ERROR_LINE.test(l) && !/^\s*at\s/.test(l) && !/--stacktrace|--info|--debug|--scan|Get more help|Run with/i.test(l))
  const detail = (errors.length ? errors : lines).slice(-6).join('\n').slice(0, 1200)
  const summary = match?.summary ?? `The build stopped${step ? ` while it was trying to ${step.charAt(0).toLowerCase()}${step.slice(1)}` : ''}.`
  return { summary, detail }
}

// ---- What EVANI AI is told about the studio ----

export interface StudioUiState {
  open: boolean // the App Studio tab is showing in the window
  projectId: string | null
  design?: string // id
  designName?: string
  screen?: string // title
  device?: string // label
  orientation?: Orientation
  stage?: StudioStage
  editing?: boolean
  designs?: string[] // names of the project's designs
  signing?: boolean // it has a signing key
  play?: boolean // Google Play uploads are set up
  android?: boolean // the Android project has been added
  review?: string // an existing app's before-and-after review is showing: the app's name
  apps?: string[] // existing apps attached to App Studio (names)
}

// The studio state as sent by the window, checked (it goes into EVANI AI's prompt).
export function studioUiOf(v: unknown): StudioUiState | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  const str = (x: unknown, n = 80) => (typeof x === 'string' && x.trim() ? x.replace(/\s+/g, ' ').trim().slice(0, n) : undefined)
  const out: StudioUiState = { open: o.open === true, projectId: str(o.projectId, 64) ?? null }
  const design = str(o.design, 60)
  if (design) out.design = design
  const designName = str(o.designName)
  if (designName) out.designName = designName
  const screen = str(o.screen)
  if (screen) out.screen = screen
  const device = str(o.device, 40)
  if (device) out.device = device
  if (o.orientation === 'landscape' || o.orientation === 'portrait') out.orientation = o.orientation
  if (STUDIO_STAGES.includes(o.stage as StudioStage)) out.stage = o.stage as StudioStage
  if (Array.isArray(o.designs)) out.designs = o.designs.map((d) => str(d)).filter((d): d is string => !!d).slice(0, 30)
  const review = str(o.review)
  if (review) out.review = review
  if (Array.isArray(o.apps)) out.apps = o.apps.map((d) => str(d)).filter((d): d is string => !!d).slice(0, 20)
  for (const k of ['editing', 'signing', 'play', 'android'] as const) if (o[k] === true) out[k] = true
  return out
}
