// App Studio's side-by-sides for one app: which screens and devices there are
// to compare, and how each preview gets ready before you see it (signed in to
// a demo, on the right screen). Pure: the main process, the window and the
// tests share it.
//
// An app can describe them in a small file of its own, `.vibedeck/preview.json`
// in the app's folder (or the project's):
//
//   {
//     "start":   { "path": "/app/", "script": "dev", "port": 5173 },
//     "setup":   { "label": "Signing in to the demo", "query": { "demo": "1" },
//                  "storage": { "demo": "on" }, "sessionStorage": {}, "cookies": [{ "name": "demo", "value": "1" }] },
//     "screens": [{ "name": "Home", "path": "/app/", "query": {}, "storage": {}, "cookies": [], "waitFor": "text=Welcome back" }],
//     "devices": ["pixel-8", "ipad-mini"],
//     "live":    { "runLocally": true, "ref": "HEAD" },
//     "signedOutText": ["Create your account"],
//     "timeoutSeconds": 30,
//     "android": { "package": "com.example.app", "release": { "apk": "builds/app-release.apk" },
//                  "debug": { "prepare": "scripts/point-debug-build-at.mjs", "gradleArgs": ["-PlocalQa"],
//                             "devServer": true, "sync": true } }
//   }
//
// "android" (src/shared/androidPreview.ts) is for apps with an Android build:
// the "Android phone (emulator)" device runs the released build ("before") and
// a debug build of the working copy ("after") on two emulated phones. With
// debug.devServer the debug build opens the working copy's dev server through
// the phone's own localhost; debug.prepare is a node script in the app that
// gets that address and points the debug build at it (debug builds only).
//
// The setup is applied to every screen before its first load: cookies into the
// preview's own session, storage by a script that runs before the page's own
// (the "setup step, then capture" order of Playwright's auth guide), query
// flags on the address. Then it opens the screen's path and waits for
// `waitFor` ("text=…" for words on the page, otherwise a CSS selector),
// checking it didn't land on a sign-in or sign-up screen. Storage and cookies
// only ever go to a preview running on this computer, never to a live site.
// Screens are named views of the app, as Storybook's stories are (ideas only).
//
// Without the file nothing changes: one "Start page", every device, no setup
// and no checks.

import { DEVICE_IDS, DEVICE_PRESETS, matchDevice } from './appStudio'
import { ANDROID_DEVICE_ID, ANDROID_DEVICE_LABEL } from './androidPreview'
import type { BeforeSpec, PreviewSpec } from './appStudioApps'

export const PREVIEW_MANIFEST_FILE = '.vibedeck/preview.json'
// A manifest without a device list compares on a phone and a tablet.
export const DEFAULT_MANIFEST_DEVICES: readonly string[] = ['pixel-8', 'ipad-mini']
export const DEFAULT_SETUP_LABEL = 'Signing in to the demo'
export const DEFAULT_TIMEOUT_MS = 30_000
export const START_PAGE = 'Start page'

// Words that, on a short page, mean "this is a sign-in or sign-up screen".
export const SIGNED_OUT_WORDS: readonly string[] = [
  'sign in',
  'sign up',
  'log in',
  'login',
  'create account',
  'create an account',
  'create your account',
  'forgot password',
  'forgot your password'
]

const MAX_SCREENS = 30
const MAX_ENTRIES = 30
const MAX_VALUE = 4000

export interface PreviewCookie {
  name: string
  value: string
  path?: string
}

// What makes a preview signed in (or otherwise ready) before its first load.
export interface PreviewSetup {
  label: string // the loading step's words, e.g. "Signing in to the demo"
  query: Record<string, string>
  storage: Record<string, string> // localStorage
  sessionStorage: Record<string, string>
  cookies: PreviewCookie[]
}

