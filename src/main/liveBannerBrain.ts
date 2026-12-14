// Interactive banners' Electron side (the cores: liveBannerBrainCore.ts, liveChatBannerCore.ts; the design
// and its walls: docs/live-interactive-banners.md):
//
//   - the brain window: hidden and muted, never shown, no mouse, no focus; its own in-memory session
//     ("live-banner-brain") refuses every permission; it opens no windows, follows no redirects, and
//     may load only its own brain page and that page's one sandboxed frame. The banner's code runs in
//     a Worker inside that frame (no network by policy); this window draws nothing: the stream and the
//     Layout panel draw the banner from the values Evani.App passes on;
//   - startBannerRunner: one interactive banner's game for as long as it is on show (createBannerRunner:
//     a crashed window is started again, at most 3 times, its state carried on);
//   - trialBanner: a banner the AI made, tried in a hidden brain window before the owner sees it.

import { BrowserWindow, session as sessions } from 'electron'
import { createBannerRunner, runBannerTrial, type BannerRunner, type BrainCode, type RunnerDeps, type TrialResult } from './liveBannerBrainCore'
import { theServer } from './liveBanner'
import type { BannerTemplate } from '../shared/liveBanner'

const log = (line: string) => console.log(`[live banner brain] ${line}`)

let guarded = false
function brainSession() {
  const part = sessions.fromPartition('live-banner-brain') // in memory only
  if (!guarded) {
    guarded = true
    part.setPermissionRequestHandler((_wc, _p, reply) => reply(false))
    part.setPermissionCheckHandler(() => false)
  }
  return part
}

// The hidden window for one brain page. `frame`: the only frame it may hold.
export function openBrainWindow(urls: { brain: string; frame: string }, onGone: () => void): { close(): void } {
  const w = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 64,
    height: 64,
    webPreferences: { session: brainSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, autoplayPolicy: 'document-user-activation-required', spellcheck: false }
  })
  w.setIgnoreMouseEvents(true)
  w.webContents.setAudioMuted(true)
  w.webContents.setBackgroundThrottling(false)
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e, to) => {
    if (to !== urls.brain) e.preventDefault()
  })
  w.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame ? e.url !== urls.brain : e.url !== urls.frame) {
      e.preventDefault()
      log(`a navigation was refused (${e.isMainFrame ? 'the page' : 'a frame'})`)
    }
  })
  w.webContents.on('will-redirect', (e) => e.preventDefault())
  let gone = false
  const lost = () => {
    if (gone) return
    gone = true
    onGone()
  }
  w.webContents.on('render-process-gone', lost)
  void w.loadURL(urls.brain).catch((e) => {
    log(`the brain page didn’t load: ${e instanceof Error ? e.message : e}`)
    lost()
  })
  return {
    close: () => {
      gone = true
      try {
        w.destroy()
      } catch {
        // gone already
      }
    }
  }
}

const timers = { now: () => Date.now(), setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimer: (t: unknown) => clearTimeout(t as NodeJS.Timeout) }

async function serverAndCode(): Promise<{ host: ReturnType<typeof theServer>; code: BrainCode }> {
  const srv = theServer()
  await srv.open()
  const code = srv.brainCode()
  if (!code) throw new Error('The banner server has no brain code.')
  return { host: srv, code }
}

// One interactive banner's game (the server is started first).
export async function startBannerRunner(d: Omit<RunnerDeps, 'host' | 'code' | 'open' | 'now' | 'setTimer' | 'clearTimer'>): Promise<BannerRunner> {
  const { host, code } = await serverAndCode()
  return createBannerRunner({ ...timers, ...d, host, code, open: openBrainWindow, onLog: (line) => (d.onLog ? d.onLog(line) : log(line)) })
}

// A banner the AI made, tried in a hidden brain window: it must start, listen and react to the
// stand-in chat burst without errors (liveBannerBrainCore.ts runBannerTrial). It never posts.
export async function trialBanner(template: BannerTemplate): Promise<TrialResult> {
  const { host, code } = await serverAndCode()
  return runBannerTrial({ host, code, template, open: async (brain, frame) => openBrainWindow({ brain, frame }, () => log('the trial’s brain window crashed')) })
}
