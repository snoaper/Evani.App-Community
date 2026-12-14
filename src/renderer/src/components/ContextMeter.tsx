// The context ring by the message box: how full the orchestrator's context
// window is, whether its prompt cache is still hot (and for how long), and a
// way to compact the conversation. Threads shows a mini version per worker.
// The numbers come from src/main/contextInfo.ts; the sums from shared/context.ts.

import { useEffect, useRef, useState } from 'react'
import type { ChatState, Project } from '../../../shared/types'
import type { CodexContext } from '../../../shared/codexConversation'
import type { UsageCalibration } from '../../../shared/usageCost'
import {
  FIVE_MIN_MS,
  HOUR_MS,
  cacheState,
  contextTone,
  hitRatio,
  minutesLeft,
  nextMessageCost,
  shortTokens,
  type CacheState,
  type ContextInfo
} from '../../../shared/context'
import { START_FRESH_HINT, coldNoteWords, coldPeriodKey, coldSendNote, costUnitOf, keepWarmLine, noticeRate, type CostUnit, type KeepWarmStatus } from '../../../shared/cacheWarmth'
import { coldPlan, noticeShortens, type ColdCompactChat, type ColdSendAction } from '../../../shared/coldCompact'
import { api, errorText } from '../util'
import { percent } from '../agentUsage'
import '../context.css'
import Dictate from './Dictate'
import { READOUT_MS, everyWhileShown } from '../shownEvery'

// It also refreshes shortly after Claude starts or finishes something, and on every new item (below), so its own turn
// can be slow; only while the window is on screen (shownEvery.ts).
const REFRESH_MS = READOUT_MS
const HINT_BEFORE_MS = 5 * 60 * 1000 // the "cache is about to go cold" hint

// ---- Data ----

// The orchestrator's context: fetched when you open the project, every 10s,
// and shortly after Claude starts or finishes something.
export function useContextInfo(projectId: string | undefined, chat: ChatState | undefined): ContextInfo | null {
  const [info, setInfo] = useState<{ projectId: string; value: ContextInfo | null } | null>(null)
  const busy = !!chat?.busy
  const compacting = !!chat?.compacting
  const items = chat?.items.length ?? 0
  useEffect(() => {
    if (!projectId) return
    let live = true
    const load = () =>
      api
        .getContextInfo(projectId)
        .then((value) => live && setInfo({ projectId, value }))
        .catch(() => {})
    const soon = setTimeout(load, 600)
    const stop = everyWhileShown(load, REFRESH_MS)
    return () => {
      live = false
      clearTimeout(soon)
      stop()
    }
  }, [projectId, busy, compacting, items])
  return info && info.projectId === projectId ? info.value : null
}

// Workers' context, by agent id (working ones and those finished within the hour).
export function useThreadContexts(projectId: string, agentIds: string[]): Record<string, ContextInfo> {
  const [contexts, setContexts] = useState<{ key: string; value: Record<string, ContextInfo> }>({ key: '', value: {} })
  const key = `${projectId}|${agentIds.join(',')}`
  useEffect(() => {
    if (!agentIds.length) return
    let live = true
    const load = () =>
      api
        .getThreadContexts(projectId, agentIds)
        .then((value) => live && setContexts({ key, value }))
        .catch(() => {})
    load()
    const stop = everyWhileShown(load, READOUT_MS)
    return () => {
      live = false
      stop()
    }
  }, [key])
  return contexts.key === key ? contexts.value : {}
}

// Re-render every `ms` (countdowns).
function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}

// ---- Text ----

const money = (d: number) => (d < 0.01 ? '<$0.01' : `$${d.toFixed(2)}`)
const pct = (f: number | null) => (f === null ? '–' : `${Math.round(f * 100)}%`)
const ttlName = (ttl: number) => (ttl >= HOUR_MS ? '1-hour' : '5-minute')

function cacheLine(cache: CacheState, info: ContextInfo, now: number): string {
  if (cache.state === 'none') return 'Prompt cache: nothing sent yet'
  if (cache.reset) return 'Prompt cache: cold (the conversation was just compacted, so it starts over)'
  if (cache.state === 'hot') return `Prompt cache: hot · ${minutesLeft(cache.left)} left (${ttlName(info.ttl)} cache)`
  return `Prompt cache: cold · expired ${minutesLeft(now - cache.expiresAt)} ago`
}