export interface PreviewScreen {
  name: string
  path?: string // the page, e.g. "/app/settings" (default: the app's start page)
  query: Record<string, string>
  storage: Record<string, string>
  sessionStorage: Record<string, string>
  cookies: PreviewCookie[]
  waitFor?: string // "text=Today" or a CSS selector
  signInScreen?: boolean // this screen IS a sign-in page (no "still signed out" check)
}

// How the app's Android builds are found and made for the emulator device.
export interface AndroidPreviewSettings {
  package?: string // the released app's id (default: the Capacitor appId)
  release?: { apk?: string } // the release APK or app bundle, relative to the app (default: looked for)
  debug: {
    prepare?: string // a node script in the app, run with the debug build's address before building
    gradleArgs: string[] // extra Gradle properties for the debug build (-Pname or -Pname=value)
    devServer: boolean // the debug build opens the working copy's dev server (through the phone's localhost)
    sync: boolean // run `npx cap sync android` first (Capacitor apps)
  }
}

export interface PreviewManifest {
  screens: PreviewScreen[]
  devices: string[] // device preset ids (and "android-emulator")
  setup: PreviewSetup | null
  start: { script?: string; port?: number; path?: string } | null
  live: { runLocally: boolean; ref?: string }
  signedOutText: string[]
  timeoutMs: number
  android: AndroidPreviewSettings | null
}

export type ManifestParse = { ok: true; manifest: PreviewManifest; warnings: string[] } | { ok: false; error: string }

// ---- Reading the file ----

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function stringMap(raw: unknown, what: string, warnings: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (raw === undefined || raw === null) return out
  if (!isObject(raw)) {
    warnings.push(`${what} should be a list of names and values; it was left out.`)
    return out
  }
  for (const [k, v] of Object.entries(raw).slice(0, MAX_ENTRIES)) {
    const key = String(k).trim()
    if (!key || key.length > 200) continue
    if (v === null || v === undefined) continue
    const value = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)
    if (value.length > MAX_VALUE) {
      warnings.push(`${what}: “${key}” is too long; it was left out.`)
      continue
    }
    out[key] = value
  }
  return out
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,200}$/

function cookieList(raw: unknown, what: string, warnings: string[]): PreviewCookie[] {
  if (raw === undefined || raw === null) return []
  const items: unknown[] = Array.isArray(raw) ? raw : isObject(raw) ? Object.entries(raw).map(([name, value]) => ({ name, value })) : []
  if (!Array.isArray(raw) && !isObject(raw)) warnings.push(`${what} should be a list of cookies; they were left out.`)
  const out: PreviewCookie[] = []
  for (const item of items.slice(0, MAX_ENTRIES)) {
    if (!isObject(item)) continue
    const name = String(item.name ?? '').trim()
    const value = item.value === undefined || item.value === null ? '' : String(item.value)
    if (!COOKIE_NAME.test(name) || value.length > MAX_VALUE || /[;\r\n]/.test(value)) {
      warnings.push(`${what}: the cookie “${name.slice(0, 40)}” isn’t valid; it was left out.`)
      continue
    }
    const p = typeof item.path === 'string' && item.path.startsWith('/') ? item.path.slice(0, 200) : undefined
    out.push({ name, value, ...(p ? { path: p } : {}) })
  }
  return out
}

// A page inside the app: "/app/today", "settings" -> "/settings". Never another site.
export function cleanScreenPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let p = raw.trim()
  if (!p) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('//') || p.startsWith('\\')) return null
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\s\\]/.test(p)) return null
  if (!p.startsWith('/')) p = `/${p}`
  return p.slice(0, 500)
}

export function cleanWaitFor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const w = raw.trim()
  if (!w || w.length > 300) return undefined
  return w
}

const ANDROID_PACKAGE = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/
const GRADLE_PROPERTY = /^-P[\w.]{1,80}(=[\w.,:/-]{0,200})?$/
const APP_PACKAGE_FILE = /\.(apk|aab)$/i
const SCRIPT_FILE = /\.(mjs|cjs|js)$/i

