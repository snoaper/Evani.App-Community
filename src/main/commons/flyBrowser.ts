// Evani.commons: a scene's fly-around page opened in Evani.App's own hidden, muted, headless browser, framed exactly as the
// owner's approval page frames it (docs/commons-scene-fly.md "The check"; the free-fly review, 2026-12-08). Electron-free.
//
// The page sits in a frame with the website's attributes and is served with the website's headers (fly.ts serveFlySite), so
// the browser itself applies the same sandbox and Content-Security-Policy as on evani.app: a pass means it opens there. On
// top of that, for the check only:
//   - every request of the page, its frames and its workers outside the local origin is refused (DevTools Fetch, attached
//     to each of them), and the CSP refuses the rest (WebSocket, beacons, workers' own addresses);
//   - WebRTC sends nothing: the browser is started with the WebRTC policy that keeps UDP off unless a proxy carries it, and
//     there is none (so no STUN or peer packet leaves the PC);
//   - a service worker can't be registered at all (the sandbox's opaque origin refuses it);
//   - pointer lock, keyboard lock and full screen are stubbed in every frame (SAFE-02); muted, its own fresh profile, closed
//     by its own process id, the profile removed.
// It reads the engine's ready marker (`window.__evaniFly`) inside the frame, where the page runs.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { closeBrowser, measureArgs, Pipe, sleep, STUBS, within } from '../previewMeasureCore'
import { FLY_READY_MS } from '../../../platform/protocol/commonsFly.ts'

// What keeps WebRTC from sending anything during the check: UDP only through a proxy, and the check has none.
export const FLY_BROWSER_FLAGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp']
// The marker's wait, the first frame's settle and the engine's word that it is final (fly.ts FLY_READY_SCRIPT), and the rest.
export const FLY_BROWSE_LIMIT_MS = FLY_READY_MS + 3000 + 60_000 + 75_000

export interface FlyFramedResult {
  // What the ready script returned (the marker and when it was ready), or null when it never ran.
  value: unknown
  scriptError?: string
  // The page's own errors, uncaught exceptions and the browser's refusals (a CSP line names what it refused), first 12.
  errors: string[]
  // Requests outside the local origin, refused (first 10).
  refused: string[]
  // The frame ran in a process of its own (an out-of-process frame) or in the page's.
  frame: 'own-process' | 'same-process' | 'none'
  // The picture, base64 (`shot`: png or jpeg).
  png?: string
  // The page's console lines that start with one of `keep` (its frames' too), in order, the last 20.
  kept: string[]
}
export interface FlyBrowseDeps {
  exe: string
  profile: string // a fresh absolute folder, removed afterwards
  signal?: AbortSignal
  spawnImpl?: typeof spawn
}

