// The list of the Disk clean-up tab (EVANI AI's, DiskAllProjectsPanel.tsx): filter tabs, a search box, "Group by", the
// items grouped, and beside them a short "What happens". For looking only (the owner, 9 Dec 2026: "I don't want it to
// ask me at all"): no tick boxes, no Select all, no Delete buttons, no confirm. "Clean up now" in the header removes
// everything marked Remove; a row's Keep is the owner's own override, and Show in folder opens it in File Explorer.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ageText, bytesText, removableNow, type DiskItem } from '../../../shared/diskRetention'
import Dictate from './Dictate'
import {
  ADVICE_LABEL,
  GROUP_BYS,
  adviceOf,
  verdictWords,
  PROJECT_GROUP_BY,
  VIEWS,
  buildGroups,
  groupReason,
  safeToDelete,
  sizeSummary,
  type Advice,
  type DiskGroupBy,
  type DiskView,
  type ProjectOf,
  type ViewGroup,
  rankedOrder
} from '../../../shared/diskView'
import { Row } from './DiskRow'
import { PROJECT_GROUPS, barSegments, breakdownTotals, keepNowLabel, type ProjectBreakdown, type ProjectGroupId } from '../../../shared/diskProjects'
import { VERDICTS, type DiskVerdict } from '../../../shared/diskCategories'

const SHOWN = 300 // rows shown per group; the rest are counted
const countOf = (n: number, word: string): string => `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`

type Glyph = 'folder' | 'image' | 'layers' | 'box' | 'file' | 'drive' | 'check'
const GLYPHS: Record<Glyph, ReactNode> = {
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="m21 16-5-5-8 8" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3 9 5-9 5-9-5z" />
      <path d="m3 13 9 5 9-5" />
    </>
  ),
  box: (
    <>
      <path d="M3 8 12 3l9 5v8l-9 5-9-5z" />
      <path d="m3 8 9 5 9-5M12 13v8" />
    </>
  ),
  file: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </>
  ),
  drive: (
    <>
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M5 13 7 5h10l2 8M7 16.5h.01" />
    </>
  ),
  check: <path d="m5 12 4 4 10-10" />
}

function glyphOf(g: ViewGroup): Glyph {
  if (g.kind === 'shot') return 'image'
  if (g.kind === 'copy') return 'layers'
  if (g.kind === 'build' || g.kind === 'archive') return 'box'
  if (g.kind === 'tmp' || g.kind === 'cache') return 'file'
  if (g.kind === 'where') return 'drive'
  if (g.kind === 'advice') return 'check'
  return 'folder'
}

function Glyphs({ name }: { name: Glyph }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {GLYPHS[name]}
    </svg>
  )
}

const adviceMark = (a: Advice): string => (a === 'safe' ? '✓' : a === 'review' ? '?' : a === 'keep' ? '•' : '–')

// `note`: the whole verdict for its tooltip (a group: how many of each; a row: the reason and when a keep ends).
// `text`: its own words instead of the verdict's name (a project's row: what it holds, "170 GB safe to delete").
// (An older check's 'review' reads and looks as Keep for now: nothing on the screen waits for the owner's OK.)
export function AdviceBadge({ advice, note, text, stale }: { advice: Advice; note?: string; text?: string; stale?: boolean }) {
  const look = advice === 'review' ? 'keep' : advice
  return (
    <span className={`disk-advice ${look}${stale ? ' stale' : ''}`} data-advice={look} data-stale={stale || undefined} title={note || text || undefined}>
      <span aria-hidden="true">{adviceMark(advice)}</span> {text ?? ADVICE_LABEL[advice]}
    </span>
  )
}

