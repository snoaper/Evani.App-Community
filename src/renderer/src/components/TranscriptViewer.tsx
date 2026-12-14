// The transcript viewer: everything in a conversation, not just the chat's
// recent history. Every message, Claude's thinking, each tool call with its
// input and result, workers being started and reporting back, and notices,
// all with times. Opened from the chat (the orchestrator's conversation) and
// from Threads (one worker). Long transcripts stay quick: only what's on
// screen is drawn, and long fields are fetched when you open them. While the
// conversation is still running, new entries appear as they're written.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  TranscriptEntry,
  TranscriptExportOptions,
  TranscriptInfo,
  TranscriptMatch,
  TranscriptRef,
  TranscriptSession,
  TranscriptWorker
} from '../../../shared/transcript'
import { isWorkerToolName, readableInput } from '../../../shared/transcript'
import { openLatest } from '../../../shared/transcriptOpen'
import { chromeToolShort, isChromeTool } from '../../../shared/chrome'
import { api, errorText } from '../util'
import { closeTranscriptViewer, useTranscriptTarget, type TranscriptTarget } from '../transcriptStore'
import VirtualList, { type VirtualListHandle } from './VirtualList'
import Dictate from './Dictate'

// ---- What to show ----

type Group = 'thinking' | 'tools' | 'workers' | 'notices'
const GROUPS: { id: Group; label: string; title: string }[] = [
  { id: 'thinking', label: 'Thinking', title: "The agent's thinking" },
  { id: 'tools', label: 'Tool calls', title: 'Each tool call, with its input and result' },
  { id: 'workers', label: 'Workers', title: 'Workers being started, messaged and reporting back' },
  { id: 'notices', label: 'Notices', title: 'Compacting, errors, interruptions, and text Claude Code added to the conversation' }
]
const ALL_SHOWN: Record<Group, boolean> = { thinking: true, tools: true, workers: true, notices: true }

const isWorkerTool = (e: TranscriptEntry) => e.kind === 'tool' && isWorkerToolName(e.name)

// Messages (yours and Claude's) always show; everything else can be hidden.
function groupOf(e: TranscriptEntry): Group | null {
  switch (e.kind) {
    case 'user':
    case 'assistant':
      return null
    case 'thinking':
      return 'thinking'
    case 'tool':
      return isWorkerTool(e) ? 'workers' : 'tools'
    case 'task':
      return 'workers'
    default:
      return 'notices'
  }
}

function loadSaved<T extends object>(name: string, fallback: T): T {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(name) || '{}') }
  } catch {
    return fallback
  }
}

const DEFAULT_EXPORT: Omit<TranscriptExportOptions, 'format'> = { toolOutputs: true, thinking: true, workers: false }
const OUTPUT_LIMIT = 100000 // characters of a tool's input or result drawn before "Show the rest"

// ---- Small helpers ----

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function duration(ms: number): string {
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)}s`
  if (s < 60) return `${Math.round(s)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}

const dayOf = (time: number) => new Date(time).toDateString()

function Time({ time, withDate }: { time: number; withDate: boolean }) {
  if (!time) return null
  const d = new Date(time)
  const clock = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const day = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  return (
    <span className="tx-time" title={`${day} ${clock}`}>
      {withDate ? `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ` : ''}
      {clock}
    </span>
  )
}

const firstLine = (text: string) => text.split('\n').find((l) => l.trim())?.trim() ?? ''

// Rough heights until entries are measured.
const estimates = new WeakMap<TranscriptEntry, number>()
function estimateOf(e: TranscriptEntry): number {
  let h = estimates.get(e)
  if (h === undefined) {
    if (e.kind === 'user' || e.kind === 'assistant') {
      let lines = 0
      for (const paragraph of e.text.split('\n')) lines += Math.max(1, Math.ceil(paragraph.length / 100))
      h = 46 + Math.min(lines, 3000) * 20
    } else h = e.kind === 'notice' ? 30 : 34
    estimates.set(e, h)
  }
  return h
}

