// The browser_* tools' hands on one Browser tab page (browserPages.ts owns the page
// and calls this): reading its structure and text, its console and network, and
// acting in it through the page's own DevTools protocol connection. Synthetic input
// only (DevTools Input events): never the real mouse or keyboard, and the page may
// not take the mouse, the keyboard or full screen off a helper's click (browserPages.ts
// refuses those permissions for a few seconds after one).
//
// The DevTools connection is shared with Monitor and the screen-size emulation:
// this attaches only when nobody has, never detaches while they need it (they ask
// agentWatching before letting go), and is put back if something else drops it while
// a helper still uses the page. Watching (console and network into small rolling
// buffers) starts with a helper's first call and stops after a quiet spell
// (IDLE_MS), or when a helper says so.
//
// What comes back is shaped in browserAgentCore.ts: secrets removed, sizes capped.
// Site permission is decided before this is called (browserSiteCore.ts).

import type { WebContents } from 'electron'
import {
  CAP,
  Ring,
  buildTree,
  capText,
  evalResultText,
  findLines,
  formatLogs,
  formatNetworkEntry,
  formatNetworkList,
  levelOf,
  parseKeys,
  remoteText,
  scrubSecrets,
  stripUrlSecrets,
  wrapEval,
  type AXNode,
  type AgentOp,
  type AgentTarget,
  type LogEntry,
  type NetEntry,
  type WaitFor
} from './browserAgentCore'
import { attachSafely, pageUsable } from './pageGuardCore'
import { pageTimeoutText } from './browserKeepRunningCore'

export const IDLE_MS = 10 * 60_000 // watching stops after this long without a helper's call
export const AGENT_INPUT_MS = 5_000 // after a helper's click or key, the page can't lock the mouse or go full screen

export interface AgentResult {
  text: string
  isError?: boolean
}

