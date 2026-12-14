// Git tab for this project only, in four groups:
//   Pending    new and edited files not committed yet, split into
//                Ready to commit  nothing is working on it any more
//                In progress      an agent (or the orchestrator's current turn)
//                                 is editing it, or it changed very recently
//   Retired    deleted files not committed yet
//   Archived   changes you've hidden from the lists above (Evani.App-only:
//              nothing in the repo changes; they come back if they change)
//   Committed  recent commits that touched this project
// Related changes are bundled into one row (a folder, a file type or a batch
// of changes made together; see gitGroups.ts) that opens into its files, a
// page at a time, so thousands of changes stay readable and fast.
// Each row shows when the change appeared. Rows are titled with a
// plain-English description written by Claude (cached): one per group, and
// one per file for small sets. Hover for more detail and the path.
// Also: branch switch/create, stage/unstage, commit, pull, push, git init.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeDescription, ChangeGroupDescription, GitCommit, GitFile, GitStatus, Project, ProjectActivity } from '../../../shared/types'
import type { FileChanges } from '../App'
import { changedAt, expandGroup, groupItems, ignoreSuggestion, isDeleted, type GroupBy, type GroupItem, type Item } from '../gitGroups'
import { api, errorText } from '../util'
import Dictate from './Dictate'

// Rows drawn per list (or per opened group) before "Show more".
const PAGE = 100
// Files described per request to Claude, and groups per request.
const BATCH = 20
const GROUP_BATCH = 8
// Files get their own description only in small sets.
const DESCRIBE_FILES_UP_TO = 300 // pending changes in total
const DESCRIBE_GROUP_FILES_UP_TO = 50 // files in an opened group
// A file changed more recently than this still counts as in progress.
const SETTLE_MS = 2 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

interface DiffView {
  key: string
  title: string
  text: string
}

type SortOrder = 'newest' | 'oldest' | 'name'

const basename = (p: string) => p.replace(/\/$/, '').split('/').pop() || p
const hasStaged = (f: GitFile) => f.index !== ' ' && f.index !== '?' && f.index !== ''
const hasUnstaged = (f: GitFile) => f.workingDir !== ' ' && f.workingDir !== ''

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

