// Evani.Map (docs/evani-map.md, "For the owner"): the project's knowledge graph as a tab. What it shows:
//   top     the map's state in a line (files, things, links, groups, when it was read), "Update now", and a box to ask
//           about a file or a name: what it is, who uses it, what it uses. A name that fits several things is never
//           guessed: the candidates are offered to pick from.
//   picture the groups of files as dots, joined where groups use each other (EvaniMapPicture.tsx: plain canvas, a calm
//           layout with no overlaps). A plain sentence above it says what it shows; a key beside it says what a dot,
//           its size, its colour, a line and a spark mean. The "AI reading" switch (off the first time, remembered)
//           lights the groups the project's helpers are reading right now. A click on a dot or a card opens that group
//           and the picture then shows its files.
//   side    "Most connected" (what the most files lean on) and "Questions to ask", each a click away from its answer.
//   cards   one per group, the biggest first; the open one lists its files with how many files use each and how many
//           each uses.
//   what    a right-click (or the menu key, Shift+F10) on a dot, a card or a "Most connected" row offers "What is this?":
//           the AI's plain answer in a pop-up beside it (EvaniMapWhat.tsx, src/shared/evaniMapWhat.ts). Left-click and
//           hover are unchanged.
// Read-only: nothing here changes a file. The map is read in a process of its own (src/main/evaniMapProcess.ts); this
// tab only asks. Sized by its own width (@container emap in evaniMap.css): one column under 760 px, two above, and
// more cards per row as it widens.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { mapAnswerText, statusText, type MapAnswer, type MapClusterDetail, type MapNodeRef, type MapQuery, type MapReadItem, type MapStatus, type MapView } from '../../../shared/evaniMap'
import { areaOf } from '../../../shared/evaniMapLayout'
import Dictate from './Dictate'
import EvaniMapPicture, { areaColours, groupDots, shareText, type PicDot, type PicLine } from './EvaniMapPicture'
import { boxOf, isMenuKey, pointBox, WhatMenu, WhatPopup } from './EvaniMapWhat'
import type { MapWhatTarget } from '../../../shared/evaniMapWhat'
import type { PlaceBox } from '../../../shared/popoverPlacement'
import { api, errorText } from '../util'
import '../evaniMap.css'

type AskKind = 'explain' | 'references' | 'neighbours'
const ASK_KINDS: readonly { id: AskKind; label: string; hint: string }[] = [
  { id: 'explain', label: 'What is it', hint: 'What it is, who uses it and what it uses' },
  { id: 'references', label: 'Who uses it', hint: 'Every file that imports, links to or names it' },
  { id: 'neighbours', label: 'What it touches', hint: 'What it uses and what uses it, link by link' }
]

