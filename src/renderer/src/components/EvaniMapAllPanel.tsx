// Evani.Map across every project (docs/evani-map.md, "Every project"; src/shared/evaniMapAll.ts): EVANI AI's map tab.
// Opened from the top-level EVANI AI the map covers every project Evani.App knows about, open or not, as one map
// grouped by project (the owner's words: "One map, grouped by project"). A project's own map tab is EvaniMapPanel.tsx.
//   top     the totals added up across the projects that are read, how many are read, "Update now" for every project
//           (queued, one at a time), and the ask box, for every project or one picked
//   picture every project in a labelled box of its own with its biggest groups as dots (coloured by project); a project
//           not read yet, or whose folder is gone, is an empty box that says so. A click on a dot opens that group: the
//           picture then shows its files
//   side    "Most connected" and "Questions to ask" across the projects, each line naming its project
//   groups  one section per project: its name, its totals and its state (with its own Update now), then its group cards
// The list comes at once; each project's summary arrives on its own as its saved map is looked at (src/main/
// evaniMapAllCore.ts), and is added where it belongs: nothing moves as the others come in. Every dot, card, row and
// answer carries its project (dot ids "<project id>:<group id>", data-project on the rest), and a right-click's "What is
// this?" (EvaniMapWhat.tsx) asks that project's own AI about it. Read-only but Update now.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { mapAnswerText, type MapAnswer, type MapClusterDetail, type MapNodeRef, type MapQuery, type MapReadItem } from '../../../shared/evaniMap'
import { allProjectsLayout, allTotals, parseProjectDotId, projectDotId, projectStateWords, type MapProjectSummary } from '../../../shared/evaniMapAll'
import { areaOf } from '../../../shared/evaniMapLayout'
import Dictate from './Dictate'
import EvaniMapPicture, { areaColours, shareText, type PicDot, type PicLine, type PicRegion } from './EvaniMapPicture'
import { questionOf } from './EvaniMapPanel'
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
const CARDS_PER_PROJECT = 12
const count = (n: number): string => n.toLocaleString('en-US')
function agoText(at: number, now: number): string {
  if (!at) return 'never'
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86_400)} d ago`
}
const groupName = (label: string): string => {
  const k = label.indexOf(' · ')
  return k >= 0 ? label.slice(k + 3) : label
}
const AI_KEY = 'evani.map.aiReading'
const readAiSwitch = (): boolean => {
  try {
    return localStorage.getItem(AI_KEY) === '1'
  } catch {
    return false
  }
}

interface Answered {
  title: string
  answers: { projectId: string; name: string; answer: MapAnswer }[]
  query: MapQuery
}

export default function EvaniMapAllPanel({ visible }: { visible: boolean }) {
  const [order, setOrder] = useState<string[]>([])
  const [byId, setById] = useState<Map<string, MapProjectSummary>>(() => new Map())
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState<Map<string, { done: number; total: number }>>(() => new Map())
  const [error, setError] = useState('')
  const [open, setOpen] = useState<{ projectId: string; group: number } | null>(null)
  const [detail, setDetail] = useState<MapClusterDetail | null>(null)
  const [answer, setAnswer] = useState<Answered | null>(null)
  const [asking, setAsking] = useState(false)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<AskKind>('explain')
  const [scope, setScope] = useState('') // '' every project, else one project's id
  const [aiOn, setAiOn] = useState(readAiSwitch)
  const [now, setNow] = useState(() => Date.now())
  const seen = useRef(false)
  // "What is this?" (EvaniMapWhat.tsx), as in a project's own map, always asked of the project the thing belongs to.
  type WhatAt = { projectId: string; target: MapWhatTarget; item: PlaceBox; back: HTMLElement | null }
  const [menu, setMenu] = useState<(WhatAt & { at: PlaceBox }) | null>(null)
  const [pop, setPop] = useState<(WhatAt & { n: number }) | null>(null)
  const popN = useRef(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const layer = (): Element => panelRef.current?.closest('.app') ?? document.body
  const closeMenu = useCallback(() => setMenu(null), [])
  const closePop = useCallback(() => {
    setPop((had) => {
      if (had?.back) requestAnimationFrame(() => document.activeElement === document.body && had.back?.focus({ preventScroll: true }))
      return null
    })
  }, [])
  const whatOn = (projectId: string, target: () => MapWhatTarget) => ({
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const item = boxOf(e.currentTarget)
      setMenu({ projectId, target: target(), item, at: e.clientX || e.clientY ? pointBox(e.clientX, e.clientY) : item, back: e.currentTarget })
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (!isMenuKey(e)) return
      e.preventDefault()
      const item = boxOf(e.currentTarget)
      setMenu({ projectId, target: target(), item, at: item, back: e.currentTarget })
    }
  })

  const take = useCallback((s: MapProjectSummary) => {
    setById((had) => {
      const next = new Map(had)
      next.set(s.projectId, s)
      return next
    })
    if (s.state !== 'reading')
      setProgress((had) => {
        if (!had.has(s.projectId)) return had
        const next = new Map(had)
        next.delete(s.projectId)
        return next
      })
  }, [])
  const load = useCallback(() => {
    api
      .evaniMapAll()
      .then((st) => {
        setNow(Date.now())
        setOrder(st.projects.map((p) => p.projectId))
        setById(new Map(st.projects.map((p) => [p.projectId, p])))
        setLoading(st.loading || st.projects.some((p) => p.state === 'loading'))
        setError('')
      })
      .catch((e) => setError(errorText(e)))
  }, [])
  // Nothing is asked until the tab is first looked at; each time it comes back into view the list is asked again
  // (a project's saved map that has not changed is not sent again).
  useEffect(() => {
    if (!visible) return
    seen.current = true
    load()
  }, [visible, load])
  useEffect(() => api.onEvaniMapAllProject((s: MapProjectSummary) => seen.current && s && typeof s.projectId === 'string' && take(s)), [take])
  useEffect(
    () =>
      api.onEvaniMapAllDone(() => {
        setLoading(false)
        setNow(Date.now())
      }),
    []
  )
  // A project being read (Update now) counts up on its own line.
  useEffect(
    () =>
      api.onEvaniMap((id, u) => {
        if (!seen.current || u.event !== 'progress') return
        setProgress((had) => new Map(had).set(id, { done: u.done ?? 0, total: u.total ?? 0 }))
      }),
    []
  )

  const list = useMemo(() => order.map((id) => byId.get(id)).filter((p): p is MapProjectSummary => !!p), [order, byId])
  const nameOf = useCallback((id: string) => byId.get(id)?.name ?? id, [byId])
  const totals = useMemo(() => allTotals(list), [list])
  const arrived = list.filter((p) => p.state !== 'loading').length
  const ready = list.filter((p) => p.state === 'ready' || (p.state === 'reading' && p.groups.length))

  const openGroup = useCallback((projectId: string, group: number | null) => {
    setDetail(null)
    if (group === null) return setOpen(null)
    setOpen({ projectId, group })
    api
      .evaniMapAllCluster(projectId, group)
      .then((d) => setDetail((had) => (d && d.cluster.id === group ? d : had)))
      .catch((e) => setError(errorText(e)))
  }, [])
  const ask = useCallback((title: string, query: MapQuery, projectId?: string) => {
    setAsking(true)
    setAnswer(null)
    api
      .evaniMapAllAsk(query, projectId || undefined)
      .then((answers) => setAnswer({ title, answers, query }))
      .catch((e) => setError(errorText(e)))
      .finally(() => setAsking(false))
  }, [])
  const askBox = () => {
    const target = q.trim()
    if (!target) return
    const where = scope ? ` in ${nameOf(scope)}` : ' in every project'
    ask(`${ASK_KINDS.find((k) => k.id === kind)!.label}: ${target}${where}`, { query: kind, target }, scope || undefined)
  }
  const update = (projectId: string | null) => {
    setError('')
    api
      .evaniMapAllSync(projectId)
      .then((st) => {
        for (const p of st.projects) if (p.state === 'reading') take(p)
      })
      .catch((e) => setError(errorText(e)))
  }

  // ---- The picture ----
  const layout = useMemo(() => allProjectsLayout(list), [list])
  const openCard = open ? (byId.get(open.projectId)?.groups.find((g) => g.id === open.group) ?? null) : null
  const drawing = useMemo((): { dots: PicDot[]; lines: PicLine[]; regions?: PicRegion[]; label: string; files: boolean } => {
    if (open && detail) {
      const project = nameOf(open.projectId)
      return {
        dots: detail.files.map((f) => {
          const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : 'project folder'
          return { id: f.path, name: f.path.slice(f.path.lastIndexOf('/') + 1), sub: dir, area: areaOf(dir), x: f.x, y: f.y, ...(typeof f.r === 'number' ? { r: f.r } : {}), ...(f.alone ? { alone: true } : {}), share: f.rank, files: 1, title: `${project}: ${f.path}` }
        }),
        lines: detail.links.map((l) => ({ a: l.a, b: l.b, weight: l.confidence === 'extracted' ? 0.7 : 0.3 })),
        label: `The files of the group ${detail.cluster.label} in ${project}`,
        files: true
      }
    }
    const dots: PicDot[] = layout.dots.map((d) => {
      const project = nameOf(d.projectId)
      return { id: d.id, name: groupName(d.group.label), sub: project, area: project, x: d.x, y: d.y, r: d.r, share: d.group.rank, files: d.group.size, title: `${project}: ${d.group.label}` }
    })
    const lines: PicLine[] = []
    for (const p of list) {
      const heaviest = Math.max(1, ...p.links.map((l) => l.weight))
      for (const l of p.links) lines.push({ a: projectDotId(p.projectId, l.a), b: projectDotId(p.projectId, l.b), weight: l.weight / heaviest })
    }
    const regions: PicRegion[] = layout.regions.map((r) => ({ id: r.projectId, label: r.label, ...(r.note ? { note: r.note } : {}), x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }))
    return { dots, lines, regions, label: 'Every project’s groups of files, grouped by project', files: false }
  }, [open, detail, layout, list, nameOf])
  // Groups are coloured by their project (the cards and the key too); an open group's files by their folder.
  const colours = useMemo(() => areaColours(layout.dots.map((d) => ({ area: nameOf(d.projectId), share: d.group.rank }))), [layout, nameOf])
  const picColours = useMemo(() => (drawing.files ? areaColours(drawing.dots) : colours), [drawing, colours])

  // ---- AI reading: every read project's helpers, each spark on its own project's group ----
  const setAi = (on: boolean) => {
    setAiOn(on)
    try {
      localStorage.setItem(AI_KEY, on ? '1' : '0')
    } catch {
      // the switch still works for this visit
    }
  }
  const watchIds = useMemo(() => ready.map((p) => p.projectId).join('\n'), [ready])
  const listening = aiOn && visible && !!watchIds
  useEffect(() => {
    if (!listening) return
    const ids = watchIds.split('\n')
    const watch = (on: boolean) => ids.forEach((id) => void api.evaniMapReadsWatch?.(id, on)?.catch?.(() => undefined))
    watch(true)
    const again = setInterval(() => watch(true), 60_000)
    return () => {
      clearInterval(again)
      watch(false)
    }
  }, [listening, watchIds])
  const subscribeReads = useCallback(
    (cb: (items: MapReadItem[]) => void) =>
      api.onEvaniMapReads?.((id: string, items: MapReadItem[]) => Array.isArray(items) && cb(items.map((it) => ({ ...it, project: id }) as MapReadItem & { project: string }))) ?? (() => undefined),
    []
  )
  const dotOfRead = useCallback(
    (item: MapReadItem): string | null => {
      const project = (item as MapReadItem & { project?: string }).project
      if (!project) return null
      if (open && detail) return project === open.projectId ? item.path : null
      return projectDotId(project, item.group)
    },
    [open, detail]
  )

  // ---- Lists across the projects ----
  const gods = useMemo(
    () =>
      ready
        .flatMap((p) => p.gods.map((g) => ({ ...g, projectId: p.projectId })))
        .sort((a, b) => b.referrers - a.referrers)
        .slice(0, 10),
    [ready]
  )
  const topReferrers = Math.max(1, ...gods.map((g) => g.referrers))
  const questions = useMemo(() => ready.flatMap((p) => p.questions.slice(0, 1).map((text) => ({ text, projectId: p.projectId }))).slice(0, 8), [ready])
  const topRank = useMemo(() => new Map(list.map((p) => [p.projectId, p.groups.reduce((m, g) => Math.max(m, g.rank), 0) || 1])), [list])

  const everyOff = list.length > 0 && list.every((p) => p.state === 'off')
  const busy = loading || list.some((p) => p.state === 'loading')

  return (
    <div className="emap-panel emap-all" ref={panelRef} data-testid="emap-all" data-state={everyOff ? 'off' : busy ? 'loading' : 'ready'}>
      <header className="emap-top">
        <div className="emap-brand">
          <h2>Evani.Map</h2>
          <p title="Every project Evani.App knows about, each in its own group: what it is made of and what uses what.">Every project: what each is made of, and what uses what</p>
        </div>
        <div className="emap-state" data-testid="emap-state">
          {list.length > 0 && !everyOff && (
            <span className="emap-facts" title={`${totals.read} of ${totals.projects} projects read. The totals add up the projects that are read.`}>
              <b>{count(totals.projects)}</b> projects ({count(totals.read)} read) · <b>{count(totals.files)}</b> files · <b>{count(totals.nodes)}</b> things · <b>{count(totals.edges)}</b> links · <b>{count(totals.clusters)}</b> groups
              <span className="muted"> · read {agoText(totals.updatedAt, now)}</span>
            </span>
          )}
          {everyOff && <span className="muted">Switched off in Settings</span>}
          {busy && list.length > 0 && <span className="muted">Opening the maps: {count(arrived)} of {count(list.length)}</span>}
          <button type="button" className="emap-update" onClick={() => update(null)} disabled={everyOff || !list.length} title="Read every project again, one after another, at low priority. Only what changed is read." data-testid="emap-update">
            Update now
          </button>
        </div>
      </header>
      {busy && list.length > 0 && (
        <div className="emap-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((arrived / list.length) * 100)} aria-label="Opening every project's map">
          <span style={{ width: `${Math.max(8, Math.round((arrived / list.length) * 100))}%` }} />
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
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="A file or a name, e.g. src/main/store.ts or saveProject" aria-label="A file or a name to ask the map about" disabled={everyOff} data-testid="emap-q" />
          </Dictate>
        </span>
        <select className="emap-all-scope" value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Which project to ask" title={scope ? nameOf(scope) : 'Every project that is read'} data-testid="emap-scope">
          <option value="">Every project</option>
          {ready.map((p) => (
            <option key={p.projectId} value={p.projectId}>
              {p.name}
            </option>
          ))}
        </select>
        <div className="emap-kinds" role="radiogroup" aria-label="What to ask">
          {ASK_KINDS.map((k) => (
            <button key={k.id} type="button" role="radio" aria-checked={kind === k.id} className={kind === k.id ? 'on' : ''} onClick={() => setKind(k.id)} title={k.hint}>
              {k.label}
            </button>
          ))}
        </div>
        <button type="submit" className="emap-go" disabled={!q.trim() || asking || everyOff} data-testid="emap-ask">
          Ask
        </button>
      </form>

      {(answer || asking) && (
        <section className="emap-answer" data-testid="emap-answer" aria-live="polite">
          <div className="emap-answer-head">
            <h3 title={answer?.title}>{asking ? 'Asking the maps…' : answer?.title}</h3>
            <button type="button" className="link" onClick={() => setAnswer(null)}>
              Close
            </button>
          </div>
          {answer && !answer.answers.length && <p className="muted">No project’s map knows it.</p>}
          {answer?.answers.map(({ projectId, name, answer: a }) => {
            const picks: MapNodeRef[] = !a.ok ? (a.reason === 'ambiguous' ? a.candidates : (a.suggestions ?? [])) : []
            return (
              <div key={projectId} className="emap-all-answer" data-project={projectId}>
                <h4 className="emap-all-tag" title={name}>
                  {name}
                </h4>
                <pre className="emap-answer-text">{a.ok ? mapAnswerText(a) : a.text}</pre>
                {picks.length > 0 && (
                  <ul className="emap-picks">
                    {picks.slice(0, 24).map((c) => (
                      <li key={c.key}>
                        <button type="button" onClick={() => ask(`${ASK_KINDS.find((k) => k.id === kind)!.label}: ${c.key} in ${name}`, { ...answer.query, target: c.key }, projectId)} title={`${name}: ${c.key}`} data-project={projectId}>
                          <span className="emap-pick-key">{c.key}</span>
                          <span className="muted"> {c.kind}{c.line ? `, line ${c.line}` : ''}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          })}
        </section>
      )}

      {!list.length && !error && <p className="emap-empty muted">{seen.current ? 'Opening the maps…' : 'Opening the map…'}</p>}

      {list.length > 0 && !everyOff && (
        <>
          <div className="emap-main">
            <section className="emap-stage" aria-label="The picture" data-ai={aiOn ? 'on' : 'off'}>
              <div className="emap-stage-head">
                <div className="emap-stage-title">
                  <h3 title={openCard && open ? `${nameOf(open.projectId)}: ${openCard.label}` : undefined}>{openCard && open ? `${openCard.label} · ${nameOf(open.projectId)}` : 'Every project, grouped by project'}</h3>
                  <p className="emap-say">
                    {openCard
                      ? 'Each dot is one file of this group. Bigger means more of its project leans on it. A line means the two files use each other.'
                      : 'Each box is one project; each dot in it is a group of its files. Bigger means more of that project leans on it. A line means the two groups use each other.'}
                  </p>
                </div>
                <div className="emap-stage-tools">
                  <button type="button" role="switch" aria-checked={aiOn} className={`emap-switch${aiOn ? ' on' : ''}`} onClick={() => setAi(!aiOn)} title="Show, live, where the projects' helpers are reading files right now" data-testid="emap-ai">
                    <span className="emap-switch-track" aria-hidden="true">
                      <span className="emap-switch-knob" />
                    </span>
                    AI reading
                  </button>
                  {open ? (
                    <button type="button" className="emap-back" onClick={() => openGroup('', null)} data-testid="emap-back">
                      ← Every project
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
                  regions={drawing.regions}
                  label={drawing.label}
                  colours={picColours}
                  aiOn={aiOn}
                  visible={visible}
                  subscribeReads={subscribeReads}
                  dotOfRead={dotOfRead}
                  onPick={(id) => {
                    if (open) return ask(`What is it: ${id} in ${nameOf(open.projectId)}`, { query: 'explain', target: id }, open.projectId)
                    const at = parseProjectDotId(id)
                    if (at) openGroup(at.projectId, at.group)
                  }}
                  onMenu={(id, box) => {
                    const back = document.querySelector<HTMLElement>('.emap-all [data-testid=emap-picture] canvas')
                    if (open) return setMenu({ projectId: open.projectId, target: { kind: 'thing', key: id, name: id.slice(id.lastIndexOf('/') + 1) }, item: box, at: box, back })
                    const at = parseProjectDotId(id)
                    const g = at ? byId.get(at.projectId)?.groups.find((x) => x.id === at.group) : undefined
                    if (at && g) setMenu({ projectId: at.projectId, target: { kind: 'group', id: g.id, label: g.label }, item: box, at: box, back })
                  }}
                />
                <div className="emap-key" aria-label="What the picture shows" data-testid="emap-key">
                  <div className="emap-key-row">
                    <span className="emap-key-dots" aria-hidden="true">
                      <i style={{ width: 8, height: 8 }} />
                      <i style={{ width: 13, height: 13 }} />
                      <i style={{ width: 19, height: 19 }} />
                    </span>
                    <span>
                      <b>Size</b>: how much of its project leans on it: a little, some, a lot
                    </span>
                  </div>
                  <div className="emap-key-row">
                    <svg className="emap-key-line" viewBox="0 0 30 12" aria-hidden="true">
                      <path d="M2 10 Q15 0 28 10" />
                    </svg>
                    <span>
                      <b>Line</b>: the two {drawing.files ? 'files' : 'groups'} use each other (strongest shown)
                    </span>
                  </div>
                  {!drawing.files && colours.size > 0 && (
                    <div className="emap-key-areas" aria-label="Colours: the project">
                      {[...colours].map(([project, hue]) => (
                        <span key={project} className="emap-chip" title={`Groups of ${project}`}>
                          <i style={{ ['--hue' as string]: String(hue) }} aria-hidden="true" />
                          {project}
                        </span>
                      ))}
                      {list.length > colours.size && (
                        <span className="emap-chip" title="The other projects (each in its own box)">
                          <i className="other" aria-hidden="true" />
                          other projects
                        </span>
                      )}
                    </div>
                  )}
                  <p className="emap-key-note muted">Each project keeps to its own box: projects are separate, so no line joins two of them.</p>
                </div>
              </div>
            </section>
            <aside className="emap-side">
              <section>
                <h3>Most connected</h3>
                <p className="emap-side-note">What the most files use, in each project</p>
                {gods.length ? (
                  <ol className="emap-gods">
                    {gods.map((g, i) => (
                      <li key={`${g.projectId}:${g.key}`} data-project={g.projectId}>
                        <button type="button" onClick={() => ask(`Who uses it: ${g.key} in ${nameOf(g.projectId)}`, { query: 'references', target: g.key }, g.projectId)} {...whatOn(g.projectId, () => ({ kind: 'thing', key: g.key, name: g.name }))} title={`${nameOf(g.projectId)}: ${g.key}: ${g.referrers} files use it. Click to see which.`} data-project={g.projectId}>
                          <span className="emap-god-place" aria-hidden="true">
                            {i + 1}
                          </span>
                          <span className="emap-god-name">{g.name}</span>
                          <span className="emap-god-n">{count(g.referrers)}</span>
                          <span className="emap-all-god-project">{nameOf(g.projectId)}</span>
                          <span className="emap-god-bar" aria-hidden="true">
                            <span style={{ width: `${Math.max(3, Math.round((g.referrers / topReferrers) * 100))}%` }} />
                          </span>
                        </button>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="muted">{busy ? 'Opening the maps…' : 'Nothing yet.'}</p>
                )}
              </section>
              <section>
                <h3>Questions to ask</h3>
                <p className="emap-side-note">One from each project; click one for its answer</p>
                {questions.length ? (
                  <ul className="emap-questions">
                    {questions.map(({ text, projectId }) => {
                      const { words, query } = questionOf(text)
                      return (
                        <li key={`${projectId}:${text}`} data-project={projectId}>
                          {query ? (
                            <button type="button" onClick={() => ask(`${words} (${nameOf(projectId)})`, query, projectId)} title={`Ask ${nameOf(projectId)}’s map`} data-project={projectId}>
                              <span className="emap-q-words">
                                <span className="emap-all-tag-inline">{nameOf(projectId)}</span> {words}
                              </span>
                            </button>
                          ) : (
                            <span>
                              <span className="emap-all-tag-inline">{nameOf(projectId)}</span> {words}
                            </span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="muted">{busy ? 'Opening the maps…' : 'Nothing yet.'}</p>
                )}
              </section>
            </aside>
          </div>

          <section className="emap-groups" aria-label="Groups, by project">
            <div className="emap-groups-head">
              <h3>{count(list.length)} projects</h3>
              <span className="muted">Each project’s biggest groups first. A group’s share is how much of its project leans on it.</span>
            </div>
            {list.map((p) => {
              const prog = progress.get(p.projectId)
              const hue = colours.get(p.name)
              const tint = hue === undefined ? undefined : { ['--hue' as string]: String(hue) }
              const words = p.state === 'reading' && prog && prog.total ? `Reading: ${count(prog.done)} of ${count(prog.total)} files` : projectStateWords(p)
              const canUpdate = p.state !== 'missing' && p.state !== 'off' && p.state !== 'loading' && p.state !== 'reading'
              return (
                <section key={p.projectId} className="emap-all-proj" data-project={p.projectId} data-state={p.state} data-testid={`emap-proj-${p.projectId}`}>
                  <div className="emap-all-proj-head">
                    <span className={`emap-card-swatch${hue === undefined ? ' other' : ''}`} style={tint} aria-hidden="true" />
                    <h4 title={p.name}>{p.name}</h4>
                    {p.state === 'ready' || (p.state === 'reading' && p.groups.length) ? (
                      <span className="muted emap-all-proj-facts" title={`${p.name}: ${count(p.files)} files, ${count(p.nodes)} things, ${count(p.edges)} links, ${count(p.clusters)} groups; read ${agoText(p.updatedAt, now)}`}>
                        {count(p.files)} files · {count(p.clusters)} groups · read {agoText(p.updatedAt, now)}
                        {p.state === 'reading' ? ` · ${words}` : ''}
                      </span>
                    ) : (
                      <span className={`emap-all-proj-facts ${p.state === 'failed' || p.state === 'missing' ? 'emap-bad' : 'muted'}`} title={words}>
                        {words}
                      </span>
                    )}
                    {canUpdate && (
                      <button type="button" className="emap-update" onClick={() => update(p.projectId)} title={`Read ${p.name} again now, at low priority. Only what changed is read.`} data-testid={`emap-update-${p.projectId}`}>
                        Update now
                      </button>
                    )}
                  </div>
                  {p.groups.length > 0 && (
                    <ul className="emap-cards">
                      {p.groups.slice(0, CARDS_PER_PROJECT).map((c) => {
                        const isOpen = !!open && open.projectId === p.projectId && open.group === c.id
                        const top = topRank.get(p.projectId) ?? 1
                        return (
                          <li key={c.id} className={`emap-card${isOpen ? ' open' : ''}`} data-project={p.projectId} data-testid={`emap-card-${p.projectId}-${c.id}`}>
                            <button type="button" className="emap-card-head" onClick={() => openGroup(p.projectId, isOpen ? null : c.id)} {...whatOn(p.projectId, () => ({ kind: 'group', id: c.id, label: c.label }))} aria-expanded={isOpen} title={`${p.name}: ${c.label}: ${c.size} files. Click to ${isOpen ? 'close' : 'open'}.`}>
                              <span className={`emap-card-swatch${hue === undefined ? ' other' : ''}`} style={tint} aria-hidden="true" />
                              <span className="emap-card-name">{c.label}</span>
                              <span className="emap-card-size">{count(c.size)} files</span>
                              <span className="emap-card-rank" title={`Its share of what ${p.name} leans on`}>
                                {shareText(c.rank)}
                              </span>
                            </button>
                            <div className={`emap-card-share${hue === undefined ? ' other' : ''}`} style={tint} aria-hidden="true">
                              <span style={{ width: `${Math.max(2, Math.round(Math.sqrt(c.rank / top) * 100))}%` }} />
                            </div>
                            {!isOpen && (
                              <p className="emap-card-top muted" title={c.top.join('\n')}>
                                {c.top.slice(0, 3).map((f) => f.slice(f.lastIndexOf('/') + 1)).join(' · ') || 'No files'}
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
                                        <li key={f.path} data-project={p.projectId}>
                                          <button type="button" onClick={() => ask(`What is it: ${f.path} in ${p.name}`, { query: 'explain', target: f.path }, p.projectId)} title={`${p.name}: ${f.path}: ${f.in} files use it, it uses ${f.out}. Click to ask the map about it.`} data-project={p.projectId}>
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
                  )}
                  {p.clusters > Math.min(p.groups.length, CARDS_PER_PROJECT) && p.groups.length > 0 && (
                    <p className="muted emap-line">… and {count(p.clusters - Math.min(p.groups.length, CARDS_PER_PROJECT))} smaller groups. Open {p.name} for its full map.</p>
                  )}
                </section>
              )
            })}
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
              setPop({ projectId: menu.projectId, target: menu.target, item: menu.item, back: menu.back, n: ++popN.current })
            }}
          />,
          layer()
        )}
      {pop && createPortal(<WhatPopup key={pop.n} projectId={pop.projectId} target={pop.target} anchor={pop.item} onClose={closePop} />, layer())}
    </div>
  )
}
