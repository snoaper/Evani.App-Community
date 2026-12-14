// The Evani.dev tab's control connection to Evani.Dev's live server (the bridge,
// docs/LIVE_API.md in Evani.Dev): the Look Lab's one client. No Electron here, so
// tests and the headless check (scripts/evanidev-lab-check.mjs) drive it directly.
//
//   - Auth: the dev token from <engine root>/.evani/live/session.json (2.4), sent
//     as `Authorization: Bearer` on the /ctl upgrade and on POST /live/v1/cmd (4.2).
//     Localhost only: the session's addresses must be 127.0.0.1/localhost on the
//     tab's own port. A refused token re-reads the file (the bridge restarted).
//   - What it keeps: schema.get (only what this build contains), history, snapshots,
//     the policy, a telemetry subscription (4 Hz) and the auto-revert watch.
//   - Following changes made elsewhere (an AI through MCP, a worker in a thread, the
//     game's own panel): session.status is polled every 250 ms and a new history head
//     reloads the state at once; a `session.mirror` event (sent by the page at every
//     commit, if the bridge forwards it) does the same with no wait. Each change shows
//     as a note with who made it and why, and can be undone from the tab.
//   - Commands from the window go through call(): the same envelope (3.3) and safety
//     rules as MCP (values clamped, shaders compiled before they swap, auto-revert).

import { sameFolder } from '../shared/evaniDev'
import {
  CHANGES_STATE,
  EMPTY_LAB,
  NOTE_REQUIRED,
  tabNote,
  whoMade,
  type LabError,
  type LabHistoryEntry,
  type LabNote,
  type LabReply,
  type LabState
} from '../shared/evaniDevLab'
import { parseSession, type LiveSession } from './evaniDevCore'

export interface LabClientDeps {
  root: string // the engine root
  port: number // the tab's address port (the session file must match it)
  readSession: () => string | null // the session file's text, or null when there is none
  onState: (s: LabState) => void
  fetchImpl?: typeof fetch
  WebSocketImpl?: any // the WHATWG WebSocket (Node's own); tests pass the ws package
  now?: () => number
  pollMs?: number
  telemetryHz?: number
  // The game page paused by Windows (shared/evaniDevHidden.ts): its message, or null while it runs.
  // Commands then answer "paused" at once instead of waiting for a timeout, and polling rests.
  paused?: () => string | null
  log?: (line: string) => void
}

export interface LabClient {
  start(): void
  stop(): void
  call(cmd: string, params?: Record<string, unknown>, opts?: { note?: string; telemetry_ms?: number }): Promise<LabReply>
  state(): LabState
  refresh(): Promise<void>
}

// session.status.busy is { run, cmd, until_ms } (6.26): the run in the tab's words.
const runLabel = (cmd: unknown): string => (cmd === 'compare.ab' || (typeof cmd === 'string' && cmd.startsWith('ab-')) ? 'A/B compare' : cmd === 'capture.frame' ? 'Capture' : 'Bench run')

const NOT_CONNECTED: LabError ={ code: 'not_connected', message: 'The tab isn’t connected to the live server yet.' }
const KEEP_NOTES = 30
const KEEP_MINE = 500

