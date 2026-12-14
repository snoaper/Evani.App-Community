// The Viewer tab: the project's models, textures, HDRIs and Blender files
// with thumbnails and filters, a 3D/texture viewer, the Live scene (the
// running game), and an approval system: every asset is Pending review until
// you Approve, Request changes or Reject it, and a changed file goes back to
// pending by itself. The review queue puts what needs a look first;
// A / C / R and ←/→ make reviewing quick.
//
// Loaded on demand (with three.js) the first time you open the tab.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { findPair } from '../../../shared/assetBrief'
import {
  assetFolders,
  KIND_LABELS,
  liveKey,
  reviewRank,
  summarize,
  type AssetEntry,
  type AssetIndex,
  type ReviewResult,
  type ReviewSummary,
  type ViewerSettings,
  viewerChanges
} from '../../../shared/viewer'
import type { FileChanges } from '../App'
import { api, errorText } from '../util'
import { AssetGrid, QueueList } from './AssetGrid'
import AssetView from './AssetView'
import BudgetsDialog from './BudgetsDialog'
import { briefEntry, loadCachedBriefs, quickPicture, requestBrief } from './briefs'
import { flagOf } from './format'
import LiveScene from './LiveScene'
import ProgressView from './ProgressView'
import { Thumbnailer } from './thumbs'
import { assetBase } from './urls'
import { VIEWER_OPEN_EVENT, takeViewerOpen } from './openRequest'
import './viewer.css'
import Dictate from '../components/Dictate'
import { isHtmlFile, openHtmlInBrowserTab } from '../components/CardLinks'

type Mode = 'assets' | 'queue' | 'live' | 'progress'
type KindFilter = 'all' | 'model' | 'scene' | 'texture' | 'environment' | 'source'
type StatusFilter = 'all' | 'toReview' | 'pending' | 'approved' | 'changes' | 'rejected'
type Recent = 'any' | 'uncommitted' | 'session' | 'day' | 'week'
type Sort = 'path' | 'newest' | 'size' | 'review'

interface Filters {
  search: string
  kind: KindFilter
  status: StatusFilter
  queue: 'toReview' | 'pending' | 'all'
  folder: string
  recent: Recent
  sort: Sort
}

const DEFAULT_FILTERS: Filters = { search: '', kind: 'all', status: 'all', queue: 'toReview', folder: '', recent: 'any', sort: 'path' }
const FILTERS_KEY = 'viewerFilters'

interface Props {
  project: Project
  changes: FileChanges
  visible: boolean
  onSummary: (summary: ReviewSummary) => void
}

const isTyping = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

