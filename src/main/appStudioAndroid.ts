// App Studio's "Android phone (emulator)" device (src/shared/androidPreview.ts):
// the main-process side. For one review at a time it
//
//   - starts the two phones (androidPhones.ts) when the window asks, and stops
//     them when App Studio closes, the review or the device changes, the window
//     goes, or Evani.App quits (and cleans up any a crashed Evani.App left);
//   - gets each side ready, step by step (androidReview.ts, androidPhonesCore.ts):
//       before  the newest release build found in the project, installed and
//               opened; it can't be signed in to the demo, so when it shows a
//               sign-in screen the frame says so and you can sign in by hand
//               (the phone keeps it: its data stays on its disk)
//       after   the project's own debug build (only rebuilt when its Android
//               side changed), opening the working copy's dev server through
//               the phone's localhost, signed in to the demo by its own debug
//               setup; then the chosen screen through the page's DevTools
//               protocol, with the same checks as the web frames
//   - runs the phones' process (androidStreamProcess.ts) and hands the window
//     a message port to it, so pictures and input never pass through here;
//   - the fleet keeps each phone's dead-man's switch quiet while it runs (a
//     phone with no word from Evani.App for five minutes stops itself).

import { MessageChannelMain, app, utilityProcess, type BrowserWindow, type UtilityProcess } from 'electron'
import { SIGN_IN_NOTICE, phoneErrorText, type PhoneSide, type PhoneState, type PhoneStep } from '../shared/androidPreview'
import { START_PAGE } from '../shared/previewManifest'
import { runPhoneSide, type AppOnPhone, type RunningPhone } from './androidPhonesCore'
import { checkHypervisor, createFleet, findTools, launchApp, recordedPids, type AndroidTools, type PageDevtools } from './androidPhones'
import { demoOf, openOnPhone, phoneSideOps, type AndroidReviewCtx } from './androidReview'
import { killTree } from './appStudioDev'
import { reviewContext } from './appStudioReview'
import { connectEmulator } from './emulatorGrpc'
import { headless } from './health'
import streamProcessPath from './androidStreamProcess?modulePath'

let win: BrowserWindow | null = null
let tools: AndroidTools | null | undefined
let fleet: ReturnType<typeof createFleet> | null = null
let child: UtilityProcess | null = null

interface SideRun {
  state: PhoneState
  phone?: RunningPhone
  app?: AppOnPhone
  gen: number
  devtools?: PageDevtools
  log: string[]
}

interface Session {
  projectId: string
  reviewId: string
  appName: string
  screen: string
  sides: Record<PhoneSide, SideRun>
}

let session: Session | null = null

const SIDES: PhoneSide[] = ['before', 'after']

function log(line: string): void {
  console.log(`[app-studio phones] ${line}`)
}

function getTools(): AndroidTools | null {
  if (tools === undefined) tools = findTools()
  return tools
}

function getFleet(): ReturnType<typeof createFleet> | null {
  const t = getTools()
  if (!t) return null
  if (!fleet) fleet = createFleet(t, { log, profile: app.getPath('userData') })
  return fleet
}

export function setPhonesUi(window: BrowserWindow): void {
  win = window
  window.webContents.once('destroyed', () => {
    if (win === window) win = null
    void stopPhones()
  })
}

function emit(s: Session, side: PhoneSide): void {
  if (win && !win.isDestroyed()) win.webContents.send('studio:phone', s.projectId, side, { ...s.sides[side].state, log: s.sides[side].log.slice(-6) })
}

function update(s: Session, side: PhoneSide, change: Partial<PhoneState>): void {
  s.sides[side].state = { ...s.sides[side].state, ...change }
  emit(s, side)
}

function blankSide(side: PhoneSide, screen: string): SideRun {
  return { state: { side, phase: 'idle', steps: [], screen }, gen: 0, log: [] }
}

function contextOf(s: Session): AndroidReviewCtx {
  const c = reviewContext(s.projectId, s.reviewId)
  return {
    dir: c.dir,
    appName: c.app.name,
    ...(c.app.android ? { android: c.app.android } : {}),
    ...(c.app.preview.path ? { previewPath: c.app.preview.path } : {}),
    manifest: c.manifest,
    comparisons: c.comparisons,
    afterServer: c.afterServer
  }
}

// ---- The phones' process ----

function streamProcess(): UtilityProcess {
  if (child) return child
  const c = utilityProcess.fork(streamProcessPath, [], { serviceName: 'Evani.App phones', stdio: 'ignore' })
  child = c
  c.on('message', (m: { type?: string; line?: string }) => {
    if (m?.type === 'log' && m.line) log(m.line)
  })
  c.on('exit', () => {
    if (child === c) child = null
  })
  return c
}