// Where the list goes while its items are read: the column heads and a few grey rows, so the layout is all there at once.
function ListSkeleton({ note }: { note?: string }) {
  return (
    <div className="disk-skeleton" data-testid="disk-list-loading" role="status" aria-busy="true">
      <div className="disk-cols" aria-hidden="true">
        <span className="disk-col-box" />
        <span className="disk-col-name">Item</span>
        <span className="disk-col-count">Count</span>
        <span className="disk-col-size">Size</span>
        <span className="disk-col-oldest">Oldest</span>
        <span className="disk-col-advice">Recommendation</span>
      </div>
      <ul className="disk-groups-list" aria-hidden="true">
        {[0, 1, 2, 3].map((n) => (
          <li key={n} className="disk-skeleton-row">
            <span className="disk-skeleton-bar" style={{ width: `${62 - n * 9}%` }} />
            <span className="disk-skeleton-bar short" />
          </li>
        ))}
      </ul>
      <p className="muted disk-skeleton-note">{note ?? 'Reading the last check…'}</p>
    </div>
  )
}

// A group of its own that isn't made of the check's items (a tool's clean-up: DiskToolGroups.tsx), ranked in the list
// with the others by its risk and size (shared/diskView.ts rankedOrder) and drawn by itself.
export interface ListExtra {
  id: string
  advice: string // 'safe' | 'keep' …: where it ranks
  bytes: number
  search: string // what the search box matches
  node: ReactNode // its whole <li>
}

export interface DiskListProps {
  items: readonly DiskItem[]
  now: number
  checking: boolean
  stateKey?: string // what opened groups are remembered under (the project's id)
  // EVANI AI's all-projects view: every project's items in this one list, grouped by project to start with.
  projectOf?: ProjectOf
  // The items are still being read (the tab has just opened, or projects' lists are still arriving): placeholder rows
  // stand where the list goes, and `loadingNote` says what is still coming.
  loading?: boolean
  loadingNote?: string
  note?: ReactNode // anything the panel wants under the tabs (a hint)
  // A group card above is open (DiskParts.tsx GroupTiles): only its items, each with its path, recommendation and
  // reason, Show in folder and Keep. `onVerdict(null)` shows everything again (so does a tab).
  verdict?: DiskVerdict | null
  onVerdict?: (v: DiskVerdict | null) => void
  onReveal?: (id: string) => void
  onKeep?: (id: string, on: boolean) => void
  // "Review with AI" (DiskReviewAi.tsx): its button in the bar of an open Keep or Not made by Evani.App card, its
  // panel at the top of the side column, and the items it says could go marked (never ticked).
  onReviewAi?: (v: DiskVerdict) => void
  aiPanel?: ReactNode
  aiMarks?: ReadonlyMap<string, string>
  // All projects: each project's size as a share of the biggest (0..1), drawn as a bar on its row; undefined: no bar.
  groupBar?: (groupId: string) => number | undefined
  // All projects: one entry per scanned project with its space split into the four groups (shared/diskProjects.ts), most
  // freeable first. The Projects view draws a row for each from these figures alone, so a project shows its totals even
  // when its own item list is not held (it is read as the tab opens, or gone since the check). Left out: no such view.
  projects?: readonly ProjectBreakdown[]
  // Groups of their own (tool and system clean-ups), shown in Safe to delete and By type with no card open, ranked
  // with the rest.
  extra?: readonly ListExtra[]
  // What the check looked at in all (the "All projects" card), for the side card; left out: the list's own total.
  scannedBytes?: number
  // Evani.Map's notes by item id (docs/evani-map.md; none are passed since a project's own tab went, 2 Dec 2026): advice only.
  mapNotes?: Readonly<Record<string, import('../../../shared/evaniMap').MapCleanupNote>>
}

// The size bar on a project's row: it grows from the left to its share (CSS eases it; with "reduce motion" it jumps).
// Back to empty (a new check starting) it goes at once, never shrinking slowly from the last check's size.
function SizeBar({ share }: { share: number }) {
  const v = Math.min(1, Math.max(0, share))
  return (
    <span className="disk-group-bar" aria-hidden="true" data-share={v.toFixed(3)}>
      <span style={{ transform: `scaleX(${v})`, ...(v === 0 ? { transition: 'none' } : {}) }} />
    </span>
  )
}