export default function ViewerPanel({ project, changes, visible, onSummary }: Props) {
  const [base, setBase] = useState<string | null>(null)
  const [index, setIndex] = useState<AssetIndex | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem('viewerMode') as Mode) || 'assets')
  const [filters, setFilters] = useState<Filters>(() => {
    try {
      return { ...DEFAULT_FILTERS, ...JSON.parse(localStorage.getItem(FILTERS_KEY) || '{}'), search: '', folder: '' }
    } catch {
      return DEFAULT_FILTERS
    }
  })
  const [openPath, setOpenPath] = useState<string | null>(null)
  const [nav, setNav] = useState<string[]>([]) // the list an asset was opened from, for ←/→
  const [cursor, setCursor] = useState<string | null>(null)
  const [session, setSession] = useState<Set<string>>(new Set())
  const [generated, setGenerated] = useState<Map<string, string>>(new Map())
  const [thumbnailer, setThumbnailer] = useState<Thumbnailer | null>(null)
  const [budgets, setBudgets] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [autoNext, setAutoNext] = useState(() => localStorage.getItem('viewerAutoNext') !== '0')
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = async (force = false) => {
    setLoading(true)
    try {
      setIndex(await api.viewerList(project.id, force))
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    assetBase().then(setBase, (e) => setError(errorText(e)))
    load()
  }, [project.id])

  // List again shortly (several reasons in a row make one scan).
  const reloadSoon = () => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current)
    reloadTimer.current = setTimeout(() => load(true), 1500)
  }

  useEffect(() => {
    if (!base) return
    // A thumbnail whose file is gone (deleted, or its helper's copy cleaned up): list again so
    // its tile goes, rather than staying a grey placeholder.
    const t = new Thumbnailer(base, project.id, (asset, key) => setGenerated((m) => new Map(m).set(asset.path, key)), reloadSoon)
    setThumbnailer(t)
    return () => t.dispose()
  }, [base, project.id])

  // Every folder holding a listed asset: a change naming one (a folder removed) means list again.
  const listedFolders = useMemo(() => assetFolders(index?.assets.map((a) => a.path) ?? []), [index])

  // Files changed on disk: flag them and list again shortly. Changes inside scratch folders and
  // test-browser profiles (never listed, see viewerSkipsPath) are left alone.
  useEffect(() => {
    if (!changes.version) return
    const { touched, reload } = viewerChanges(changes.paths, listedFolders, index?.skipped)
    if (touched.length) {
      setSession((s) => {
        const next = new Set(s)
        touched.forEach((p) => next.add(p))
        return next
      })
    }
    if (reload) reloadSoon()
  }, [changes.version])

  useEffect(() => () => void (reloadTimer.current && clearTimeout(reloadTimer.current)), [])

  useEffect(() => {
    localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...filters, search: '', folder: '' }))
  }, [filters])

  // The summary (with changes seen this session counting as changed).
  const summary = useMemo(
    () => (index ? summarize([...index.assets.map((a) => ({ review: a.review, git: flagOf(a, session) })), ...index.live]) : null),
    [index, session]
  )
  useEffect(() => {
    if (summary) onSummary(summary)
  }, [summary])

  const byPath = useMemo(() => new Map(index?.assets.map((a) => [a.path, a]) ?? []), [index])

  // Before/after partners: the files in its folder (and a before/after folder beside it).
  const pairOf = useMemo(() => {
    const byDir = new Map<string, string[]>()
    for (const a of index?.assets ?? []) {
      const dir = a.path.includes('/') ? a.path.slice(0, a.path.lastIndexOf('/')) : ''
      const files = byDir.get(dir)
      if (files) files.push(a.path)
      else byDir.set(dir, [a.path])
    }
    return (p: string) => {
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
      const last = dir.split('/').pop()?.toLowerCase()
      const across = last === 'before' || last === 'after' ? (byDir.get(dir.slice(0, dir.length - last.length) + (last === 'before' ? 'after' : 'before')) ?? []) : []
      return findPair(p, [...(byDir.get(dir) ?? []), ...across])
    }
  }, [index])
  const environments = useMemo(() => index?.assets.filter((a) => a.kind === 'environment') ?? [], [index])

  const folders = useMemo(() => {
    const counts = new Map<string, number>()
    for (const a of index?.assets ?? []) {
      const parts = a.path.split('/').slice(0, -1)
      for (let i = 1; i <= Math.min(parts.length, 4); i++) {
        const f = parts.slice(0, i).join('/')
        counts.set(f, (counts.get(f) ?? 0) + 1)
      }
    }
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 300)
  }, [index])

  const list = useMemo(() => {
    if (!index) return []
    const now = Date.now()
    const words = filters.search.toLowerCase().split(/\s+/).filter(Boolean)
    const folder = filters.folder.replace(/\/+$/, '')
    const status = mode === 'queue' ? filters.queue : filters.status
    const out = index.assets.filter((a) => {
      if (filters.kind !== 'all' && (filters.kind === 'scene' ? !a.scene : a.kind !== filters.kind)) return false
      const flag = flagOf(a, session)
      if (status === 'toReview' && !(a.review.changedSinceReview || (a.review.status === 'pending' && flag))) return false
      if (status !== 'all' && status !== 'toReview' && a.review.status !== status) return false
      if (folder && !a.path.startsWith(folder + '/')) return false
      if (filters.recent === 'uncommitted' && !a.git) return false
      if (filters.recent === 'session' && !session.has(a.path)) return false
      if (filters.recent === 'day' && now - a.mtimeMs > 86_400_000) return false
      if (filters.recent === 'week' && now - a.mtimeMs > 7 * 86_400_000) return false
      if (words.length) {
        const p = a.path.toLowerCase()
        if (!words.every((w) => p.includes(w))) return false
      }
      return true
    })
    const sort: Sort = mode === 'queue' ? 'review' : filters.sort
    const withFlags = (a: AssetEntry) => ({ review: a.review, git: flagOf(a, session) })
    if (sort === 'newest') out.sort((a, b) => b.mtimeMs - a.mtimeMs)
    else if (sort === 'size') out.sort((a, b) => b.size - a.size)
    else if (sort === 'review') out.sort((a, b) => reviewRank(withFlags(a)) - reviewRank(withFlags(b)) || b.mtimeMs - a.mtimeMs)
    return out
  }, [index, filters, mode, session])

  // Review queue: show the notes already written, and write them for the first
  // few items in the background (never for the whole list).
  useEffect(() => {
    if (mode !== 'queue' || !visible || openPath || !base || !list.length) return
    let stopped = false
    const top = list.slice(0, 60)
    loadCachedBriefs(project.id, top).then(async () => {
      for (const a of list.slice(0, 3)) {
        if (stopped) return
        const entry = briefEntry(project.id, a)
        if (entry?.brief || entry?.error) continue
        await requestBrief(project.id, a, () => quickPicture(base, project.id, a, generated.get(a.path)))
      }
    })
    return () => {
      stopped = true
    }
  }, [mode, visible, openPath, base, project.id, list])

  const open = (path: string) => {
    setNav(list.some((a) => a.path === path) ? list.map((a) => a.path) : [path])
    setOpenPath(path)
    setCursor(path)
  }
  const openAsset = openPath ? byPath.get(openPath) : undefined
  const navIndex = openPath ? nav.indexOf(openPath) : -1
  const step = (d: number) => {
    const next = nav[navIndex + d]
    if (next) {
      setOpenPath(next)
      setCursor(next)
    }
  }

  // The open file was deleted: back to the list.
  useEffect(() => {
    if (openPath && index && !byPath.has(openPath)) setOpenPath(null)
  }, [index])

  // Asked to open a file from elsewhere (a card's "What to check"): open it once
  // it's listed (listing again once if it's new); one the Viewer doesn't list
  // (e.g. gitignored) opens in the system's app instead.
  const [wantOpen, setWantOpen] = useState<string | null>(() => takeViewerOpen(project.id))
  const relisted = useRef<string | null>(null)
  useEffect(() => {
    const onOpen = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId !== project.id) return
      const rel = takeViewerOpen(project.id)
      if (rel) setWantOpen(rel)
    }
    window.addEventListener(VIEWER_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(VIEWER_OPEN_EVENT, onOpen)
  }, [project.id])
  useEffect(() => {
    if (!wantOpen || !index || loading) return
    if (byPath.has(wantOpen)) {
      if (mode === 'live' || mode === 'progress') setMode('assets')
      open(wantOpen)
      setWantOpen(null)
      return
    }
    if (relisted.current !== wantOpen) {
      relisted.current = wantOpen
      void load(true)
      return
    }
    const rel = wantOpen
    setWantOpen(null)
    ;(isHtmlFile(rel) ? openHtmlInBrowserTab(project.id, rel) : api.cardFileOpen(project.id, rel)).catch((e) => setError(errorText(e)))
  }, [wantOpen, index, loading])

  // Grid / queue keys: arrows move, Enter opens.
  useEffect(() => {
    if (!visible || openPath || mode === 'live' || mode === 'progress') return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e) || document.querySelector('.modal-backdrop') || !list.length) return
      const i = cursor ? list.findIndex((a) => a.path === cursor) : -1
      if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)) {
        const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1
        setCursor(list[Math.min(Math.max(i + d, 0), list.length - 1)].path)
      } else if (e.key === 'Enter' && i >= 0) open(list[i].path)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, openPath, mode, list, cursor])

  // Leaving the window full-screen with Esc when nothing is open.
  useEffect(() => {
    if (!expanded || openPath) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !isTyping(e) && setExpanded(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, openPath])

  const reviewed = (result: ReviewResult, fromKey: boolean) => {
    setIndex((prev) => {
      if (!prev) return prev
      const assets = prev.assets.map((a) => (a.path === result.key ? { ...a, review: result.review } : a))
      const live = prev.live.map((l) => (liveKey(l.view.id) === result.key ? { ...l, review: result.review } : l))
      return { ...prev, assets, live, reviews: { ...prev.reviews, [result.key]: result.record }, summary: summarize([...assets, ...live]) }
    })
    // Quick review: on to the next one after Approve or Reject.
    if (autoNext && result.record.status !== 'changes' && result.key === openPath && navIndex < nav.length - 1) {
      setTimeout(() => step(1), fromKey ? 150 : 400)
    }
  }

  const exportLog = async (format: 'md' | 'csv') => {
    setExportOpen(false)
    try {
      const file = await api.viewerExport(project.id, format)
      if (file) setInfo(`Saved the approval log to ${file}`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const setSettings = (settings: ViewerSettings) => setIndex((prev) => (prev ? { ...prev, settings } : prev))
  const setMode2 = (m: Mode) => {
    setMode(m)
    setOpenPath(null)
    localStorage.setItem('viewerMode', m)
    // Helpers add progress pictures while they work: look again on the way in.
    if (m === 'progress') void load(true)
  }
  const progress = index?.progress ?? []
  const pictures = progress.reduce((n, g) => n + g.shots.length, 0)
  const browsing = mode === 'assets' || mode === 'queue'
  const f = (changes: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...changes }))

  return (
    <div className={expanded ? 'viewer-panel expanded' : 'viewer-panel'}>
      <div className="viewer-top">
        <button className={mode === 'assets' ? 'seg active' : 'seg'} onClick={() => setMode2('assets')}>
          Assets
        </button>
        <button className={mode === 'queue' ? 'seg active' : 'seg'} onClick={() => setMode2('queue')} title="Pending first, for quick review with A / C / R and ←/→">
          Review queue{summary?.toReview ? ` (${summary.toReview})` : ''}
        </button>
        <button className={mode === 'live' ? 'seg active' : 'seg'} onClick={() => setMode2('live')} title="The running game, from its dev server">
          Live scene
        </button>
        <button
          className={mode === 'progress' ? 'seg active' : 'seg'}
          onClick={() => setMode2('progress')}
          title={pictures ? `Screenshots helpers saved while building: ${pictures} from ${progress.length} task${progress.length === 1 ? '' : 's'}` : 'Screenshots helpers save while they build something you can see'}
        >
          Progress{pictures ? ` (${pictures})` : ''}
        </button>
        <span className="spacer" />
        {summary && (
          <span className="viewer-summary small" title={`${summary.total} items · ${summary.pending} pending`}>
            <span className="vstatus approved" /> {summary.approved}
            <span className="vstatus changes" /> {summary.changes}
            <span className="vstatus rejected" /> {summary.rejected}
            <span className="vstatus changed" /> {summary.toReview} to review
          </span>
        )}
        <span className="menu-anchor">
          <button className="seg" onClick={() => setExportOpen(!exportOpen)} title="Export the approval log">
            Export ▾
          </button>
          {exportOpen && (
            <div className="viewer-menu" onMouseLeave={() => setExportOpen(false)}>
              <button onClick={() => exportLog('md')}>Approval log as Markdown</button>
              <button onClick={() => exportLog('csv')}>Approval log as CSV</button>
            </div>
          )}
        </span>
        <button className="seg" onClick={() => setBudgets(true)} title="Triangle, texture, file size, draw call and material budgets for this project">
          Budgets
        </button>
        <button className="seg" disabled={loading} onClick={() => load(true)} title="Scan the project again">
          {loading ? '…' : '↻'}
        </button>
        <button className="seg" onClick={() => setExpanded(!expanded)} title={expanded ? 'Back to the side panel (Esc)' : 'Fill the window'}>
          {expanded ? '⤡' : '⤢'}
        </button>
      </div>

      {error && <div className="error-line">{error}</div>}
      {info && (
        <div className="info-line row">
          <span className="ellipsis">{info}</span>
          <span className="spacer" />
          <button className="icon-button small" onClick={() => setInfo('')}>
            ×
          </button>
        </div>
      )}

      {browsing && !openAsset && index && (
        <div className="viewer-filters">
          <Dictate>
            <input
              className="viewer-search"
              placeholder="Search paths…"
              value={filters.search}
              onChange={(e) => f({ search: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') f({ search: '' })
                e.stopPropagation()
              }}
            />
          </Dictate>
          <select value={filters.kind} onChange={(e) => f({ kind: e.target.value as KindFilter })} title="Type">
            <option value="all">All types</option>
            <option value="model">{KIND_LABELS.model}</option>
            <option value="scene">Scenes (big glTFs)</option>
            <option value="texture">{KIND_LABELS.texture}</option>
            <option value="environment">{KIND_LABELS.environment}</option>
            <option value="source">{KIND_LABELS.source}</option>
          </select>
          {mode === 'queue' ? (
            <select value={filters.queue} onChange={(e) => f({ queue: e.target.value as Filters['queue'] })} title="What's in the queue">
              <option value="toReview">To review (new, changed)</option>
              <option value="pending">All pending</option>
              <option value="all">Everything</option>
            </select>
          ) : (
            <select value={filters.status} onChange={(e) => f({ status: e.target.value as StatusFilter })} title="Review status">
              <option value="all">Any status</option>
              <option value="toReview">To review</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="changes">Changes requested</option>
              <option value="rejected">Rejected</option>
            </select>
          )}
          <Dictate>
            <input
              className="viewer-folder"
              list="viewer-folders"
              placeholder="Folder…"
              value={filters.folder}
              onChange={(e) => f({ folder: e.target.value })}
              onKeyDown={(e) => e.stopPropagation()}
            />
          </Dictate>
          <datalist id="viewer-folders">
            {folders.map(([folder, count]) => (
              <option key={folder} value={folder}>
                {count}
              </option>
            ))}
          </datalist>
          <select value={filters.recent} onChange={(e) => f({ recent: e.target.value as Recent })} title="Changed recently">
            <option value="any">Any time</option>
            <option value="uncommitted">Uncommitted (git)</option>
            <option value="session">Changed this session</option>
            <option value="day">Last 24 hours</option>
            <option value="week">Last 7 days</option>
          </select>
          {mode === 'assets' && (
            <select value={filters.sort} onChange={(e) => f({ sort: e.target.value as Sort })} title="Order">
              <option value="path">By path</option>
              <option value="newest">Newest first</option>
              <option value="size">Largest first</option>
              <option value="review">Review order</option>
            </select>
          )}
          <span className="muted small">
            {list.length.toLocaleString('en-GB')} of {index.assets.length.toLocaleString('en-GB')}
          </span>
        </div>
      )}
      {index?.truncated && !openAsset && browsing && (
        <div className="banner">This project has more assets than Evani.App lists ({index.assets.length.toLocaleString('en-GB')} shown). Use .gitignore to leave out build output.</div>
      )}

      <div className="viewer-body">
        {!index || !base ? (
          <p className="muted padded">{loading ? 'Finding models, textures and scenery…' : ''}</p>
        ) : mode === 'progress' ? (
          <ProgressView groups={progress} base={base} projectId={project.id} />
        ) : mode === 'live' ? (
          <LiveScene
            project={project}
            base={base}
            settings={index.settings}
            live={index.live}
            reviews={index.reviews}
            visible={visible}
            onSettings={setSettings}
            onReviewed={(r) => reviewed(r, false)}
            onChanged={() => load(true)}
          />
        ) : openAsset ? (
          <AssetView
            key={project.id}
            project={project}
            base={base}
            asset={openAsset}
            flag={flagOf(openAsset, session)}
            record={index.reviews[openAsset.path]}
            environments={environments}
            thresholds={index.settings.thresholds}
            position={{ index: Math.max(navIndex, 0), total: Math.max(nav.length, 1) }}
            visible={visible}
            expanded={expanded}
            findAsset={(p) => byPath.get(p)}
            pairOf={pairOf}
            onToggleExpand={() => setExpanded(!expanded)}
            onBack={() => setOpenPath(null)}
            onPrev={() => step(-1)}
            onNext={() => step(1)}
            onOpen={open}
            onReviewed={reviewed}
            onThumb={(asset, key) => setGenerated((m) => new Map(m).set(asset.path, key))}
            onEditBudgets={() => setBudgets(true)}
          />
        ) : index.assets.length === 0 ? (
          <div className="start-screen">
            <h2>No assets found</h2>
            <p className="muted">
              The Viewer lists models (glb, gltf, fbx, obj, stl, ply), textures, HDR/EXR and Blender files. node_modules, .git and anything in .gitignore are left out.
            </p>
          </div>
        ) : list.length === 0 ? (
          <p className="muted padded">
            {mode === 'queue' && filters.queue === 'toReview' ? (
              <>
                Nothing new or changed to review.{' '}
                <button className="text-button link" onClick={() => f({ queue: 'pending', kind: 'all', folder: '', recent: 'any', search: '' })}>
                  Show all pending
                </button>
              </>
            ) : (
              <>
                Nothing matches these filters.{' '}
                <button className="text-button link" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort, queue: filters.queue === 'toReview' ? 'pending' : filters.queue })}>
                  Clear filters
                </button>
              </>
            )}
          </p>
        ) : mode === 'queue' ? (
          <QueueList
            assets={list}
            base={base}
            session={session}
            generated={generated}
            cursor={cursor}
            onOpen={open}
            thumbnailer={visible ? thumbnailer : null}
            reviews={index.reviews}
            briefOf={(a) => briefEntry(project.id, a)}
          />
        ) : (
          <AssetGrid assets={list} base={base} session={session} generated={generated} cursor={cursor} onOpen={open} thumbnailer={visible ? thumbnailer : null} />
        )}
      </div>

      {browsing && !openAsset && index && (
        <div className="viewer-foot muted small">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={autoNext}
              onChange={(e) => {
                setAutoNext(e.target.checked)
                localStorage.setItem('viewerAutoNext', e.target.checked ? '1' : '0')
              }}
            />
            Next asset after Approve / Reject
          </label>
          <span className="spacer" />
          <span>Arrows move · Enter opens · in the viewer: A approve, C changes, R reject, ←/→ next</span>
        </div>
      )}

      {budgets && index && <BudgetsDialog projectId={project.id} settings={index.settings} onSaved={setSettings} onClose={() => setBudgets(false)} />}
    </div>
  )
}
