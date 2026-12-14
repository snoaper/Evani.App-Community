// The hidden copy for safe live builds (docs/evani-live-builds.md): the engine's page
// with the new build, loaded where nobody sees it, watched for a few seconds, closed.
//
//   - Never seen: a small page under Evani.App's own page (Rust app: left of the window
//     content, clipped). It still draws: a hidden page stops drawing and would prove
//     nothing. Not focusable in practice: it is never focused or raised over the game,
//     and it gets no mouse (it is under everything).
//   - Locked down like the visible page, and more: its own in-memory session (none of
//     the game's saved state), no permissions at all, no preload, no windows, no
//     downloads, only the engine's own address; Evani.App's channels refuse it.
//   - Muted, no sockets, no mouse lock, fullscreen, keyboard lock or dialogs (the probe
//     script, evaniDevLiveCore.ts, runs before the page's own scripts).
//   - One at a time, closed right after its verdict or when cancelled.
//
// Works the same in the Rust app (its WebContentsView, debugger and executeJavaScript
// are the shim's, rust-shell/bridge/shim/views.cjs: the page is a WebView2 child window,
// clipped the same way).

import { app, session as sessions, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron'
import { ASSET_SCHEME } from '../shared/viewer'
import { registeredChannels, untrustedSenders } from './health'
import { inShell } from './shellSelfBuild'
import { CHECK, READ_PROBE, judgeCheck, parseProbe, probeScript, type CheckVerdict, type Pin, type ProbeSnapshot } from './evaniDevLiveCore'
import { attachSafely } from './pageGuardCore'

const PARTITION = 'evani-dev-check' // in memory: gone when Evani.App quits

export interface ShadowResult {
  verdict: CheckVerdict
  ms: number // from start to verdict
  peakMemoryMB: number | null // the hidden page's own process, at its largest
  frames: number // animation frames it drew
}

export interface ShadowRun {
  cancel(): void
  done: Promise<ShadowResult | null> // null: cancelled
}

let hardened = false
function checkSession(): Session {
  const ses = sessions.fromPartition(PARTITION)
  if (hardened) return ses
  hardened = true
  ses.setSpellCheckerEnabled(false)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  const refuse = () => new Response('Not available', { status: 403, headers: { 'content-type': 'text/plain' } })
  ses.protocol.handle('file', refuse)
  ses.protocol.handle(ASSET_SCHEME, refuse)
  ses.on('will-download', (event) => event.preventDefault())
  return ses
}

// A script that runs before the page's own scripts on every document it loads, through the
// debugger. Two Chromium details: a page that has never loaded anything answers no debugger
// command (so it loads about:blank first), and without Page.enable the script is lost when
// the page moves to another process (about:blank -> the engine). Returns the script's id.
export async function addPageScript(wc: WebContents, source: string, timeoutMs = 5000): Promise<string | null> {
  const work = (async () => {
    if (!wc.getURL()) await wc.loadURL('about:blank').catch(() => {})
    // The page may have gone while it loaded: a late attach can end the main process (pageGuardCore.ts).
    if (!attachSafely(wc)) return null
    await wc.debugger.sendCommand('Page.enable')
    const r = (await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source })) as { identifier?: string }
    return r?.identifier ?? null
  })()
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('the page didn’t answer')), timeoutMs)))
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

function memoryMB(wc: WebContents): number | null {
  try {
    const pid = wc.getOSProcessId()
    const m = app.getAppMetrics().find((x) => x.pid === pid)
    return m ? Math.round(m.memory.workingSetSize / 1024) : null
  } catch {
    return null
  }
}

