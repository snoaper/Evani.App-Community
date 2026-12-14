// The window's runner for agents' calls to a custom tab's actions and reads (the rules:
// src/main/customTabActionsCore.ts; docs/custom-tabs.md "Actions and reads").
//
// The main process sends a job (customTabs:runAction). This makes a hidden copy of the tab: the same
// address, so the same origin, sandbox (allow-scripts only) and policy as the visible tab, never on
// screen (off to the side, 1x1, aria-hidden, no focus). Once it has loaded, the job goes in through
// the bridge in reverse (evani/run, answered by the tab's evani.handleAction / handleRead), and the
// answer goes back to the main process (customTabs:actionResult), which checks it before believing it.
//
// While it runs, the copy's own bridge calls are relayed like the visible tab's, with the run's id:
// the main process gives them exactly the tab's own checks, and only while that run is live. The copy
// is removed when it answers, fails, is stopped or runs out of time. Started once from main.tsx.

import { RUN_METHOD, type ActionJob, type ActionOutcome } from '../../shared/customTabActions'
import { RPC, readTabRequest, rpcError, tabRequestRefusal } from '../../shared/customTabs'
import { STORAGE_SET_METHOD, shouldNoticeRun, type TabChangeNotice } from '../../shared/tabKeepAlive'
import { api, errorText } from './util'

// Sent on the window when a run answered (or stored something before it failed), so the visible tab (CustomTabPage.tsx)
// and the background copy kept for an open run (customTabKeepAlive.ts) tell their pages (evani.on("changed")) and they
// redraw what the agent changed. detail: TabChangeNotice (src/shared/tabKeepAlive.ts).
export const TAB_ACTION_RAN_EVENT = 'evani-custom-tab-action-ran'

const running = new Map<string, () => void>() // run id -> stop it (cancel)
let n = 0

function run(job: ActionJob): void {
  if (running.has(job.runId)) return
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.setAttribute('aria-hidden', 'true')
  frame.setAttribute('tabindex', '-1')
  frame.title = 'Custom tab action (hidden)'
  frame.dataset.test = 'custom-tab-action-frame'
  Object.assign(frame.style, { position: 'fixed', left: '-10000px', top: '-10000px', width: '1px', height: '1px', border: '0', opacity: '0', pointerEvents: 'none' })
  const callId = `h${++n}`
  let done = false
  let stored = false // this copy wrote the tab's storage

  const finish = (outcome: ActionOutcome, tell = true) => {
    if (done) return
    done = true
    clearTimeout(timer)
    window.removeEventListener('message', onMessage)
    running.delete(job.runId)
    frame.remove()
    if (tell) void api.customTabActionResult(job.runId, outcome).catch(() => {})
    if (shouldNoticeRun(outcome.ok, stored)) {
      const detail: TabChangeNotice = { tabId: job.tabId, projectId: job.projectId, type: job.type, name: job.name, ...(stored ? { stored: true } : {}) }
      window.dispatchEvent(new CustomEvent(TAB_ACTION_RAN_EVENT, { detail }))
    }
  }

  const onMessage = (e: MessageEvent) => {
    const win = frame.contentWindow
    if (done || !win || e.source !== win) return
    const m = e.data
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return
    // The answer to the job.
    if (m.id === callId && !('method' in m)) {
      if (m.error) finish({ ok: false, error: String(m.error.message ?? 'The tab’s action failed.').slice(0, 500) })
      else finish({ ok: true, value: m.result && typeof m.result === 'object' ? (m.result as { value?: unknown }).value ?? null : null })
      return
    }
    // The copy's own bridge call, relayed with the run's id (the main process checks it).
    const req = readTabRequest(m)
    if (!req) {
      if (m.id !== undefined && m.id !== null) win.postMessage(rpcError(m.id, RPC.invalidRequest, tabRequestRefusal(m)), '*')
      return
    }
    api
      .customTabCall({ projectId: job.projectId, tabId: job.tabId, visible: false, runId: job.runId }, m)
      .catch((err) => rpcError(req.id, RPC.internal, errorText(err)))
      .then((resp) => {
        if (req.method === STORAGE_SET_METHOD && resp && typeof resp === 'object' && !('error' in resp && (resp as { error?: unknown }).error)) stored = true
        if (!done && frame.contentWindow === win) win.postMessage(resp, '*')
      })
  }

  const timer = setTimeout(() => finish({ ok: false, error: `It took longer than ${Math.round(job.timeoutMs / 1000)} seconds, so it was stopped.`, code: 'timeout' }), job.timeoutMs)
  running.set(job.runId, () => finish({ ok: false, error: 'It was stopped.', code: 'stopped' }, false))
  window.addEventListener('message', onMessage)
  frame.addEventListener('load', () => {
    if (done) return
    frame.contentWindow?.postMessage({ jsonrpc: '2.0', id: callId, method: RUN_METHOD, params: { type: job.type, name: job.name, arguments: job.args, by: job.by === 'owner' ? 'owner' : 'agent' } }, '*')
  })
  frame.addEventListener('error', () => finish({ ok: false, error: 'The tab couldn’t load.' }))
  frame.src = job.url
  document.body.appendChild(frame)
}

let started = false
export function startCustomTabActionHost(): void {
  if (started || !window.api?.onCustomTabRunAction) return
  started = true
  api.onCustomTabRunAction((job) => {
    try {
      run(job)
    } catch (e) {
      void api.customTabActionResult(job.runId, { ok: false, error: errorText(e) || 'The tab couldn’t run.' }).catch(() => {})
    }
  })
  api.onCustomTabCancelAction((runId) => running.get(String(runId))?.())
}
