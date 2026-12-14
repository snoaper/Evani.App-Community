// Evani.Link's full-screen view of another PC and its on-screen notices, wired in (the logic: linkViewCore.ts; the
// rules and words: src/shared/linkView.ts; docs/evani-link-built-in.md, "The full-screen view").
//
//   - Started and stopped by linkAgent.ts: only while Evani.App's own built-in agent runs (a copy installed by hand
//     has its own tray, which draws its own view and notices).
//   - The window is evani-strip.exe link-view (rust-shell/strip/src/win/link_view.rs): made once it is first needed,
//     hidden between views, closed after 5 minutes unused, and with Evani.App (--parent); its own watchdog hides it
//     when Evani.App stops answering (linkViewCore.ts createViewWindow). Its page's address goes on
//     its standard input, never its command line.
//   - The agent's on-screen notice (a file drag refused over the internet) is a Windows notification: it never takes
//     the focus.

import { app, Notification, screen } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createLinkLook, lookEmbed, createLinkViewFollower, createViewWindow, type LinkLook, type LinkViewFollower, type ViewWindow } from './linkViewCore'
import { LINK_LOOK_HTML, LINK_VIEW_HTML } from './linkViewPage'
import { findStripBinary } from './liveStripCore'
import { linkPageServer, linkWatchScreen } from './liveLink'
import { linkConfigDir, makeLinkApi, readLinkEndpoint } from './liveLinkCore'
import { linkSharpOn } from './linkSharpCore'
import { LINK_ALERT_TITLE, VIEW_QUERY_HOME, type LinkViewMonitor, type LinkViewTarget, type ViewPeerFacts } from '../shared/linkView'

function stripExe(): string | null {
  return findStripBinary({ platform: process.platform, resourcesBin: app.isPackaged ? path.join(process.resourcesPath, 'bin') : undefined, repoDir: app.getAppPath(), override: process.env.EVANI_STRIP_DIR || undefined, exists: (f) => fs.existsSync(f) })
}

// The main monitor in physical pixels (0.5.0-0.5.2 don't say which monitor).
function mainMonitor(): LinkViewMonitor {
  try {
    const d = screen.getPrimaryDisplay()
    const s = d.scaleFactor || 1
    return { x: Math.round(d.bounds.x * s), y: Math.round(d.bounds.y * s), w: Math.round(d.bounds.width * s), h: Math.round(d.bounds.height * s) }
  } catch {
    return { x: 0, y: 0, w: 1920, h: 1080 }
  }
}

// The window program (its keeper, watchdog and way back: linkViewCore.ts createViewWindow).
function createWindow(log: (line: string) => void): ViewWindow & { close(): void } {
  return createViewWindow({
    start: () => {
      const exe = stripExe()
      if (!exe) {
        log('[evani-link] the full-screen view can’t open: the window program isn’t in this copy of Evani.App')
        return null
      }
      const data = path.join(app.getPath('userData'), 'evani-link', 'view-webview')
      fs.mkdirSync(data, { recursive: true })
      return spawn(exe, ['link-view', '--data', data, '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    },
    monitor: mainMonitor,
    log,
    giveUp: (why) => follower?.giveUp(why)
  })
}

let follower: LinkViewFollower | null = null
let win: (ViewWindow & { close(): void }) | null = null

// linkAgent.ts: Evani.App's own agent runs (true) or not (false). Safe to call on every change.
export function linkViewFollow(on: boolean, o: { log: (line: string) => void; changed: () => void; facts?: (name: string) => ViewPeerFacts | null }): void {
  lookLog = o.log
  if (!on) {
    follower?.stop()
    look?.close()
    return
  }
  if (!follower) {
    win = createWindow(o.log)
    follower = createLinkViewFollower({
      api: () => {
        const ep = readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
        return ep ? makeLinkApi(ep, 5000) : null
      },
      ours: () => true, // linkAgent.ts starts this only while its own agent runs, and stops it otherwise
      watch: (id, name, c) => linkWatchScreen(id, name, c),
      server: linkPageServer({ html: LINK_VIEW_HTML, log: o.log, label: 'full-screen view' }),
      window: win,
      notify: (text) => {
        try {
          if (Notification.isSupported()) new Notification({ title: LINK_ALERT_TITLE, body: text, silent: true }).show()
        } catch (e) {
          o.log(`[evani-link] its notice couldn’t be shown: ${(e as Error).message}`)
        }
      },
      changed: o.changed,
      log: o.log,
      facts: (name) => o.facts?.(name) ?? null
    })
  }
  follower.start()
}

// ---- "Look at it" (linkViewCore.ts createLinkLook): the other PC's screen inside Evani.App's own window ----

let look: LinkLook | null = null
let lookLog: (line: string) => void = () => {}
// The picture asked for: up to 1080p at 60 (the Live default), or up to 1440p with the sharper picture on.
const LOOK_QUERY_HD = 'codec=h264,jpeg&max_fps=60&max_width=1920&max_height=1080'

// Asked by the setup card and the Live tab (linkPair.ts, through Evani.App's own window only), while our agent runs.
export async function linkLookOpen(deviceId: string, name: string): Promise<{ ok: true; url: string; name: string } | { ok: false; error: string }> {
  if (!follower?.running()) return { ok: false, error: 'Turn Evani.Link on first.' }
  if (!look) look = createLinkLook({ watch: (id, n, c) => linkWatchScreen(id, n, c), server: linkPageServer({ html: LINK_LOOK_HTML, log: lookLog, embed: lookEmbed(app.isPackaged), label: 'Look at it' }), query: () => (linkSharpOn() ? VIEW_QUERY_HOME : LOOK_QUERY_HD), log: (l) => lookLog(l) })
  return look.open(deviceId, name)
}

export function linkLookClose(): void {
  look?.close()
}

// The PC the look shows now (null: none): unlinking that PC closes it at once (linkSetupCore.ts forget).
export const linkLooking = (): { id: string; name: string } | null => look?.looking() ?? null

// The agent's line about the last thing that happened ('' when none), for the Evani.Link card.
export const linkViewNotice = (): string => follower?.notice() ?? ''

// A real Quit (the window program also closes by itself when Evani.App's process ends).
export function linkViewClose(): void {
  follower?.stop()
  look?.close()
  win?.close()
}