function autoCompactLine(info: ContextInfo): string {
  if (info.autoCompact === false) return 'Auto-compact is off'
  if (!info.autoCompactAt) return ''
  const left = info.autoCompactAt - info.used
  const at = `${shortTokens(info.autoCompactAt)}${info.autoCompactFrom === 'estimate' ? ' (about)' : ''}`
  if (left <= 0) return `Past the auto-compact point (${at}): Claude Code compacts before the next message`
  const near = left < info.window * 0.1
  return `${near ? 'Auto-compact soon: ' : 'Auto-compact at '}${at}${near ? ` · ${shortTokens(left)} tokens left` : ''}`
}

function costLines(info: ContextInfo, cal: UsageCalibration | null): string[] {
  if (!info.used) return []
  const cost = nextMessageCost(info)
  const per = cal?.session?.perDollar
  const share = (d: number) => (per ? ` (≈${percent(d * per)} of session)` : '')
  return [
    `Next message resends ${shortTokens(info.used)} tokens:`,
    `  cache hot ≈ ${money(cost.hot)}${share(cost.hot)} · cold ≈ ${money(cost.cold)}${share(cost.cold)}`,
    '  at API list prices; your message and the reply come on top'
  ]
}

export function contextTitle(info: ContextInfo, now: number, cal: UsageCalibration | null = null, who = 'Context'): string {
  const fraction = info.used / info.window
  const cache = cacheState(info, now)
  const b = info.breakdown
  const lines = [
    `${who}: ${shortTokens(info.used)} of ${shortTokens(info.window)} tokens (${pct(fraction)})${info.windowFrom === 'table' ? ' · window from the model table' : ''}`,
    b ? `  System prompt + tools ≈ ${shortTokens(b.system)} · conversation ≈ ${shortTokens(b.conversation)}` : '',
    info.compacted ? `  Compacted${info.compacted.trigger === 'auto' ? ' automatically' : ''}: ${shortTokens(info.compacted.pre)} → ${info.compacted.post !== undefined ? shortTokens(info.compacted.post) : '?'}` : '',
    autoCompactLine(info),
    '',
    cacheLine(cache, info, now),
    `  From cache: last turn ${pct(hitRatio(info.turn))} (${info.turnRequests} request${info.turnRequests === 1 ? '' : 's'}) · whole conversation ${pct(hitRatio(info.session))}`,
    ...costLines(info, cal)
  ]
  return lines.filter((l, i) => l || (i > 0 && lines[i - 1])).join('\n')
}

// ---- Pieces ----