export function startShadow(o: { win: BrowserWindow | null; url: string; pin: Pin | null; sameEngine: (url: string) => boolean; times?: typeof CHECK }): ShadowRun {
  const t = o.times ?? CHECK
  const started = Date.now()
  let finished = false
  let resolve!: (r: ShadowResult | null) => void
  const done = new Promise<ShadowResult | null>((r) => (resolve = r))
  if (!o.win || o.win.isDestroyed()) {
    resolve({ verdict: { ok: false, error: 'Evani.App’s window isn’t open, so the build couldn’t be checked.' }, ms: 0, peakMemoryMB: null, frames: 0 })
    return { cancel: () => {}, done }
  }
  const win = o.win
  const v = new WebContentsView({
    webPreferences: {
      session: checkSession(),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      safeDialogs: true,
      backgroundThrottling: false, // keep drawing while Evani.App is in the background
      autoplayPolicy: 'document-user-activation-required'
    }
  })
  const wc = v.webContents
  let loadFailed: string | null = null
  let crashed = false
  let peak: number | null = null
  let last: ProbeSnapshot | null = null
  let timer: NodeJS.Timeout | null = null

  const close = () => {
    if (timer) clearInterval(timer)
    timer = null
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      // already gone
    }
    try {
      if (!win.isDestroyed()) win.contentView.removeChildView(v)
    } catch {
      // the window went first
    }
    try {
      if (!wc.isDestroyed()) wc.close()
    } catch {
      // already closed
    }
  }
  const finish = (r: ShadowResult | null) => {
    if (finished) return
    finished = true
    close()
    resolve(r)
  }

  // Locked down: Evani.App's channels refuse it; no windows, webviews or other addresses.
  untrustedSenders.add(wc)
  for (const channel of registeredChannels) {
    wc.ipc.handle(channel, () => {
      throw new Error('Not available to web pages')
    })
  }
  wc.setAudioMuted(true)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-navigate', (event) => {
    if (!o.sameEngine(event.url)) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (!o.sameEngine(event.url)) event.preventDefault()
  })
  wc.on('did-fail-load', (_event, code, desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) loadFailed = desc || `error ${code}`
  })
  wc.on('render-process-gone', () => {
    crashed = true
  })

  // Never seen, small, never focused or raised over the game. In Electron: under everything
  // (Evani.App's own opaque page covers it). A page placed outside the window's content gets
  // no animation frames there, so it would never really run. The Rust app's views always
  // go on top, so there it sits left of the window content, clipped by the window.
  v.setBackgroundColor('#000000')
  v.setVisible(true)
  if (inShell()) {
    v.setBounds({ x: -(t.width + 400), y: 0, width: t.width, height: t.height })
    win.contentView.addChildView(v)
  } else {
    v.setBounds({ x: 0, y: 0, width: t.width, height: t.height })
    win.contentView.addChildView(v, 0)
  }

  let polling = false
  const poll = async () => {
    if (finished || polling) return
    polling = true
    try {
      const raw = crashed || wc.isDestroyed() ? null : await Promise.race([wc.executeJavaScript(READ_PROBE, false).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))])
      const snap = parseProbe(raw)
      if (snap) last = snap
      const m = wc.isDestroyed() ? null : memoryMB(wc)
      if (m !== null && (peak === null || m > peak)) peak = m
      const verdict = judgeCheck(last, { elapsedMs: Date.now() - started, loadFailed, crashed }, t)
      if (verdict) finish({ verdict, ms: Date.now() - started, peakMemoryMB: peak, frames: last?.frames ?? 0 })
    } finally {
      polling = false
    }
  }

  void (async () => {
    try {
      await addPageScript(wc, probeScript(o.pin))
    } catch (e) {
      // Without the probe the check would see nothing: say so rather than pass it.
      return finish({ verdict: { ok: false, error: `Evani.App couldn’t watch the test copy (${e instanceof Error ? e.message : 'no debugger'}).` }, ms: Date.now() - started, peakMemoryMB: null, frames: 0 })
    }
    if (finished) return
    timer = setInterval(() => void poll(), t.pollMs)
    wc.loadURL(o.url).catch(() => {})
  })()

  return { cancel: () => finish(null), done }
}