function tellStreams(): void {
  if (!session) return
  const phones: Record<string, { port: number; token?: string }> = {}
  for (const side of SIDES) {
    const r = session.sides[side]
    if (r.phone && r.state.phase !== 'stopped') phones[side] = { port: r.phone.grpcPort, ...(r.phone.token ? { token: r.phone.token } : {}) }
  }
  streamProcess().postMessage({ type: 'phones', phones })
}

// The window's end of a message port to the phones' process.
export function connectPhones(projectId: string): void {
  if (!win || win.isDestroyed()) return
  const { port1, port2 } = new MessageChannelMain()
  streamProcess().postMessage({ type: 'window' }, [port1])
  win.webContents.postMessage('studio:phonePort', projectId, [port2])
  tellStreams()
}

// ---- Starting ----

export async function startPhones(projectId: string, reviewId: string, o: { screen?: string } = {}): Promise<Record<PhoneSide, PhoneState>> {
  const ctx = reviewContext(String(projectId), String(reviewId))
  const screen = ctx.comparisons.screens.find((s) => s.name === o.screen)?.name ?? ctx.comparisons.screens[0]?.name ?? START_PAGE
  if (session && (session.projectId !== projectId || session.reviewId !== reviewId)) {
    // Another review had the phones: it's told, and they're handed over.
    const other = session
    session = null
    for (const side of SIDES) {
      other.sides[side].devtools?.close()
      update(other, side, { phase: 'failed', error: phoneErrorText('busy'), steps: [] })
    }
  }
  if (!session) session = { projectId, reviewId, appName: ctx.app.name, screen, sides: { before: blankSide('before', screen), after: blankSide('after', screen) } }
  const s = session
  if (!getTools()) {
    for (const side of SIDES) update(s, side, { phase: 'failed', error: phoneErrorText('no-sdk'), steps: [] })
    return states(s)
  }
  const moved = screen !== s.screen
  s.screen = screen
  for (const side of SIDES) {
    const r = s.sides[side]
    if (r.state.phase === 'starting') continue
    if ((r.state.phase === 'ready' || r.state.phase === 'signin') && r.phone) {
      if (moved || r.state.screen !== screen) void openScreen(s, side, screen)
      continue
    }
    void runSide(s, side, screen)
  }
  return states(s)
}

function states(s: Session): Record<PhoneSide, PhoneState> {
  return { before: { ...s.sides.before.state }, after: { ...s.sides.after.state } }
}

async function runSide(s: Session, side: PhoneSide, screen: string): Promise<void> {
  const t = getTools()
  const f = getFleet()
  if (!t || !f) return
  const r = s.sides[side]
  const gen = ++r.gen
  const mine = () => session === s && r.gen === gen
  r.log = []
  r.devtools?.close()
  r.devtools = undefined
  update(s, side, { phase: 'starting', steps: [], error: undefined, notice: undefined, screen })
  const accel = await checkHypervisor(t)
  if (!mine()) return
  if (!accel.ok) {
    update(s, side, { phase: 'failed', error: phoneErrorText('no-hypervisor', { detail: accel.detail }) })
    return
  }
  let ctx: AndroidReviewCtx
  try {
    ctx = contextOf(s)
  } catch (e) {
    update(s, side, { phase: 'failed', error: phoneErrorText('other', { detail: (e as Error).message }) })
    return
  }
  const ops = phoneSideOps(t, f, ctx, side, {
    line: (l) => {
      if (!mine() || !l.trim()) return
      r.log = [...r.log, l.slice(0, 300)].slice(-40)
      emit(s, side)
    },
    steps: (steps: PhoneStep[]) => update(s, side, { steps }),
    cancelled: () => !mine(),
    devtools: { get: () => r.devtools, set: (d) => (r.devtools = d) },
    remember: (phone, app) => {
      r.phone = phone
      if (app) r.app = app
    },
    log
  })
  const result = await runPhoneSide(side, ops, { screen, demo: demoOf(ctx), appName: s.appName }).catch((e) => ({
    phase: 'failed' as const,
    error: phoneErrorText('other', { detail: (e as Error).message }),
    steps: r.state.steps
  }))
  if (!mine() || result.phase === 'stopped') return
  if ('phone' in result && result.phone) r.phone = result.phone
  if ('app' in result && result.app) r.app = result.app
  if (result.phase === 'failed') update(s, side, { phase: 'failed', error: result.error, steps: result.steps, ...(r.app ? { label: r.app.label } : {}) })
  else update(s, side, { phase: result.phase, steps: result.steps, label: result.app.label, screen: s.screen, error: undefined, notice: result.notice })
  tellStreams()
  // You picked another screen while it was getting ready: go there now.
  if (result.phase !== 'failed' && s.screen !== screen) void openScreen(s, side, s.screen)
}