// A project's row says what it holds, from the same figures as its bar: what Clean up now removes first, then Keep, then
// what Evani.App did not make.
const projectAdvice = (b: ProjectBreakdown): Advice => (b.parts.safe.bytes > 0 ? 'safe' : b.parts['keep-now'].bytes + b.parts['keep-good'].bytes > 0 ? 'keep' : 'not-ours')
const projectAdviceText = (b: ProjectBreakdown, a: Advice): string | undefined => (a === 'safe' ? `${bytesText(b.parts.safe.bytes)} to remove${b.noList ? ' at the last check' : ''}` : undefined)
// (A row with no list now: its figures are the last check's; a check lists its items again.)
const NO_LIST_NOTE = 'From the last check: this project’s items are not listed now (Evani.App restarted since). Check only lists them again and removes nothing; Clean up now lists them and removes what is marked Remove.'
const groupInfo = (id: ProjectGroupId) => PROJECT_GROUPS.find((g) => g.id === id)!

// A project's space as one bar split into the four groups, each segment in its group's colour. The bar is as long as the
// project's whole size is against the biggest project's (`share`: it starts empty when a check starts and grows with the
// project's size while the check walks, as the plain size bar did; CSS eases it, "reduce motion" jumps). With no groups
// yet (a check still walking) it is one plain bar. The words are beside it (ProjectFigures) and in the tooltip: a group is
// never told by its colour alone.
function ProjectBar({ b, share }: { b: ProjectBreakdown; share: number }) {
  const v = Math.min(1, Math.max(0, share))
  const { segments } = barSegments(b, 1)
  const words = PROJECT_GROUPS.filter((g) => b.parts[g.id].bytes > 0).map((g) => `${g.id === 'keep-now' ? keepNowLabel(b) : g.label} ${bytesText(b.parts[g.id].bytes)}`)
  return (
    <span className="disk-group-bar disk-pbar" role="img" aria-label={words.length ? words.join(', ') : 'Nothing listed'} data-share={v.toFixed(3)} data-testid="disk-project-bar">
      <span className="disk-pbar-fill" style={{ transform: `scaleX(${v})`, ...(v === 0 ? { transition: 'none' } : {}) }}>
        {segments.map((s) => (
          <span key={s.id} className="disk-pseg" data-group={s.id} style={{ flexGrow: Math.max(s.share, 0.0001) }} title={`${s.id === 'keep-now' ? keepNowLabel(b) : groupInfo(s.id).label}: ${bytesText(b.parts[s.id].bytes)}`} />
        ))}
      </span>
    </span>
  )
}

// Each group's size written out beside the bar (only the groups that hold something; the legend names all four).
function ProjectFigures({ b }: { b: ProjectBreakdown }) {
  if (!b.sorted) return <span className="disk-figs muted">Not sorted in the last check.</span>
  const shown = PROJECT_GROUPS.filter((g) => b.parts[g.id].bytes > 0)
  if (!shown.length) return <span className="disk-figs muted">Nothing listed.</span>
  return (
    <span className="disk-figs" data-testid="disk-project-figures">
      {shown.map((g) => (
        <span key={g.id} className="disk-fig" data-group={g.id} title={`${g.hint} ${b.parts[g.id].count.toLocaleString('en-GB')} item${b.parts[g.id].count === 1 ? '' : 's'}.${g.id === 'keep-now' && !b.split ? ' This check did not tell Keep for now from Keep for good: press Check again to see both.' : ''}`}>
          <i className="disk-swatch" data-group={g.id} aria-hidden="true" />
          {g.id === 'keep-now' ? keepNowLabel(b) : g.label} <b>{bytesText(b.parts[g.id].bytes)}</b>
        </span>
      ))}
    </span>
  )
}

