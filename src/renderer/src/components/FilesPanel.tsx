// Files tab: what the agent is doing to the project's files, live, and the project
// tree with an editor. At the top, "Right now" names the file the agent is on and
// who's on it, with the branch and whether anything is waiting to be committed.
// In the tree, a file the agent is reading or editing shimmers (an eye and
// "Reading", or a pencil and "Editing"), and the folders on the way to it are
// underlined; files changed but not committed show their added and removed
// lines; once a change is in a commit the file turns green for five minutes.
// All of it comes from the agent's tool-call events and git (src/main/fileActivity.ts):
// no model calls. The tree hides .gitignore'd files and node_modules, and
// refreshes when files change on disk, so the agent's edits show live.
// Stage 5b C6 (switch files.view on: the update carries `desk`): a file someone has
// reserved shows a lock with who has it (J9·T1) and its revision (r9b); one a task is
// changing, a pencil; folders count the marked files inside; "Who has which file" lists
// them all, with the helpers' own copies. Off or shadow: no `desk`, the tab is today's.

import { Fragment, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
// Monaco loads the first time a file is opened, not at start-up.
const Editor = lazy(() => import('./CodeEditor'))
import type { FileEntry, Project } from '../../../shared/types'
import type { FileChanges } from '../App'
import { api, errorText } from '../util'
import { formatBytes, mediaKindFor } from '../../../shared/xshare'
import { openShareToX } from '../shareStore'
import { isPinned, pinToChat } from '../pinStore' // Pin to chat
import { fileBlock, fileKey, looksSecret } from '../../../shared/pinned'
import Dictate from './Dictate'
import {
  baseName,
  changeSummary,
  currentMark,
  parentOf,
  routeOf,
  treeMarks,
  typeBadge,
  type ChangedFile,
  type FileActivityView,
  type FileMark,
  type TouchKind
} from '../../../shared/fileActivity'
import { FILES_TEXT, nowPrefix } from '../../../shared/filesPanelText'
import { copyTip, viewMark, viewTip, viewTreeMarks, type ViewFile } from '../../../shared/fileDesk'
import '../fileActivity.css'
import { isInsideBox } from '../../../shared/domTarget'

interface OpenFile {
  path: string
  saved: string // content on disk
  value: string // content in the editor
  binary: boolean
  tooLarge: boolean
  changedOnDisk: boolean
  missing: boolean
}

const FADE_LEAD_MS = 1200 // how long a green file takes to fade back

// ---- Small pieces ----

const Icon = ({ d, className }: { d: string; className?: string }) => (
  <svg className={className ?? 'fa-icon'} viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
)
const EYE = 'M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'
const PENCIL = 'M10.8 2.2a1.6 1.6 0 0 1 2.3 2.3L5.5 12.1 2.5 13l.9-3 7.4-7.8Z M9.5 3.6l2.3 2.3'
const CHECK = 'M3 8.5l3.2 3L13 4.5'
const BRANCH = 'M5 2.5v7 M5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z M11 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z M11 6.5c0 3-6 2.5-6 4'
const FOLDER = 'M1.8 4.2c0-.6.4-1 1-1h3.4l1.4 1.5h5.6c.6 0 1 .4 1 1v6.4c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1V4.2Z'
const SEARCH = 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z M10.6 10.6 14 14'
const LOCK = 'M5 7V5.2a3 3 0 0 1 6 0V7 M3.8 7h8.4v6.2H3.8Z'

const kindIcon = (kind: TouchKind) => <Icon d={kind === 'edit' ? PENCIL : EYE} />

// Stage 5b C6: who has a file (a lock: reserved, or kept for a task whose helper stopped; a pencil: a task's change in
// progress) and its revision; everything else in its tooltip.
function DeskMark({ f }: { f: ViewFile }) {
  const m = viewMark(f)
  return (
    <span className={`fa-desk fa-desk-${m.kind}`} title={viewTip(f)} data-test="files-desk-mark" data-kind={m.kind}>
      <Icon d={m.kind === 'changing' ? PENCIL : LOCK} />
      <span className="fa-desk-who">{m.label}</span>
      <span className="fa-desk-rev">{m.rev}</span>
    </span>
  )
}
const pillText = (m: FileMark) => (m.lastKind === 'edit' ? 'Editing' : 'Reading')
const touchedText = (kind: TouchKind) => (kind === 'edit' ? FILES_TEXT.touchedEdit : FILES_TEXT.touchedRead)

function fmtDate(ms: number | undefined): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString('en-GB', sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, (now - ms) / 1000)
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} days ago`
}

function where(path: string): string {
  const folder = parentOf(path)
  return folder ? folder : 'the project folder'
}

// A remembered on/off choice for the toolbar.
function useToggle(key: string, initial: boolean): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    const saved = localStorage.getItem(key)
    return saved === null ? initial : saved === '1'
  })
  return [
    on,
    () =>
      setOn((v) => {
        localStorage.setItem(key, v ? '0' : '1')
        return !v
      })
  ]
}

function ChangeCounts({ change }: { change: ChangedFile }) {
  if (change.status === 'untracked' || change.status === 'added') return <span className="fa-counts"><span className="fa-plus">new</span></span>
  if (change.status === 'deleted') return <span className="fa-counts"><span className="fa-minus">deleted</span></span>
  if (change.added === undefined) return <span className="fa-counts">changed</span>
  return (
    <span className="fa-counts" title={`${change.added} lines added, ${change.deleted} removed`}>
      <span className="fa-plus">+{change.added}</span> <span className="fa-minus">−{change.deleted}</span>
    </span>
  )
}

// Each project's open folders, kept while Evani.App runs, so switching projects
// and back finds the tree as you left it.
const openFolders = new Map<string, Set<string>>()

export default function FilesPanel({ project, changes }: { project: Project; changes: FileChanges }) {
  const [children, setChildren] = useState<Map<string, FileEntry[]>>(new Map()) // folder -> entries ('' is the root)
  const [expanded, setExpandedState] = useState<Set<string>>(() => openFolders.get(project.id) ?? new Set())
  const setExpanded = (next: Set<string> | ((prev: Set<string>) => Set<string>)) =>
    setExpandedState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next
      openFolders.set(project.id, value)
      return value
    })
  const [file, setFile] = useState<OpenFile | null>(null)
  const [error, setError] = useState('')
  const [view, setView] = useState<FileActivityView | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ paths: string[]; partial: boolean } | null>(null)
  const [showAllTouched, setShowAllTouched] = useState(false)
  const [touchedOpen, toggleTouchedOpen] = useToggle('files.touchedOpen', true)
  const [follow, toggleFollow] = useToggle('files.followClaude', true)
  const [onlyChanged, toggleOnlyChanged] = useToggle('files.onlyChanged', false)
  const [showSizes, toggleShowSizes] = useToggle('files.showSizes', false)
  const [deskOpen, toggleDeskOpen] = useToggle('files.deskOpen', true)
  const [showAllDesk, setShowAllDesk] = useState(false)
  const [now, setNow] = useState(Date.now())

  const fileRef = useRef(file)
  fileRef.current = file
  const childrenRef = useRef(children)
  childrenRef.current = children
  const treeRef = useRef<HTMLDivElement>(null)

  const dirty = !!file && file.value !== file.saved
  const marks = useMemo(() => treeMarks(view), [view])
  const current = useMemo(() => currentMark(view), [view])
  const lastTouched = view?.marks.find((m) => !m.hidden) ?? view?.marks[0] ?? null
  // Stage 5b C6 (files.view on): the shared record's marks.
  const desk = view?.desk ?? null
  const deskMarks = useMemo(() => viewTreeMarks(desk), [desk])

  const loadDir = async (rel: string) => {
    try {
      const entries = await api.listDir(project.id, rel)
      setChildren((prev) => new Map(prev).set(rel, entries))
    } catch {
      // The folder was deleted.
      setChildren((prev) => {
        const next = new Map(prev)
        next.delete(rel)
        return next
      })
    }
  }

  useEffect(() => {
    loadDir('')
    for (const folder of expanded) loadDir(folder)
  }, [])

  // The live picture: this project's only (each project keeps its own in the main process).
  useEffect(() => {
    let live = true
    api
      .fileActivityWatch(project.id)
      .then((v) => live && setView(v))
      .catch(() => {})
    const off = api.onFileActivity((id, v) => {
      if (id === project.id) setView(v)
    })
    return () => {
      live = false
      off()
      api.fileActivityUnwatch(project.id).catch(() => {})
    }
  }, [project.id])

  // "2 min ago" stays right (a slow tick; nothing moves in between).
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 20_000)
    return () => clearInterval(timer)
  }, [])
  // A green file fades over the last moments of its five minutes: wake up as that starts.
  useEffect(() => {
    const starts = (view?.committed ?? []).map((c) => c.at + view!.fadeMs - FADE_LEAD_MS).filter((t) => t > Date.now())
    if (!starts.length) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(...starts) - Date.now() + 20)
    return () => clearTimeout(timer)
  }, [view, now])
  const fading = useMemo(() => new Set((view?.committed ?? []).filter((c) => Math.max(now, Date.now()) >= c.at + view!.fadeMs - FADE_LEAD_MS).map((c) => c.path)), [view, now])

  // Files changed on disk: re-list the affected folders and reload the open file.
  useEffect(() => {
    if (!changes.version) return
    const folders = new Set(changes.paths.map(parentOf))
    for (const folder of folders) if (childrenRef.current.has(folder)) loadDir(folder)
    const open = fileRef.current
    if (open && changes.paths.includes(open.path)) reloadFromDisk(open.path)
  }, [changes.version])

  // Open every folder on the way to `rel` (and `rel` itself if it's a folder).
  const reveal = (rel: string, isDir: boolean, scroll = true) => {
    const folders = [...routeOf(rel), ...(isDir ? [rel] : [])]
    setExpanded((prev) => {
      if (folders.every((f) => prev.has(f))) return prev
      const next = new Set(prev)
      for (const f of folders) next.add(f)
      return next
    })
    for (const f of folders) if (!childrenRef.current.has(f)) loadDir(f)
    if (scroll)
      setTimeout(() => {
        const row = treeRef.current?.querySelector(`[data-path="${CSS.escape(rel)}"]`)
        row?.scrollIntoView({ block: 'nearest' })
      }, 120)
  }

  // Follow the agent: show the file it's on (unless it's hidden from the tree).
  useEffect(() => {
    if (follow && current && !current.hidden) reveal(current.path, !!current.dir)
  }, [follow, current?.path])

  // Find a file: across the whole project (not just open folders).
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setFound(null)
      return
    }
    let live = true
    const timer = setTimeout(() => {
      api
        .findFiles(project.id, q)
        .then((r) => live && setFound(r))
        .catch(() => live && setFound({ paths: [], partial: false }))
    }, 180)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [query, project.id])

  const toggle = (rel: string) => {
    const next = new Set(expanded)
    if (next.has(rel)) next.delete(rel)
    else {
      next.add(rel)
      loadDir(rel)
    }
    setExpanded(next)
  }

  const openFile = async (rel: string) => {
    if (dirty && !confirm(`Discard unsaved changes to ${file!.path}?`)) return
    try {
      const result = await api.readFile(project.id, rel)
      setFile({ path: rel, saved: result.content, value: result.content, binary: result.binary, tooLarge: result.tooLarge, changedOnDisk: false, missing: false })
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const reloadFromDisk = async (rel: string, force = false) => {
    try {
      const result = await api.readFile(project.id, rel)
      setFile((f) => {
        if (!f || f.path !== rel) return f
        if (result.content === f.saved && !force) return { ...f, missing: false }
        // No unsaved edits: just take the new content. Otherwise ask first.
        if (force || f.value === f.saved) return { ...f, saved: result.content, value: result.content, changedOnDisk: false, missing: false }
        return { ...f, changedOnDisk: true, missing: false }
      })
    } catch {
      setFile((f) => (f && f.path === rel ? { ...f, missing: true } : f))
    }
  }

  const save = async () => {
    const f = fileRef.current
    if (!f || f.binary || f.tooLarge) return
    try {
      await api.writeFile(project.id, f.path, f.value)
      setFile((cur) => (cur && cur.path === f.path ? { ...cur, saved: f.value, changedOnDisk: false, missing: false } : cur))
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save

  // Right-click a file or folder: "Pin to chat" (pinStore.ts): a chip above the chat's message box, and its place
  // (and a small text file's text) goes to the agent with the next message. The same one twice changes nothing.
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; isDir: boolean } | null>(null)
  const [pinNote, setPinNote] = useState('')
  const menuBox = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !isInsideBox(menuBox.current, e.target)) setMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])
  useEffect(() => {
    if (!pinNote) return
    const timer = setTimeout(() => setPinNote(''), 5000)
    return () => clearTimeout(timer)
  }, [pinNote])
  const openMenu = (e: React.MouseEvent, rel: string, isDir: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 220), y: Math.min(e.clientY, window.innerHeight - 90), path: rel, isDir })
  }
  const pinFile = async (rel: string, isDir: boolean) => {
    setMenu(null)
    const key = fileKey(project.id, rel)
    if (isPinned(project.id, key)) {
      setPinNote(`${baseName(rel)} is already pinned to the chat.`)
      return
    }
    try {
      let content: string | undefined
      let note: string | undefined
      if (!isDir) {
        if (looksSecret(rel)) note = 'Its text isn’t added here because it may hold passwords or keys.'
        else {
          const r = await api.readFile(project.id, rel)
          if (r.binary) note = 'It isn’t a text file.'
          else if (r.tooLarge) note = 'It is too big to add whole.'
          else content = r.content
        }
      }
      const block = fileBlock({ relPath: rel, fullPath: `${project.path.replace(/[\\/]+$/, '')}/${rel}`, isDir, content, note })
      const r = pinToChat(project.id, { key, kind: 'file', title: block.title, text: block.text, images: [] })
      setPinNote(r === 'added' ? `Pinned ${block.title} to the chat. Say what you want done with it, then send.` : `${block.title} is already pinned to the chat.`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  // Open Share to X with this image, GIF or video attached.
  const shareToX = (rel: string) => openShareToX({ paths: [`${project.path.replace(/[\\/]+$/, '')}/${rel}`], projectId: project.id })

  const closeFile = () => {
    if (dirty && !confirm(`Discard unsaved changes to ${file!.path}?`)) return
    setFile(null)
  }

  const refresh = async () => {
    for (const folder of childrenRef.current.keys()) loadDir(folder)
    try {
      setView(await api.fileActivityRefresh(project.id))
    } catch {
      // Shown again on the next update.
    }
  }

  const pick = (rel: string, isDir: boolean) => {
    setQuery('')
    reveal(rel, isDir)
    if (!isDir) openFile(rel)
  }

  // "Only changed": files with something to show, and the folders on their way.
  const interesting = useMemo(() => {
    const keep = new Set<string>()
    const add = (p: string) => {
      keep.add(p)
      for (const f of routeOf(p)) keep.add(f)
    }
    for (const p of marks.changed.keys()) add(p)
    for (const p of marks.committed) add(p)
    for (const m of view?.marks ?? []) if (!m.hidden) add(m.path)
    for (const p of deskMarks.files.keys()) add(p)
    return keep
  }, [marks, view, deskMarks])

  // ---- The tree ----

  const rightSide = (entry: FileEntry, active: FileMark | undefined, committed: boolean, change: ChangedFile | undefined) => {
    if (active)
      return (
        <span className={`fa-pill ${active.lastKind}`}>
          {kindIcon(active.lastKind)}
          {pillText(active)}
        </span>
      )
    if (committed)
      return (
        <span className="fa-pill done">
          <Icon d={CHECK} />
          Committed
        </span>
      )
    if (entry.isDir) {
      const n = marks.changedCount.get(entry.path) ?? (change ? 1 : 0)
      return n ? <span className="fa-changed-count">{n} changed</span> : null
    }
    if (change) return <ChangeCounts change={change} />
    return <span className="fa-meta">{showSizes ? (entry.size !== undefined ? formatBytes(entry.size) : '') : fmtDate(entry.mtimeMs)}</span>
  }

  const renderFolder = (rel: string, depth: number) =>
    (children.get(rel) || [])
      .filter((entry) => !onlyChanged || interesting.has(entry.path))
      .map((entry) => {
        const active = marks.active.get(entry.path)
        const committed = marks.committed.has(entry.path)
        const change = marks.changed.get(entry.path)
        const touched = marks.touched.get(entry.path)
        const route = entry.isDir ? marks.route.get(entry.path) : undefined
        const greenRoute = entry.isDir && marks.committedRoute.has(entry.path)
        const pending = !committed && (!!change || (entry.isDir && marks.changedCount.has(entry.path)))
        const showDot = touched && !active && !(touched.committedAt && touched.committedAt >= touched.at)
        const cls = ['tree-row', 'fa-row']
        if (file?.path === entry.path) cls.push('selected')
        if (active) cls.push('fa-active', `fa-${active.lastKind}`)
        else if (committed) cls.push('fa-committed', ...(fading.has(entry.path) ? ['fa-fading'] : []))
        if (route) cls.push('fa-route', `fa-route-${route}`)
        if (greenRoute && !route) cls.push('fa-committed-route')
        if (pending && !active) cls.push('fa-pending')
        const badge = entry.isDir ? '' : typeBadge(entry.name)
        const held = entry.isDir ? undefined : deskMarks.files.get(entry.path)
        const heldInside = entry.isDir ? deskMarks.folders.get(entry.path) ?? 0 : 0
        return (
          <Fragment key={entry.path}>
            <div
              className={cls.join(' ')}
              data-path={entry.path}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => (entry.isDir ? toggle(entry.path) : openFile(entry.path))}
              onContextMenu={(e) => openMenu(e, entry.path, entry.isDir)}
              title={entry.path}
            >
              <span className="tree-icon">{entry.isDir ? (expanded.has(entry.path) ? '▾' : '▸') : ''}</span>
              {entry.isDir ? <Icon d={FOLDER} className="fa-folder" /> : <span className={badge ? 'fa-badge' : 'fa-badge none'}>{badge}</span>}
              <span className={entry.isDir ? 'tree-name folder fa-name' : 'tree-name fa-name'}>{entry.name}</span>
              {showDot && <span className={`fa-dot ${touched!.kind}`} title={touchedText(touched!.kind)} aria-label={touchedText(touched!.kind)} />}
              {pending && !entry.isDir && <span className="fa-dot pending" title="Not committed" aria-label="Not committed" />}
              {held && <DeskMark f={held} />}
              {heldInside > 0 && (
                <span className="fa-desk-count" data-test="files-desk-folder" title={`${heldInside} file${heldInside === 1 ? '' : 's'} inside reserved or being changed`}>
                  <Icon d={LOCK} />
                  {heldInside}
                </span>
              )}
              <span className="fa-right">{rightSide(entry, active, committed, change)}</span>
              {!entry.isDir && mediaKindFor(entry.name) && (
                <button
                  className="xs-tree-share"
                  title="Share to X"
                  onClick={(e) => {
                    e.stopPropagation()
                    shareToX(entry.path)
                  }}
                >
                  Share to X
                </button>
              )}
            </div>
            {entry.isDir && expanded.has(entry.path) && renderFolder(entry.path, depth + 1)}
          </Fragment>
        )
      })

  // ---- the "Agent touched" list ----

  const touchedList = (view?.marks ?? []).filter((m) => !m.dir)
  const shownTouched = showAllTouched ? touchedList : touchedList.slice(0, 6)
  const touchedPill = (m: FileMark) => {
    if (m.active)
      return (
        <span className={`fa-pill ${m.lastKind}`}>
          {kindIcon(m.lastKind)}
          {pillText(m)}
        </span>
      )
    if (marks.committed.has(m.path))
      return (
        <span className="fa-pill done">
          <Icon d={CHECK} />
          Committed
        </span>
      )
    return (
      <span className={`fa-pill quiet ${m.kind}`}>
        {kindIcon(m.kind)}
        {m.kind === 'edit' ? 'Edited' : 'Read'}
      </span>
    )
  }

  const git = view?.git ?? null
  const nowTitle = current ? (
    <>
      {nowPrefix(current.lastKind === 'edit' ? 'editing' : current.dir ? 'searching' : 'reading')} <strong>{baseName(current.path)}</strong>
    </>
  ) : (
    <>{FILES_TEXT.idle}</>
  )
  const nowSub = current
    ? `in ${where(current.path)} · ${current.agent}`
    : lastTouched
      ? `Last: ${lastTouched.lastKind === 'edit' ? 'edited' : 'read'} ${baseName(lastTouched.path)}, ${ago(lastTouched.at, now)}`
      : FILES_TEXT.emptyHint

  return (
    <div className={file ? 'files-panel fa-panel with-file' : 'files-panel fa-panel'}>
      <button
        className={`fa-now ${current ? `fa-now-${current.lastKind}` : 'fa-now-idle'}`}
        data-test="files-now"
        title={current && !current.hidden ? 'Show this file in the tree' : undefined}
        onClick={() => {
          const target = current ?? lastTouched
          if (target && !target.hidden) reveal(target.path, !!target.dir)
        }}
      >
        <span className="fa-now-top">
          <span className="fa-now-icon">{current ? kindIcon(current.lastKind) : <Icon d={EYE} />}</span>
          <span className="fa-now-text">
            <span className="fa-now-label">Right now</span>
            <span className="fa-now-title ellipsis" title={current?.path}>
              {nowTitle}
            </span>
            <span className="fa-now-sub ellipsis">{nowSub}</span>
          </span>
        </span>
        <span className="fa-branch">
          <Icon d={BRANCH} />
          <strong className="ellipsis">{git?.isRepo ? git.branch || 'no branch' : project.name}</strong>
          <span className={git?.changed.length ? 'fa-branch-state pending' : 'fa-branch-state'}>{changeSummary(git)}</span>
        </span>
        <span className="fa-legend" aria-label="What the colours mean">
          <span>
            <span className="fa-dot read" /> {FILES_TEXT.legendRead}
          </span>
          <span>
            <span className="fa-dot edit" /> {FILES_TEXT.legendEdit}
          </span>
          <span>
            <span className="fa-dot pending" /> Not committed
          </span>
          <span>
            <span className="fa-dot done" /> Committed
          </span>
          {desk && (
            <span data-test="files-legend-reserved">
              <Icon d={LOCK} className="fa-icon fa-legend-lock" /> Reserved
            </span>
          )}
        </span>
      </button>

      <div className="fa-tools">
        <label className="fa-find">
          <Icon d={SEARCH} />
          <Dictate projectId={project.id}>
            <input
              type="search"
              placeholder="Find a file"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('')
                if (e.key === 'Enter' && found?.paths[0]) pick(found.paths[0], false)
              }}
            />
          </Dictate>
        </label>
        <div className="fa-buttons">
          <button onClick={refresh} title="Look at the files and git again">
            Refresh
          </button>
          <button onClick={() => setExpanded(new Set())} title="Close every folder">
            Collapse all
          </button>
          <button className={follow ? 'fa-toggle on' : 'fa-toggle'} aria-pressed={follow} onClick={toggleFollow} title={FILES_TEXT.followTitle}>
            {FILES_TEXT.followLabel}
          </button>
          <button className={onlyChanged ? 'fa-toggle on' : 'fa-toggle'} aria-pressed={onlyChanged} onClick={toggleOnlyChanged} title={FILES_TEXT.onlyChangedTitle}>
            Only changed
          </button>
          <button className={showSizes ? 'fa-toggle on' : 'fa-toggle'} aria-pressed={showSizes} onClick={toggleShowSizes} title="Show file sizes instead of dates">
            Show sizes
          </button>
        </div>
      </div>

      <div className="tree fa-tree" ref={treeRef}>
        {found ? (
          <div className="fa-found">
            <div className="fa-section-head">
              <span>Found</span>
              <span>
                {found.paths.length}
                {found.partial ? '+' : ''} {found.paths.length === 1 ? 'file' : 'files'}
              </span>
            </div>
            {found.paths.map((p) => (
              <div key={p} className="tree-row fa-row fa-found-row" onClick={() => pick(p, false)} onContextMenu={(e) => openMenu(e, p, false)} title={p}>
                <span className={typeBadge(baseName(p)) ? 'fa-badge' : 'fa-badge none'}>{typeBadge(baseName(p))}</span>
                <span className="tree-name fa-name">{baseName(p)}</span>
                <span className="fa-where ellipsis">{parentOf(p)}</span>
              </div>
            ))}
            {!found.paths.length && <p className="muted padded">No file matches “{query.trim()}”.</p>}
          </div>
        ) : (
          <>
            {touchedList.length > 0 && (
              <div className="fa-touched" data-test="files-touched">
                <button className="fa-section-head" onClick={toggleTouchedOpen} aria-expanded={touchedOpen}>
                  <span>{touchedOpen ? '▾' : '▸'} {FILES_TEXT.touchedHead}</span>
                  <span>
                    {touchedList.length} {touchedList.length === 1 ? 'file' : 'files'}
                  </span>
                </button>
                {touchedOpen && (
                  <>
                    {shownTouched.map((m) => (
                      <div
                        key={m.path}
                        className={m.active ? `tree-row fa-row fa-touched-row fa-active fa-${m.lastKind}` : 'tree-row fa-row fa-touched-row'}
                        onClick={() => (m.hidden ? openFile(m.path) : pick(m.path, false))}
                        onContextMenu={(e) => openMenu(e, m.path, false)}
                        title={`${m.path}\n${m.kind === 'edit' ? 'Edited' : 'Read'} by ${m.agent}, ${ago(m.at, now)}`}
                      >
                        <span className={typeBadge(baseName(m.path)) ? 'fa-badge' : 'fa-badge none'}>{typeBadge(baseName(m.path))}</span>
                        <span className="tree-name fa-name">{baseName(m.path)}</span>
                        <span className="fa-where ellipsis">{m.hidden ? `${parentOf(m.path) || 'project'} · hidden from the tree` : parentOf(m.path)}</span>
                        <span className="fa-right">{touchedPill(m)}</span>
                      </div>
                    ))}
                    {touchedList.length > 6 && (
                      <button className="link-button fa-more" onClick={() => setShowAllTouched((v) => !v)}>
                        {showAllTouched ? 'Show fewer' : `Show all ${touchedList.length}`}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {desk && (desk.files.length > 0 || desk.copies.length > 0) && (
              <div className="fa-touched fa-desk-list" data-test="files-desk">
                <button className="fa-section-head" onClick={toggleDeskOpen} aria-expanded={deskOpen} title="Files a helper or orchestrator has reserved or is changing now, and the helpers’ own copies of this folder">
                  <span className="ellipsis">{deskOpen ? '▾' : '▸'} Who has which file</span>
                  <span>
                    {desk.files.length + desk.more} {desk.files.length + desk.more === 1 ? 'file' : 'files'}
                  </span>
                </button>
                {deskOpen && (
                  <>
                    {(showAllDesk ? desk.files : desk.files.slice(0, 6)).map((f) => (
                      <div
                        key={f.path}
                        className="tree-row fa-row fa-touched-row"
                        data-test="files-desk-row"
                        onClick={() => (f.inside ? pick(f.path, false) : undefined)}
                        onContextMenu={(e) => (f.inside ? openMenu(e, f.path, false) : undefined)}
                        title={viewTip(f)}
                      >
                        <span className={typeBadge(baseName(f.path)) ? 'fa-badge' : 'fa-badge none'}>{typeBadge(baseName(f.path))}</span>
                        <span className="tree-name fa-name">{baseName(f.path)}</span>
                        <span className="fa-where ellipsis">{f.inside ? parentOf(f.path) : `${parentOf(f.path)} · outside this project`}</span>
                        <span className="fa-right">
                          <DeskMark f={f} />
                        </span>
                      </div>
                    ))}
                    {desk.files.length > 6 && (
                      <button className="link-button fa-more" onClick={() => setShowAllDesk((v) => !v)}>
                        {showAllDesk ? 'Show fewer' : `Show all ${desk.files.length}`}
                      </button>
                    )}
                    {desk.more > 0 && <p className="muted fa-desk-note">… and {desk.more} more</p>}
                    {desk.copies.length > 0 && (
                      <>
                        <div className="fa-desk-sub">Helpers’ own copies</div>
                        {desk.copies.map((c) => (
                          <div key={`${c.label}|${c.folder}`} className="tree-row fa-row fa-copy-row" data-test="files-desk-copy" title={copyTip(c)}>
                            <Icon d={BRANCH} className="fa-folder" />
                            <span className="tree-name fa-name">{c.label}</span>
                            <span className="fa-where ellipsis">{c.branch}</span>
                            <span className="fa-right">
                              <span className={`fa-pill quiet ${c.state === 'kept' ? 'edit' : 'read'}`}>{c.state === 'kept' ? 'Kept' : 'In use'}</span>
                            </span>
                          </div>
                        ))}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
            <div className="fa-section-head fa-all">
              <span>All files</span>
              <span className="ellipsis">{project.name}</span>
            </div>
            {renderFolder('', 0)}
            {children.get('')?.length === 0 && <p className="muted padded">This folder is empty.</p>}
            {onlyChanged && children.get('')?.length !== 0 && interesting.size === 0 && <p className="muted padded">Nothing changed or touched yet.</p>}
          </>
        )}
      </div>

      {error && <div className="error-line">{error}</div>}
      {pinNote && (
        <p className="muted padded" data-test="files-pin-note" role="status">
          {pinNote}
        </p>
      )}
      {menu && (
        <div className="context-menu" role="menu" ref={menuBox} style={{ left: menu.x, top: menu.y }} data-test="files-menu">
          <div className="context-menu-path" title={menu.path}>
            {menu.path}
          </div>
          <button role="menuitem" data-test="files-menu-pin" onClick={() => void pinFile(menu.path, menu.isDir)}>
            Pin to chat
          </button>
        </div>
      )}

      {file && (
        <div className="editor-area">
          <div className="editor-header">
            <span className="ellipsis" title={file.path}>
              {file.path}
              {dirty && <span className="dirty-dot" title="Unsaved changes"> ●</span>}
            </span>
            <span className="row">
              {mediaKindFor(file.path) && <button onClick={() => shareToX(file.path)}>Share to X</button>}
              <button onClick={save} disabled={!dirty}>
                Save
              </button>
              <button onClick={closeFile}>Close</button>
            </span>
          </div>
          {file.missing && <div className="banner">This file no longer exists on disk. Save to create it again.</div>}
          {file.changedOnDisk && (
            <div className="banner">
              Changed on disk since you started editing.
              <button onClick={() => reloadFromDisk(file.path, true)}>Load disk version</button>
              <button onClick={() => setFile({ ...file, changedOnDisk: false })}>Keep mine</button>
            </div>
          )}
          {file.binary || file.tooLarge ? (
            <p className="muted padded">{file.binary ? 'Binary file, not shown.' : 'File is larger than 5 MB, not shown.'}</p>
          ) : (
            <div className="editor">
              <Suspense fallback={<p className="muted padded">Loading editor…</p>}>
              <Editor
                theme="vs-dark"
                path={`file:///${project.id}/${file.path}`}
                value={file.value}
                onChange={(value) => setFile((f) => (f ? { ...f, value: value ?? '' } : f))}
                onMount={(editor, monaco) => editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current())}
                options={{ fontSize: 13, minimap: { enabled: false }, scrollBeyondLastLine: false, automaticLayout: true }}
              />
              </Suspense>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