// `url`: the framing page; `origin`: the only origin it may reach; `script`: run inside the frame (its body may `return`).
// `shot`: a picture of the page once the script is done (true: png; 'jpeg': a JPEG at quality 92). `keep`: console line starts to
// keep (the engine's `evani-fly-start ` pose line).
export async function browseFlyFramed(i: { url: string; origin: string; script: string; scriptTimeoutMs: number; shot?: boolean | 'jpeg'; width?: number; height?: number; keep?: readonly string[] }, d: FlyBrowseDeps): Promise<FlyFramedResult> {
  const width = i.width ?? 1280
  const height = i.height ?? 720
  fs.mkdirSync(d.profile, { recursive: true })
  const child = (d.spawnImpl ?? spawn)(d.exe, [...FLY_BROWSER_FLAGS, ...measureArgs(d.profile, { width, height })], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
  const pipe = new Pipe(child.stdio[3] as NodeJS.WritableStream, child.stdio[4] as NodeJS.ReadableStream)
  child.on('exit', (code) => pipe.close(Error(`The check browser ended (exit ${code}).`)))
  child.on('error', (e) => pipe.close(e))
  const stop = () => pipe.close(Error('The check was stopped.'))
  d.signal?.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(() => pipe.close(Error(`The check took longer than ${FLY_BROWSE_LIMIT_MS / 1000} s and was stopped.`)), FLY_BROWSE_LIMIT_MS)
  const errors: string[] = []
  const refused: string[] = []
  const kept: string[] = []
  const keep = (s: string) => {
    if ((i.keep ?? []).some((k) => s.startsWith(k))) {
      kept.push(s.slice(0, 2000))
      if (kept.length > 20) kept.shift()
    }
  }
  const err = (s: string) => {
    if (errors.length < 12 && s) errors.push(s.slice(0, 300))
  }
  try {
    await within(pipe.send('Browser.getVersion'), 20_000, 'Starting the check browser')
    await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {})
    const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: top } = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
    let frameSession: string | null = null
    let frameContext: number | null = null
    let frameSeen: (() => void) | null = null
    let loaded: (() => void) | null = null
    // Every session (the page, its frames, its workers): requests outside the origin refused, errors kept, stubs in.
    const guard = async (sessionId: string, type: string) => {
      const s = (method: string, params: Record<string, unknown> = {}) => pipe.send(method, params, sessionId)
      await s('Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => {})
      await s('Runtime.enable').catch(() => {})
      await s('Log.enable').catch(() => {})
      if (type === 'page' || type === 'iframe') {
        await s('Page.enable').catch(() => {})
        await s('Page.addScriptToEvaluateOnNewDocument', { source: STUBS }).catch(() => {})
      }
      await s('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {})
    }
    pipe.on((m) => {
      const sid: string | undefined = m.sessionId
      if (!sid) return
      const p = m.params ?? {}
      if (m.method === 'Target.attachedToTarget') {
        const type = String(p.targetInfo?.type ?? '')
        const child = String(p.sessionId)
        void guard(child, type).finally(() => {
          if (type === 'iframe' && sid === top) {
            frameSession = child
            frameSeen?.()
          }
          void pipe.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {})
        })
      } else if (m.method === 'Fetch.requestPaused') {
        const url = String(p.request?.url ?? '')
        const ok = url === i.origin || url.startsWith(`${i.origin}/`) || url.startsWith('data:') || url.startsWith('blob:')
        if (!ok && refused.length < 10) refused.push(url.slice(0, 200))
        void (ok ? pipe.send('Fetch.continueRequest', { requestId: p.requestId }, sid) : pipe.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sid)).catch(() => {})
      } else if (m.method === 'Page.loadEventFired' && sid === top) loaded?.()
      else if (m.method === 'Runtime.executionContextCreated' && sid === top) {
        const aux = p.context?.auxData ?? {}
        if (aux.isDefault && aux.frameId && aux.frameId !== targetId) {
          frameContext = Number(p.context.id)
          frameSeen?.()
        }
      } else if (m.method === 'Runtime.exceptionThrown') err(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'Uncaught error'))
      else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') err((p.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' '))
      else if (m.method === 'Runtime.consoleAPICalled' && typeof p.args?.[0]?.value === 'string') keep(String(p.args[0].value))
      else if (m.method === 'Log.entryAdded' && p.entry?.level === 'error') err(String(p.entry.text ?? ''))
    })
    await guard(top, 'page')
    const s = (method: string, params: Record<string, unknown> = {}) => pipe.send(method, params, top)
    await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height })
    const onLoad = new Promise<void>((r) => (loaded = r))
    const onFrame = new Promise<void>((r) => (frameSeen = r))
    await s('Page.navigate', { url: i.url })
    await within(onLoad, 45_000, 'Loading the page')
    await within(onFrame, 20_000, 'Opening the scene’s frame').catch(() => {})
    const where = frameSession ? 'own-process' : frameContext !== null ? 'same-process' : 'none'
    let value: unknown = null
    let scriptError: string | undefined
    if (where !== 'none') {
      const expression = `(async()=>{${/\breturn\b/.test(i.script) ? i.script : `return (${i.script})`}})()`
      const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: i.scriptTimeoutMs, ...(frameSession ? {} : { contextId: frameContext }) }
      const r = await within(pipe.send('Runtime.evaluate', params, frameSession ?? top), i.scriptTimeoutMs + 10_000, 'The check in the scene’s frame').catch((e: Error) => ({ exceptionDetails: { text: e.message } }))
      if (r.exceptionDetails) scriptError = String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'The script failed.').slice(0, 500)
      else value = r.result?.value ?? null
    } else scriptError = 'The scene’s frame never opened on the page.'
    const shot = i.shot ? await within(s('Page.captureScreenshot', i.shot === 'jpeg' ? { format: 'jpeg', quality: 92 } : { format: 'png' }), 20_000, 'Taking the picture').catch(() => null) : null
    return { value, ...(scriptError ? { scriptError } : {}), errors, refused, frame: where, ...(shot?.data ? { png: String(shot.data) } : {}), kept }
  } finally {
    clearTimeout(timer)
    d.signal?.removeEventListener('abort', stop)
    await closeBrowser(child, pipe)
    // Only the fresh profile folder this run made (no links inside a new Chrome profile; SAFE-48).
    await sleep(300)
    try {
      await fs.promises.rm(d.profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    } catch {
      /* a file still held: the app's temp sweep takes it later */
    }
  }
}
