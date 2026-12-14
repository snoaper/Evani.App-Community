// Background copies of custom tabs with an open run (which ones: src/shared/tabKeepAlive.ts; the rule: TOOL-26).
//
// While a tab has an open run in a project and no page of it is mounted for that project (the owner is on another
// project, or hasn't opened the tab since Evani.App started), this keeps one copy of the tab loaded here: the same
// address, so the same origin, sandbox (allow-scripts only) and policy as the visible tab, never on screen (off to the
// side, aria-hidden, no focus, no pointer), with autoplay switched off so it makes no sound. It gets its helpers' events
// (evani.on("agent")) and its bridge calls go to the main process as the tab's own page's do, marked background and with
// no click: inside the run's limits it starts and wakes helpers with no card; it can never press Go. The tab's own page
// (CustomTabPage.tsx) claims its tab and project while it is mounted, and the copy is unloaded then, or when the run
// ends. Started once from main.tsx.

import { RPC, readTabRequest, rpcError, tabRequestRefusal } from '../../shared/customTabs'
import { AGENT_EVENT_METHOD } from '../../shared/tabAbilities'
import { KEEP_ALIVE_RECHECK_MS, changedMessageFor, copyKey, keepAlivePlan, readOpenRuns, type OpenRun, type TabChangeNotice } from '../../shared/tabKeepAlive'
import { TAB_ACTION_RAN_EVENT } from './customTabActionHost'
import { api, errorText } from './util'
import { createEventGate } from './tabEventGate'

interface Copy {
  run: OpenRun // with the filesKey it was loaded with (run.filesKey)
  frame: HTMLIFrameElement | null
  stop(): void
}

const mounted = new Map<string, number>() // copyKey -> how many tab pages hold it
const copies = new Map<string, Copy>()
let started = false
let checking = false
let again = false

// CustomTabPage.tsx: its tab and project are on a page now (the background copy steps aside). Returns the release.
export function claimTabPage(tabId: string, projectId: string): () => void {
  const k = copyKey(tabId, projectId)
  mounted.set(k, (mounted.get(k) ?? 0) + 1)
  copies.get(k)?.stop()
  let done = false
  return () => {
    if (done) return
    done = true
    const n = (mounted.get(k) ?? 1) - 1
    if (n > 0) mounted.set(k, n)
    else mounted.delete(k)
    soon()
  }
}

function load(run: OpenRun): void {
  const k = copyKey(run.tabId, run.projectId)
  if (copies.has(k)) return
  let alive = true
  let win: Window | null = null
  const gate = createEventGate(run.projectId, run.tabId) // its helpers' events are given once the copy is ready (tabEventGate.ts)
  const copy: Copy = {
    run,
    frame: null,
    stop: () => {
      if (!alive) return
      alive = false
      gate.reset()
      window.removeEventListener('message', onMessage)
      window.removeEventListener(TAB_ACTION_RAN_EVENT, onRan)
      offAgent?.()
      copy.frame?.remove()
      copies.delete(k)
    }
  }
  copies.set(k, copy)

  // Its own bridge calls: from this frame only, answered to this frame only, as the tab's page (background, no click).
  const onMessage = (e: MessageEvent) => {
    if (!alive || !win || e.source !== win) return
    const req = readTabRequest(e.data)
    if (!req) {
      const id = e.data && typeof e.data === 'object' && (typeof e.data.id === 'string' || typeof e.data.id === 'number') ? e.data.id : null
      if (e.data && typeof e.data === 'object' && e.data.jsonrpc === '2.0' && id !== null) win.postMessage(rpcError(id, RPC.invalidRequest, tabRequestRefusal(e.data)), '*')
      return
    }
    gate.seen(req.method)
    const from = win
    api
      .customTabCall({ projectId: run.projectId, tabId: run.tabId, visible: false, background: true, gesture: false }, e.data)
      .catch((err) => rpcError(req.id, RPC.internal, errorText(err)))
      .then((resp) => {
        if (alive && copy.frame?.contentWindow === from) from.postMessage(resp, '*')
      })
  }
  window.addEventListener('message', onMessage)
  // An agent's action stored something in this tab (its own hidden copy): this copy is told too (evani.on("changed")), as
  // the visible page is. Only an action's copy causes it, never this copy's own writes, so there is no echo.
  const onRan = (e: Event) => {
    const msg = changedMessageFor((e as CustomEvent<TabChangeNotice>).detail, run.tabId, run.projectId)
    if (alive && msg) win?.postMessage(msg, '*')
  }
  window.addEventListener(TAB_ACTION_RAN_EVENT, onRan)
  // Its helpers' events (only this project's, only this tab's).
  const offAgent = api.onCustomTabAgentEvent((e) => {
    if (alive && e?.projectId === run.projectId && e.tabId === run.tabId) gate.deliver(e.event, () => win?.postMessage({ jsonrpc: '2.0', method: AGENT_EVENT_METHOD, params: e.event }, '*'))
  })

  void api
    .openCustomTab(run.tabId)
    .then((r) => {
      if (!alive) return
      if (!r.ok || !r.url) return copy.stop()
      const frame = document.createElement('iframe')
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.setAttribute('referrerpolicy', 'no-referrer')
      // No sound: a background copy never plays on the owner's speakers (it has no click, so nothing may autoplay).
      frame.setAttribute('allow', "autoplay 'none'")
      frame.setAttribute('aria-hidden', 'true')
      frame.setAttribute('tabindex', '-1')
      frame.title = 'Custom tab (background copy for its run)'
      frame.dataset.test = 'custom-tab-background-copy'
      frame.dataset.tab = run.tabId
      frame.dataset.project = run.projectId
      // A desktop-sized page (its layout code may measure itself), far off screen.
      Object.assign(frame.style, { position: 'fixed', left: '-20000px', top: '-20000px', width: '1024px', height: '720px', border: '0', opacity: '0', pointerEvents: 'none', visibility: 'hidden' })
      frame.addEventListener('load', () => {
        if (!alive) return
        win = frame.contentWindow
        win?.postMessage({ jsonrpc: '2.0', method: 'evani/visibility', params: { visible: false } }, '*')
      })
      frame.addEventListener('error', () => copy.stop())
      copy.frame = frame
      frame.src = r.url
      document.body.appendChild(frame)
      // The window's message handler checks e.source against this; set as soon as the frame exists.
      win = frame.contentWindow
    })
    .catch(() => copy.stop())
}