const count = (n: number): string => n.toLocaleString('en-US')
function agoText(at: number, now: number): string {
  if (!at) return 'never'
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86_400)} d ago`
}
const share = shareText
// The AI-reading switch: off the first time, then as it was last left (this window's own store).
const AI_KEY = 'evani.map.aiReading'
const readAiSwitch = (): boolean => {
  try {
    return localStorage.getItem(AI_KEY) === '1'
  } catch {
    return false
  }
}

// A question as the map writes it, "Which files use X? (references X)": the words to show, and what to ask on a click.
export function questionOf(text: string): { words: string; query: MapQuery | null } {
  const m = /^(.*?)\s*\(([a-z]+)\s*(.*)\)\s*$/.exec(text)
  if (!m) return { words: text, query: null }
  const [, words, kind, rest] = m
  if (kind === 'references') return { words, query: { query: 'references', target: rest.replace(/:\s.*$/, '').trim() } }
  if (kind === 'cluster') return { words, query: { query: 'cluster', target: rest.replace(/:\s.*$/, '').trim() } }
  if (kind === 'path') {
    const parts = rest.split(/\s+to\s+/)
    return { words, query: parts.length === 2 ? { query: 'path', target: parts[0].trim(), to: parts[1].trim() } : null }
  }
  if (kind === 'report') return { words, query: { query: 'report' } }
  return { words, query: null }
}

// ---- The key beside the picture ----

function MapKey({ colours, aiOn, files }: { colours: Map<string, number>; aiOn: boolean; files: boolean }) {
  return (
    <div className="emap-key" aria-label="What the picture shows" data-testid="emap-key">
      <div className="emap-key-row">
        <span className="emap-key-dots" aria-hidden="true">
          <i style={{ width: 8, height: 8 }} />
          <i style={{ width: 13, height: 13 }} />
          <i style={{ width: 19, height: 19 }} />
        </span>
        <span>
          <b>Size</b>: how much of the project leans on it (the share on its card): a little, some, a lot
        </span>
      </div>
      <div className="emap-key-row">
        <svg className="emap-key-line" viewBox="0 0 30 12" aria-hidden="true">
          <path d="M2 10 Q15 0 28 10" />
        </svg>
        <span>
          <b>Line</b>: the two {files ? 'files' : 'groups'} use each other (strongest shown; point at a dot for all)
        </span>
      </div>
      {aiOn && (
        <div className="emap-key-row emap-key-spark">
          <span className="emap-key-sparkdot" aria-hidden="true" />
          <span>
            <b>Spark and glow</b>: a helper is reading there right now
          </span>
        </div>
      )}
      {colours.size > 0 && (
        <div className="emap-key-areas" aria-label="Colours: the part of the project">
          {[...colours].map(([area, hue]) => (
            <span key={area} className="emap-chip" title={`Files in ${area}`}>
              <i style={{ ['--hue' as string]: String(hue) }} aria-hidden="true" />
              {area}
            </span>
          ))}
          <span className="emap-chip" title="Everything else">
            <i className="other" aria-hidden="true" />
            other
          </span>
        </div>
      )}
      <p className="emap-key-note muted">Dots near each other usually work together; it is only a rough hint.</p>
    </div>
  )
}

// ---- The tab ----

export default function EvaniMapPanel({ projectId, visible }: { projectId: string; visible: boolean }) {
  const [view, setView] = useState<MapView | null>(null)
  const [status, setStatus] = useState<MapStatus | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const [detail, setDetail] = useState<MapClusterDetail | null>(null)
  const [answer, setAnswer] = useState<{ title: string; answer: MapAnswer } | null>(null)
  const [asking, setAsking] = useState(false)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<AskKind>('explain')
  const [aiOn, setAiOn] = useState(readAiSwitch)
  const [now, setNow] = useState(() => Date.now())
  const seq = useRef(0)
  const seen = useRef(false)
  // "What is this?": the menu at the pointer (or beside the item from the keyboard), then the pop-up beside the item.
  const [menu, setMenu] = useState<{ target: MapWhatTarget; at: PlaceBox; item: PlaceBox; back: HTMLElement | null } | null>(null)
  const [pop, setPop] = useState<{ target: MapWhatTarget; item: PlaceBox; back: HTMLElement | null; n: number } | null>(null)
  const popN = useRef(0)
  // The menu and pop-up live at the app's root: the panel is a size container (it would frame and clip a fixed box).
  const panelRef = useRef<HTMLDivElement>(null)
  const layer = (): Element => panelRef.current?.closest('.app') ?? document.body
  const closeMenu = useCallback(() => setMenu(null), [])
  const closePop = useCallback(() => {
    setPop((had) => {
      // Back to what was clicked when the pop-up held the focus (Esc, Close); never taken from where a click went.
      if (had?.back) requestAnimationFrame(() => document.activeElement === document.body && had.back?.focus({ preventScroll: true }))
      return null
    })
  }, [])
  const whatMenu = (target: MapWhatTarget, item: PlaceBox, at: PlaceBox, back: HTMLElement | null) => setMenu({ target, item, at, back })
  // The handlers a card or a row gets: right-click at the pointer, the menu key beside the item.
  const whatOn = (target: () => MapWhatTarget) => ({
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const item = boxOf(e.currentTarget)
      whatMenu(target(), item, e.clientX || e.clientY ? pointBox(e.clientX, e.clientY) : item, e.currentTarget)
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (!isMenuKey(e)) return
      e.preventDefault()
      const item = boxOf(e.currentTarget)
      whatMenu(target(), item, item, e.currentTarget)
    }
  })

  const load = useCallback(() => {
    const mine = ++seq.current
    api
      .evaniMapView(projectId)
      .then(async (v) => {
        if (mine !== seq.current) return
        setNow(Date.now())
        if (v) {
          setView(v)
          setStatus(v.status)
          setError('')
          if (v.status.state !== 'reading') setProgress(null)
          return
        }
        // No picture to give: the state says why (switched off, could not be read).
        const s = await api.evaniMapStatus(projectId)
        if (mine !== seq.current) return
        setView(null)
        setStatus(s)
      })
      .catch((e) => mine === seq.current && setError(errorText(e)))
  }, [projectId])

  useEffect(() => {
    seen.current = false
    setView(null)
    setStatus(null)
    setProgress(null)
    setOpen(null)
    setDetail(null)
    setAnswer(null)
    setError('')
    setMenu(null)
    setPop(null)
  }, [projectId])
  // The tab hidden: its menu and pop-up go with it.
  useEffect(() => {
    if (visible) return
    setMenu(null)
    setPop(null)
  }, [visible])
  // Nothing is asked until the tab is first looked at: a project whose map nobody opens is never read for it.
  useEffect(() => {
    if (!visible) return
    seen.current = true
    load()
  }, [visible, load])
  useEffect(
    () =>
      api.onEvaniMap((id, u) => {
        if (id !== projectId || !seen.current) return
        if (u.event === 'progress') setProgress({ done: u.done ?? 0, total: u.total ?? 0 })
        else load()
      }),
    [projectId, load]
  )

  const openCluster = useCallback(
    (id: number | null) => {
      setOpen(id)
      setDetail(null)
      if (id === null) return
      api
        .evaniMapCluster(projectId, id)
        .then((d) => setDetail((had) => (d && d.cluster.id === id ? d : had)))
        .catch((e) => setError(errorText(e)))
    },
    [projectId]
  )

  const ask = useCallback(
    (title: string, query: MapQuery) => {
      setAsking(true)
      setAnswer(null)
      api
        .evaniMapAsk(projectId, query)
        .then((a) => setAnswer({ title, answer: a }))
        .catch((e) => setError(errorText(e)))
        .finally(() => setAsking(false))
    },
    [projectId]
  )
  const askBox = () => {
    const target = q.trim()
    if (target) ask(`${ASK_KINDS.find((k) => k.id === kind)!.label}: ${target}`, { query: kind, target })
  }
  const update = () => {
    setError('')
    api
      .evaniMapSync(projectId)
      .then((s) => {
        setStatus(s)
        setProgress((p) => p ?? { done: 0, total: 0 })
      })
      .catch((e) => setError(errorText(e)))
  }

  const clusters = useMemo(() => [...(view?.clusters ?? [])].sort((a, b) => b.size - a.size || a.id - b.id), [view])
  const openCard = open === null ? null : (clusters.find((c) => c.id === open) ?? null)
  // The picture: every group collapsed to a dot; with a group open, its files.
  const drawing = useMemo((): { dots: PicDot[]; lines: PicLine[]; label: string; files: boolean } => {
    if (open !== null && detail) {
      return {
        dots: detail.files.map((f) => {
          const area = areaOf(f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : 'project folder')
          return { id: f.path, name: f.path.slice(f.path.lastIndexOf('/') + 1), sub: f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '', area, x: f.x, y: f.y, ...(typeof f.r === 'number' ? { r: f.r } : {}), ...(f.alone ? { alone: true } : {}), share: f.rank, files: 1, title: f.path }
        }),
        lines: detail.links.map((l) => ({ a: l.a, b: l.b, weight: l.confidence === 'extracted' ? 0.7 : 0.3 })),
        label: `The files of the group ${detail.cluster.label}`,
        files: true
      }
    }
    const shown = clusters.slice(0, 160)
    const ids = new Set(shown.map((c) => c.id))
    const heaviest = Math.max(...(view?.links ?? []).map((l) => l.weight), 1)
    return {
      dots: groupDots(shown),
      lines: (view?.links ?? []).filter((l) => ids.has(l.a) && ids.has(l.b)).map((l) => ({ a: String(l.a), b: String(l.b), weight: l.weight / heaviest })),
      label: 'The project’s groups of files',
      files: false
    }
  }, [clusters, view, open, detail])
  // The cards and the key colour by the groups' project areas, the same as the groups picture (with a group open too).
  const colours = useMemo(() => areaColours(groupDots(clusters.slice(0, 160))), [clusters])
  const fileColours = useMemo(() => (drawing.files ? areaColours(drawing.dots) : colours), [drawing, colours])
  const topRank = useMemo(() => clusters.reduce((m, c) => Math.max(m, c.rank), 0) || 1, [clusters])
  const topReferrers = Math.max(1, ...(view?.gods ?? []).map((g) => g.referrers))

  // The AI-reading switch: remembered; while on and the tab in view, the window asks to hear this project's reads
  // (and says so again each minute). Off or hidden, it stops asking at once.
  const setAi = (on: boolean) => {
    setAiOn(on)
    try {
      localStorage.setItem(AI_KEY, on ? '1' : '0')
    } catch {
      // a window with no store: the switch still works for this visit
    }
  }
  const listening = aiOn && visible && !!view && view.clusters.length > 0
  useEffect(() => {
    if (!listening) return
    const watch = (on: boolean) => void api.evaniMapReadsWatch?.(projectId, on)?.catch?.(() => undefined)
    watch(true)
    const again = setInterval(() => watch(true), 60_000)
    return () => {
      clearInterval(again)
      watch(false)
    }
  }, [listening, projectId])
  const subscribeReads = useCallback((cb: (items: MapReadItem[]) => void) => api.onEvaniMapReads?.((id: string, items: MapReadItem[]) => id === projectId && Array.isArray(items) && cb(items)) ?? (() => undefined), [projectId])
  const dotOfRead = useCallback((item: MapReadItem): string | null => (open !== null && detail ? item.path : String(item.group)), [open, detail])

  const state = status?.state ?? 'none'
  const reading = state === 'reading' || (state === 'none' && !!progress)
  const ready = !!view && view.clusters.length > 0
  const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : null
  const candidates: MapNodeRef[] = answer && !answer.answer.ok ? (answer.answer.reason === 'ambiguous' ? answer.answer.candidates : (answer.answer.suggestions ?? [])) : []

  return (
    <div className="emap-panel" ref={panelRef} data-testid="emap-panel" data-state={state}>
      <header className="emap-top">
        <div className="emap-brand">
          <h2>Evani.Map</h2>
          <p title="What this project is made of and what uses what. Helpers ask the same map before they search.">What this project is made of, and what uses what</p>
        </div>
        <div className="emap-state" data-testid="emap-state">
          {status && state === 'ready' && (
            <span className="emap-facts" title={statusText(status)}>
              <b>{count(status.files)}</b> files · <b>{count(status.nodes)}</b> things · <b>{count(status.edges)}</b> links · <b>{count(status.clusters)}</b> groups
              <span className="muted"> · read {agoText(status.updatedAt, now)}</span>
            </span>
          )}
          {state === 'off' && <span className="muted">Switched off in Settings</span>}
          {state === 'failed' && <span className="emap-bad" title={status?.error}>Could not read this project{status?.error ? `: ${status.error}` : ''}</span>}
          {state === 'none' && !reading && <span className="muted">Not read yet</span>}
          {reading && <span className="muted">Reading this project{progress && progress.total ? `: ${count(progress.done)} of ${count(progress.total)} files` : '…'}</span>}
          <button type="button" className="emap-update" onClick={update} disabled={state === 'off' || reading} title="Read the project again now. Only what changed is read." data-testid="emap-update">
            Update now
          </button>
        </div>
      </header>
      {reading && (
        <div className="emap-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-label="Reading the project">
          <span style={{ width: `${pct ?? 8}%` }} />
        </div>
      )}
      {error && <p className="emap-bad emap-line">{error}</p>}

      <form
        className="emap-ask"
        onSubmit={(e) => {
          e.preventDefault()
          askBox()
        }}
      >
        <span className="emap-q">
          <Dictate>
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="A file or a name, e.g. src/main/store.ts or saveProject" aria-label="A file or a name to ask the map about" disabled={state === 'off'} data-testid="emap-q" />
          </Dictate>
        </span>
        <div className="emap-kinds" role="radiogroup" aria-label="What to ask">
          {ASK_KINDS.map((k) => (
            <button key={k.id} type="button" role="radio" aria-checked={kind === k.id} className={kind === k.id ? 'on' : ''} onClick={() => setKind(k.id)} title={k.hint}>
              {k.label}
            </button>
          ))}
        </div>
        <button type="submit" className="emap-go" disabled={!q.trim() || asking || state === 'off'} data-testid="emap-ask">
          Ask
        </button>
      </form>

      {(answer || asking) && (
        <section className="emap-answer" data-testid="emap-answer" aria-live="polite">
          <div className="emap-answer-head">
            <h3 title={answer?.title}>{asking ? 'Asking the map…' : answer?.title}</h3>
            <button type="button" className="link" onClick={() => setAnswer(null)}>
              Close
            </button>
          </div>
          {answer && <pre className="emap-answer-text">{answer.answer.ok ? mapAnswerText(answer.answer) : answer.answer.text}</pre>}
          {candidates.length > 0 && (
            <ul className="emap-picks">
              {candidates.slice(0, 24).map((c) => (
                <li key={c.key}>
                  <button type="button" onClick={() => ask(`${ASK_KINDS.find((k) => k.id === kind)!.label}: ${c.key}`, { query: kind, target: c.key })} title={c.key}>
                    <span className="emap-pick-key">{c.key}</span>
                    <span className="muted"> {c.kind}{c.line ? `, line ${c.line}` : ''}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {!ready && !reading && state !== 'off' && state !== 'failed' && <p className="emap-empty muted">{status ? 'The map has nothing to show yet. Press Update now to read this project.' : 'Opening the map…'}</p>}
      {!ready && reading && <p className="emap-empty muted">The first read of a big project takes a minute or two. It runs in the background at low priority; you can leave this tab.</p>}

      {ready && view && (
        <>
          <div className="emap-main">
            <section className="emap-stage" aria-label="The picture" data-ai={aiOn ? 'on' : 'off'}>
              <div className="emap-stage-head">
                <div className="emap-stage-title">
                  <h3 title={openCard ? openCard.label : undefined}>{openCard ? openCard.label : 'Groups of files that belong together'}</h3>
                  <p className="emap-say">
                    {openCard
                      ? 'Each dot is one file of this group. Bigger means more of the project leans on it. A line means the two files use each other.'
                      : 'Each dot is a group of files that belong together. Bigger means more of the project leans on it. A line means the two groups use each other.'}
                  </p>
                </div>
                <div className="emap-stage-tools">
                  <button type="button" role="switch" aria-checked={aiOn} className={`emap-switch${aiOn ? ' on' : ''}`} onClick={() => setAi(!aiOn)} title="Show, live, where the project's helpers are reading files right now" data-testid="emap-ai">
                    <span className="emap-switch-track" aria-hidden="true">
                      <span className="emap-switch-knob" />
                    </span>
                    AI reading
                  </button>
                  {openCard ? (
                    <button type="button" className="emap-back" onClick={() => openCluster(null)} data-testid="emap-back">
                      ← All groups
                    </button>
                  ) : (
                    <span className="muted emap-hint">Click a dot or a card to open a group</span>
                  )}
                </div>
              </div>
              <div className="emap-stage-body">
                <EvaniMapPicture
                  dots={drawing.dots}
                  lines={drawing.lines}
                  label={drawing.label}
                  colours={fileColours}
                  aiOn={aiOn}
                  visible={visible}
                  subscribeReads={subscribeReads}
                  dotOfRead={dotOfRead}
                  onPick={(id) => (open === null ? openCluster(Number(id)) : ask(`What is it: ${id}`, { query: 'explain', target: id }))}
                  onMenu={(id, box) => {
                    const c = open === null ? clusters.find((x) => String(x.id) === id) : null
                    const target: MapWhatTarget | null = open === null ? (c ? { kind: 'group', id: c.id, label: c.label } : null) : { kind: 'thing', key: id, name: id.slice(id.lastIndexOf('/') + 1) }
                    if (target) whatMenu(target, box, box, document.querySelector<HTMLElement>('[data-testid=emap-picture] canvas'))
                  }}
                />
                <MapKey colours={fileColours} aiOn={aiOn} files={drawing.files} />
              </div>
            </section>
            <aside className="emap-side">
              <section>
                <h3>Most connected</h3>
                <p className="emap-side-note">What the most files use, and how many</p>
                {view.gods.length ? (
                  <ol className="emap-gods">
                    {view.gods.map((g, i) => (
                      <li key={g.key}>
                        <button type="button" onClick={() => ask(`Who uses it: ${g.key}`, { query: 'references', target: g.key })} {...whatOn(() => ({ kind: 'thing', key: g.key, name: g.name }))} title={`${g.key}: ${g.referrers} files use it. Click to see which.`}>
                          <span className="emap-god-place" aria-hidden="true">
                            {i + 1}
                          </span>
                          <span className="emap-god-name">{g.name}</span>
                          <span className="emap-god-n">{count(g.referrers)}</span>
                          <span className="emap-god-bar" aria-hidden="true">
                            <span style={{ width: `${Math.max(3, Math.round((g.referrers / topReferrers) * 100))}%` }} />
                          </span>
                        </button>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="muted">Nothing yet.</p>
                )}
              </section>
              <section>
                <h3>Questions to ask</h3>
                <p className="emap-side-note">Click one for its answer</p>
                {view.questions.length ? (
                  <ul className="emap-questions">
                    {view.questions.map((text) => {
                      const { words, query } = questionOf(text)
                      return (
                        <li key={text}>
                          {query ? (
                            <button type="button" onClick={() => ask(words, query)} title="Ask the map">
                              <span className="emap-q-words">{words}</span>
                            </button>
                          ) : (
                            <span>{words}</span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="muted">Nothing yet.</p>
                )}
              </section>
            </aside>
          </div>

          <section className="emap-groups" aria-label="Groups">
            <div className="emap-groups-head">
              <h3>{count(clusters.length)} groups</h3>
              <span className="muted">The biggest first. A group’s share is how much of the project leans on it.</span>
            </div>
            <ul className="emap-cards" data-testid="emap-cards">
              {clusters.slice(0, 120).map((c) => {
                const isOpen = c.id === open
                const hue = colours.get(areaOf(c.label))
                const tint = hue === undefined ? undefined : { ['--hue' as string]: String(hue) }
                return (
                  <li key={c.id} className={`emap-card${isOpen ? ' open' : ''}`} data-testid={`emap-card-${c.id}`}>
                    <button type="button" className="emap-card-head" onClick={() => openCluster(isOpen ? null : c.id)} {...whatOn(() => ({ kind: 'group', id: c.id, label: c.label }))} aria-expanded={isOpen} title={`${c.label}: ${c.size} files. Click to ${isOpen ? 'close' : 'open'}.`}>
                      <span className={`emap-card-swatch${hue === undefined ? ' other' : ''}`} style={tint} aria-hidden="true" />
                      <span className="emap-card-name">{c.label}</span>
                      <span className="emap-card-size">{count(c.size)} files</span>
                      <span className="emap-card-rank" title="Its share of what the project leans on">{share(c.rank)}</span>
                    </button>
                    <div className={`emap-card-share${hue === undefined ? ' other' : ''}`} style={tint} aria-hidden="true">
                      <span style={{ width: `${Math.max(2, Math.round(Math.sqrt(c.rank / topRank) * 100))}%` }} />
                    </div>
                    {!isOpen && (
                      <p className="emap-card-top muted" title={c.top.join('\n')}>
                        {c.top.slice(0, 3).map((p) => p.slice(p.lastIndexOf('/') + 1)).join(' · ') || 'No files'}
                      </p>
                    )}
                    {isOpen && (
                      <div className="emap-files" data-testid="emap-files">
                        {!detail && <p className="muted">Opening…</p>}
                        {detail && (
                          <>
                            {detail.cluster.links && detail.cluster.links.length > 0 && (
                              <p className="emap-linked muted" title={detail.cluster.links.map((l) => l.label).join(', ')}>
                                Linked most to: {detail.cluster.links.slice(0, 4).map((l) => l.label).join(', ')}
                              </p>
                            )}
                            <ul>
                              {detail.files.map((f) => (
                                <li key={f.path}>
                                  <button type="button" onClick={() => ask(`What is it: ${f.path}`, { query: 'explain', target: f.path })} title={`${f.path}: ${f.in} files use it, it uses ${f.out}. Click to ask the map about it.`}>
                                    <span className="emap-file-path">{f.path}</span>
                                    <span className="emap-file-n muted">
                                      used by {count(f.in)} · uses {count(f.out)}
                                    </span>
                                  </button>
                                </li>
                              ))}
                            </ul>
                            {detail.total > detail.shown && <p className="muted">… and {count(detail.total - detail.shown)} more files in this group.</p>}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {clusters.length > 120 && <p className="muted emap-line">… and {count(clusters.length - 120)} smaller groups.</p>}
          </section>
        </>
      )}
      {menu &&
        createPortal(
        <WhatMenu
          at={menu.at}
          onClose={closeMenu}
          onPick={() => {
            setMenu(null)
            setPop({ target: menu.target, item: menu.item, back: menu.back, n: ++popN.current })
          }}
        />,
          layer()
        )}
      {pop && createPortal(<WhatPopup key={pop.n} projectId={projectId} target={pop.target} anchor={pop.item} onClose={closePop} />, layer())}
    </div>
  )
}