export interface AgentPageDeps {
  wc: WebContents
  // The page is on its way out (closed or ended): no more requests, and its debugger is never
  // attached again (pageGuardCore.ts: a late attach can end Evani.App's main process).
  gone?(): boolean
  page(): { url: string; title: string; loading: boolean }
  keepAttached(): boolean // Monitor or the screen size still need the connection
  emulation(): string | null // "Pixel 8 (412×915)" or null
  inputMark(): void // a helper's input is about to reach the page (see AGENT_INPUT_MS)
  // The Browser tab shows this page now, and whether it's kept running while hidden
  // (browserKeepRunningCore.ts): a time-out says why in plain words. Unknown: shown.
  shown?(): boolean
  keptRunning?(): boolean
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function createAgentPage(d: AgentPageDeps) {
  const wc = d.wc
  const dbg = wc.debugger
  const logs = new Ring<LogEntry>(CAP.logBuffer)
  const net = new Ring<NetEntry>(CAP.netBuffer)
  const byCdp = new Map<string, NetEntry & { cdpId: string }>()
  const byShown = new Map<string, NetEntry & { cdpId: string }>()
  let seq = 0
  let watching = false
  let enabled = false // Runtime and Network are on in this connection
  let since = Date.now()
  let idle: ReturnType<typeof setTimeout> | null = null
  let reattachTries = 0

  const alive = () => pageUsable(wc, !!d.gone?.())
  const send = <T = any>(method: string, params?: Record<string, unknown>, ms = 10_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!alive() || !dbg.isAttached()) return reject(new Error('The page isn’t there any more.'))
      const t = setTimeout(() => reject(new Error(pageTimeoutText(method, { shown: d.shown?.() ?? true, keptRunning: d.keptRunning?.() ?? false }))), ms)
      dbg.sendCommand(method, params).then(
        (r) => {
          clearTimeout(t)
          resolve(r as T)
        },
        (e) => {
          clearTimeout(t)
          reject(e)
        }
      )
    })

  // ---- Watching ----

  const onMessage = (_e: unknown, method: string, p: any) => {
    if (!watching) return
    try {
      if (method === 'Runtime.consoleAPICalled') {
        const frame = p?.stackTrace?.callFrames?.[0]
        logs.push({
          at: typeof p?.timestamp === 'number' ? p.timestamp : Date.now(),
          level: levelOf(p?.type),
          text: capText((p?.args ?? []).map(remoteText).join(' '), CAP.logEntry),
          ...(frame?.url ? { where: `${stripUrlSecrets(frame.url)}:${(frame.lineNumber ?? 0) + 1}` } : {})
        })
      } else if (method === 'Runtime.exceptionThrown') {
        const x = p?.exceptionDetails ?? {}
        const text = x.exception?.description || x.text || 'Uncaught error'
        logs.push({ at: typeof p?.timestamp === 'number' ? p.timestamp : Date.now(), level: 'error', text: capText(String(text), CAP.logEntry), ...(x.url ? { where: `${stripUrlSecrets(x.url)}:${(x.lineNumber ?? 0) + 1}` } : {}) })
      } else if (method === 'Network.requestWillBeSent') {
        const prev = byCdp.get(p.requestId)
        if (prev && p.redirectResponse) {
          prev.status = p.redirectResponse.status
          prev.statusText = p.redirectResponse.statusText
          prev.responseHeaders = p.redirectResponse.headers
          prev.ms = (p.timestamp - prev.started) * 1000
        }
        const e = {
          id: String(++seq),
          cdpId: String(p.requestId),
          method: String(p.request?.method ?? 'GET'),
          url: String(p.request?.url ?? ''),
          type: p.type,
          started: Number(p.timestamp) || 0,
          wallStart: typeof p.wallTime === 'number' ? p.wallTime * 1000 : Date.now(),
          requestHeaders: p.request?.headers,
          ...(typeof p.request?.postData === 'string' ? { postData: p.request.postData.slice(0, CAP.body * 2) } : {})
        }
        byCdp.set(e.cdpId, e)
        byShown.set(e.id, e)
        net.push(e)
        if (byShown.size > CAP.netBuffer * 2) {
          const keep = new Set(net.all().map((x) => x.id))
          for (const id of byShown.keys()) if (!keep.has(id)) byShown.delete(id)
          for (const [k, v] of byCdp) if (!keep.has(v.id)) byCdp.delete(k)
        }
      } else if (method === 'Network.responseReceived') {
        const e = byCdp.get(p.requestId)
        if (e) {
          e.status = p.response?.status
          e.statusText = p.response?.statusText
          e.mimeType = p.response?.mimeType
          e.responseHeaders = p.response?.headers
          if (p.type) e.type = p.type
        }
      } else if (method === 'Network.loadingFinished') {
        const e = byCdp.get(p.requestId)
        if (e) {
          e.ms = (p.timestamp - e.started) * 1000
          e.bytes = p.encodedDataLength
        }
      } else if (method === 'Network.loadingFailed') {
        const e = byCdp.get(p.requestId)
        if (e) {
          e.ms = (p.timestamp - e.started) * 1000
          e.failed = p.canceled ? 'cancelled' : String(p.errorText ?? 'failed')
        }
      }
    } catch {
      // A malformed event: skipped.
    }
  }

  async function enable(): Promise<void> {
    if (!alive() || !attachSafely(wc, { dbg })) throw new Error('The page isn’t there any more.')
    await send('Runtime.enable')
    await send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 }).catch(() => send('Network.enable'))
    enabled = true
  }

  const onDetach = () => {
    enabled = false // a new connection starts with every domain off
    if (!watching || !alive()) return
    // Something else let go of the connection while a helper still uses the page: back on.
    if (reattachTries++ > 20) return
    setTimeout(() => {
      if (watching && alive() && !dbg.isAttached()) enable().catch(() => {})
    }, 300)
  }

  async function startWatching(): Promise<void> {
    if (!watching) {
      watching = true
      since = Date.now()
      reattachTries = 0
      dbg.on('message', onMessage)
      dbg.on('detach', onDetach)
    }
    // Not attached (or attached by Monitor or the screen size, without these domains): turn them on.
    if (!dbg.isAttached() || !enabled) await enable()
    touch()
  }

  function touch(): void {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => void stop(), IDLE_MS)
  }

  // Let go now, without asking the page anything (it's being closed): the timers and the
  // debugger's listeners go, so nothing re-attaches to it later.
  function dispose(): void {
    if (idle) clearTimeout(idle)
    idle = null
    watching = false
    enabled = false
    try {
      dbg.removeListener('message', onMessage)
      dbg.removeListener('detach', onDetach)
    } catch {
      // Already gone.
    }
  }

  async function stop(): Promise<void> {
    if (idle) clearTimeout(idle)
    idle = null
    if (!watching) return
    dispose()
    if (alive() && dbg.isAttached()) {
      await send('Runtime.discardConsoleEntries', {}, 2000).catch(() => {})
      await send('Runtime.disable', {}, 2000).catch(() => {})
      await send('Network.disable', {}, 2000).catch(() => {})
      try {
        if (!d.keepAttached() && dbg.isAttached()) dbg.detach()
      } catch {
        // Already gone.
      }
    }
  }

  // ---- Page helpers ----

  async function evaluate<T = unknown>(expression: string, ms = 5000): Promise<T> {
    const r = await send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, silent: true }, ms)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'The script failed.')
    return r.result?.value as T
  }

  // The page's password fields' values right now: only to remove them from what's returned.
  async function secrets(): Promise<string[]> {
    const v = await evaluate<string[]>(`Array.from(document.querySelectorAll('input[type=password]'), (e) => e.value).filter(Boolean).slice(0, 50)`).catch(() => [])
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []
  }

  async function passwordNodes(): Promise<Set<number>> {
    const out = new Set<number>()
    try {
      const doc = await send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 })
      const found = await send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type=password]' })
      for (const nodeId of (found.nodeIds ?? []).slice(0, 50)) {
        const n = await send<{ node: { backendNodeId: number } }>('DOM.describeNode', { nodeId }).catch(() => null)
        if (n?.node?.backendNodeId) out.add(n.node.backendNodeId)
      }
    } catch {
      // No document yet.
    }
    return out
  }

  async function resolveTarget(t: AgentTarget): Promise<number> {
    if (t.ref) {
      const n = await send<{ node?: { backendNodeId: number } }>('DOM.describeNode', { backendNodeId: t.ref }).catch(() => null)
      if (!n?.node) throw new Error(`Ref ${t.ref} isn't on the page any more (it changed). Read the page structure again.`)
      return t.ref
    }
    const doc = await send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 })
    const q = await send<{ nodeId: number }>('DOM.querySelector', { nodeId: doc.root.nodeId, selector: t.selector }).catch((e) => {
      throw new Error(`"${t.selector}" isn't a selector this page understands (${(e as Error).message}).`)
    })
    if (!q.nodeId) throw new Error(`Nothing on the page matches "${t.selector}".`)
    const n = await send<{ node: { backendNodeId: number } }>('DOM.describeNode', { nodeId: q.nodeId })
    return n.node.backendNodeId
  }

  async function centerOf(backendNodeId: number): Promise<{ x: number; y: number }> {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {})
    const q = await send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId }).catch(() => ({ quads: [] as number[][] }))
    const quad = (q.quads ?? []).find((v) => v.length >= 8)
    if (!quad) throw new Error('That element isn’t visible on the page (no size or hidden), so it can’t be clicked.')
    return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 }
  }

  async function callOn<T = unknown>(backendNodeId: number, fn: string, args: unknown[] = []): Promise<T> {
    const r = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId })
    if (!r.object?.objectId) throw new Error('That element isn’t there any more.')
    const out = await send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>('Runtime.callFunctionOn', {
      objectId: r.object.objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true
    })
    await send('Runtime.releaseObject', { objectId: r.object.objectId }).catch(() => {})
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.text || 'It failed in the page.')
    return out.result?.value as T
  }

  async function mouse(type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> {
    d.inputMark()
    await send('Input.dispatchMouseEvent', { type, x, y, ...extra })
  }

  async function click(backendNodeId: number, button: 'left' | 'right' | 'middle', double: boolean): Promise<void> {
    const { x, y } = await centerOf(backendNodeId)
    const buttons = button === 'left' ? 1 : button === 'right' ? 2 : 4
    await mouse('mouseMoved', x, y)
    for (let n = 1; n <= (double ? 2 : 1); n++) {
      await mouse('mousePressed', x, y, { button, buttons, clickCount: n })
      await mouse('mouseReleased', x, y, { button, buttons: 0, clickCount: n })
    }
  }

  async function keys(spec: string): Promise<void> {
    const list = parseKeys(spec)
    if ('error' in list) throw new Error(list.error)
    for (const k of list) {
      d.inputMark()
      const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers }
      await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    }
  }

  async function waitUntil(w: WaitFor): Promise<string> {
    if (w.ms !== undefined && w.text === undefined && w.selector === undefined && !w.load) {
      await sleep(w.ms)
      return `Waited ${w.ms} ms.`
    }
    const timeout = w.timeoutMs ?? 10_000
    const end = Date.now() + timeout
    if (w.ms) await sleep(w.ms)
    for (;;) {
      let ok = true
      if (w.load) ok = ok && !d.page().loading
      if (ok && w.text !== undefined) ok = !!(await evaluate<boolean>(`!!(document.body && document.body.innerText.includes(${JSON.stringify(w.text)}))`).catch(() => false))
      if (ok && w.selector !== undefined) {
        const there = !!(await evaluate<boolean>(`!!document.querySelector(${JSON.stringify(w.selector)})`).catch(() => false))
        ok = w.gone ? !there : there
      }
      if (ok) return 'The wait condition was met.'
      if (Date.now() >= end) throw new Error(`Waited ${timeout} ms and the condition wasn't met.`)
      await sleep(150)
    }
  }

  // After an action: where the page is now, and any new errors.
  async function after(start: number, waitFor: WaitFor | undefined, did: string): Promise<AgentResult> {
    let waited = ''
    if (waitFor) {
      try {
        waited = ` ${await waitUntil(waitFor)}`
      } catch (e) {
        return { text: `${did} ${(e as Error).message}`, isError: true }
      }
    } else await sleep(150)
    const p = d.page()
    const errs = logs.all().filter((e) => e.at >= start - 50 && e.level === 'error')
    const errText = errs.length ? `\nNew errors in the page:\n${errs.slice(-5).map((e) => `- ${capText(e.text, 500)}`).join('\n')}` : ''
    return { text: `${did}${waited}\nThe page: ${stripUrlSecrets(p.url)}${p.title ? ` ("${capText(p.title, 200)}")` : ''}${p.loading ? ', still loading' : ''}.${errText}` }
  }

  const FILL = `function (v) {
    const el = this; const tag = (el.tagName || '').toLowerCase(); const type = String(el.type || '').toLowerCase();
    const fire = () => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) };
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) { const want = v === true || v === 'true' || v === 'on' || v === 'yes'; if (el.checked !== want) el.click(); return (el.checked ? 'checked' : 'unchecked') }
    if (tag === 'select') { const opt = Array.from(el.options).find((o) => o.value === String(v) || o.text.trim() === String(v)); if (!opt) return 'no option called ' + JSON.stringify(String(v)); el.value = opt.value; fire(); return 'picked ' + JSON.stringify(opt.text.trim()) }
    if ('value' in el && (tag === 'input' || tag === 'textarea')) { el.focus(); const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); if (d && d.set) d.set.call(el, String(v)); else el.value = String(v); fire(); return type === 'password' ? 'filled (password)' : 'filled' }
    if (el.isContentEditable) { el.focus(); el.textContent = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); return 'filled' }
    return 'not a form field'
  }`
  const CLEAR = `function () { const el = this; if ('value' in el) { const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); if (d && d.set) d.set.call(el, ''); else el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) } else if (el.isContentEditable) el.textContent = '' }`

  // ---- One request ----

  async function run(op: AgentOp): Promise<AgentResult> {
    if (!alive()) return { text: 'The page isn’t there any more. Open it again (browser_act go).', isError: true }
    if (op.op === 'watch' && !op.on) {
      await stop()
      return { text: 'Stopped watching the page’s console and network. Any browser tool call starts it again.' }
    }
    try {
      await startWatching()
    } catch (e) {
      return { text: `Couldn’t connect to the page: ${(e as Error).message}`, isError: true }
    }
    const start = Date.now()
    const page = d.page()
    switch (op.op) {
      case 'watch':
        return { text: `Watching the page’s console and network (since ${new Date(since).toISOString()}). It stops by itself ${IDLE_MS / 60_000} minutes after the last browser tool call.` }
      case 'info': {
        const errors = logs.all().filter((e) => e.level === 'error').length
        const size = await evaluate<{ w: number; h: number; sx: number; sy: number; ready: string }>(`({ w: innerWidth, h: innerHeight, sx: Math.round(scrollX), sy: Math.round(scrollY), ready: document.readyState })`).catch(() => null)
        return {
          text: [
            `Address: ${stripUrlSecrets(page.url) || '(no page open)'}`,
            `Title: ${capText(page.title || '', 300) || '(none)'}`,
            `Loading: ${page.loading ? 'yes' : 'no'}${size ? ` (document ${size.ready})` : ''}`,
            `Screen size: ${d.emulation() ?? 'fit to the panel'}${size ? `; viewport ${size.w}×${size.h}, scrolled to ${size.sx},${size.sy}` : ''}`,
            `Console: ${logs.size} entries kept, ${errors} errors. Network: ${net.size} requests kept.`
          ].join('\n')
        }
      }
      case 'tree': {
        const [ax, pw, sec] = await Promise.all([send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', {}, 15_000), passwordNodes(), secrets()])
        const t = buildTree(ax.nodes ?? [], { passwords: pw, interactive: op.interactive, maxChars: op.maxChars, secrets: sec })
        return { text: `${stripUrlSecrets(page.url)} — ${t.nodes} lines. Use a [ref=N] number with browser_act.\n${t.text}` }
      }
      case 'text': {
        const [text, sec] = await Promise.all([evaluate<string>(`document.body ? document.body.innerText : ''`, 10_000), secrets()])
        return { text: capText(scrubSecrets(String(text ?? ''), sec), op.maxChars ?? CAP.text) || '(the page has no text)' }
      }
      case 'find': {
        const [text, sec] = await Promise.all([evaluate<string>(`document.body ? document.body.innerText : ''`, 10_000), secrets()])
        return { text: findLines(scrubSecrets(String(text ?? ''), sec), op.query) }
      }
      case 'logs': {
        const out = formatLogs(logs.all(), { level: op.level, filter: op.filter, limit: op.limit, secrets: await secrets(), since, watching })
        if (op.clear) logs.clear()
        return { text: out }
      }
      case 'network': {
        if (op.id) {
          const e = byShown.get(op.id)
          if (!e) return { text: `No request ${op.id} in the list (it may have dropped out of the last ${CAP.netBuffer}).`, isError: true }
          let body: { text: string; base64: boolean } | 'unavailable' | 'none' = 'none'
          if (op.body) {
            const b = await send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: e.cdpId }).catch(() => null)
            body = b ? { text: b.body, base64: b.base64Encoded } : 'unavailable'
          }
          return { text: formatNetworkEntry(e, body, await secrets()) }
        }
        const out = formatNetworkList(net.all(), { filter: op.filter, failedOnly: op.failedOnly, limit: op.limit })
        if (op.clear) {
          net.clear()
          byCdp.clear()
          byShown.clear()
        }
        return { text: out }
      }
      case 'wait':
        return { text: await waitUntil(op.waitFor) }
      case 'click': {
        const id = await resolveTarget(op)
        await click(id, op.button ?? 'left', !!op.double)
        return after(start, op.waitFor, `Clicked ${op.ref ? `ref ${op.ref}` : `"${op.selector}"`}.`)
      }
      case 'hover': {
        const id = await resolveTarget(op)
        const { x, y } = await centerOf(id)
        await mouse('mouseMoved', x, y)
        return after(start, undefined, 'Moved the pointer over it (a synthetic pointer, not your mouse).')
      }
      case 'type': {
        if (op.ref || op.selector) {
          const id = await resolveTarget(op)
          await send('DOM.focus', { backendNodeId: id }).catch(async () => click(id, 'left', false))
          if (op.clear) await callOn(id, CLEAR)
        }
        if (op.text) {
          d.inputMark()
          await send('Input.insertText', { text: op.text })
        }
        if (op.submit) await keys('Enter')
        return after(start, op.waitFor, `Typed ${op.text.length} characters${op.submit ? ' and pressed Enter' : ''}.`)
      }
      case 'key': {
        if (op.ref || op.selector) await send('DOM.focus', { backendNodeId: await resolveTarget(op) }).catch(() => {})
        await keys(op.keys)
        return after(start, op.waitFor, `Pressed ${op.keys}.`)
      }
      case 'scroll': {
        const id = op.ref || op.selector ? await resolveTarget(op) : null
        if (id && op.dx === undefined && op.dy === undefined) {
          await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: id })
          return after(start, undefined, 'Scrolled it into view.')
        }
        const at = id ? await centerOf(id) : await evaluate<{ x: number; y: number }>(`({ x: innerWidth / 2, y: innerHeight / 2 })`)
        await mouse('mouseWheel', at.x, at.y, { deltaX: op.dx ?? 0, deltaY: op.dy ?? 0 })
        return after(start, undefined, `Scrolled by ${op.dx ?? 0}, ${op.dy ?? 0}.`)
      }
      case 'fill': {
        const done: string[] = []
        for (const f of op.fields) {
          const id = await resolveTarget(f)
          d.inputMark()
          const r = await callOn<string>(id, FILL, [f.value])
          done.push(`${f.ref ? `ref ${f.ref}` : `"${f.selector}"`}: ${String(r ?? '')}`)
        }
        return after(start, op.waitFor, `Filled ${op.fields.length} field${op.fields.length === 1 ? '' : 's'}:\n${done.join('\n')}`)
      }
      case 'upload': {
        const id = await resolveTarget(op)
        await send('DOM.setFileInputFiles', { backendNodeId: id, files: op.files })
        return after(start, undefined, `Chose ${op.files.length} file${op.files.length === 1 ? '' : 's'} in the file field.`)
      }
      case 'eval': {
        const timeout = op.timeoutMs ?? 10_000
        const asExpression = await send<{ exceptionDetails?: unknown }>('Runtime.compileScript', { expression: wrapEval(op.code, false), sourceURL: '', persistScript: false }).then(
          (r) => !r.exceptionDetails,
          () => true
        )
        const r = await send<{ result?: any; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
          'Runtime.evaluate',
          { expression: wrapEval(op.code, !asExpression), returnByValue: true, awaitPromise: true, userGesture: false, timeout },
          timeout + 2000
        )
        const sec = await secrets()
        if (r.exceptionDetails) return { text: `It threw: ${capText(scrubSecrets(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'error', sec), 4000)}`, isError: true }
        return { text: evalResultText(r.result, sec) }
      }
    }
    return { text: 'Unknown request.', isError: true }
  }

  return {
    run: async (op: AgentOp): Promise<AgentResult> => {
      try {
        const r = await run(op)
        touch()
        return r
      } catch (e) {
        return { text: (e as Error).message || 'It failed.', isError: true }
      }
    },
    stop,
    dispose,
    get watching() {
      return watching
    }
  }
}

export type AgentPage = ReturnType<typeof createAgentPage>