// Ask the main process which runs are open, then load and unload copies to match.
async function recheck(): Promise<void> {
  if (checking) {
    again = true
    return
  }
  checking = true
  try {
    do {
      again = false
      let open: OpenRun[] = []
      try {
        open = readOpenRuns(await api.customTabOpenRuns())
      } catch {
        continue // the main process isn't answering: keep what is loaded, try at the next change
      }
      // A tab update that kept the run changed its files: the copy loaded with the old ones is unloaded and loaded again now.
      const loadedFiles = new Map([...copies].map(([k, c]) => [k, c.run.filesKey] as const))
      const plan = keepAlivePlan(open, new Set(mounted.keys()), new Set(copies.keys()), undefined, loadedFiles)
      for (const k of plan.unload) copies.get(k)?.stop()
      for (const r of plan.load) load(r)
    } while (again)
  } finally {
    checking = false
  }
}

// The main process saw the tab's helpers wait for it while it stayed silent: its background copy is unloaded and loaded again
// (if it should be running and isn't, the look loads it). A tab whose own page is on screen is left alone: it is the owner's.
export function relaunchCopy(tabId: string, projectId: string): boolean {
  const k = copyKey(tabId, projectId)
  if (mounted.has(k)) return false
  const had = copies.has(k)
  copies.get(k)?.stop()
  soon()
  return had
}

// Changes come in bursts (state:changed is frequent): one look shortly after.
let soonTimer: ReturnType<typeof setTimeout> | null = null
function soon(): void {
  if (!started || soonTimer) return
  soonTimer = setTimeout(() => {
    soonTimer = null
    void recheck()
  }, 400)
}

export function startCustomTabKeepAlive(): void {
  if (started || !window.api?.customTabOpenRuns) return
  started = true
  // A run opened or ended, a tab changed or was hidden in a project, or a project went: look again.
  api.onCustomTabAbilitiesChanged(() => soon())
  api.onCustomTabs(() => soon())
  api.onCustomTabRelaunchCopy?.((e) => relaunchCopy(String(e?.tabId ?? ''), String(e?.projectId ?? '')))
  api.onStateChanged(() => soon())
  // A run can end on its own (its time is up, a tab update that widened it): checked now and then too.
  setInterval(() => void recheck(), KEEP_ALIVE_RECHECK_MS)
  void recheck()
}

// For the window's health and tests: the copies loaded now.
export const backgroundCopies = (): string[] => [...copies.keys()]