async function openScreen(s: Session, side: PhoneSide, name: string): Promise<void> {
  const r = s.sides[side]
  const t = getTools()
  if (!t || !r.phone || !r.app) return runSide(s, side, name)
  const gen = ++r.gen
  const mine = () => session === s && r.gen === gen
  const steps: PhoneStep[] = [{ id: 'open', label: `Opening ${name}`, state: 'doing' }]
  update(s, side, { phase: 'starting', steps, error: undefined, notice: undefined, screen: name })
  const res = await openOnPhone(t, contextOf(s), side, r.phone, r.app, name, { devtools: { get: () => r.devtools, set: (d) => (r.devtools = d) }, cancelled: () => !mine(), log }).catch((e) => ({
    ok: false as const,
    error: (e as Error).message
  }))
  if (!mine()) return
  const done: PhoneStep[] = [{ ...steps[0], state: 'done' }]
  if (res.ok) update(s, side, { phase: 'ready', steps: done })
  else if ('signin' in res) update(s, side, { phase: 'signin', steps: done, notice: SIGN_IN_NOTICE })
  else update(s, side, { phase: 'failed', steps, error: { kind: 'screen', title: res.error } })
  tellStreams()
}

// ---- What the window can ask ----

export async function phoneScreen(projectId: string, screen: string): Promise<void> {
  const s = session
  if (!s || s.projectId !== projectId) return
  s.screen = screen
  for (const side of SIDES) {
    const r = s.sides[side]
    // Still getting ready: it goes to the new screen when it gets there (runSide).
    if (r.state.phase === 'starting' && !(r.state.steps.length === 1 && r.state.steps[0].id === 'open')) continue
    void openScreen(s, side, screen)
  }
}

export async function phoneAction(projectId: string, side: PhoneSide, action: string): Promise<void> {
  const s = session
  if (!s || s.projectId !== projectId || (side !== 'before' && side !== 'after')) return
  const r = s.sides[side]
  if (action === 'retry') return runSide(s, side, s.screen)
  if (action === 'screen') return openScreen(s, side, s.screen)
  if (action === 'restart' && r.phone && r.app) {
    const t = getTools()
    if (!t) return
    r.devtools?.close()
    r.devtools = undefined
    await launchApp(t, r.phone, r.app.pkg, { restart: true }).catch(() => {})
    return openScreen(s, side, s.screen)
  }
}

// A picture of what the phone shows (PNG, base64), for the Review tab's screenshot.
export async function phoneCapture(projectId: string, side: PhoneSide): Promise<string> {
  const p = session?.projectId === projectId ? session.sides[side]?.phone : undefined
  if (!p) return ''
  const c = connectEmulator({ port: p.grpcPort, ...(p.token ? { token: p.token } : {}) })
  try {
    const img = await c.screenshot({ format: 0 /* PNG */, width: 540 })
    return Buffer.from(img.pixels).toString('base64')
  } catch {
    return ''
  } finally {
    c.close()
  }
}

// ---- Stopping ----

export async function stopPhones(projectId?: string): Promise<void> {
  const s = session
  if (projectId && s && s.projectId !== projectId) return
  session = null
  if (s) for (const side of SIDES) s.sides[side].devtools?.close()
  if (child) {
    const c = child
    child = null
    c.postMessage({ type: 'stop' })
    setTimeout(() => c.kill(), 2000).unref?.()
  }
  if (s) for (const side of SIDES) update(s, side, { phase: 'stopped', steps: [] })
  await fleet?.stopAll().catch((e) => log(`stopping: ${(e as Error).message}`))
}

// Evani.App is quitting: no time to ask nicely.
export function killPhonesNow(): void {
  child?.kill()
  child = null
  session = null
  const t = getTools()
  const pids = new Set([...(fleet?.pids() ?? []), ...(t ? recordedPids(t) : [])])
  for (const pid of pids) void killTree(pid)
}

// Phones a crashed Evani.App left behind (they also stop themselves after five quiet minutes).
// A hidden test copy of Evani.App never does this: it only stops phones it started.
export function setupPhones(): void {
  if (headless) return
  setTimeout(() => {
    if (session) return
    void getFleet()
      ?.cleanupOrphans()
      .catch(() => 0)
  }, 15_000).unref?.()
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerPhones(handle: Handle): void {
  handle('studio:phoneStart', (projectId: string, reviewId: string, o?: { screen?: string }) =>
    startPhones(String(projectId), String(reviewId), { ...(typeof o?.screen === 'string' ? { screen: o.screen } : {}) })
  )
  handle('studio:phoneScreen', (projectId: string, screen: string) => phoneScreen(String(projectId), String(screen)))
  handle('studio:phoneAction', (projectId: string, side: PhoneSide, action: string) => phoneAction(String(projectId), side, String(action)))
  handle('studio:phoneCapture', (projectId: string, side: PhoneSide) => phoneCapture(String(projectId), side))
  handle('studio:phoneConnect', (projectId: string) => connectPhones(String(projectId)))
  handle('studio:phoneStop', (projectId: string) => stopPhones(String(projectId)))
}