// A file inside the app folder (relative, no "..").
export function cleanAppFile(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const f = raw.trim().replace(/\\/g, '/')
  if (!f || f.length > 300 || f.startsWith('/') || /^[a-z]:/i.test(f) || f.split('/').some((part) => part === '..' || part === '' || part === '.')) return null
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f"<>|*?]/.test(f)) return null
  return f
}

export const isAndroidDevice = (d: string) => /^(android(-emulator|-phone)?|emulator)$/i.test(d.trim())

function androidOf(raw: unknown, warnings: string[]): AndroidPreviewSettings | null {
  if (raw === undefined || raw === null) return null
  if (!isObject(raw)) {
    warnings.push('“android” should describe the app’s Android builds; it was left out.')
    return null
  }
  const pkg = typeof raw.package === 'string' && ANDROID_PACKAGE.test(raw.package.trim()) ? raw.package.trim() : undefined
  if (raw.package !== undefined && !pkg) warnings.push('android.package should be an app id like com.example.app; it was left out.')
  const rel = isObject(raw.release) ? raw.release : {}
  const apk0 = rel.apk !== undefined ? cleanAppFile(rel.apk) : undefined
  const apk = apk0 && APP_PACKAGE_FILE.test(apk0) ? apk0 : undefined
  if (rel.apk !== undefined && !apk) warnings.push('android.release.apk should be an .apk or .aab file inside the app; it was left out.')
  const d = isObject(raw.debug) ? raw.debug : {}
  const prepare0 = d.prepare !== undefined ? cleanAppFile(d.prepare) : undefined
  const prepare = prepare0 && SCRIPT_FILE.test(prepare0) ? prepare0 : undefined
  if (d.prepare !== undefined && !prepare) warnings.push('android.debug.prepare should be a .js or .mjs script inside the app; it was left out.')
  const gradleArgs: string[] = []
  if (Array.isArray(d.gradleArgs))
    for (const a of d.gradleArgs.slice(0, 10)) {
      if (typeof a === 'string' && GRADLE_PROPERTY.test(a.trim())) gradleArgs.push(a.trim())
      else warnings.push(`android.debug.gradleArgs: “${String(a).slice(0, 40)}” isn’t a -Pname property; it was left out.`)
    }
  return {
    ...(pkg ? { package: pkg } : {}),
    ...(apk ? { release: { apk } } : {}),
    debug: {
      ...(prepare ? { prepare } : {}),
      gradleArgs,
      devServer: d.devServer === true,
      sync: d.sync !== false
    }
  }
}

function setupOf(raw: unknown, warnings: string[]): PreviewSetup | null {
  if (raw === undefined || raw === null) return null
  if (!isObject(raw)) {
    warnings.push('“setup” should describe the demo sign-in; it was left out.')
    return null
  }
  const setup: PreviewSetup = {
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : DEFAULT_SETUP_LABEL,
    query: stringMap(raw.query, 'setup.query', warnings),
    storage: stringMap(raw.storage ?? raw.localStorage, 'setup.storage', warnings),
    sessionStorage: stringMap(raw.sessionStorage, 'setup.sessionStorage', warnings),
    cookies: cookieList(raw.cookies, 'setup.cookies', warnings)
  }
  return setup
}