const markdownLinks = { a: ({ href, children }: any) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }

// A long tool input or result, drawn up to a limit until you ask for the rest.
function LongText({ text }: { text: string }) {
  const [all, setAll] = useState(false)
  const cut = !all && text.length > OUTPUT_LIMIT
  return (
    <>
      <pre data-search="">{cut ? text.slice(0, OUTPUT_LIMIT) : text}</pre>
      {cut && (
        <button className="text-button" onClick={() => setAll(true)}>
          Show the rest ({(text.length - OUTPUT_LIMIT).toLocaleString()} more characters)
        </button>
      )}
    </>
  )
}

// ---- One entry ----

interface ItemProps {
  row: TranscriptEntry
  full: TranscriptEntry | undefined
  open: boolean
  withDate: boolean
  workerTranscript: boolean
  assistant: string // who wrote the replies: Claude, or Codex for a Codex agent's transcript
  onToggle: (index: number) => void
  onLoad: (index: number) => void
  onOpenWorker: (agentId: string) => void
}

const Item = memo(function Item({ row, full, open, withDate, workerTranscript, assistant, onToggle, onLoad, onOpenWorker }: ItemProps) {
  const e = full ?? row
  const needsFull = row.partial && !full
  const input = useMemo(() => (open && e.kind === 'tool' ? readableInput(e.input) : ''), [open, e.kind, e.input])

  // Opened (or picked by search) and only the shortened copy is here: fetch it all.
  useEffect(() => {
    if (open && needsFull) onLoad(row.index)
  }, [open, needsFull, row.index, onLoad])

  const time = <Time time={e.time} withDate={withDate} />
  const toggle = () => onToggle(row.index)
  const workerButton = e.agentId && (e.kind === 'task' || isWorkerTool(e)) && (
    <button
      className="text-button tx-link"
      title="Open this worker's transcript"
      onClick={(event) => {
        event.stopPropagation()
        onOpenWorker(e.agentId!)
      }}
    >
      Open transcript
    </button>
  )

  switch (e.kind) {
    case 'user': {
      const who =
        e.from === 'orchestrator'
          ? workerTranscript
            ? 'Orchestrator'
            : 'Orchestrator message'
          : e.from === 'queued'
            ? 'You (sent while the agent was working)'
            : e.from === 'command'
              ? 'You ran'
              : 'You'
      return (
        <div className="tx-entry tx-user" data-entry={row.index}>
          <div className="tx-meta">
            <span className="tx-who">{who}</span>
            {time}
          </div>
          <div className={e.from === 'command' ? 'tx-bubble mono' : 'tx-bubble'} data-search="">
            {e.text}
          </div>
          {e.images && (
            <div className="tx-note" data-search="">
              {e.images.map((i) => `[image: ${i}]`).join('  ')}
            </div>
          )}
          {needsFull && (
            <button className="text-button" onClick={() => onLoad(row.index)}>
              Show all ({(row.textLength ?? 0).toLocaleString()} characters)
            </button>
          )}
        </div>
      )
    }
    case 'assistant':
      return (
        <div className="tx-entry tx-assistant" data-entry={row.index}>
          <div className="tx-meta">
            <span className="tx-who">{assistant}</span>
            {time}
          </div>
          <div className="markdown" data-search="">
            <Markdown remarkPlugins={[remarkGfm]} components={markdownLinks}>
              {e.text}
            </Markdown>
          </div>
          {needsFull && (
            <button className="text-button" onClick={() => onLoad(row.index)}>
              Show all ({(row.textLength ?? 0).toLocaleString()} characters)
            </button>
          )}
        </div>
      )
    case 'notice':
      return (
        <div className="tx-entry" data-entry={row.index}>
          <div className={e.tone === 'error' ? 'tx-notice error' : e.tone === 'handover' ? 'tx-notice handover' : 'tx-notice'}>
            <span data-search="">{e.text}</span> {time}
          </div>
        </div>
      )
    default: {
      // Thinking, tool calls, worker reports and added context: one line you can open.
      const failed = e.isError || (e.kind === 'task' && e.status && !/^complete/.test(e.status))
      const running = e.kind === 'tool' && !e.done
      const title =
        e.kind === 'thinking' ? 'Thinking' : e.kind === 'tool' ? e.label || e.name : e.label || (e.kind === 'task' ? 'Task report' : 'Context')
      const preview = !open && (e.kind === 'thinking' || e.kind === 'context') ? firstLine(e.text) : ''
      return (
        <div className={open ? `tx-entry tx-fold open tx-${e.kind}` : `tx-entry tx-fold tx-${e.kind}`} data-entry={row.index}>
          <div className="tx-fold-row" onClick={toggle}>
            <span className="chevron">{open ? '▾' : '›'}</span>
            <span className={failed ? 'step-dot error' : running ? 'step-dot running' : `step-dot tx-dot-${e.kind}`} />
            <span className="tx-fold-title ellipsis" data-search="">
              {title}
            </span>
            {preview && (
              <span className="tx-preview ellipsis" data-search="">
                {preview}
              </span>
            )}
            <span className="spacer" />
            {workerButton}
            {e.kind === 'tool' && (
              <span className={isChromeTool(e.name) ? 'pill chrome-pill' : 'pill'} data-search="" title={e.name}>
                {isChromeTool(e.name) ? chromeToolShort(e.name) : e.name}
              </span>
            )}
            {e.status && <span className={failed ? 'pill error' : 'pill'}>{e.status.replace(/_/g, ' ')}</span>}
            {e.kind === 'tool' && e.endTime && e.time ? <span className="tx-time">{duration(e.endTime - e.time)}</span> : null}
            {time}
          </div>
          {open && (
            <div className="tx-fold-body step-detail">
              {needsFull ? (
                <div className="muted small">Loading…</div>
              ) : e.kind === 'tool' ? (
                <>
                  <div className="step-detail-title">Input</div>
                  <LongText text={input} />
                  <div className="step-detail-title">{e.output === undefined ? 'Result' : e.isError ? 'Error' : 'Result'}</div>
                  {e.output === undefined ? <div className="muted small">{e.done ? '(no result)' : 'Still running…'}</div> : <LongText text={e.output || '(no output)'} />}
                </>
              ) : e.kind === 'task' ? (
                <div className="markdown" data-search="">
                  <Markdown remarkPlugins={[remarkGfm]} components={markdownLinks}>
                    {e.text || '(no report)'}
                  </Markdown>
                </div>
              ) : (
                <>
                  <LongText text={e.text} />
                  {e.images && (
                    <div className="tx-note" data-search="">
                      {e.images.map((i) => `[image: ${i}]`).join('  ')}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )
    }
  }
})

// ---- The viewer ----

export default function TranscriptViewer() {
  const target = useTranscriptTarget()
  if (!target) return null
  return <Viewer key={target.opened} target={target} />
}

function Viewer({ target }: { target: TranscriptTarget }) {
  const { project } = target
  const [ref, setRef] = useState<TranscriptRef>(target.ref)
  const [history, setHistory] = useState<TranscriptRef[]>([])
  const [info, setInfo] = useState<TranscriptInfo | null>(null)
  const [rows, setRows] = useState<TranscriptEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sessions, setSessions] = useState<TranscriptSession[] | null>(null) // null while loading
  const [workers, setWorkers] = useState<TranscriptWorker[]>([])
  const [show, setShow] = useState<Record<Group, boolean>>(() => loadSaved('transcriptShow', ALL_SHOWN))
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [full, setFull] = useState<Map<number, TranscriptEntry>>(() => new Map())
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<{ query: string; list: TranscriptMatch[] }>({ query: '', list: [] })
  const [current, setCurrent] = useState<{ index: number; occurrence: number } | null>(null)
  const [exportOptions, setExportOptions] = useState(() => loadSaved('transcriptExport', DEFAULT_EXPORT))
  const [exportOpen, setExportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [saved, setSaved] = useState('')
  const [, setTick] = useState(0)

  const list = useRef<VirtualListHandle>(null)
  const searchBox = useRef<HTMLInputElement>(null)
  const keyRef = useRef<string | null>(null)
  const fetching = useRef(new Set<number>())
  const domCounts = useRef(new Map<number, number>()) // matches drawn per entry
  const reveal = useRef(false) // scroll the current match into view once it's drawn
  const shownRef = useRef(0) // which match in the current entry is highlighted
  const [shown, setShown] = useState(0)

  // Open the transcript (and close it again when leaving it).
  useEffect(() => {
    setLoading(true)
    setError('')
    setInfo(null)
    setRows([])
    setExpanded(new Set())
    setFull(new Map())
    setCurrent(null)
    setMatches({ query: '', list: [] })
    domCounts.current.clear()
    // The last choice wins: an earlier one finishing late is dropped (transcriptOpen.ts).
    const cancel = openLatest(api, project.id, ref, {
      opened: (opened) => {
        keyRef.current = opened.key
        setInfo(opened)
        setRows(opened.rows)
      },
      failed: (e) => setError(errorText(e)),
      settled: () => setLoading(false)
    })
    return () => {
      cancel()
      keyRef.current = null
    }
  }, [project.id, ref])

  // New and changed entries while it's being written.
  useEffect(
    () =>
      api.onTranscriptUpdate((u) => {
        if (u.key !== keyRef.current) return
        setRows((prev) => {
          if (u.reset) return u.rows
          const next = prev.slice()
          for (const r of u.rows) next[r.index] = r
          return next
        })
        setFull((prev) => {
          if (u.reset) return new Map()
          if (!u.rows.some((r) => prev.has(r.index))) return prev
          const next = new Map(prev)
          for (const r of u.rows) next.delete(r.index)
          return next
        })
        setInfo((i) => i && { ...i, title: u.title, size: u.size, lastModified: u.lastModified, exists: true })
      }),
    []
  )

  // The project's conversations, and the workers of the one being shown.
  useEffect(() => {
    api
      .listSessions(project.id)
      .then(setSessions)
      .catch(() => setSessions([]))
  }, [project.id])
  const workerCalls = useMemo(() => rows.filter((r) => r && r.kind === 'tool' && (r.name === 'Agent' || r.name === 'Task')).length, [rows])
  const sessionId = info?.sessionId
  useEffect(() => {
    if (!sessionId) return setWorkers([])
    api.listWorkers(project.id, sessionId).then(setWorkers).catch(() => setWorkers([]))
  }, [project.id, sessionId, workerCalls])

  // Keep "Live" / "Updated 5m ago" current.
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 5000)
    return () => clearInterval(timer)
  }, [])

  const go = (next: TranscriptRef) => {
    setHistory((h) => [...h, ref])
    setRef(next)
  }
  const back = () => {
    if (!history.length) return
    setRef(history[history.length - 1])
    setHistory(history.slice(0, -1))
  }
  const openWorker = useCallback((agentId: string) => {
    setHistory((h) => [...h, ref])
    setRef({ sessionId, agentId })
  }, [ref, sessionId])

  // ---- Filters ----

  const setGroup = (group: Group, on: boolean) => {
    const next = { ...show, [group]: on }
    setShow(next)
    localStorage.setItem('transcriptShow', JSON.stringify(next))
  }
  const messagesOnly = () => {
    const next = { thinking: false, tools: false, workers: false, notices: false }
    setShow(next)
    localStorage.setItem('transcriptShow', JSON.stringify(next))
  }

  const counts = useMemo(() => {
    const c: Record<Group, number> = { thinking: 0, tools: 0, workers: 0, notices: 0 }
    for (const r of rows) {
      const g = r && groupOf(r)
      if (g) c[g]++
    }
    return c
  }, [rows])

  const visible = useMemo(() => {
    const out: number[] = []
    for (const r of rows) {
      if (!r) continue
      const g = groupOf(r)
      if (!g || show[g]) out.push(r.index)
    }
    return out
  }, [rows, show])
  const position = useMemo(() => {
    const m = new Map<number, number>()
    visible.forEach((index, pos) => m.set(index, pos))
    return m
  }, [visible])

  // ---- Opening entries ----

  const toggle = useCallback((index: number) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])

  const load = useCallback((index: number) => {
    const key = keyRef.current
    if (!key || fetching.current.has(index)) return
    fetching.current.add(index)
    api
      .transcriptEntry(key, index)
      .then((e) => {
        if (e && keyRef.current === key) setFull((m) => new Map(m).set(index, e))
      })
      .catch(() => {})
      .finally(() => fetching.current.delete(index))
  }, [])

  // ---- Search ----

  const key = info?.key
  useEffect(() => {
    if (!key || !query.trim()) return setMatches({ query: '', list: [] })
    // Quickly as you type; more slowly when it's new entries arriving.
    const timer = setTimeout(
      () => {
        api
          .searchTranscript(key, query)
          .then((list) => keyRef.current === key && setMatches({ query, list }))
          .catch(() => {})
      },
      query === matches.query ? 1000 : 200
    )
    return () => clearTimeout(timer)
  }, [key, query, rows])

  const hits = useMemo(() => matches.list.filter((m) => position.has(m.index)), [matches, position])
  const hitPos = current ? hits.findIndex((h) => h.index === current.index) : -1
  const total = useMemo(() => hits.reduce((n, h) => n + h.count, 0), [hits])

  // A new search starts at the first match from where you're looking.
  const searched = useRef('')
  useEffect(() => {
    if (matches.query === searched.current) return
    searched.current = matches.query
    if (!hits.length) return setCurrent(null)
    const from = list.current?.firstVisible() ?? 0
    const first = hits.find((h) => (position.get(h.index) ?? 0) >= from) ?? hits[0]
    reveal.current = true
    setCurrent({ index: first.index, occurrence: 0 })
  }, [matches, hits, position])

  const step = (direction: 1 | -1) => {
    if (!hits.length) return
    let next: { index: number; occurrence: number }
    if (!current || hitPos < 0) next = { index: hits[direction === 1 ? 0 : hits.length - 1].index, occurrence: direction === 1 ? 0 : 1e9 }
    else {
      const drawn = domCounts.current.get(current.index) ?? hits[hitPos].count
      const at = Math.min(current.occurrence, shownRef.current)
      if (direction === 1 && at + 1 < drawn) next = { index: current.index, occurrence: at + 1 }
      else if (direction === -1 && at > 0) next = { index: current.index, occurrence: at - 1 }
      else {
        const pos = (hitPos + direction + hits.length) % hits.length
        next = { index: hits[pos].index, occurrence: direction === 1 ? 0 : 1e9 }
      }
    }
    reveal.current = true
    setCurrent(next)
  }

  // Go to the current match: open its entry and bring it on screen.
  useEffect(() => {
    if (!current || !reveal.current) return
    const row = rows[current.index]
    if (row && groupOf(row)) setExpanded((prev) => (prev.has(current.index) ? prev : new Set(prev).add(current.index)))
    if (row?.partial) load(current.index)
    const pos = position.get(current.index)
    if (pos !== undefined) list.current?.scrollToIndex(pos)
  }, [current])

  // Highlight matches in what's drawn, with the CSS Custom Highlight API
  // (it marks text without changing the page).
  const paint = useCallback(() => {
    const root = list.current?.element()
    const registry = (CSS as any).highlights as HighlightRegistry | undefined
    if (!registry) return
    const needle = matches.query.trim().toLowerCase()
    if (!root || !needle) {
      registry.delete('tx-match')
      registry.delete('tx-current')
      return
    }
    const all: Range[] = []
    let currentRange: Range | null = null
    for (const item of root.querySelectorAll<HTMLElement>('[data-entry]')) {
      const index = Number(item.dataset.entry)
      const ranges: Range[] = []
      for (const area of item.querySelectorAll<HTMLElement>('[data-search]')) {
        const walker = document.createTreeWalker(area, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
          const text = node.data.toLowerCase()
          for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
            const range = new Range()
            range.setStart(node, at)
            range.setEnd(node, at + needle.length)
            ranges.push(range)
          }
        }
      }
      domCounts.current.set(index, ranges.length)
      all.push(...ranges)
      if (current?.index === index && ranges.length) {
        const at = Math.min(current.occurrence, ranges.length - 1)
        if (at !== shownRef.current) {
          shownRef.current = at
          setShown(at)
        }
        currentRange = ranges[at]
      }
    }
    const highlight = new Highlight()
    for (const range of all) highlight.add(range)
    registry.set('tx-match', highlight)
    if (currentRange) registry.set('tx-current', new Highlight(currentRange))
    else registry.delete('tx-current')
    if (currentRange && reveal.current) {
      reveal.current = false
      list.current?.stopScrolling()
      // Inside a tool's input or result, which scrolls by itself: bring it into view there first.
      const inner = currentRange.startContainer.parentElement?.closest('pre')
      if (inner && inner.scrollHeight > inner.clientHeight) {
        const box = currentRange.getBoundingClientRect()
        const area = inner.getBoundingClientRect()
        if (box.top < area.top || box.bottom > area.bottom) inner.scrollTop += box.top - (area.top + inner.clientHeight / 3)
      }
      const box = currentRange.getBoundingClientRect()
      const view = root.getBoundingClientRect()
      if (box.top < view.top + 40 || box.bottom > view.bottom - 40) root.scrollTop += box.top - (view.top + view.height / 3)
    }
  }, [matches.query, current])

  // Repaint whenever what's drawn changes.
  const paintRef = useRef(paint)
  paintRef.current = paint
  const frame = useRef(0)
  const schedulePaint = useCallback(() => {
    if (!frame.current) {
      frame.current = requestAnimationFrame(() => {
        frame.current = 0
        paintRef.current()
      })
    }
  }, [])
  useEffect(() => {
    const root = list.current?.element()
    if (!root) return
    const observer = new MutationObserver(schedulePaint)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    schedulePaint()
    return () => observer.disconnect()
  }, [key, schedulePaint])
  useEffect(schedulePaint, [paint, schedulePaint])
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      const registry = (CSS as any).highlights as HighlightRegistry | undefined
      registry?.delete('tx-match')
      registry?.delete('tx-current')
    },
    []
  )

  // ---- Export ----

  const setExportOption = (name: keyof typeof DEFAULT_EXPORT, on: boolean) => {
    const next = { ...exportOptions, [name]: on }
    setExportOptions(next)
    localStorage.setItem('transcriptExport', JSON.stringify(next))
  }
  const doExport = async (format: TranscriptExportOptions['format']) => {
    if (!info) return
    setExportOpen(false)
    setSaved('')
    setExporting(true)
    try {
      const file = await api.exportTranscript(info.key, { ...exportOptions, format })
      if (file) setSaved(file)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setExporting(false)
    }
  }

  // ---- Keys: Esc closes (or clears the search), Ctrl+F searches ----

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (exportOpen) setExportOpen(false)
        else if (document.activeElement === searchBox.current && query) setQuery('')
        else closeTranscriptViewer()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchBox.current?.focus()
        searchBox.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [exportOpen, query])

  // ---- Drawing ----

  const itemKey = useCallback((pos: number) => visible[pos], [visible])
  const estimate = useCallback((pos: number) => estimateOf(rows[visible[pos]]), [rows, visible])
  const workerTranscript = !!info?.agentId
  const assistant = info?.provider === 'codex' ? 'Codex' : 'Claude'
  const renderItem = useCallback(
    (pos: number) => {
      const index = visible[pos]
      const row = rows[index]
      const before = pos > 0 ? rows[visible[pos - 1]] : undefined
      const withDate = !!row.time && (!before?.time ? pos === 0 : dayOf(before.time) !== dayOf(row.time))
      return (
        <Item
          row={row}
          full={full.get(index)}
          open={expanded.has(index) || (current?.index === index && !groupOf(row))}
          withDate={withDate}
          workerTranscript={workerTranscript}
          assistant={assistant}
          onToggle={toggle}
          onLoad={load}
          onOpenWorker={openWorker}
        />
      )
    },
    [visible, rows, full, expanded, current, workerTranscript, assistant, toggle, load, openWorker]
  )

  const live = !!info?.exists && Date.now() - (info?.lastModified ?? 0) < 90000
  const started = rows.find((r) => r?.time)?.time
  const subtitle = info
    ? [
        info.agentId ? `Worker · ${info.agentType ?? 'agent'}` : 'Orchestrator conversation',
        started ? `started ${new Date(started).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : '',
        `${rows.length.toLocaleString()} entries`,
        size(info.size)
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const counter = !matches.query
    ? ''
    : !hits.length
      ? 'No matches'
      : `${hitPos < 0 ? 0 : hits.slice(0, hitPos).reduce((n, h) => n + h.count, 0) + Math.min(shown, hits[hitPos].count - 1) + 1} of ${total}${matches.list.length >= 20000 ? '+' : ''}`

  return (
    <div className="modal-backdrop transcript-backdrop" onMouseDown={closeTranscriptViewer}>
      <div
        className="transcript"
        onMouseDown={(e) => {
          e.stopPropagation()
          // A click anywhere else closes the export menu.
          if (exportOpen && !(e.target as Element).closest('.tx-export-wrap')) setExportOpen(false)
        }}
      >
        <div className="transcript-header">
          {history.length > 0 && (
            <button className="icon-button" title="Back" onClick={back}>
              ‹ Back
            </button>
          )}
          <div className="transcript-title">
            <strong className="ellipsis" title={info?.title}>
              {info?.title ?? 'Transcript'}
            </strong>
            <span className="muted small ellipsis" title={info?.file}>
              {project.name} · {subtitle}
            </span>
          </div>
          {info && (
            <span className={live ? 'status live' : 'status'} title={`New entries appear here as ${info.provider === 'codex' ? 'Codex' : 'Claude Code'} writes them`}>
              {live ? 'Live' : info.exists ? `Updated ${ago(info.lastModified)}` : 'Waiting for the first message'}
            </span>
          )}
          <div className="tx-export-wrap">
            <button disabled={!info || exporting} onClick={() => setExportOpen(!exportOpen)}>
              {exporting ? 'Exporting…' : 'Export'}
            </button>
            {exportOpen && (
              <div className="menu tx-export">
                <label className="tx-option">
                  <input type="checkbox" checked={exportOptions.toolOutputs} onChange={(e) => setExportOption('toolOutputs', e.target.checked)} />
                  Include tool outputs
                </label>
                <label className="tx-option">
                  <input type="checkbox" checked={exportOptions.thinking} onChange={(e) => setExportOption('thinking', e.target.checked)} />
                  Include thinking
                </label>
                {!workerTranscript && (
                  <label className="tx-option">
                    <input type="checkbox" checked={exportOptions.workers} onChange={(e) => setExportOption('workers', e.target.checked)} />
                    Add each worker's transcript
                  </label>
                )}
                <button onClick={() => doExport('markdown')}>
                  Markdown…
                  <span className="muted small">Easy to read and share</span>
                </button>
                <button onClick={() => doExport('jsonl')}>
                  Raw JSONL copy…
                  <span className="muted small">As {assistant === 'Codex' ? 'Codex' : 'Claude Code'} saved it, without image data</span>
                </button>
              </div>
            )}
          </div>
          <button className="icon-button" title="Close (Esc)" onClick={closeTranscriptViewer}>
            ×
          </button>
        </div>

        <div className="transcript-toolbar">
          <div className="tx-search">
            <Dictate>
              <input
                ref={searchBox}
                placeholder="Search this transcript (Ctrl+F)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    step(e.shiftKey ? -1 : 1)
                  }
                }}
              />
            </Dictate>
            <span className="muted small tx-counter">{counter}</span>
            <button className="icon-button small" title="Previous match (Shift+Enter)" disabled={!hits.length} onClick={() => step(-1)}>
              ↑
            </button>
            <button className="icon-button small" title="Next match (Enter)" disabled={!hits.length} onClick={() => step(1)}>
              ↓
            </button>
          </div>
          <div className="tx-filters">
            <span className="muted small">Show</span>
            {GROUPS.map((g) => (
              <button key={g.id} className={show[g.id] ? 'tx-chip on' : 'tx-chip'} title={g.id === 'thinking' && assistant === 'Codex' ? 'The reasoning summaries Codex recorded' : g.title} onClick={() => setGroup(g.id, !show[g.id])}>
                {g.label} <span className="muted">{counts[g.id]}</span>
              </button>
            ))}
            {GROUPS.some((g) => show[g.id]) ? (
              <button className="text-button" onClick={messagesOnly} title={`Only your messages and ${assistant}'s replies`}>
                Messages only
              </button>
            ) : (
              <button
                className="text-button"
                onClick={() => {
                  setShow(ALL_SHOWN)
                  localStorage.setItem('transcriptShow', JSON.stringify(ALL_SHOWN))
                }}
              >
                Show everything
              </button>
            )}
          </div>
          <span className="spacer" />
          <button className="icon-button small" title="Go to the start" onClick={() => list.current?.scrollToTop()}>
            ⤒
          </button>
          <button className="icon-button small" title="Go to the end (and follow new entries)" onClick={() => list.current?.scrollToBottom()}>
            ⤓
          </button>
        </div>

        <div className="transcript-body">
          <aside className="tx-sessions">
            <div className="section-title">Conversations</div>
            {sessions?.map((s) => {
              const selected = s.sessionId === info?.sessionId
              return (
                <div key={s.sessionId}>
                  <button
                    className={selected && !info?.agentId ? 'tx-session selected' : 'tx-session'}
                    title={s.title}
                    onClick={() => (selected && !info?.agentId ? undefined : go({ sessionId: s.sessionId }))}
                  >
                    <span className="tx-session-title">{s.title}</span>
                    <span className="muted small">
                      {s.current ? 'Current · ' : ''}
                      {ago(s.lastModified)} · {size(s.size)}
                    </span>
                  </button>
                  {selected && workers.length > 0 && (
                    <div className="tx-workers">
                      {workers.map((w) => (
                        <button
                          key={w.agentId}
                          className={w.agentId === info?.agentId ? 'tx-worker selected' : 'tx-worker'}
                          title={`${w.agentType}: ${w.description}`}
                          onClick={() => w.agentId !== info?.agentId && go({ sessionId: s.sessionId, agentId: w.agentId })}
                        >
                          <span className="ellipsis">{w.description}</span>
                          <span className="pill">{w.agentType.replace(/^opus-/, '')}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
            {!sessions ? (
              <p className="muted small">Loading…</p>
            ) : (
              !sessions.length && <p className="muted small">No conversations found for this project.</p>
            )}
          </aside>

          <div className="tx-main">
            {error && <div className="error-line tx-error">{error}</div>}
            {loading && (
              <div className="tx-empty">
                <span className="spinner" /> Reading the transcript…
              </div>
            )}
            {info && !loading && !visible.length && (
              <div className="tx-empty">
                {!info.exists
                  ? 'Nothing has been said in this conversation yet. Entries appear here as they are written.'
                  : rows.length
                    ? 'Nothing to show with these filters.'
                    : 'This transcript is empty.'}
              </div>
            )}
            {info && <VirtualList key={info.key} ref={list} className="tx-scroll" count={visible.length} itemKey={itemKey} estimate={estimate} render={renderItem} />}
          </div>
        </div>

        {saved && (
          <div className="info-line tx-saved">
            <span className="ellipsis">Saved to {saved}</span>
            <span className="spacer" />
            <button onClick={() => api.revealExport(saved)}>Show in folder</button>
            <button className="icon-button small" title="Dismiss" onClick={() => setSaved('')}>
              ×
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