// Compact date for a row: "now", "12m", "5h", "3d", then "2 Sep".
function shortDate(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`
  const d = new Date(ms)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })
}
const fullDate = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function dayHeading(ms: number | undefined): string {
  if (ms === undefined) return 'No date'
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const today = midnight.getTime()
  if (ms >= today) return 'Today'
  if (ms >= today - DAY) return 'Yesterday'
  if (ms >= today - 6 * DAY) return 'This week'
  return 'Older'
}

const itemNewest = (i: Item) => (i.kind === 'file' ? changedAt(i.file) : i.newest)
const itemOldest = (i: Item) => (i.kind === 'file' ? changedAt(i.file) : i.oldest)
const itemName = (i: Item) => (i.kind === 'file' ? i.file.path : i.label)

// Sort rows; rows without a date go last either way.
function sortItems(items: Item[], order: SortOrder): Item[] {
  if (order === 'name') return [...items].sort((a, b) => itemName(a).localeCompare(itemName(b)))
  const time = order === 'newest' ? itemNewest : itemOldest
  return [...items].sort((a, b) => {
    const x = time(a)
    const y = time(b)
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1
    return order === 'newest' ? y - x : x - y
  })
}

const paths = (files: GitFile[]) => files.map((f) => f.path)
const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

// Remembered view choices (sort, grouping, by day).
function useSaved<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(key)
      return saved === null ? initial : (JSON.parse(saved) as T)
    } catch {
      return initial
    }
  })
  const save = (next: T) => {
    setValue(next)
    localStorage.setItem(key, JSON.stringify(next))
  }
  return [value, save]
}

const OLDER_THAN: [string, number][] = [
  ['1 day', DAY],
  ['3 days', 3 * DAY],
  ['1 week', 7 * DAY],
  ['2 weeks', 14 * DAY],
  ['1 month', 30 * DAY]
]

const GROUP_LABELS: Record<GroupBy, string> = { auto: 'Auto', folder: 'Folder', type: 'File type', batch: 'Change batch', none: 'Off' }

interface Props {
  project: Project
  changes: FileChanges
  visible: boolean
  activity: ProjectActivity | undefined
}

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()

export default function GitPanel({ project, changes, visible, activity }: Props) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [commits, setCommits] = useState<GitCommit[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [commitMessage, setCommitMessage] = useState('')
  const [newBranch, setNewBranch] = useState('')
  const [diff, setDiff] = useState<DiffView | null>(null)
  const [open, setOpen] = useState({ pending: true, retired: true, archived: false, committed: true })
  const [descriptions, setDescriptions] = useState<Record<string, ChangeDescription>>({})
  const [groupDescriptions, setGroupDescriptions] = useState<Record<string, ChangeGroupDescription & { sig: string }>>({})
  const [describeError, setDescribeError] = useState('')
  const [sort, setSort] = useSaved<SortOrder>('vibedeck.git.sort', 'newest')
  const [groupBy, setGroupBy] = useSaved<GroupBy>('vibedeck.git.groupBy', 'auto')
  const [byDay, setByDay] = useSaved<boolean>('vibedeck.git.byDay', false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [shown, setShown] = useState<Record<string, number>>({}) // rows shown per list
  const [selected, setSelected] = useState<Set<string>>(new Set()) // row keys
  const lastPicked = useRef<string | null>(null)
  const [tick, setTick] = useState(0)

  // Recently changed files become "ready" after a while; re-check every 20 seconds.
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 20_000)
    return () => clearInterval(timer)
  }, [])

  const refreshOnce = useCallback(async () => {
    try {
      const [s, log] = await Promise.all([api.gitStatus(project.id), api.gitLog(project.id)])
      setStatus(s)
      setCommits(log)
    } catch (e) {
      setError(errorText(e))
    }
  }, [project.id])
  const latestRefresh = useRef(refreshOnce)
  latestRefresh.current = refreshOnce

  // One refresh at a time: asked for while one runs, exactly one more runs
  // after it (and the caller's promise settles after that one).
  const refreshing = useRef<Promise<void> | null>(null)
  const refreshAgain = useRef(false)
  const refresh = useCallback((): Promise<void> => {
    if (refreshing.current) {
      refreshAgain.current = true
      return refreshing.current
    }
    const run = (async () => {
      try {
        do {
          refreshAgain.current = false
          await latestRefresh.current()
        } while (refreshAgain.current)
      } finally {
        refreshing.current = null
      }
    })()
    refreshing.current = run
    return run
  }, [project.id])

  // Refresh when shown, when files change on disk (bursts are bundled), and
  // when the window regains focus (while the tab shows: it refreshes when shown).
  useEffect(() => {
    if (!visible) return
    const timer = window.setTimeout(refresh, changes.version ? 300 : 0)
    return () => window.clearTimeout(timer)
  }, [visible, changes.version, refresh])
  const shownNow = useRef(visible)
  shownNow.current = visible
  useEffect(() => {
    const onFocus = () => {
      if (shownNow.current) void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  // ---- Sorting changes into lists, then bundling each list ----

  // Who is still working on what: files written by running agents, and by the
  // orchestrator during its current turn.
  const busyFiles = useMemo(() => {
    const map = new Map<string, string>() // file -> who
    for (const run of activity?.runs ?? []) if (!run.endedAt) for (const f of run.files ?? []) map.set(norm(f), run.task)
    if (activity?.orchestrator?.busy) for (const f of activity.orchestrator.files) map.set(norm(f), 'the orchestrator')
    return map
  }, [activity])

  const inProgressReason = useCallback(
    (f: GitFile): string | null => {
      if (!status) return null
      const who = busyFiles.get(norm(`${status.root}/${f.path}`))
      if (who) return `Being edited: ${who}`
      if (f.modifiedAt && Date.now() - f.modifiedAt < SETTLE_MS) return 'Changed in the last 2 minutes'
      return null
    },
    [status, busyFiles, tick]
  )

  const lists = useMemo(() => {
    const files = status?.files ?? []
    const active = files.filter((f) => !f.archivedAt)
    const archived = files.filter((f) => f.archivedAt)
    const pending = active.filter((f) => !isDeleted(f))
    const ready = pending.filter((f) => !inProgressReason(f))
    const inProgress = pending.filter((f) => inProgressReason(f))
    const retired = active.filter(isDeleted)
    const group = (list: GitFile[], key: string) => groupItems(list, groupBy, key)
    return {
      active,
      archived,
      pending,
      ready,
      inProgress,
      retired,
      readyRows: group(ready, 'ready'),
      inProgressRows: group(inProgress, 'progress'),
      retiredRows: group(retired, 'retired'),
      archivedRows: group(archived, 'archived')
    }
  }, [status, groupBy, inProgressReason])

  // Opened groups, worked out once per refresh.
  const expansions = useRef(new WeakMap<GroupItem, Item[]>())
  const childrenOf = (g: GroupItem) => {
    let items = expansions.current.get(g)
    if (!items) expansions.current.set(g, (items = expandGroup(g)))
    return items
  }

  // ---- Descriptions: ask Claude about the rows you can see ----

  const statusRef = useRef(status)
  statusRef.current = status
  const descRef = useRef(descriptions)
  descRef.current = descriptions
  const groupDescRef = useRef(groupDescriptions)
  groupDescRef.current = groupDescriptions
  // Filled in while drawing: which rows are on the page.
  const describable = useRef(new Set<string>()) // file paths worth describing one by one
  const drawnGroups = useRef(new Map<string, GroupItem>())
  const onScreen = useRef(new Set<string>()) // file paths and group keys
  const inFlight = useRef(new Set<string>())
  const failed = useRef(new Set<string>())
  const observer = useRef<IntersectionObserver | null>(null)
  const timer = useRef<number | undefined>(undefined)

  const groupSig = (g: GroupItem) => `${g.files.length}|${g.newest ?? ''}|${g.counts.M}|${g.counts.U}|${g.counts.D}`

  const describeVisibleFiles = async () => {
    const batch = (statusRef.current?.files ?? [])
      .filter(
        (f) =>
          onScreen.current.has(f.path) &&
          describable.current.has(f.path) &&
          !descRef.current[f.path] &&
          !inFlight.current.has(f.path) &&
          !failed.current.has(f.path)
      )
      .slice(0, BATCH)
    if (!batch.length) return
    batch.forEach((f) => inFlight.current.add(f.path))
    try {
      const result = await api.describeChanges(project.id, batch)
      setDescriptions((prev) => {
        const next = { ...prev }
        for (const d of result) next[d.path] = d
        return next
      })
      for (const f of batch) if (!result.some((d) => d.path === f.path)) failed.current.add(f.path)
      setDescribeError('')
    } catch (e) {
      batch.forEach((f) => failed.current.add(f.path))
      setDescribeError(errorText(e))
    } finally {
      batch.forEach((f) => inFlight.current.delete(f.path))
      scheduleDescribe()
    }
  }

  const describeVisibleGroups = async () => {
    const batch = [...drawnGroups.current.values()]
      .filter((g) => {
        const done = groupDescRef.current[g.key]
        return onScreen.current.has(g.key) && done?.sig !== groupSig(g) && !inFlight.current.has(g.key) && !failed.current.has(g.key + groupSig(g))
      })
      .slice(0, GROUP_BATCH)
    if (!batch.length) return
    batch.forEach((g) => inFlight.current.add(g.key))
    const counts = (g: GroupItem) =>
      [g.counts.M && `${g.counts.M} modified`, g.counts.U && `${g.counts.U} new`, g.counts.D && `${g.counts.D} deleted`].filter(Boolean).join(', ')
    try {
      const result = await api.describeGroups(
        project.id,
        batch.map((g) => ({ key: g.key, label: g.label, count: g.files.length, letters: counts(g), paths: paths(g.files.slice(0, 40)), newest: g.newest }))
      )
      setGroupDescriptions((prev) => {
        const next = { ...prev }
        for (const g of batch) {
          const d = result.find((r) => r.key === g.key)
          if (d) next[g.key] = { ...d, sig: groupSig(g) }
          else failed.current.add(g.key + groupSig(g))
        }
        return next
      })
      setDescribeError('')
    } catch (e) {
      batch.forEach((g) => failed.current.add(g.key + groupSig(g)))
      setDescribeError(errorText(e))
    } finally {
      batch.forEach((g) => inFlight.current.delete(g.key))
      scheduleDescribe()
    }
  }

  const describeRef = useRef(() => {})
  describeRef.current = () => {
    describeVisibleGroups()
    describeVisibleFiles()
  }

  const scheduleDescribe = () => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => describeRef.current(), 400)
  }

  // Track which rows are on screen; forget them when they're removed.
  const watchRow = useCallback((el: HTMLElement | null) => {
    if (!el) return
    if (!observer.current) {
      observer.current = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.key!
          if (entry.isIntersecting) onScreen.current.add(key)
          else onScreen.current.delete(key)
        }
        scheduleDescribe()
      })
    }
    const obs = observer.current
    obs.observe(el)
    return () => {
      obs.unobserve(el)
      onScreen.current.delete(el.dataset.key!)
    }
  }, [])
  useEffect(() => () => observer.current?.disconnect(), [])

  // Files edited on disk need a fresh description.
  useEffect(() => {
    if (!changes.version || !status) return
    const repoPaths = changes.paths.map((p) => (status.prefix ? `${status.prefix}/${p}` : p))
    setDescriptions((prev) => {
      const next = { ...prev }
      for (const p of repoPaths) delete next[p]
      return next
    })
    repoPaths.forEach((p) => failed.current.delete(p))
    scheduleDescribe()
  }, [changes.version])

  // New rows after a refresh may need describing.
  useEffect(() => {
    scheduleDescribe()
  }, [lists, expanded])

  // ---- Actions ----

  // Run a git action, show its result or error, then refresh.
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    setInfo('')
    try {
      const result = await action()
      if (typeof result === 'string') setInfo(result)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      refresh()
    }
  }

  // Stage exactly these files. With nothing archived, "everything" is staged
  // as the whole project folder, which also picks up brand-new files.
  const stageActive = (files: GitFile[]) =>
    lists.archived.length || files.length !== lists.active.length ? api.gitStage(project.id, paths(files)) : api.gitStage(project.id, [])

  const archive = (files: GitFile[]) => {
    if (files.length) run(() => api.gitArchive(project.id, paths(files)))
  }
  const unarchive = (files: GitFile[]) => {
    if (files.length) run(() => api.gitUnarchive(project.id, paths(files)))
  }

  const showFile = async (f: GitFile) => {
    const untracked = f.workingDir === '?'
    const staged = !hasUnstaged(f) // show the working-tree diff when there is one
    const title = descriptions[f.path]?.title || f.path
    try {
      const text = await api.gitDiff(project.id, f.path, staged, untracked)
      setDiff({ key: f.path, title: `${title} · ${f.path}`, text: text || '(no differences)' })
    } catch (e) {
      setDiff({ key: f.path, title: f.path, text: errorText(e) })
    }
  }

  const showCommit = async (c: GitCommit) => {
    try {
      setDiff({ key: c.hash, title: `${c.subject} · ${c.hash.slice(0, 7)}`, text: await api.gitShow(project.id, c.hash) })
    } catch (e) {
      setDiff({ key: c.hash, title: c.hash, text: errorText(e) })
    }
  }

  const toggleExpanded = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  if (!status) return <p className="muted padded">{error || 'Loading…'}</p>

  if (!status.isRepo) {
    return (
      <div className="padded">
        <p>This folder isn't a Git repository.</p>
        <button className="primary" disabled={busy} onClick={() => run(() => api.gitInit(project.id))}>
          Initialize repository (git init)
        </button>
        {error && <div className="error-line">{error}</div>}
      </div>
    )
  }

  const { active, archived, pending, ready, inProgress, retired } = lists
  const stagedCount = status.files.filter(hasStaged).length
  const readyRetired = retired.filter((f) => !inProgressReason(f))
  // What "Archive older than…" and "Stage ready" work on.
  const settled = [...ready, ...readyRetired]
  const olderThan = (ms: number) =>
    settled.filter((f) => {
      const t = changedAt(f)
      return t !== undefined && Date.now() - t > ms
    })

  // ---- Drawing rows ----

  // Filled in as rows are drawn: the order (for shift-click ranges) and the
  // files behind each row (for "Archive selected").
  const order: string[] = []
  const rowFiles = new Map<string, GitFile[]>()
  describable.current = new Set()
  drawnGroups.current = new Map()
  const describeAllFiles = active.length <= DESCRIBE_FILES_UP_TO

  const pick = (key: string, shift: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      const from = lastPicked.current ? order.indexOf(lastPicked.current) : -1
      const to = order.indexOf(key)
      if (shift && from >= 0 && to >= 0) {
        for (const k of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(k)
      } else if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
    lastPicked.current = key
  }

  const checkbox = (key: string, isArchived: boolean) =>
    isArchived ? (
      <span className="row-check" />
    ) : (
      <input
        type="checkbox"
        className="row-check"
        checked={selected.has(key)}
        title="Select (Shift-click to select a range)"
        onClick={(e) => {
          e.stopPropagation()
          pick(key, e.shiftKey)
        }}
        onChange={() => {}}
      />
    )

  const stageButtons = (files: GitFile[]) => {
    const unstaged = files.filter(hasUnstaged)
    const staged = files.filter(hasStaged)
    return (
      <>
        {unstaged.length > 0 && (
          <button
            className="icon-button small"
            title={files.length > 1 ? `Stage these ${unstaged.length}` : 'Stage'}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation()
              run(() => api.gitStage(project.id, paths(unstaged)))
            }}
          >
            +
          </button>
        )}
        {staged.length > 0 && (
          <button
            className="icon-button small"
            title={files.length > 1 ? `Unstage these ${staged.length}` : 'Unstage'}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation()
              run(() => api.gitUnstage(project.id, paths(staged)))
            }}
          >
            −
          </button>
        )}
      </>
    )
  }

  const archiveButton = (files: GitFile[], isArchived: boolean) =>
    isArchived ? (
      <button
        className="text-button small row-action"
        title="Move back to Pending"
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation()
          unarchive(files)
        }}
      >
        Unarchive
      </button>
    ) : (
      <button
        className="text-button small row-action"
        title="Hide from Pending until it changes again. Nothing in the repo changes."
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation()
          archive(files)
        }}
      >
        Archive
      </button>
    )

  const dateText = (f: GitFile) => {
    const t = changedAt(f)
    if (t === undefined) return { short: '', long: isDeleted(f) ? 'Deleted (date unknown)' : '' }
    if (f.modifiedAt !== undefined) return { short: shortDate(t), long: `Changed ${fullDate(t)}` }
    return f.deletedApprox
      ? { short: `~${shortDate(t)}`, long: `Deleted around ${fullDate(t)} (from its folder's last change)` }
      : { short: shortDate(t), long: `Deleted ${fullDate(t)}` }
  }

  const fileRow = (f: GitFile, depth: number, describe: boolean, isArchived: boolean) => {
    order.push(f.path)
    rowFiles.set(f.path, [f])
    if (describe) describable.current.add(f.path)
    const letter = isDeleted(f) ? 'D' : f.workingDir === '?' ? 'U' : hasStaged(f) ? f.index : f.workingDir
    const d = descriptions[f.path]
    const working = isArchived ? null : inProgressReason(f)
    const date = dateText(f)
    const archivedNote = f.archivedAt ? `\nArchived ${fullDate(f.archivedAt)}` : ''
    const tooltip = (d ? `${d.detail}\n\n${f.path}` : f.path) + (date.long ? `\n${date.long}` : '') + archivedNote + (working ? `\n\n${working}` : '')
    return (
      <div
        key={f.path}
        data-key={f.path}
        ref={watchRow}
        className={(diff?.key === f.path ? 'git-row selected' : 'git-row') + (isArchived ? ' archived' : '')}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={() => showFile(f)}
        title={tooltip}
      >
        {checkbox(f.path, isArchived)}
        <span className={`git-letter letter-${letter}`}>{letter}</span>
        <span className={d ? 'ellipsis' : 'ellipsis muted'}>{d ? d.title : basename(f.path)}</span>
        {working && <span className="working-dot" title={working} />}
        {hasStaged(f) && <span className="pill">staged</span>}
        <span className="git-date" title={date.long}>
          {date.short}
        </span>
        {archiveButton([f], isArchived)}
        {stageButtons([f])}
      </div>
    )
  }

  const groupRow = (g: GroupItem, depth: number, isArchived: boolean, out: React.ReactNode[]) => {
    order.push(g.key)
    rowFiles.set(g.key, g.files)
    drawnGroups.current.set(g.key, g)
    const isOpen = expanded.has(g.key)
    const d = groupDescriptions[g.key]
    const range =
      g.newest === undefined || g.oldest === undefined
        ? ''
        : shortDate(g.oldest) === shortDate(g.newest)
          ? shortDate(g.newest)
          : `${shortDate(g.oldest)} – ${shortDate(g.newest)}`
    const longRange =
      g.newest === undefined || g.oldest === undefined
        ? ''
        : g.newest === g.oldest
          ? `Changed ${fullDate(g.newest)}`
          : `Changed between ${fullDate(g.oldest)} and ${fullDate(g.newest)}`
    const counts = [
      g.counts.M && `${g.counts.M.toLocaleString()} modified`,
      g.counts.U && `${g.counts.U.toLocaleString()} new`,
      g.counts.D && `${g.counts.D.toLocaleString()} deleted`
    ]
      .filter(Boolean)
      .join(', ')
    const staged = g.files.filter(hasStaged).length
    const tooltip = [d ? `${d.title}\n${d.detail}` : '', `${g.label}: ${plural(g.files.length, 'file')} (${counts})`, longRange, g.base ? `Folder: ${g.base}` : '']
      .filter(Boolean)
      .join('\n')
    out.push(
      <div
        key={g.key}
        data-key={g.key}
        ref={watchRow}
        className={'git-row git-group-row' + (isArchived ? ' archived' : '')}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={() => toggleExpanded(g.key)}
        title={tooltip}
      >
        {checkbox(g.key, isArchived)}
        <span className="git-caret">{isOpen ? '▾' : '▸'}</span>
        <span className="ellipsis">
          <span className="group-label">{g.label}</span>
          {d && <span className="muted"> · {d.title}</span>}
        </span>
        <span className="git-counts">
          {g.counts.M > 0 && <span className="letter-M">{g.counts.M.toLocaleString()}M</span>}
          {g.counts.U > 0 && <span className="letter-U">{g.counts.U.toLocaleString()}U</span>}
          {g.counts.D > 0 && <span className="letter-D">{g.counts.D.toLocaleString()}D</span>}
        </span>
        {staged > 0 && <span className="pill">{staged === g.files.length ? 'staged' : `${staged} staged`}</span>}
        <span className="git-date" title={longRange}>
          {range}
        </span>
        {archiveButton(g.files, isArchived)}
        {stageButtons(g.files)}
      </div>
    )
    const hint = isArchived ? null : ignoreSuggestion(g)
    // .gitignore patterns are relative to the project folder.
    const inProject = !hint ? '' : !status.prefix ? hint.folder : hint.folder.startsWith(status.prefix + '/') ? hint.folder.slice(status.prefix.length + 1) : ''
    if (hint && inProject) {
      const pattern = '/' + inProject
      out.push(
        <div key={g.key + '|hint'} className="ignore-hint" style={{ marginLeft: 28 + depth * 16 }}>
          <span>
            Looks like {hint.why} and isn't in .gitignore.
          </span>
          <button
            className="text-button small"
            disabled={busy}
            title={`Append ${pattern} to the .gitignore in ${project.path}`}
            onClick={() => run(() => api.gitIgnore(project.id, pattern))}
          >
            Add {pattern} to .gitignore
          </button>
        </div>
      )
    }
    if (isOpen) drawList(g.key, childrenOf(g), depth + 1, g.files.length, isArchived, out)
  }

  // Draw a list of rows (paged), with opened groups drawn underneath.
  const drawList = (listKey: string, items: Item[], depth: number, setSize: number, isArchived: boolean, out: React.ReactNode[]) => {
    const sorted = sortItems(items, sort)
    const limit = shown[listKey] ?? PAGE
    const describeFiles = describeAllFiles || setSize <= DESCRIBE_GROUP_FILES_UP_TO
    let heading = ''
    for (const item of sorted.slice(0, limit)) {
      if (depth === 0 && byDay && sort !== 'name') {
        const h = dayHeading(itemNewest(item))
        if (h !== heading) {
          out.push(
            <div key={`${listKey}|day|${h}`} className="day-title">
              {h}
            </div>
          )
          heading = h
        }
      }
      if (item.kind === 'file') out.push(fileRow(item.file, depth, describeFiles, isArchived))
      else groupRow(item, depth, isArchived, out)
    }
    if (sorted.length > limit) {
      out.push(
        <button
          key={`${listKey}|more`}
          className="text-button small show-more"
          onClick={() => setShown((s) => ({ ...s, [listKey]: limit + PAGE }))}
        >
          Show {Math.min(PAGE, sorted.length - limit)} more of {sorted.length.toLocaleString()}
        </button>
      )
    }
  }

  const listRows = (listKey: string, rows: { items: Item[] }, files: GitFile[], isArchived = false) => {
    const out: React.ReactNode[] = []
    drawList(listKey, rows.items, 0, files.length, isArchived, out)
    return out
  }

  const group = (key: keyof typeof open, title: string, count: number, body: React.ReactNode) => (
    <div className="git-group">
      <button className="section-title" onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}>
        <span>
          {open[key] ? '▾' : '▸'} {title} ({count.toLocaleString()})
        </span>
      </button>
      {open[key] && body}
    </div>
  )

  const readyList = open.pending ? listRows('ready', lists.readyRows, ready) : null
  const inProgressList = open.pending ? listRows('progress', lists.inProgressRows, inProgress) : null
  const retiredList = open.retired ? listRows('retired', lists.retiredRows, retired) : null
  const archivedList = open.archived ? listRows('archived', lists.archivedRows, archived, true) : null

  // Selected rows that are still drawn, and the files behind them.
  const selectedFiles = (() => {
    const seen = new Map<string, GitFile>()
    for (const key of selected) for (const f of rowFiles.get(key) ?? []) if (!f.archivedAt) seen.set(f.path, f)
    return [...seen.values()]
  })()

  const commit = () =>
    run(async () => {
      if (!stagedCount) await stageActive(active) // nothing staged: commit everything not archived
      const result = await api.gitCommit(project.id, commitMessage)
      setCommitMessage('')
      return result
    })
  const canCommit = stagedCount > 0 || active.length > 0

  const picked = lists.readyRows.picked
  const groupingNote = groupBy === 'auto' && active.length > 8 ? ` (${GROUP_LABELS[picked].toLowerCase()})` : ''

  return (
    <div className="git-panel">
      <div className="git-header">
        <div className="row wrap">
          <span className="muted">Branch</span>
          {status.branches.length > 0 ? (
            <select value={status.branch} disabled={busy} onChange={(e) => run(() => api.gitCheckout(project.id, e.target.value))}>
              {status.branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          ) : (
            <strong>{status.branch || '(none)'}</strong>
          )}
          {status.tracking && (
            <span className="muted" title={`Tracking ${status.tracking}`}>
              ↑{status.ahead} ↓{status.behind}
            </span>
          )}
          <span className="spacer" />
          <button disabled={busy} onClick={() => run(() => api.gitPull(project.id))}>
            Pull
          </button>
          <button disabled={busy} onClick={() => run(() => api.gitPush(project.id))}>
            Push
          </button>
          <button
            className="icon-button"
            title="Refresh"
            disabled={busy}
            onClick={() => {
              failed.current.clear()
              refresh().then(scheduleDescribe)
            }}
          >
            ⟳
          </button>
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            if (!newBranch.trim()) return
            run(async () => {
              await api.gitCreateBranch(project.id, newBranch.trim())
              setNewBranch('')
            })
          }}
        >
          <Dictate>
            <input placeholder="New branch name" value={newBranch} onChange={(e) => setNewBranch(e.target.value)} />
          </Dictate>
          <button type="submit" disabled={busy || !newBranch.trim()}>
            Create branch
          </button>
        </form>
      </div>

      {error && <div className="error-line">{error}</div>}
      {info && <div className="info-line">{info}</div>}
      {describeError && <div className="error-line">Couldn't describe changes: {describeError}</div>}

      <div className={selected.size ? 'git-lists selecting' : 'git-lists'}>
        {status.files.length > 0 && (
          <div className="git-toolbar">
            <select value={sort} onChange={(e) => setSort(e.target.value as SortOrder)} title="Sort">
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="name">By name</option>
            </select>
            <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} title="Bundle related changes into one row">
              {(Object.keys(GROUP_LABELS) as GroupBy[]).map((g) => (
                <option key={g} value={g}>
                  Group: {GROUP_LABELS[g]}
                  {g === 'auto' ? groupingNote : ''}
                </option>
              ))}
            </select>
            <label title="Split the lists into Today, Yesterday, This week and Older">
              <input type="checkbox" checked={byDay} disabled={sort === 'name'} onChange={(e) => setByDay(e.target.checked)} />
              By day
            </label>
            <span className="spacer" />
            <select
              value=""
              disabled={busy || !settled.length}
              title="Hide older changes from Pending. Nothing in the repo changes; they come back if they change again."
              onChange={(e) => {
                const files = olderThan(Number(e.target.value))
                if (files.length) archive(files)
                else setInfo('Nothing that old to archive.')
              }}
            >
              <option value="" disabled>
                Archive older than…
              </option>
              {OLDER_THAN.map(([label, ms]) => (
                <option key={label} value={ms}>
                  {label} ({olderThan(ms).length.toLocaleString()})
                </option>
              ))}
            </select>
          </div>
        )}
        {status.files.length > 0 && (
          <div className="row end small">
            {selectedFiles.length > 0 && (
              <>
                <span className="muted">{plural(selectedFiles.length, 'file')} selected</span>
                <button className="text-button" disabled={busy} onClick={() => run(() => api.gitStage(project.id, paths(selectedFiles)))}>
                  Stage selected
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  title="Hide the selected changes from Pending. Nothing in the repo changes."
                  onClick={() => {
                    archive(selectedFiles)
                    setSelected(new Set())
                  }}
                >
                  Archive selected
                </button>
                <button className="text-button" onClick={() => setSelected(new Set())}>
                  Clear
                </button>
                <span className="spacer" />
              </>
            )}
            {active.length > 0 && (
              <button
                className="text-button"
                disabled={busy}
                title={archived.length ? 'Stage everything except archived changes' : 'Stage everything'}
                onClick={() => run(() => stageActive(active))}
              >
                Stage all
              </button>
            )}
            {stagedCount > 0 && (
              <button className="text-button" disabled={busy} onClick={() => run(() => api.gitUnstage(project.id, []))}>
                Unstage all
              </button>
            )}
          </div>
        )}

        {group(
          'pending',
          'Pending',
          pending.length,
          <>
            <div className="subgroup">
              <span className="subgroup-title ready">Ready to commit ({ready.length.toLocaleString()})</span>
              {settled.length > 0 && (
                <button
                  className="text-button"
                  disabled={busy}
                  title="Stage every ready file (new, edited and deleted), except archived ones"
                  onClick={() => run(() => api.gitStage(project.id, paths(settled)))}
                >
                  Stage ready
                </button>
              )}
            </div>
            {readyList}
            {!ready.length && <p className="muted small group-empty">Nothing ready yet.</p>}

            <div className="subgroup">
              <span className="subgroup-title" title="Being edited by an agent or the orchestrator, or changed in the last 2 minutes">
                In progress ({inProgress.length.toLocaleString()})
              </span>
            </div>
            {inProgressList}
            {!inProgress.length && <p className="muted small group-empty">Nothing being worked on.</p>}
          </>
        )}

        {group(
          'retired',
          'Retired',
          retired.length,
          <>
            {retiredList}
            {!retired.length && <p className="muted small group-empty">No deleted files.</p>}
          </>
        )}

        {archived.length > 0 &&
          group(
            'archived',
            'Archived',
            archived.length,
            <>
              <div className="subgroup">
                <span className="subgroup-title" title="Archiving only hides changes in Evani.App. Nothing in the repo was changed.">
                  Hidden until they change again
                </span>
                <button className="text-button" disabled={busy} onClick={() => unarchive(archived)}>
                  Unarchive all
                </button>
              </div>
              {archivedList}
            </>
          )}

        {group(
          'committed',
          'Committed',
          commits.length,
          <>
            {commits.map((c) => (
              <div
                key={c.hash}
                className={diff?.key === c.hash ? 'git-row selected' : 'git-row'}
                onClick={() => showCommit(c)}
                title={`${c.subject}${c.body ? `\n\n${c.body}` : ''}\n\n${c.hash.slice(0, 7)} · ${c.author} · ${new Date(c.date).toLocaleString()}`}
              >
                <span className="git-letter letter-C">✓</span>
                <span className="ellipsis">{c.subject}</span>
                <span className="muted small mono">{c.hash.slice(0, 7)}</span>
                <span className="muted small">{ago(c.date)}</span>
              </div>
            ))}
            {!commits.length && <p className="muted small group-empty">No commits yet.</p>}
          </>
        )}
      </div>

      <div className="commit-box">
        <Dictate>
          <textarea
            placeholder="Commit message (Ctrl+Enter to commit)"
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && commitMessage.trim() && canCommit) commit()
            }}
          />
        </Dictate>
        <button className="primary" disabled={busy || !commitMessage.trim() || !canCommit} onClick={commit}>
          {stagedCount > 0 ? `Commit ${stagedCount.toLocaleString()} staged` : `Commit all ${active.length.toLocaleString()}`}
        </button>
      </div>

      {diff && (
        <div className="diff">
          <div className="diff-header">
            <span className="ellipsis" title={diff.title}>
              {diff.title}
            </span>
            <button className="icon-button small" title="Close" onClick={() => setDiff(null)}>
              ×
            </button>
          </div>
          <pre className="diff-body">
            {diff.text.split('\n').map((line, i) => (
              <div key={i} className={diffLineClass(line)}>
                {line || ' '}
              </div>
            ))}
          </pre>
        </div>
      )}
    </div>
  )
}

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'diff-meta'
  if (line.startsWith('+')) return 'diff-add'
  if (line.startsWith('-')) return 'diff-del'
  if (line.startsWith('@@')) return 'diff-hunk'
  if (/^(diff |index |new file|commit |Author:|Date:)/.test(line)) return 'diff-meta'
  return ''
}
