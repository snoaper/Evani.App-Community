// html_preview's "measure": a game or page played in Evani.App's own hidden, muted, headless browser at full frame
// rate, with its frame times counted. Electron-free (tests/previewMeasure.test.mjs runs it in Node).
//
// Why (Ivy & Soot, 5 Dec 2026, workflow "Test a game in the Evani.dev engine" failed at "Play the checks"):
//   - a Codex worker's commands run in Codex's Windows sandbox (an app container), where a browser it starts itself is
//     denied (Playwright's Chromium under the user's own folder exited 0xC0000022 "Access is denied"; Chrome's own
//     sandbox exited 0x80000003). Evani.App's tools run in Evani.App, outside that sandbox, for Claude and Codex alike;
//   - Evani.App's Browser tab and html_preview window draw inside its own window, and Windows pauses them whenever that
//     window is covered or minimised (native occlusion; measured 7 Dec 2026 in a hidden Electron 44.5.1 window off every
//     screen: 0 frames in 2 s, 120 with occlusion off), so frame times and flicker could not be proven (about 1 fps).
// A headless browser has no window to cover: it draws at the page's own rate on the graphics card (SAFE-17), muted
// (SAFE-11), with a fresh profile of its own, network limited to the preview's own address, no downloads, no
// permissions, pointer lock and full screen stubbed (SAFE-02), and it is closed (by its own process id) when done.

import { spawn, type ChildProcess } from 'node:child_process'
import { killTree } from './killTree'
import fs from 'node:fs'
import path from 'node:path'
import { HEADLESS_GPU_FLAGS, withFullSpeedChildren } from '../shared/gpuBrowserFlags'
import { emulatedScreen } from '../shared/browserViewport'
import { DEVICE_PRESETS } from '../shared/appStudio'

export const MEASURE_MAX_SECONDS = 20
export const MEASURE_MAX_WAIT_MS = 30_000
export const MEASURE_LIMIT_MS = 120_000 // the whole run, start to close, whatever the page does