export function parsePreviewManifest(text: string): ManifestParse {
  let raw: unknown
  try {
    raw = JSON.parse(String(text ?? '').replace(/^﻿/, ''))
  } catch (e) {
    return { ok: false, error: `The preview settings file isn’t valid JSON (${(e as Error).message}).` }
  }
  if (!isObject(raw)) return { ok: false, error: 'The preview settings file should hold one { … } object.' }
  const warnings: string[] = []

  let start: PreviewManifest['start'] = null
  if (isObject(raw.start)) {
    const s = raw.start
    const script = typeof s.script === 'string' && /^[\w:.@/-]{1,100}$/.test(s.script.trim()) ? s.script.trim() : undefined
    const port = Number(s.port)
    const okPort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined
    if (s.port !== undefined && !okPort) warnings.push('start.port should be a number between 1024 and 65535; it was left out.')
    const p = s.path !== undefined ? cleanScreenPath(s.path) : undefined
    if (s.path !== undefined && !p) warnings.push('start.path should be a page of the app, like "/app/"; it was left out.')
    start = { ...(script ? { script } : {}), ...(okPort ? { port: okPort } : {}), ...(p ? { path: p } : {}) }
    if (!Object.keys(start).length) start = null
  }

  const screens: PreviewScreen[] = []
  const seen = new Set<string>()
  const list = raw.screens === undefined ? [] : Array.isArray(raw.screens) ? raw.screens : null
  if (!list) warnings.push('“screens” should be a list; it was left out.')
  for (const item of (list ?? []).slice(0, MAX_SCREENS)) {
    if (!isObject(item)) continue
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 60) : ''
    if (!name) {
      warnings.push('A screen without a name was left out.')
      continue
    }
    if (seen.has(name.toLowerCase())) {
      warnings.push(`There are two screens called “${name}”; the second was left out.`)
      continue
    }
    const p = item.path !== undefined ? cleanScreenPath(item.path) : undefined
    if (item.path !== undefined && !p) {
      warnings.push(`The screen “${name}” has a path that isn’t a page of the app; it was left out.`)
      continue
    }
    seen.add(name.toLowerCase())
    const waitFor = cleanWaitFor(item.waitFor)
    screens.push({
      name,
      ...(p ? { path: p } : {}),
      query: stringMap(item.query, `${name}: query`, warnings),
      storage: stringMap(item.storage ?? item.localStorage, `${name}: storage`, warnings),
      sessionStorage: stringMap(item.sessionStorage, `${name}: sessionStorage`, warnings),
      cookies: cookieList(item.cookies, `${name}: cookies`, warnings),
      ...(waitFor ? { waitFor } : {}),
      ...(item.signInScreen === true ? { signInScreen: true } : {})
    })
  }

  const devices: string[] = []
  if (raw.devices !== undefined) {
    if (!Array.isArray(raw.devices)) warnings.push('“devices” should be a list; the phone and tablet are used.')
    else
      for (const d of raw.devices) {
        const id = typeof d === 'string' ? (DEVICE_IDS.includes(d.trim()) ? d.trim() : isAndroidDevice(d) ? ANDROID_DEVICE_ID : matchDevice(d)) : null
        if (!id) warnings.push(`There’s no device called “${String(d).slice(0, 40)}”; it was left out.`)
        else if (!devices.includes(id)) devices.push(id)
      }
  }

  const live = isObject(raw.live) ? raw.live : {}
  const liveRef = typeof live.ref === 'string' && /^[\w./~^@{}-]{1,200}$/.test(live.ref.trim()) && !live.ref.includes('..') ? live.ref.trim() : undefined

  const words = Array.isArray(raw.signedOutText) ? raw.signedOutText.filter((w): w is string => typeof w === 'string' && !!w.trim()).map((w) => w.trim().slice(0, 80)).slice(0, 20) : []
  const secs = Number(raw.timeoutSeconds)

  return {
    ok: true,
    manifest: {
      screens,
      devices: devices.length ? devices : [...DEFAULT_MANIFEST_DEVICES],
      setup: setupOf(raw.setup, warnings),
      start,
      live: { runLocally: live.runLocally === true, ...(liveRef ? { ref: liveRef } : {}) },
      signedOutText: words,
      timeoutMs: Number.isFinite(secs) && secs >= 5 && secs <= 180 ? Math.round(secs * 1000) : DEFAULT_TIMEOUT_MS,
      android: androidOf(raw.android, warnings)
    },
    warnings
  }
}

// ---- What the picker lists ----

// One side-by-side screen, with the setup folded in, as the window gets it.
export interface ComparisonScreen {
  name: string
  path: string
  query: Record<string, string> // the setup's flags, then the screen's own
  storage: Record<string, string>
  sessionStorage: Record<string, string>
  cookies: PreviewCookie[]
  waitFor?: string
  signInScreen?: boolean
}