export function ContextRing({ fraction, size = 18, busy = false }: { fraction: number; size?: number; busy?: boolean }) {
  const stroke = size <= 14 ? 2 : 2.5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const shown = Math.min(1, Math.max(fraction, fraction > 0 ? 0.03 : 0))
  return (
    <svg className={`context-ring ${contextTone(fraction)}${busy ? ' busy' : ''}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle className="track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" />
      <circle
        className="fill"
        cx={size / 2}
        cy={size / 2}
        r={r}
        strokeWidth={stroke}
        fill="none"
        strokeDasharray={busy ? `${c * 0.25} ${c}` : `${c * shown} ${c}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        strokeLinecap="round"
      />
    </svg>
  )
}

export function CacheDot({ cache }: { cache: CacheState }) {
  if (cache.state === 'none') return null
  const soon = cache.state === 'hot' && cache.left < HINT_BEFORE_MS
  return <span className={`cache-dot ${cache.state}${soon ? ' soon' : ''}`} aria-hidden />
}

// ---- The composer's ring, with its menu and the compact dialog ----

interface MeterProps {
  project: Project
  info: ContextInfo | null
  chat: ChatState | undefined
  held: boolean
  heldFor?: 'update' | 'usage' | 'paused'
  warmth?: KeepWarmStatus | null // keep-warm pings (useKeepWarm)
}

export default function ContextMeter({ project, info, chat, held, heldFor, warmth }: MeterProps) {
  const now = useNow(5000)
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [cal, setCal] = useState<UsageCalibration | null>(null)
  const box = useRef<HTMLDivElement>(null)

  // Close the menu on a click elsewhere or Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // The plan calibration, for "% of session" (only when the menu opens).
  useEffect(() => {
    if (project.chatAccount || (!open && !confirming)) return
    api
      .getAgentUsage(project.id)
      .then((u) => setCal(u.calibration))
      .catch(() => {})
  }, [open, confirming, project.id, project.chatAccount])

  const compacting = !!chat?.busy && !!chat?.compacting
  const codex = project.chatAccount ? chat?.codexContext : undefined
  if (!info && !compacting && !codex) return null
  const fraction = codex?.window ? codex.used / codex.window : info ? info.used / info.window : 0
  const label = codex ? codexContextLabel(codex) : info ? contextTitle(info, now, cal) : ''
  const cache = info ? cacheState(info, now) : ({ state: 'none', left: 0, expiresAt: 0 } as CacheState)
  const blocked = !chat?.connected
    ? 'Start the orchestrator first'
    : compacting
      ? 'Compacting now…'
      : chat?.busy
        ? 'The agent is working; compact once this turn has finished'
        : held
          ? heldFor === 'usage'
            ? 'Paused near the usage limit until it resets'
            : heldFor === 'paused'
              ? 'Paused: press Resume first'
            : 'Evani.App is waiting to update'
          : ''

  return (
    <div className="context-meter" ref={box}>
      <button
        className="context-button"
        title={compacting ? 'Compacting the conversation…' : `${label}\n\nClick for details and Compact.`}
        aria-label={compacting ? 'Compacting the conversation' : label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {(!codex || codex.window || compacting) && <ContextRing fraction={fraction} busy={compacting} />}
        <span className={`context-pct ${contextTone(fraction)}`}>{compacting ? 'Compacting…' : codex && !codex.window ? shortTokens(codex.used) : pct(fraction)}</span>
        <CacheDot cache={cache} />
        {cache.state === 'hot' && cache.left < 15 * 60 * 1000 && <span className="cache-left">{minutesLeft(cache.left)}</span>}
      </button>
      {open && (info || codex) && (
        <div className="context-meter-menu">
          {codex ? (
            <div className="context-details" data-test="codex-context">
              <strong>{label}</strong>
              {codex.cached !== undefined && <div>{shortTokens(codex.cached)} cached input tokens on the last request</div>}
              {codex.total !== undefined && <div>{shortTokens(codex.total)} tokens across the conversation</div>}
            </div>
          ) : info && <ContextDetails info={info} now={now} cal={cal} warmth={warmth ?? null} />}
          <div className="row end">
            <button
              disabled={!!blocked}
              title={blocked || 'Summarise the conversation so far to free up the context window'}
              onClick={() => {
                setOpen(false)
                setConfirming(true)
              }}
            >
              Compact…
            </button>
          </div>
        </div>
      )}
      {confirming && (info || codex) && <CompactDialog project={project} info={info} codex={codex} cal={cal} blocked={blocked} onClose={() => setConfirming(false)} />}
    </div>
  )
}

function ContextDetails({ info, now, cal, warmth }: { info: ContextInfo; now: number; cal: UsageCalibration | null; warmth: KeepWarmStatus | null }) {
  const fraction = info.used / info.window
  const cache = cacheState(info, now)
  const b = info.breakdown
  const auto = autoCompactLine(info)
  const cost = info.used ? nextMessageCost(info) : null
  const per = cal?.session?.perDollar
  const autoNear = !!info.autoCompactAt && info.autoCompact !== false && info.autoCompactAt - info.used < info.window * 0.1
  return (
    <div className="context-details">
      <div className="context-head">
        <ContextRing fraction={fraction} size={34} />
        <div>
          <strong>
            {shortTokens(info.used)} / {shortTokens(info.window)} tokens
          </strong>
          <div className="muted small">
            {pct(fraction)} of the context window{info.windowFrom === 'table' ? ' (window from the model table)' : ''}
          </div>
        </div>
      </div>
      {b && b.total > 0 && (
        <div className="context-split" title="Claude Code's own estimate (the data behind /context)">
          <div className="context-bar">
            <span className="sys" style={{ width: `${(b.system / info.window) * 100}%` }} />
            <span className="conv" style={{ width: `${(b.conversation / info.window) * 100}%` }} />
          </div>
          <div className="muted small">
            <span className="key sys" /> System prompt + tools ≈ {shortTokens(b.system)} · <span className="key conv" /> Conversation ≈ {shortTokens(b.conversation)}
          </div>
        </div>
      )}
      {auto && <div className={autoNear ? 'small context-warn' : 'muted small'}>{auto}</div>}

      <div className="context-cache">
        <div>
          <CacheDot cache={cache} /> {cacheLine(cache, info, now).replace(/^Prompt cache: /, 'Cache ')}
        </div>
        <div className="muted small">
          From cache: last turn {pct(hitRatio(info.turn))} · whole conversation {pct(hitRatio(info.session))}
        </div>
        {cost && (
          <div className="muted small" title="Resending the current context at API list prices: read from the cache, or written again. Your message and the reply come on top.">
            Next message: ≈ {money(cost.hot)} hot{per ? ` (${percent(cost.hot * per)} of session)` : ''} · ≈ {money(cost.cold)} cold
            {per ? ` (${percent(cost.cold * per)} of session)` : ''}
          </div>
        )}
        {warmth?.enabled && (
          <div className="muted small" data-test="keep-warm-line" title="Small pings keep this chat's saved context from expiring between your messages (the chat's ⋯ menu). Each ping re-reads the conversation from the cache.">
            {keepWarmLine(warmth, now)}
          </div>
        )}
      </div>
    </div>
  )
}

function codexContextLabel(c: CodexContext): string {
  return c.window
    ? `Codex context · ${shortTokens(c.used)} of ${shortTokens(c.window)} tokens (${pct(c.used / c.window)})`
    : `Codex context · ${shortTokens(c.used)} tokens`
}

function CompactDialog({ project, info, codex, cal, blocked, onClose }: { project: Project; info: ContextInfo | null; codex?: CodexContext; cal: UsageCalibration | null; blocked: string; onClose: () => void }) {
  const [focus, setFocus] = useState('')
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const cost = info ? nextMessageCost(info) : null
  const per = cal?.session?.perDollar
  const compact = async () => {
    setSending(true)
    try {
      await api.compactChat(project.id, focus)
      onClose()
    } catch (e) {
      setError(errorText(e))
      setSending(false)
    }
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !sending && onClose()}>
      <div className="modal compact-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Compact the conversation</h2>
        {codex ? (
          <>
            <p>{codexContextLabel(codex)}</p>
            <p>Codex will summarise the conversation to make room for more work. This uses your ChatGPT allowance. The transcript, files and workers stay in place.</p>
          </>
        ) : info && cost && <>
          <p>
            Claude Code replaces the conversation so far with a summary, freeing up the context window. It's at {shortTokens(info.used)} of{' '}
            {shortTokens(info.window)} tokens ({pct(info.used / info.window)}) now. Workers and your files aren't affected.
          </p>
          <p className="context-warn small">
            This resets the prompt cache: the next message writes the new context into the cache from scratch, so it costs more than a
            normal message{info.used ? ` (resending today's context hot ≈ ${money(cost.hot)}, cold ≈ ${money(cost.cold)}${per ? `, ${percent(cost.cold * per)} of session` : ''})` : ''}.
            The summary itself is one more request.
          </p>
          <label>
            Focus (optional)
            <Dictate>
              <textarea
                rows={2}
                value={focus}
                placeholder="What the summary should keep, e.g. “the open bugs in the Git tab and the plan for queueing”"
                onChange={(e) => setFocus(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !blocked && !sending) compact()
                }}
              />
            </Dictate>
          </label>
        </>}
        {blocked && <div className="error-line">{blocked}</div>}
        {error && <div className="error-line">{error}</div>}
        <div className="row end">
          <button onClick={onClose} disabled={sending}>
            Cancel
          </button>
          <button className="primary" onClick={compact} disabled={!!blocked || sending}>
            {sending ? 'Starting…' : 'Compact'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- The hint while you type ----

export function CacheHint({ info, typing }: { info: ContextInfo | null; typing: boolean }) {
  const now = useNow(5000)
  if (!info || !typing) return null
  const cache = cacheState(info, now)
  if (cache.state !== 'hot' || cache.left > HINT_BEFORE_MS) return null
  const cost = nextMessageCost(info)
  return (
    <div className="cache-hint" title="After that, the next message has to write the whole context into the cache again">
      <CacheDot cache={cache} /> Prompt cache goes cold in {minutesLeft(cache.left)}: sending before then keeps this message cheap (≈ {money(cost.hot)} vs ≈{' '}
      {money(cost.cold)}).
    </div>
  )
}

// ---- Threads: a worker's mini ring and cache dot ----

export function ThreadContext({ info, working }: { info: ContextInfo | undefined; working: boolean }) {
  const now = useNow(15000)
  if (!info) return null
  const cache = cacheState(info, now)
  if (!working && cache.state !== 'hot') return null
  const resume =
    cache.state === 'hot'
      ? `\n\nResuming it with SendMessage within ${minutesLeft(cache.left)} reads its cache (≈ ${money(nextMessageCost(info).hot)}); after that it writes ${shortTokens(info.used)} tokens again (≈ ${money(nextMessageCost(info).cold)}).`
      : ''
  const fraction = info.used / info.window
  return (
    <span className="thread-context" title={`${contextTitle(info, now, null, 'Its context')}${resume}`} onClick={(e) => e.stopPropagation()}>
      {working && <ContextRing fraction={fraction} size={13} />}
      <CacheDot cache={cache} />
      {!working && <span className="cache-left">{minutesLeft(cache.left)}</span>}
    </span>
  )
}

// Which threads are worth asking about: working, or finished recently enough
// that their cache may still be hot.
export function contextIdsFor(runs: { id: string; endedAt?: number }[], now = Date.now()): string[] {
  return runs.filter((r) => !r.endedAt || now - r.endedAt < HOUR_MS + FIVE_MIN_MS).map((r) => r.id)
}

// ---- Keep warm and the cold-send note (shared/cacheWarmth.ts, src/main/keepWarm.ts) ----

// The keep-warm switch and readout for a project's chat: fetched with the chat's
// changes and every 15s.
export function useKeepWarm(projectId: string | undefined, chat: ChatState | undefined, project?: Project): KeepWarmStatus | null {
  const [status, setStatus] = useState<{ projectId: string; value: KeepWarmStatus } | null>(null)
  const busy = !!chat?.busy
  const items = chat?.items.length ?? 0
  const on = !!project?.keepWarm
  useEffect(() => {
    if (!projectId) return
    let live = true
    const load = () =>
      api
        .keepWarmStatus(projectId)
        .then((value) => live && setStatus({ projectId, value }))
        .catch(() => {})
    const soon = setTimeout(load, 800)
    const stop = everyWhileShown(load, READOUT_MS)
    return () => {
      live = false
      clearTimeout(soon)
      stop()
    }
  }, [projectId, busy, items, on])
  return status && status.projectId === projectId ? status.value : null
}

// The cold period you were told about, per project: the note shows once per cold period.
const coldSeen = new Map<string, string>()

// You sent a message: this cold period is over (the message writes the cache again).
export function noteColdSent(projectId: string, info: ContextInfo | null): void {
  if (info) coldSeen.set(projectId, coldPeriodKey(info))
}

// A shortening that failed in this cold period: pressing Send again sends the message as it is (it was told so).
const coldFailed = new Set<string>()
export function noteColdShortenFailed(projectId: string, info: ContextInfo | null): void {
  if (info) coldFailed.add(`${projectId}:${coldPeriodKey(info)}`)
}
export function coldShortenSkipped(projectId: string, info: ContextInfo | null): boolean {
  return !!info && coldFailed.has(`${projectId}:${coldPeriodKey(info)}`)
}

// Where the next message shortens the chat by itself (Settings > Replies: "Compact automatically") the note says so, with no
// price, since shortening still reads the whole conversation once. Anywhere else it is today's note, with the cost.
export function ColdSendNote({
  projectId,
  info,
  typing,
  action,
  chat,
  warmth,
  canStartFresh,
  onStartFresh,
  costUnit = costUnitOf(null)
}: {
  projectId: string
  info: ContextInfo | null
  typing: boolean
  action: ColdSendAction
  chat: ColdCompactChat
  warmth: KeepWarmStatus | null
  canStartFresh: boolean
  onStartFresh: () => void
  costUnit?: CostUnit // Settings > Replies > Show costs as
}) {
  const now = useNow(15000)
  const [, setDismissed] = useState(0)
  if (!typing) return null
  const note = coldSendNote(info, now, coldSeen.get(projectId))
  if (!note) return null
  const billing = warmth?.billing ?? 'unknown'
  const rate = noticeRate(costUnit, warmth)
  const shortens = noticeShortens(coldPlan({ info, now, chat, action, skipped: coldShortenSkipped(projectId, info) }))
  return (
    <div className="cache-hint cold-note" role="note" data-test="cold-send-note">
      <span className="cache-dot cold" aria-hidden />
      <span>{coldNoteWords(note, shortens, billing, rate.perDollar, rate.window, rate.rough)}</span>
      {canStartFresh && (
        <button className="text-button" title={START_FRESH_HINT} onClick={onStartFresh}>
          Start fresh with a summary
        </button>
      )}
      <button
        className="icon-button small"
        title="Got it: don't show this again until the saved context expires again"
        onClick={() => {
          coldSeen.set(projectId, note.key)
          setDismissed((n) => n + 1)
        }}
      >
        ×
      </button>
    </div>
  )
}