// A Chrome or Edge this computer has (Edge ships with Windows 11). Evani.App runs outside any worker's sandbox, so a
// browser under the user's own folder is fine here.
export function findTestBrowser(env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  const bases = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((b): b is string => !!b)
  const all = bases.flatMap((b) => [path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
  if (process.platform === 'darwin') all.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  if (process.platform === 'linux') all.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge')
  return all.find((p) => exists(p)) ?? null
}

// The browser's whole command line: headless, muted, its own absolute profile, the pipe (nothing else can attach), the
// graphics card, and full speed for its children (gpuBrowserFlags.ts).
export function measureArgs(profile: string, size: { width: number; height: number }): string[] {
  if (!path.isAbsolute(profile)) throw Error('The measuring browser needs an absolute profile folder.')
  return withFullSpeedChildren([
    '--headless=new',
    '--mute-audio',
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--hide-scrollbars',
    `--window-size=${size.width},${size.height}`,
    ...HEADLESS_GPU_FLAGS,
    'about:blank'
  ])
}

export interface FrameStats { seconds: number; frames: number; fps: number; p50Ms: number; p95Ms: number; maxMs: number; over33Ms: number; over50Ms: number }

// Frame times from requestAnimationFrame timestamps (ms). Pure.
export function frameStats(stamps: readonly number[], seconds: number): FrameStats {
  const gaps: number[] = []
  for (let i = 1; i < stamps.length; i++) gaps.push(stamps[i] - stamps[i - 1])
  const sorted = [...gaps].sort((a, b) => a - b)
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0)
  const span = stamps.length > 1 ? (stamps[stamps.length - 1] - stamps[0]) / 1000 : seconds
  const r = (n: number) => Math.round(n * 10) / 10
  return { seconds, frames: gaps.length, fps: r(span > 0 ? gaps.length / span : 0), p50Ms: r(at(0.5)), p95Ms: r(at(0.95)), maxMs: r(sorted.at(-1) ?? 0), over33Ms: gaps.filter((g) => g > 33.4).length, over50Ms: gaps.filter((g) => g > 50).length }
}

// The screen a measure runs at: a phone or tablet preset (its viewport, pixel ratio, touch and mobile user agent:
// browserViewport.ts emulatedScreen), else a plain desktop window of width × height.
export interface MeasureScreen { width: number; height: number; dpr: number; mobile: boolean; touchPoints: number; label: string }
export function measureScreen(o: { device?: string; width?: number; height?: number; orientation?: 'portrait' | 'landscape' }): MeasureScreen | { error: string } {
  if (o.device) {
    if (!DEVICE_PRESETS.some((d) => d.id === o.device)) return { error: `Unknown device "${o.device}". Use one of: ${DEVICE_PRESETS.map((d) => d.id).join(', ')}.` }
    const s = emulatedScreen({ device: o.device, orientation: o.orientation ?? 'portrait' })!
    return { width: s.width, height: s.height, dpr: s.dpr, mobile: true, touchPoints: 5, label: `${s.name} ${s.width}×${s.height} ${s.orientation}` }
  }
  const width = Math.round(o.width ?? 1280), height = Math.round(o.height ?? 800)
  if (!(width >= 200 && width <= 3840 && height >= 200 && height <= 3840)) return { error: 'width and height must be between 200 and 3840.' }
  return { width, height, dpr: 1, mobile: false, touchPoints: 0, label: `desktop ${width}×${height}` }
}

// Pointer lock, keyboard lock and full screen never reach this computer from a hidden browser (SAFE-02).
export const STUBS = `(()=>{const no=()=>Promise.reject(new DOMException('Not available in a hidden test browser','NotAllowedError'));try{Element.prototype.requestPointerLock=function(){return no()};Element.prototype.requestFullscreen=function(){return no()};if(navigator.keyboard)navigator.keyboard.lock=no}catch{}})()`

// Frames counted in the page: every requestAnimationFrame timestamp for `seconds`.
const countFrames = (seconds: number) =>
  `new Promise(r=>{const t=[];const end=performance.now()+${seconds * 1000};const f=(now)=>{t.push(now);if(now<end)requestAnimationFrame(f);else r(t)};requestAnimationFrame(f)})`

const FACTS = `(()=>{let gpu=null;try{const c=document.createElement('canvas');const g=c.getContext('webgl2')||c.getContext('webgl');const i=g&&g.getExtension('WEBGL_debug_renderer_info');gpu=g?(i?g.getParameter(i.UNMASKED_RENDERER_WEBGL):g.getParameter(g.RENDERER)):null}catch{}return {innerWidth,innerHeight,devicePixelRatio,maxTouchPoints:navigator.maxTouchPoints,coarsePointer:matchMedia('(pointer: coarse)').matches,visibility:document.visibilityState,webgpu:!!navigator.gpu,gpu,title:document.title}})()`

export interface MeasureInput {
  url: string // the preview's address
  allowPrefix: string // requests outside it are refused (the preview's own folder)
  screen: MeasureScreen
  waitMs: number // after load, before anything else (a game's loading screen)
  seconds: number // frames counted for this long
  script?: string // run in the page before counting (synthetic input, a scene to open); its JSON result is returned
  scriptTimeoutMs?: number // how long that script may run (default 15 s; at most MEASURE_MAX_WAIT_MS + 30 s)
}
export interface MeasureResult {
  browser: string
  screen: string
  page: { innerWidth: number; innerHeight: number; devicePixelRatio: number; maxTouchPoints: number; coarsePointer: boolean; visibility: string; webgpu: boolean; gpu: string | null; title: string }
  frames: FrameStats
  loadMs: number
  scriptResult?: unknown
  scriptError?: string
  errors: string[] // the page's uncaught errors and console errors (first 10)
  refused: string[] // requests outside the preview, refused (first 10)
  png: string
}
export interface MeasureDeps {
  exe: string
  profile: string // a fresh absolute folder, removed afterwards
  signal?: AbortSignal
  spawnImpl?: typeof spawn
}

// ---- The DevTools pipe (fd 3 in, fd 4 out; NUL-separated JSON) ----

export class Pipe {
  private id = 0
  private buf = ''
  private waits = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Set<(m: any) => void>()
  closed: Error | null = null
  private out: NodeJS.WritableStream
  constructor(out: NodeJS.WritableStream, input: NodeJS.ReadableStream) {
    this.out = out
    out.on('error', () => this.close(Error('The measuring browser pipe closed.')))
    input.setEncoding?.('utf8')
    input.on('data', (chunk: string) => {
      if (this.closed) return
      this.buf += chunk
      if (this.buf.length > 80 * 1024 * 1024) {
        this.close(Error('The measuring browser returned too much data.'))
        return
      }
      let at: number
      while ((at = this.buf.indexOf('\0')) >= 0) {
        const raw = this.buf.slice(0, at)
        this.buf = this.buf.slice(at + 1)
        let m: any
        try { m = JSON.parse(raw) } catch { continue }
        if (m.id && this.waits.has(m.id)) {
          const w = this.waits.get(m.id)!
          this.waits.delete(m.id)
          if (m.error) w.fail(Error(m.error.message || 'DevTools error')); else w.ok(m.result ?? {})
        } else for (const l of this.listeners) l(m)
      }
    })
    const end = () => this.close(Error('The measuring browser closed.'))
    input.on('end', end); input.on('error', end)
  }
  close(e: Error) { if (this.closed) return; this.closed = e; for (const w of this.waits.values()) w.fail(e); this.waits.clear() }
  on(l: (m: any) => void) { this.listeners.add(l); return () => this.listeners.delete(l) }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed) return Promise.reject(this.closed)
    const id = ++this.id
    return new Promise((ok, fail) => {
      this.waits.set(id, { ok, fail })
      this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
    })
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

export async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<T>((_, fail) => {
      timer = setTimeout(() => fail(Error(`${what} took longer than ${Math.round(ms / 1000)} s.`)), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

// Ends the browser and every process it started, by its own process id (never by name: SAFE-12).
export async function endBrowser(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  const killed = await killTree(child.pid, { timeoutMs: 3000 })
  if (!killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

export async function closeBrowser(child: ChildProcess, pipe: Pipe): Promise<void> {
  const graceful = !pipe.closed
  if (graceful) await within(pipe.send('Browser.close'), 3000, 'Closing').catch(() => {})
  pipe.close(Error('closed'))
  if (graceful && child.pid && child.exitCode === null && child.signalCode === null) {
    // Browser.close acknowledges before Chrome finishes closing profiles and child processes.
    let exited: () => void = () => {}
    try {
      await within(new Promise<void>((resolve) => {
        exited = resolve
        child.once('exit', exited)
      }), 3000, 'Waiting for browser exit').catch(() => {})
    } finally {
      child.removeListener('exit', exited)
    }
  }
  await endBrowser(child)
  child.stdio[3]?.destroy()
  child.stdio[4]?.destroy()
  child.unref()
}

export async function measurePage(i: MeasureInput, d: MeasureDeps): Promise<MeasureResult> {
  d.signal?.throwIfAborted()
  await fs.promises.mkdir(d.profile, { recursive: true })
  let child: ChildProcess
  try {
    d.signal?.throwIfAborted()
    child = (d.spawnImpl ?? spawn)(d.exe, measureArgs(d.profile, { width: i.screen.width, height: i.screen.height }), { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
  } catch (e) {
    await removeProfile(d.profile)
    throw e
  }
  const pipe = new Pipe(child.stdio[3] as NodeJS.WritableStream, child.stdio[4] as NodeJS.ReadableStream)
  child.on('exit', (code) => pipe.close(Error(`The measuring browser ended (exit ${code}).`)))
  child.on('error', (e) => pipe.close(e))
  const stopped = new AbortController()
  const cancel = (reason: Error) => {
    pipe.close(reason)
    stopped.abort(reason)
  }
  const stop = () => cancel(d.signal?.reason instanceof Error ? d.signal.reason : Error('The measure was stopped.'))
  const cancelled = new Promise<never>((_, reject) => stopped.signal.addEventListener('abort', () => reject(stopped.signal.reason), { once: true }))
  void cancelled.catch(() => {})
  d.signal?.addEventListener('abort', stop, { once: true })
  const errors: string[] = [], refused: string[] = []
  const timer = setTimeout(() => cancel(Error(`The measure took longer than ${MEASURE_LIMIT_MS / 1000} s and was stopped.`)), MEASURE_LIMIT_MS)
  try {
    const version = await within(pipe.send('Browser.getVersion'), 20_000, 'Starting the measuring browser')
    await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {})
    const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
    const s = (method: string, params: Record<string, unknown> = {}) => pipe.send(method, params, sessionId)
    let loaded: (() => void) | null = null
    pipe.on((m) => {
      if (m.sessionId !== sessionId) return
      if (m.method === 'Page.loadEventFired') loaded?.()
      else if (m.method === 'Runtime.exceptionThrown' && errors.length < 10) errors.push(String(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? 'Uncaught error').slice(0, 300))
      else if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error' && errors.length < 10) errors.push((m.params.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 300))
      else if (m.method === 'Fetch.requestPaused') {
        const url = String(m.params?.request?.url ?? '')
        const ok = url.startsWith(i.allowPrefix) || url.startsWith('data:') || url.startsWith('blob:')
        if (!ok && refused.length < 10) refused.push(url.slice(0, 200))
        void (ok ? s('Fetch.continueRequest', { requestId: m.params.requestId }) : s('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'BlockedByClient' })).catch(() => {})
      }
    })
    await s('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
    await s('Page.enable')
    await s('Runtime.enable')
    await s('Page.addScriptToEvaluateOnNewDocument', { source: STUBS })
    await s('Emulation.setDeviceMetricsOverride', { width: i.screen.width, height: i.screen.height, deviceScaleFactor: i.screen.dpr, mobile: i.screen.mobile, screenWidth: i.screen.width, screenHeight: i.screen.height })
    if (i.screen.mobile) {
      await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: i.screen.touchPoints })
      const ua = String(version.userAgent ?? '').replace('HeadlessChrome', 'Chrome').replace(/\(Windows[^)]*\)/, '(Linux; Android 14; Pixel 8)') + ' Mobile'
      await s('Emulation.setUserAgentOverride', { userAgent: ua, platform: 'Linux armv8l' })
    }
    const started = Date.now()
    const onLoad = new Promise<void>((r) => { loaded = r })
    await s('Page.navigate', { url: i.url })
    await within(Promise.race([onLoad, cancelled]), 45_000, 'Loading the page')
    const loadMs = Date.now() - started
    await sleep(Math.min(MEASURE_MAX_WAIT_MS, Math.max(0, i.waitMs)), d.signal)
    let scriptResult: unknown, scriptError: string | undefined
    if (i.script?.trim()) {
      const r = await s('Runtime.evaluate', { expression: `(async()=>{${/\breturn\b/.test(i.script) ? i.script : `return (${i.script})`}})()`, awaitPromise: true, returnByValue: true, userGesture: true, timeout: Math.min(MEASURE_MAX_WAIT_MS + 30_000, Math.max(1000, i.scriptTimeoutMs ?? 15_000)) }).catch((e: Error) => ({ exceptionDetails: { text: e.message } }))
      if (r.exceptionDetails) scriptError = String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'The script failed.').slice(0, 500)
      else scriptResult = r.result?.value
    }
    const seconds = Math.min(MEASURE_MAX_SECONDS, Math.max(1, i.seconds))
    const counted = await within(s('Runtime.evaluate', { expression: countFrames(seconds), awaitPromise: true, returnByValue: true }), seconds * 1000 + 15_000, 'Counting frames')
    const stamps: number[] = Array.isArray(counted.result?.value) ? counted.result.value : []
    const facts = (await s('Runtime.evaluate', { expression: FACTS, returnByValue: true })).result?.value ?? {}
    const shot = await within(s('Page.captureScreenshot', { format: 'png' }), 20_000, 'Taking the picture')
    return {
      browser: String(version.product ?? 'browser'),
      screen: i.screen.label,
      page: facts,
      frames: frameStats(stamps, seconds),
      loadMs,
      ...(scriptResult !== undefined ? { scriptResult } : {}),
      ...(scriptError ? { scriptError } : {}),
      errors,
      refused,
      png: String(shot.data ?? '')
    }
  } finally {
    clearTimeout(timer)
    d.signal?.removeEventListener('abort', stop)
    await closeBrowser(child, pipe)
    await removeProfile(d.profile)
  }
}

async function removeProfile(profile: string): Promise<void> {
  // Only the unique profile created for this run. The app's temp sweep takes files still held after the retries.
  const windows = process.platform === 'win32'
  if (windows) await sleep(300)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) return
    }
    if (!windows) return
    // A Chrome child can be finishing a profile write after its browser process has exited. Check after settling.
    await sleep(500)
    try { await fs.promises.rmdir(profile); return } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    }
  }
}

// The plain words a helper gets back with the numbers.
export function measureSummary(r: Pick<MeasureResult, 'frames' | 'page' | 'screen' | 'browser'>): string {
  const f = r.frames
  const gpu = r.page.gpu ? (/swiftshader|software|llvmpipe/i.test(r.page.gpu) ? `software drawing (${r.page.gpu})` : `the graphics card (${r.page.gpu})`) : 'no WebGL'
  return `Measured hidden and muted in ${r.browser} (headless, its own window size; Evani.App's window being covered or minimised doesn't pause it), at ${r.screen}, drawing on ${gpu}: ${f.fps} frames a second over ${f.seconds} s (${f.frames} frames; median ${f.p50Ms} ms, 95th percentile ${f.p95Ms} ms, longest ${f.maxMs} ms; ${f.over33Ms} over 33 ms, ${f.over50Ms} over 50 ms). The page saw ${r.page.innerWidth}×${r.page.innerHeight} at ${r.page.devicePixelRatio}× with ${r.page.maxTouchPoints} touch points.`
}