export interface Comparisons {
  found: boolean // the app has a preview settings file
  file?: string // where it is (for the settings note)
  error?: string // the file is there but couldn't be read
  warnings: string[]
  screens: ComparisonScreen[]
  devices: string[]
  setupLabel?: string // set when there's a demo sign-in step
  signedOutText: string[]
  timeoutMs: number
  liveRunsLocally: boolean
  android: boolean // the app has an Android build: the "Android phone (emulator)" device is offered
}

const mergeCookies = (a: PreviewCookie[], b: PreviewCookie[]) => [...a.filter((c) => !b.some((d) => d.name === c.name)), ...b]

// The side-by-sides an app has: its manifest's screens and devices, or (no
// manifest) its start page on every device, exactly as before.
// An Android app (detected, or with an "android" part in its manifest) gets the
// emulator first: that's the real app; the web frames stay in the list.
export function comparisonsFor(
  manifest: PreviewManifest | null,
  startPath: string | undefined,
  extra: { file?: string; error?: string; warnings?: string[]; android?: boolean } = {}
): Comparisons {
  const start = cleanScreenPath(manifest?.start?.path ?? startPath ?? '/') ?? '/'
  const android = !!extra.android || !!manifest?.android || !!manifest?.devices.includes(ANDROID_DEVICE_ID)
  const withAndroid = (devices: string[]) => (android ? [ANDROID_DEVICE_ID, ...devices.filter((d) => d !== ANDROID_DEVICE_ID)] : devices.filter((d) => d !== ANDROID_DEVICE_ID))
  if (!manifest) {
    return {
      found: !!extra.error,
      ...(extra.file ? { file: extra.file } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      warnings: [],
      screens: [{ name: START_PAGE, path: start, query: {}, storage: {}, sessionStorage: {}, cookies: [] }],
      devices: withAndroid([...DEVICE_IDS]),
      signedOutText: [],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      liveRunsLocally: false,
      android
    }
  }
  const setup = manifest.setup
  const list: PreviewScreen[] = manifest.screens.length ? manifest.screens : [{ name: START_PAGE, query: {}, storage: {}, sessionStorage: {}, cookies: [] }]
  const screens = list.map((s) => ({
    name: s.name,
    path: s.path ?? start,
    query: { ...(setup?.query ?? {}), ...s.query },
    storage: { ...(setup?.storage ?? {}), ...s.storage },
    sessionStorage: { ...(setup?.sessionStorage ?? {}), ...s.sessionStorage },
    cookies: mergeCookies(setup?.cookies ?? [], s.cookies),
    ...(s.waitFor ? { waitFor: s.waitFor } : {}),
    ...(s.signInScreen ? { signInScreen: true } : {})
  }))
  return {
    found: true,
    ...(extra.file ? { file: extra.file } : {}),
    warnings: extra.warnings ?? [],
    screens,
    devices: withAndroid(manifest.devices.length ? [...manifest.devices] : [...DEFAULT_MANIFEST_DEVICES]),
    ...(setup ? { setupLabel: setup.label } : {}),
    signedOutText: manifest.signedOutText,
    timeoutMs: manifest.timeoutMs,
    liveRunsLocally: manifest.live.runLocally,
    android
  }
}

// The remembered choice, if it's still one of the app's side-by-sides; else the first.
export function pickComparison(c: Pick<Comparisons, 'screens' | 'devices'>, remembered: { screen?: string | null; device?: string | null }): { screen: string; device: string } {
  const screen = c.screens.find((s) => s.name === remembered.screen)?.name ?? c.screens[0]?.name ?? START_PAGE
  const device = remembered.device && c.devices.includes(remembered.device) ? remembered.device : (c.devices[0] ?? DEVICE_PRESETS[0].id)
  return { screen, device }
}

// A device's name and size, for the frame's header: "Pixel 8 · 412 × 915".
export function deviceCaption(id: string, orientation: 'portrait' | 'landscape' = 'portrait'): string {
  if (id === ANDROID_DEVICE_ID) return ANDROID_DEVICE_LABEL
  const d = DEVICE_PRESETS.find((x) => x.id === id) ?? DEVICE_PRESETS[0]
  const [w, h] = orientation === 'landscape' ? [d.height, d.width] : [d.width, d.height]
  return `${d.label} · ${w} × ${h}`
}

// ---- Starting it ----

// The app's preview settings with the manifest's start-up folded in: another
// script (run as `npm run <script>`), a fixed port, the start page.
export function previewWithStart(preview: PreviewSpec, manifest: PreviewManifest | null): PreviewSpec {
  const s = manifest?.start
  if (!s) return preview
  const next: PreviewSpec = { ...preview }
  if (s.script && s.script !== preview.script && preview.mode !== 'static') {
    next.mode = 'script'
    next.script = s.script
    delete next.args
  }
  if (s.port) next.port = s.port
  if (s.path) next.path = s.path
  return next
}

// The live site can't be signed in to the demo: with `live.runLocally`, the
// "before" runs the live version on this computer instead (the commit the live
// site was built from when it's known, else the manifest's ref, else the last
// commit). Otherwise the "before" stays as it is.
export function beforeForPreview(
  before: BeforeSpec,
  manifest: PreviewManifest | null,
  live: { ref?: string }
): { before: BeforeSpec; note?: string } {
  if (before.kind !== 'url' || !manifest?.live.runLocally) return { before }
  const ref = live.ref || manifest.live.ref || 'HEAD'
  const which = live.ref ? `the live version (${live.ref})` : ref === 'HEAD' ? 'the last commit' : `version ${ref}`
  return {
    before: { kind: 'ref', ref, label: live.ref ? `${which}, run on this computer` : `${which}, standing in for the live site` },
    note: `The live site can’t open the demo, so “Before” runs ${which} on this computer instead, signed in to the demo.`
  }
}

// ---- A screen's address ----

// The screen on a preview whose start address is `base` (its server's).
// `withSetup` false: the live site, which never gets the demo flags.
export function screenUrl(base: string, screen: Pick<ComparisonScreen, 'path' | 'query'>, extraQuery: Record<string, string> = {}): string {
  let url: URL
  try {
    url = new URL(screen.path || '/', base)
  } catch {
    return base
  }
  for (const [k, v] of Object.entries({ ...extraQuery, ...screen.query })) url.searchParams.set(k, v)
  return url.toString()
}

// Is this preview on this computer (where the demo setup may be applied)?
export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

// ---- Getting a frame ready (src/main/appStudioPanes.ts runs it) ----

// The session a frame lives in: its own for each project and side, so one
// project's demo cookies or sign-ins never reach another project's previews,
// Evani.App's window or the Browser tab.
export function studioPartition(projectId: string, side: 'before' | 'after'): string {
  const id = String(projectId).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project'
  return `persist:vibedeck-studio-${id}-${side}`
}

// What a frame needs to get ready, sent with its address. null: no manifest, so
// the frame just loads its address, as before.
export interface PanePrep {
  screen: string
  setupLabel?: string
  storage: Record<string, string>
  sessionStorage: Record<string, string>
  cookies: PreviewCookie[]
  waitFor?: string
  signInScreen?: boolean
  signedOutText: string[]
  timeoutMs: number
  local: boolean // on this computer: the setup may be applied
}

export function panePrepFor(c: Comparisons, screen: ComparisonScreen, url: string): PanePrep | null {
  if (!c.found || c.error) return null
  const local = isLocalUrl(url)
  return {
    screen: screen.name,
    ...(c.setupLabel && local ? { setupLabel: c.setupLabel } : {}),
    storage: local ? screen.storage : {},
    sessionStorage: local ? screen.sessionStorage : {},
    cookies: local ? screen.cookies : [],
    ...(screen.waitFor ? { waitFor: screen.waitFor } : {}),
    ...(screen.signInScreen ? { signInScreen: true } : {}),
    signedOutText: c.signedOutText,
    timeoutMs: c.timeoutMs,
    local
  }
}

// What came over the bridge, made safe again (the main process doesn't trust shapes).
export function cleanPanePrep(raw: unknown): PanePrep | null {
  if (!isObject(raw)) return null
  const warnings: string[] = []
  const screen = typeof raw.screen === 'string' && raw.screen.trim() ? raw.screen.trim().slice(0, 60) : START_PAGE
  const timeout = Number(raw.timeoutMs)
  const waitFor = cleanWaitFor(raw.waitFor)
  const label = typeof raw.setupLabel === 'string' && raw.setupLabel.trim() ? raw.setupLabel.trim().slice(0, 80) : undefined
  const local = raw.local === true
  return {
    screen,
    ...(label ? { setupLabel: label } : {}),
    storage: local ? stringMap(raw.storage, 'storage', warnings) : {},
    sessionStorage: local ? stringMap(raw.sessionStorage, 'sessionStorage', warnings) : {},
    cookies: local ? cookieList(raw.cookies, 'cookies', warnings) : [],
    ...(waitFor ? { waitFor } : {}),
    ...(raw.signInScreen === true ? { signInScreen: true } : {}),
    signedOutText: Array.isArray(raw.signedOutText) ? raw.signedOutText.filter((w): w is string => typeof w === 'string').map((w) => w.slice(0, 80)).slice(0, 20) : [],
    timeoutMs: Number.isFinite(timeout) ? Math.min(180_000, Math.max(5_000, timeout)) : DEFAULT_TIMEOUT_MS,
    local
  }
}

// The loading steps a frame goes through, in order (the window lists them).
export function prepSteps(prep: Pick<PanePrep, 'screen' | 'setupLabel'> | null): string[] {
  return ['Starting the app', ...(prep?.setupLabel ? [prep.setupLabel] : []), `Opening ${prep?.screen ?? START_PAGE}`]
}

// Where a frame's preparation is (in PaneState).
export interface PrepState {
  phase: 'running' | 'ready' | 'failed'
  step: string
  error?: string
  shown?: boolean // you chose "Show the page anyway"
}

// ---- Did it get there? ----

// What the page shows, read by probeScript().
export interface ScreenProbe {
  url: string
  text: string // the page's visible words (capped)
  passwordFields: number // visible password boxes
  found: boolean | null // waitFor showed (null: nothing to wait for)
  ready: boolean // the document finished loading
}

export type WaitFor = { kind: 'text'; text: string } | { kind: 'selector'; selector: string }

export function parseWaitFor(w: string | undefined): WaitFor | null {
  const v = w?.trim()
  if (!v) return null
  const m = /^text\s*[=:]\s*(.+)$/i.exec(v)
  if (m) return { kind: 'text', text: m[1].trim().replace(/^["“'](.*)["”']$/, '$1') }
  return { kind: 'selector', selector: v }
}

const SIGN_IN_PATH = /\/(log-?in|sign-?in|sign-?up|register|auth|signup|login)(\/|$|\?|#)/i
const SHORT_PAGE = 1500

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ')

// Does the page look like a sign-in or sign-up screen?
export function looksSignedOut(probe: Pick<ScreenProbe, 'url' | 'text' | 'passwordFields'>, extraWords: readonly string[] = []): boolean {
  if (probe.passwordFields > 0) return true
  let pathname = ''
  try {
    pathname = new URL(probe.url).pathname
  } catch {
    pathname = ''
  }
  if (SIGN_IN_PATH.test(`${pathname}/`)) return true
  const text = norm(probe.text)
  if (extraWords.some((w) => w.trim() && text.includes(norm(w.trim())))) return true
  if (text.length > SHORT_PAGE) return false
  return SIGNED_OUT_WORDS.some((w) => new RegExp(`(^|[^a-z])${w.replace(/ /g, '\\s+')}([^a-z]|$)`).test(text))
}

export type ScreenVerdict = { state: 'ok' } | { state: 'wait'; signedOut: boolean }

// One look at the page: there (ok), or not yet (wait; signedOut when it shows a sign-in screen).
export function judgeScreen(probe: ScreenProbe, prep: Pick<PanePrep, 'waitFor' | 'signInScreen' | 'signedOutText'>): ScreenVerdict {
  const signedOut = !prep.signInScreen && looksSignedOut(probe, prep.signedOutText)
  if (prep.waitFor) return probe.found ? { state: 'ok' } : { state: 'wait', signedOut }
  if (!probe.ready || !probe.text.trim()) return { state: 'wait', signedOut: false }
  return signedOut ? { state: 'wait', signedOut } : { state: 'ok' }
}

// What to tell you when it never got there.
export function prepFailureText(o: {
  prep: Pick<PanePrep, 'screen' | 'waitFor' | 'local' | 'setupLabel'>
  probe: ScreenProbe | null
  signedOut: boolean
  loadError?: string
}): string {
  const { prep, probe } = o
  if (o.loadError) return `The page didn’t load: ${o.loadError}`
  if (o.signedOut) {
    return prep.local
      ? `It’s still on a sign-in screen, so the demo sign-in didn’t work. Check the app’s demo setup, then try again.`
      : `The live site shows its sign-in screen. The demo sign-in only works in the copy App Studio runs on this computer, so compare with an earlier version instead (or show the page and sign in yourself).`
  }
  if (!probe || (!probe.text.trim() && probe.ready)) return `The page stayed blank, so it never got to ${prep.screen}.`
  if (!probe.ready) return `The page was still loading when App Studio gave up waiting for ${prep.screen}.`
  const w = parseWaitFor(prep.waitFor)
  if (w?.kind === 'text') return `It didn’t get to ${prep.screen}: the page opened, but “${w.text}” never showed.`
  if (w) return `It didn’t get to ${prep.screen}: the page opened, but the part App Studio waits for never showed.`
  return `It didn’t get to ${prep.screen}.`
}

// ---- The scripts that run in the page ----

// Puts the setup's storage in place before the page's own scripts run (added
// for each new document), once per preparation (`key`), and only on `origin`.
export function initScriptSource(o: { origin: string; key: string; storage: Record<string, string>; sessionStorage: Record<string, string> }): string {
  return `(() => {
  try {
    if (location.origin !== ${JSON.stringify(o.origin)}) return
    const mark = '__vibedeckPreviewSetup'
    if (sessionStorage.getItem(mark) === ${JSON.stringify(o.key)}) return
    const local = ${JSON.stringify(o.storage)}
    const session = ${JSON.stringify(o.sessionStorage)}
    for (const k of Object.keys(local)) localStorage.setItem(k, local[k])
    for (const k of Object.keys(session)) sessionStorage.setItem(k, session[k])
    sessionStorage.setItem(mark, ${JSON.stringify(o.key)})
  } catch (e) {}
})()`
}

// Reads what the page shows (for judgeScreen): returns a ScreenProbe.
export function probeScriptSource(waitFor: string | undefined): string {
  const w = parseWaitFor(waitFor)
  const find =
    w?.kind === 'text'
      ? `found = norm(text).includes(norm(${JSON.stringify(w.text)}))`
      : w
        ? `try { const el = document.querySelector(${JSON.stringify(w.selector)}); found = !!el && seen(el) } catch (e) { found = false }`
        : ''
  return `(() => {
  const seen = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
  const norm = (s) => String(s).toLowerCase().replace(/\\s+/g, ' ')
  const text = document.body ? String(document.body.innerText || '') : ''
  let found = null
  ${find}
  const passwordFields = Array.from(document.querySelectorAll('input[type="password"]')).filter(seen).length
  return { url: location.href, text: text.slice(0, 4000), passwordFields, found, ready: document.readyState === 'complete' }
})()`
}