export function createLabClient(d: LabClientDeps): LabClient {
  const now = d.now ?? Date.now
  const doFetch = d.fetchImpl ?? fetch
  const WS = d.WebSocketImpl ?? (globalThis as any).WebSocket
  const pollMs = d.pollMs ?? 250
  const log = d.log ?? (() => {})

  let running = false
  let st: LabState = { ...EMPTY_LAB, root: d.root }
  let session: LiveSession | null = null
  let ws: any = null
  let open = false
  let nextId = 1
  const pending = new Map<string, { resolve: (r: LabReply) => void; timer: ReturnType<typeof setTimeout> }>()
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let backoff = 0
  let tokenFails = 0
  let loaded = false
  let loading: Promise<void> | null = null
  let sub: string | null = null
  let noteId = 1
  let notedTx = -1 // the newest history tx already shown as a note
  const mine = new Set<number>() // transactions made from this tab

  const emit = () => {
    st = { ...st, updatedAt: now() }
    d.onState(st)
  }
  const set = (patch: Partial<LabState>) => {
    st = { ...st, ...patch }
    emit()
  }
  const note = (n: Omit<LabNote, 'id' | 'at'>) => {
    st = { ...st, notes: [...st.notes, { ...n, id: noteId++, at: now() }].slice(-KEEP_NOTES) }
  }

  // ---- Connecting ----

  function schedule(ms: number): void {
    if (!running) return
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, ms)
  }

  async function liveStatus(): Promise<Record<string, any> | null> {
    try {
      const r = await doFetch(`http://127.0.0.1:${d.port}/live/status`, { signal: AbortSignal.timeout(2000), cache: 'no-store' } as RequestInit)
      return r.ok ? ((await r.json().catch(() => null)) as Record<string, any> | null) : null
    } catch {
      return null
    }
  }

  // Not connected to a page yet: say why, from /live/status (building, a failed build, no page).
  let explainedAt = 0
  async function explainNoEngine(): Promise<void> {
    if (now() - explainedAt < 1000) return
    explainedAt = now()
    const s = await liveStatus()
    if (!running) return
    if (s?.phase === 'error') {
      set({ conn: 'error', reason: `The game didn’t build: ${String(s.error ?? 'no message').slice(0, 400)}`, fix: 'Send the error to the engine’s project to fix; the controls connect once it builds.' })
    } else if (s?.phase === 'building' || s?.launcher) {
      set({ conn: 'waiting', reason: s?.launcher ? 'The live server is building itself (the first start takes a few minutes).' : 'The game is building (the first start takes a few minutes). The controls connect when it’s ready.', fix: undefined })
    } else {
      set({ conn: 'waiting', reason: 'The game page isn’t connected to the live server yet. It connects when the page finishes loading.', fix: undefined })
    }
  }

  async function connect(): Promise<void> {
    if (!running || ws) return
    const text = d.readSession()
    const parsed = parseSession(text, d.port)
    if (!parsed.ok) {
      if (text === null) {
        // No session file: the bridge isn't up yet (or the launcher is still compiling it).
        const s = await liveStatus()
        set({ conn: 'waiting', reason: s ? 'The live server is starting…' : 'Waiting for the engine’s live server to start…', fix: undefined })
        return schedule(1000)
      }
      set({ conn: 'error', reason: `The live server’s session file can’t be used: ${parsed.reason}.`, fix: 'Reload to restart the live server.' })
      return schedule(3000)
    }
    if (parsed.session.root && !sameFolder(parsed.session.root, d.root)) {
      set({ conn: 'error', reason: `The session file belongs to another engine (${parsed.session.root}).`, fix: 'Reload to restart the live server for this engine.' })
      return schedule(3000)
    }
    session = parsed.session
    set({ conn: st.conn === 'ready' ? 'ready' : 'connecting', game: session.game || st.game })
    // The token first, over HTTP: a refused token is a clear 401 here (a socket only says "closed").
    let probe: Response | null = null
    try {
      probe = await doFetch(`${session.http}/live/v1/cmd`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ type: 'cmd', v: 1, id: 'tab-probe', cmd: 'session.status', params: {} }),
        signal: AbortSignal.timeout(12_000)
      })
    } catch {
      probe = null
    }
    if (!running) return
    if (!probe) {
      set({ conn: 'waiting', reason: 'The live server doesn’t answer yet…', fix: undefined })
      return schedule(nextBackoff())
    }
    if (probe.status === 401) {
      tokenFails++
      if (tokenFails >= 5) set({ conn: 'error', reason: 'The live server refused the dev token in this engine’s session file (it may belong to an older run).', fix: 'Reload to restart the live server.' })
      else set({ conn: 'connecting', reason: 'The live server restarted; reading its new token…' })
      return schedule(1000)
    }
    if (probe.status === 421 || probe.status === 403) {
      set({ conn: 'error', reason: `The live server refused the connection (${probe.status === 421 ? 'wrong host' : 'origin not allowed'}).`, fix: 'Use http://localhost or http://127.0.0.1 in the engine address.' })
      return schedule(5000)
    }
    tokenFails = 0
    openSocket(session)
  }

  function nextBackoff(): number {
    backoff = Math.min(5000, backoff ? backoff * 2 : 1000)
    return backoff
  }

  function openSocket(s: LiveSession): void {
    let sock: any
    try {
      sock = new WS(`${s.ws}/ctl`, { headers: { Authorization: `Bearer ${s.token}` } })
    } catch (e) {
      set({ conn: 'error', reason: `Couldn’t open the control socket: ${e instanceof Error ? e.message : String(e)}`, fix: 'Reload to restart the live server.' })
      return schedule(3000)
    }
    ws = sock
    sock.onopen = () => {
      if (ws !== sock) return
      open = true
      backoff = 0
      startPolling()
      void poll()
    }
    sock.onmessage = (e: { data: unknown }) => {
      if (ws === sock) onMessage(typeof e.data === 'string' ? e.data : String(e.data ?? ''))
    }
    sock.onerror = () => {}
    sock.onclose = () => {
      if (ws !== sock) return
      dropSocket()
      if (!running) return
      set({ conn: loaded ? 'connecting' : st.conn === 'error' ? 'error' : 'connecting', reason: 'Reconnecting to the live server…' })
      schedule(nextBackoff())
    }
  }

  function dropSocket(): void {
    const sock = ws
    ws = null
    open = false
    sub = null
    loaded = false
    stopPolling()
    for (const [id, p] of pending) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, error: { code: 'no_engine', message: 'The connection to the live server closed.' } })
      pending.delete(id)
    }
    try {
      sock?.close()
    } catch {
      // already closed
    }
  }

  // ---- Messages ----

  function onMessage(text: string): void {
    if (text.length > 16 * 1024 * 1024) return
    let m: any
    try {
      m = JSON.parse(text)
    } catch {
      return
    }
    if (!m || typeof m !== 'object') return
    if (m.type === 'result' && typeof m.id === 'string') {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.timer)
      p.resolve(m.ok === true ? { ok: true, result: m.result ?? null } : { ok: false, error: errorOf(m.error) })
      return
    }
    if (m.type === 'hello') {
      if (m.engine_connected === false) void explainNoEngine()
      return
    }
    if (m.type !== 'event') return
    const data = m.data ?? {}
    switch (m.event) {
      case 'telemetry':
        if (sub && m.sub && m.sub !== sub) return
        st = { ...st, telemetry: data }
        emit()
        return
      case 'auto_revert': {
        const why = data.reason === 'device_lost' ? 'the GPU device was lost' : `frame time stayed ${data.detail?.over_pct ?? '?'}% over the ${data.detail?.target_ms ?? '?'} ms target for ${data.detail?.sustain_s ?? '?'} s`
        note({ kind: 'revert', text: `Change #${data.tx ?? '?'} undone automatically: ${why}.`, why: typeof data.note === 'string' ? data.note : undefined, tx: typeof data.reverted_tx === 'number' ? data.reverted_tx : undefined })
        if (typeof data.reverted_tx === 'number') notedTx = Math.max(notedTx, data.reverted_tx)
        emit()
        void refresh()
        return
      }
      case 'session.mirror':
        if (typeof data.head === 'number' && data.head !== st.history?.head) void refresh()
        return
      case 'bench.progress':
        if (st.busy) set({ busy: { ...st.busy, progress: typeof data.of === 'number' && data.of > 0 ? Math.min(1, Number(data.t) / data.of) : st.busy.progress } })
        return
      default:
        return
    }
  }

  function errorOf(raw: any): LabError {
    return { code: typeof raw?.code === 'string' ? raw.code : 'internal', message: typeof raw?.message === 'string' ? raw.message : 'Unknown error', data: raw?.data && typeof raw.data === 'object' ? raw.data : null }
  }

  function timeoutFor(cmd: string, params: Record<string, any>): number {
    const secs = (x: unknown, dflt: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(Math.max(x, 0), 300) : dflt)
    if (cmd === 'bench.run') return (secs(params.seconds, 10) + secs(params.warmup_s, 1)) * 1000 + 40_000
    if (cmd === 'compare.ab') return secs(params.seconds, 8) * (params.order === 'AB' ? 2 : 4) * 1000 + 40_000
    return cmd === 'bake.export' ? 40_000 : 20_000
  }

  const pausedNow = (): string | null => {
    try {
      return d.paused?.() ?? null
    } catch {
      return null
    }
  }

  function send(cmd: string, params: Record<string, any>, extra: { note?: string; opts?: Record<string, unknown> } = {}): Promise<LabReply> {
    if (!ws || !open) return Promise.resolve({ ok: false, error: NOT_CONNECTED })
    const paused = pausedNow()
    if (paused) return Promise.resolve({ ok: false, error: { code: 'paused', message: paused } })
    const id = `tab-${nextId++}`
    const env: Record<string, unknown> = { type: 'cmd', v: 1, id, cmd, params }
    if (extra.note) env.note = extra.note
    if (extra.opts) env.opts = extra.opts
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({ ok: false, error: { code: 'timeout', message: `No answer to ${cmd} in time.` } })
      }, timeoutFor(cmd, params))
      pending.set(id, { resolve, timer })
      try {
        ws.send(JSON.stringify(env))
      } catch {
        clearTimeout(timer)
        pending.delete(id)
        resolve({ ok: false, error: NOT_CONNECTED })
      }
    })
  }

  // ---- Keeping up with the session ----

  function startPolling(): void {
    stopPolling()
    pollTimer = setInterval(() => void poll(), pollMs)
  }
  function stopPolling(): void {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
  }

  async function poll(): Promise<void> {
    if (polling || !open || pausedNow()) return
    polling = true
    try {
      const r = await send('session.status', {})
      if (!running || !open) return
      if (!r.ok) {
        if (r.error.code === 'no_engine') {
          loaded = false
          sub = null
          await explainNoEngine()
        }
        return
      }
      const s = r.result ?? {}
      const watch = s.watch && typeof s.watch === 'object' ? s.watch : null
      const busy = s.busy ? { what: runLabel(s.busy.cmd ?? s.busy.what ?? s.busy.run),...(typeof s.busy.until_ms === 'number' ? { until_ms: s.busy.until_ms } : {}), ...(st.busy?.progress !== undefined ? { progress: st.busy.progress } : {}) } : null
      if (JSON.stringify(watch) !== JSON.stringify(st.watch) || JSON.stringify(busy) !== JSON.stringify(st.busy)) set({ watch, busy })
      if (!loaded || (st.schema && s.schema_version && s.schema_version !== st.schema.schema_version)) await loadAll()
      else if (typeof s.head === 'number' && s.head !== st.history?.head) await refresh()
    } finally {
      polling = false
    }
  }

  async function loadAll(): Promise<void> {
    if (loading) return loading
    loading = (async () => {
      const ok = await reload(true)
      if (!ok || !running) return
      if (!sub) {
        const t = await send('telemetry.subscribe', { rate_hz: d.telemetryHz ?? 4 })
        if (t.ok && typeof t.result?.sub === 'string') sub = t.result.sub
        else if (!t.ok) log(`[evani-dev] telemetry: ${t.error.code} ${t.error.message}`)
      }
      loaded = true
      set({ conn: 'ready', reason: undefined, fix: undefined })
    })().finally(() => (loading = null))
    return loading
  }

  // schema.get carries every value, effect switch and the active tier; history, snapshots and the policy beside it.
  async function reload(first = false): Promise<boolean> {
    const [schema, history, snaps, policy] = await Promise.all([send('schema.get', {}), send('history.list', { limit: 60 }), send('snapshot.list', {}), send('policy.get', {})])
    if (!schema.ok) {
      if (schema.error.code === 'no_engine') await explainNoEngine()
      else if (first) set({ conn: 'error', reason: `The game didn’t list its tunables: ${schema.error.message}`, fix: 'Reload the game page.' })
      return false
    }
    const h = history.ok ? history.result : null
    const entries: LabHistoryEntry[] = Array.isArray(h?.entries) ? h.entries.map((e: LabHistoryEntry) => ({ ...e, ...(mine.has(e.tx) ? { mine: true } : {}) })) : []
    const head = typeof h?.head === 'number' ? h.head : 0
    const before = st.history?.head
    if (first && notedTx < 0) notedTx = head
    let added = 0
    // New entries made elsewhere (or here) since the last look: one note each, oldest first.
    for (const e of [...entries].reverse()) {
      if (e.tx <= notedTx) continue
      notedTx = e.tx
      if (e.cmd === 'auto_revert') continue // already noted from its event
      note({ kind: 'change', who: whoMade(e.source, e.mine), text: e.summary || e.cmd, why: e.note, tx: e.tx })
      added++
    }
    // Undo and redo add no history entries (6.20): say so when the head moved without one.
    if (h && !first && typeof before === 'number' && head !== before && !added) note({ kind: 'info', text: head < before ? `Undone back to change #${head}.` : `Redone up to change #${head}.`, tx: head })
    st = {
      ...st,
      schema: schema.result,
      game: schema.result?.game ?? st.game,
      history: h ? { head, can_undo: !!h.can_undo, can_redo: !!h.can_redo, entries } : st.history,
      snapshots: snaps.ok && Array.isArray(snaps.result?.snapshots) ? snaps.result.snapshots : st.snapshots,
      policy: policy.ok ? policy.result : st.policy
    }
    emit()
    return true
  }

  async function refresh(): Promise<void> {
    if (!open) return
    if (!loaded) return loadAll()
    await reload(false)
  }

  // ---- The window's commands ----

  async function call(cmd: string, params: Record<string, unknown> = {}, opts: { note?: string; telemetry_ms?: number } = {}): Promise<LabReply> {
    const p = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, any>) : {}
    const noteText = typeof opts.note === 'string' && opts.note.trim() ? opts.note.trim().slice(0, 500) : NOTE_REQUIRED.has(cmd) ? tabNote(cmd) : undefined
    const envOpts = CHANGES_STATE.has(cmd) ? { telemetry_ms: typeof opts.telemetry_ms === 'number' ? Math.min(Math.max(opts.telemetry_ms, 0), 5000) : 0 } : undefined
    const long = cmd === 'bench.run' || cmd === 'compare.ab'
    if (long) set({ busy: { what: cmd === 'bench.run' ? 'Bench run' : 'A/B compare', progress: 0 } })
    const r = await send(cmd, p, { note: noteText, opts: envOpts })
    if (long) set({ busy: null })
    if (r.ok && CHANGES_STATE.has(cmd) && typeof r.result?.tx === 'number' && cmd !== 'history.undo' && cmd !== 'history.redo') {
      mine.add(r.result.tx)
      if (mine.size > KEEP_MINE) mine.delete(mine.values().next().value as number)
    }
    if (r.ok && (CHANGES_STATE.has(cmd) || cmd === 'snapshot.save')) void refresh()
    return r
  }

  return {
    start() {
      if (running) return
      running = true
      st = { ...EMPTY_LAB, root: d.root, conn: 'connecting' }
      emit()
      void connect()
    },
    stop() {
      running = false
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      dropSocket()
      session = null
      st = { ...EMPTY_LAB, root: d.root }
      emit()
    },
    call,
    state: () => st,
    refresh
  }
}