// The legend above the Projects list: each colour, its words and what it adds up to over every project.
function ProjectLegend({ projects }: { projects: readonly ProjectBreakdown[] }) {
  const t = breakdownTotals(projects)
  return (
    <ul className="disk-legend" data-testid="disk-legend" aria-label="What the colours mean">
      {PROJECT_GROUPS.map((g) => (
        <li key={g.id} data-group={g.id} title={g.hint}>
          <i className="disk-swatch" data-group={g.id} aria-hidden="true" />
          <strong>{g.label}</strong>
          <span className="muted">{bytesText(t.parts[g.id].bytes)}</span>
        </li>
      ))}
    </ul>
  )
}

// Which groups are opened, kept per project outside the component: a check that is running (or one that has just
// replaced the record) makes the panel draw the list away and back, and without this every group snapped shut again.
const kept = new Map<string, { open: ReadonlySet<string>; full: ReadonlySet<string> }>()

export default function DiskList(p: DiskListProps) {
  const [view, setView] = useState<DiskView>(p.projects || p.projectOf ? 'projects' : 'suggested')
  const [groupBy, setGroupBy] = useState<DiskGroupBy>(p.projectOf ? 'project' : 'type')
  const groupBys = p.projectOf ? [PROJECT_GROUP_BY, ...GROUP_BYS] : GROUP_BYS
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<ReadonlySet<string>>(() => (p.stateKey && kept.get(p.stateKey)?.open) || new Set())
  const [full, setFull] = useState<ReadonlySet<string>>(() => (p.stateKey && kept.get(p.stateKey)?.full) || new Set())
  useEffect(() => {
    if (p.stateKey) kept.set(p.stateKey, { open, full })
  }, [p.stateKey, open, full])

  const verdict = p.verdict ?? null
  const groups = useMemo(() => buildGroups(p.items, { view, groupBy, query, verdict, projectOf: p.projectOf }), [p.items, view, groupBy, query, verdict, p.projectOf])
  const root = useRef<HTMLDivElement>(null)
  // A card was opened: show its items, opened, where you can see them.
  useEffect(() => {
    if (!verdict) return
    setOpen(new Set(groups.map((g) => g.id)))
    root.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
  }, [verdict])
  const verdictInfo = verdict ? VERDICTS.find((v) => v.id === verdict) : undefined
  const verdictItems = useMemo(() => groups.reduce((n, g) => ({ count: n.count + g.count, bytes: n.bytes + g.bytes }), { count: 0, bytes: 0 }), [groups])
  const suggestedCount = useMemo(() => safeToDelete(p.items).length, [p.items]) // (the same items as the cards: marked Remove)
  const sizes = useMemo(() => sizeSummary(p.items, new Set()), [p.items])
  const flat = view === 'large' || view === 'oldest'
  const groupLabel = useMemo(() => (view === 'projects' ? 'Project' : view === 'type' ? 'Type' : view === 'location' ? 'Location' : (groupBys.find((g) => g.id === groupBy)?.label ?? 'Type')), [view, groupBy, groupBys])

  const pickView = (v: DiskView) => {
    setView(v)
    if (verdict) p.onVerdict?.(null)
    if (v === 'projects') setGroupBy('project')
    if (v === 'type') setGroupBy('type')
    if (v === 'location') setGroupBy('location')
  }
  const toggle = (set: ReadonlySet<string>, id: string, on?: boolean): Set<string> => {
    const next = new Set(set)
    if (on ?? !next.has(id)) next.add(id)
    else next.delete(id)
    return next
  }

  // The extra groups that show now, and the order of everything in the list: the risk first, then the size.
  const extras = useMemo(() => {
    if (verdict || (view !== 'suggested' && view !== 'type') || !p.extra?.length) return []
    const q = query.trim().toLowerCase()
    // (The Safe to delete tab holds only what is safe to delete; By type shows every one, Keep after.)
    return p.extra.filter((e) => (view !== 'suggested' || e.advice === 'safe') && (!q || q.split(/\s+/).every((w) => e.search.toLowerCase().includes(w))))
  }, [p.extra, verdict, view, query])
  const order = useMemo(() => rankedOrder([...groups.map((g) => ({ key: `g:${g.id}`, advice: g.advice, bytes: g.bytes })), ...extras.map((e) => ({ key: `x:${e.id}`, advice: e.advice, bytes: e.bytes }))], !flat), [groups, extras, flat])
  const groupById = useMemo(() => new Map(groups.map((g) => [`g:${g.id}`, g])), [groups])
  const extraById = useMemo(() => new Map(extras.map((e) => [`x:${e.id}`, e])), [extras])
  // The Projects view: a row for every project from its own figures, whether or not its items are held. A search keeps
  // the projects whose name matches or that hold a matching item. With a group card open the view falls back to the
  // item groups (only the projects with items in that group).
  const projectMode = view === 'projects' && !!p.projects && !verdict
  const shownProjects = useMemo(() => {
    if (!projectMode) return []
    const q = query.trim().toLowerCase()
    return p.projects!.filter((b) => !q || q.split(/\s+/).every((w) => b.name.toLowerCase().includes(w)) || groupById.has(`g:project:${b.projectId}`))
  }, [projectMode, p.projects, query, groupById])
  const biggest = useMemo(() => (p.projects ?? []).reduce((m, b) => Math.max(m, b.bytes), 0), [p.projects])
  const openAllIds = () => setOpen(new Set(projectMode ? shownProjects.map((b) => `project:${b.projectId}`) : groups.map((g) => g.id)))
  const itemRows = (g: ViewGroup) => {
    const shown = full.has(g.id) ? g.items : g.items.slice(0, SHOWN)
    return (
      <>
        <ul className="disk-rows">
          {shown.map((i) => {
            // With a card open, each row says more (its full path and why it is in that group).
            const detail = verdict ? { advice: <AdviceBadge advice={adviceOf(i)} note={verdictWords(i, p.now)} />, reason: groupReason(i) } : undefined
            const actions = {
              onReveal: p.onReveal ? () => p.onReveal!(i.id) : undefined,
              onKeep: p.onKeep && (i.keptByYou || removableNow(i)) ? (on: boolean) => p.onKeep!(i.id, on) : undefined
            }
            return <Row key={i.id} item={i} now={p.now} detail={detail} actions={actions} map={p.mapNotes?.[i.id]} ai={p.aiMarks?.get(i.id)} />
          })}
        </ul>
        {g.items.length > shown.length && (
          <p className="muted disk-more" data-testid="disk-more">
            And {g.items.length - shown.length} more.{' '}
            <button type="button" className="link" onClick={() => setFull((s) => toggle(s, g.id, true))}>
              Show all
            </button>
          </p>
        )}
      </>
    )
  }

  return (
    <div className="disk-list" data-testid="disk-list" ref={root}>
      <div className="disk-controls">
        <div className="disk-views" role="tablist" aria-label="Show">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={!verdict && view === v.id} className={`disk-view${!verdict && view === v.id ? ' on' : ''}`} onClick={() => pickView(v.id)} title={v.hint} data-view={v.id}>
              {v.label}
              {v.id === 'suggested' ? ` (${suggestedCount})` : ''}
            </button>
          ))}
        </div>
        <Dictate>
          <input type="search" className="disk-search" placeholder="Search files or folders…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search files or folders" />
        </Dictate>
        <label className="disk-groupby">
          <span>Group by:</span>
          <select
            value={flat ? '' : view === 'projects' ? 'project' : view === 'type' ? 'type' : view === 'location' ? 'location' : groupBy}
            disabled={flat}
            onChange={(e) => {
              const g = e.target.value as DiskGroupBy
              setGroupBy(g)
              if (view === 'projects' || view === 'type' || view === 'location') setView(g === 'project' ? 'projects' : g === 'location' ? 'location' : g === 'type' ? 'type' : 'suggested')
            }}
            aria-label="Group by"
          >
            {flat && <option value="">—</option>}
            {groupBys.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {p.note}
      {verdictInfo && (
        <p className="disk-filter" role="status" data-testid="disk-filter" data-group={verdict!}>
          <span>
            Showing <strong>{verdictInfo.label}</strong> only: {verdictItems.count.toLocaleString('en-GB')} item{verdictItems.count === 1 ? '' : 's'}, {bytesText(verdictItems.bytes)}
            {query.trim() ? ' matching your search' : ''}.
          </span>{' '}
          <button type="button" className="link" onClick={() => p.onVerdict?.(null)} data-testid="disk-filter-clear">
            Show everything
          </button>
          {p.onReviewAi && verdict !== 'disposable' && verdictItems.count > 0 && (
            <button type="button" className="disk-ai-button" onClick={() => p.onReviewAi!(verdict!)} title="Asks the AI what these are, why each is kept and which you could let go. It deletes nothing and ticks nothing." data-testid="disk-review-ai-button">
              Review with AI
            </button>
          )}
        </p>
      )}

      <div className="disk-body">
        <section className="disk-listcard" aria-label="Items">
          {(projectMode ? !shownProjects.length : !groups.length) && p.loading ? (
            <ListSkeleton note={p.loadingNote} />
          ) : (projectMode ? !shownProjects.length : !groups.length && !extras.length) ? (
            <p className="muted disk-empty">{query.trim() ? 'Nothing matches that search.' : verdictInfo ? `Nothing in ${verdictInfo.label}.` : view === 'large' ? 'Nothing of 50 MB or more.' : view === 'suggested' ? 'Nothing is ready to go.' : 'Nothing was found.'}</p>
          ) : (
            <>
              {projectMode && <ProjectLegend projects={p.projects!} />}
              <div className="disk-cols" aria-hidden="true">
                <span className="disk-col-box" />
                <span className="disk-col-name">{flat ? 'Item' : `Item (grouped by ${groupLabel.toLowerCase()})`}</span>
                <span className="disk-col-count">Count</span>
                <span className="disk-col-size">Size</span>
                <span className="disk-col-oldest">Oldest</span>
                <span className="disk-col-advice">Recommendation</span>
              </div>
              <ul className="disk-groups-list">
                {projectMode
                  ? shownProjects.map((b) => {
                      const gid = `project:${b.projectId}`
                      const g = groupById.get(`g:${gid}`)
                      const isOpen = open.has(gid)
                      const advice = projectAdvice(b)
                      const count = g?.count ?? Object.values(b.parts).reduce((n, x) => n + x.count, 0)
                      return (
                        <li key={gid} className={`disk-group disk-prow${isOpen ? ' open' : ''}`} data-group-id={gid} data-advice={advice} data-testid="disk-project-row">
                          <div className="disk-group-head">
                            <span className="disk-row-gap" aria-hidden="true" />
                            <button type="button" className="disk-group-toggle" aria-expanded={isOpen} title={b.hint || b.name} onClick={() => setOpen((s) => toggle(s, gid))}>
                              <span className="disk-caret" aria-hidden="true">
                                ›
                              </span>
                              <span className="disk-group-icon" aria-hidden="true">
                                <Glyphs name="folder" />
                              </span>
                              <span className="disk-group-name">
                                <strong title={b.name}>{b.name}</strong>
                                <ProjectBar b={b} share={p.groupBar?.(gid) ?? (biggest > 0 ? b.bytes / biggest : 0)} />
                                <ProjectFigures b={b} />
                              </span>
                            </button>
                            <span className="disk-group-count">{count.toLocaleString('en-GB')} item{count === 1 ? '' : 's'}</span>
                            <span className="disk-group-size" title="The whole project: its folder and the copies next to it, including files that are not part of the clean-up.">{bytesText(b.bytes)}</span>
                            <span className="disk-group-oldest muted">{g?.oldest ? ageText(p.now - g.oldest) : '—'}</span>
                            <span className="disk-group-advice">
                              {!b.sorted ? (
                                <span className="muted">—</span>
                              ) : (
                                <AdviceBadge advice={advice} note={b.noList ? NO_LIST_NOTE : g?.adviceNote} text={projectAdviceText(b, advice)} stale={b.noList} />
                              )}
                            </span>
                          </div>
                          {isOpen &&
                            (g ? (
                              itemRows(g)
                            ) : (
                              <p className="muted disk-more" data-testid="disk-project-nolist">
                                {p.loading ? 'Reading this project’s list…' : 'This project’s items are not listed now. Check only lists them again.'}
                              </p>
                            ))}
                        </li>
                      )
                    })
                  : order.map((key) => {
                      const x = extraById.get(key)
                      if (x) return x.node
                      const g = groupById.get(key)!
                      const isOpen = flat || open.has(g.id)
                      const bar = g.kind === 'project' ? p.groupBar?.(g.id) : undefined
                      return (
                        <li key={g.id} className={`disk-group${isOpen ? ' open' : ''}`} data-group-id={g.id} data-advice={g.advice}>
                          {!flat && (
                            <div className="disk-group-head">
                              <span className="disk-row-gap" aria-hidden="true" />
                              <button type="button" className="disk-group-toggle" aria-expanded={isOpen} title={g.hint} onClick={() => setOpen((s) => toggle(s, g.id))}>
                                <span className="disk-caret" aria-hidden="true">
                                  ›
                                </span>
                                <span className="disk-group-icon" aria-hidden="true">
                                  <Glyphs name={glyphOf(g)} />
                                </span>
                                <span className="disk-group-name">
                                  <strong>{g.label}</strong>
                                  <span className="muted">{g.hint}</span>
                                  {bar !== undefined && <SizeBar share={bar} />}
                                </span>
                              </button>
                              <span className="disk-group-count">{g.count.toLocaleString('en-GB')} item{g.count === 1 ? '' : 's'}</span>
                              <span className="disk-group-size">{bytesText(g.bytes)}</span>
                              <span className="disk-group-oldest muted">{g.oldest ? ageText(p.now - g.oldest) : '—'}</span>
                              <span className="disk-group-advice">
                                <AdviceBadge advice={g.advice} note={g.adviceNote} />
                              </span>
                            </div>
                          )}
                          {isOpen && itemRows(g)}
                        </li>
                      )
                    })}
              </ul>
              <div className="disk-listfoot">
                {!flat && (
                  <span className="disk-pick">
                    <button type="button" className="link" onClick={openAllIds}>
                      Show every item
                    </button>
                    <button type="button" className="link" onClick={() => setOpen(new Set())}>
                      Hide items
                    </button>
                  </span>
                )}
              </div>
            </>
          )}
        </section>

        <aside className="disk-aside">
          {p.aiPanel}
          <section className="disk-side-card" data-testid="disk-what-happens">
            <h3>What happens</h3>
            <dl className="disk-sel" data-testid="disk-sizes">
              <div title="Everything the check looked at, in every project (the All projects card).">
                <dt>Checked</dt>
                <dd data-testid="disk-size-scanned">{bytesText(p.scannedBytes ?? sizes.found)}</dd>
              </div>
              <div title="Everything the check marked Remove (the Remove card).">
                <dt>Marked Remove</dt>
                <dd data-testid="disk-size-safe">
                  {bytesText(sizes.safe)}
                  <span className="disk-sel-exact">{countOf(sizes.safeItems, 'item')}</span>
                </dd>
              </div>
            </dl>
            <ul className="disk-happen">
              <li>
                <strong>Clean up now</strong> removes everything under Remove, with no questions.
              </li>
              <li>
                <strong>Check only</strong> removes nothing: it shows the Keep and Remove lists.
              </li>
              <li>Removed things are kept for 2 days when the drive has room, then deleted for good.</li>
              <li>Each is written down first, in Settings › Disk space › Recently removed.</li>
              <li>Keep on a row keeps it for good, until you press Undo keep.</li>
            </ul>
          </section>
        </aside>
      </div>
    </div>
  )
}
