// The Files tab's live picture of what Claude is doing to a project's files:
// what it's reading or editing right now (from tool-call hook events), what git
// says is changed, and which changes have landed in a commit (green for five
// minutes). It costs no tokens: hook events and git only, no model or API
// (tests/fileActivity.test.mjs checks nothing here can reach one). The logic is
// in fileActivityCore.ts; this file feeds it and keeps it light:
//   - every project's touches are kept apart, in memory (a restart clears them)
//   - git is only asked about the project whose Files tab is open: after a
//     change on disk or a step that may commit (debounced), and otherwise on a
//     poll that backs off from 4 s to a minute while nothing changes; with
//     --no-optional-locks so asking never writes to the repository
//   - no watchers of its own: the selected project's watcher (files.ts) says
//     when files change, and it already skips .gitignore'd folders,
//     node_modules and .git's insides
//   - the window gets at most four updates a second
//   - Stage 5b C6 (switch files.view on; fileDesk.ts links it at start-up): the shared file record's view of the
//     project (who has each file reserved, who is changing it, its revision, the helpers' copies) rides on the same
//     update as FileActivityView.desk; off or shadow, nothing rides along

import fs from 'node:fs'
import { offThreadExec } from './offThreadExecCore'
import path from 'node:path'
import { ipcMain, type WebContents } from 'electron'
import type { Project, ProjectActivity } from '../shared/types'
import type { FileActivityView } from '../shared/fileActivity'
import type { FileDeskView } from '../shared/fileDesk'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels } from './health'
import { getActivity, onHookEvent } from './activity'
import { isIgnored, onWatchedFilesChanged } from './files'
import { findProject } from './store'
import { FileActivityCore, matchFiles, parseNameList, parseNumstat, parseStatusV2, type GitSnapshot } from './fileActivityCore'

const core = new FileActivityCore()
const PUSH_GAP_MS = 250 // at most four updates a second
const POLL_FAST_MS = 4_000
const POLL_SLOW_MS = 60_000
const MIN_GIT_GAP_MS = 1_000
const SHELL = new Set(['Bash', 'PowerShell'])
const EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

let ui: WebContents | null = null
const watched = new Set<string>() // projects whose Files tab is open

// ---- Stage 5b C6: the shared file record's view rides along (files.view on) ----

let deskView: ((projectId: string) => FileDeskView | undefined) | null = null
let deskClosed: ((projectId: string) => void) | null = null
export function linkFileDeskView(view: ((projectId: string) => FileDeskView | undefined) | null, closed: ((projectId: string) => void) | null = null): void {
  deskView = view
  deskClosed = closed
}
// The record's view changed: the open tab hears it with its next update (at most four a second, as ever).
export const nudgeFileActivity = (projectId: string): void => pushSoon(projectId)
export const watchedFileTabs = (): string[] => [...watched]
function viewOf(projectId: string): FileActivityView {
  const v = core.view(projectId)
  let desk: FileDeskView | undefined
  try { desk = deskView?.(projectId) } catch { desk = undefined }
  return desk ? { ...v, desk } : v
}

// ---- git (read-only) ----

// Started from a worker thread (offThreadExecCore.ts): a start on Windows holds the thread that makes it.
async function git(cwd: string, args: string[], timeout = 15_000): Promise<string> {
  const r = await offThreadExec('git', ['--no-optional-locks', ...args], { cwd, timeoutMs: timeout, maxBuffer: 32 * 1024 * 1024 })
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git ${args[0] ?? ''} failed (${r.code})`)
  return r.stdout
}

interface RepoInfo {
  isRepo: boolean
  root: string
  prefix: string // the project folder inside the repository ('' when the same)
  at: number
}
const repos = new Map<string, RepoInfo>()

async function repoOf(project: Project): Promise<RepoInfo> {
  const known = repos.get(project.id)
  if (known && (known.isRepo || Date.now() - known.at < 30_000)) return known
  let info: RepoInfo
  try {
    const root = (await git(project.path, ['rev-parse', '--show-toplevel'])).trim()
    const prefix = path.relative(root, project.path).split(path.sep).join('/')
    info = { isRepo: true, root, prefix: prefix.startsWith('..') ? '' : prefix, at: Date.now() }
  } catch {
    info = { isRepo: false, root: project.path, prefix: '', at: Date.now() }
  }
  repos.set(project.id, info)
  return info
}

async function readGit(project: Project): Promise<{ snap: GitSnapshot; inCommits: string[] | null }> {
  const info = await repoOf(project)
  if (!info.isRepo) return { snap: { isRepo: false, head: null, branch: '', changed: new Map() }, inCommits: null }
  const spec = info.prefix || '.'
  const status = parseStatusV2(await git(info.root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal', '--', spec]), info.prefix)
  // Line counts for the changed files git already tracks.
  if (status.head && [...status.changed.values()].some((c) => c.status !== 'untracked')) {
    try {
      const counts = parseNumstat(await git(info.root, ['diff', '--numstat', '-z', 'HEAD', '--', spec]), info.prefix)
      for (const [p, n] of counts) {
        const c = status.changed.get(p)
        if (c) Object.assign(c, n)
      }
    } catch {
      // No counts this time.
    }
  }
  // The head moved: which files did the new commits change?
  const known = core.headOf(project.id)
  let inCommits: string[] | null = null
  if (known !== undefined && status.head && known !== status.head) {
    const latestOnly = ['diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', status.head, '--', spec]
    try {
      inCommits = parseNameList(await git(info.root, known ? ['diff', '--name-only', '-z', known, status.head, '--', spec] : latestOnly), info.prefix)
    } catch {
      // The old head is gone (a rebase, a reset): just the latest commit.
      inCommits = parseNameList(await git(info.root, latestOnly).catch(() => ''), info.prefix)
    }
  }
  return { snap: { isRepo: true, ...status }, inCommits }
}

// ---- Asking git, for open Files tabs only ----

interface Poll {
  timer: NodeJS.Timeout | null
  due: number
  delay: number
  running: boolean
  again: boolean
  lastRun: number
}
const polls = new Map<string, Poll>()

function requestRefresh(projectId: string, inMs: number): void {
  const poll = polls.get(projectId)
  if (!poll) return
  const due = Math.max(Date.now() + inMs, poll.lastRun + MIN_GIT_GAP_MS)
  if (poll.timer && poll.due <= due) return
  if (poll.timer) clearTimeout(poll.timer)
  poll.due = due
  poll.timer = setTimeout(() => void runRefresh(projectId), Math.max(0, due - Date.now()))
}

async function runRefresh(projectId: string): Promise<void> {
  const poll = polls.get(projectId)
  if (!poll) return
  poll.timer = null
  if (poll.running) {
    poll.again = true
    return
  }
  poll.running = true
  poll.lastRun = Date.now()
  let changed = false
  try {
    const project = findProject(projectId)
    const { snap, inCommits } = await readGit(project)
    changed = core.applyGit(projectId, snap, inCommits)
  } catch {
    // The project went, or git failed: try again on the next poll.
  } finally {
    poll.running = false
    poll.lastRun = Date.now()
  }
  if (polls.get(projectId) !== poll) return // the tab closed meanwhile
  if (changed) {
    pushSoon(projectId)
    poll.delay = POLL_FAST_MS
  } else poll.delay = Math.min(poll.delay * 2, POLL_SLOW_MS)
  if (poll.again) {
    poll.again = false
    requestRefresh(projectId, 0)
  } else requestRefresh(projectId, poll.delay)
}

// Something happened: look again soon, and poll quickly for a while.
function nudge(projectId: string, inMs: number): void {
  const poll = polls.get(projectId)
  if (!poll) return
  poll.delay = POLL_FAST_MS
  requestRefresh(projectId, inMs)
}

// A project nobody's looking at: note its head once Claude edits there, so a
// commit made meanwhile is recognised when its Files tab opens.
const headAsked = new Set<string>()
function noteHeadSoon(project: Project): void {
  if (headAsked.has(project.id) || polls.has(project.id)) return
  headAsked.add(project.id)
  git(project.path, ['rev-parse', '--verify', '-q', 'HEAD'])
    .then((out) => core.noteHead(project.id, out.trim() || null))
    .catch(() => core.noteHead(project.id, null))
}

// ---- Sending to the window ----

const pushTimers = new Map<string, NodeJS.Timeout>()
const lastPush = new Map<string, number>()
const expiryTimers = new Map<string, NodeJS.Timeout>()

function pushSoon(projectId: string): void {
  if (!watched.has(projectId) || pushTimers.has(projectId)) return
  const wait = Math.max(0, (lastPush.get(projectId) ?? 0) + PUSH_GAP_MS - Date.now())
  pushTimers.set(
    projectId,
    setTimeout(() => {
      pushTimers.delete(projectId)
      push(projectId)
    }, wait)
  )
}

function push(projectId: string): void {
  lastPush.set(projectId, Date.now())
  core.expire(projectId)
  if (ui && !ui.isDestroyed() && watched.has(projectId)) ui.send('fileactivity:update', projectId, viewOf(projectId))
  scheduleExpiry(projectId)
}

// The next green file to fade, or touch to time out: update the window then.
function scheduleExpiry(projectId: string): void {
  const old = expiryTimers.get(projectId)
  if (old) clearTimeout(old)
  expiryTimers.delete(projectId)
  const next = core.nextExpiry(projectId)
  if (next === null || !watched.has(projectId)) return
  const timer = setTimeout(() => {
    expiryTimers.delete(projectId)
    if (core.expire(projectId)) pushSoon(projectId)
    else scheduleExpiry(projectId)
  }, Math.max(50, next - Date.now() + 20))
  timer.unref?.()
  expiryTimers.set(projectId, timer)
}

// ---- Hook events (every project, all the time: in memory, cheap) ----

function agentLabel(activity: ProjectActivity | undefined, input: any): string {
  if (!input?.agent_id) return 'Orchestrator'
  const run = activity?.runs.find((r) => r.id === input.agent_id)
  return run?.task || input.agent_type || 'A worker'
}

function onEvent(project: Project, event: string, activity: ProjectActivity | undefined, input: any, label?: string): void {
  const root = project.path
  const changed = core.applyHook(project.id, event, input, {
    root,
    agentLabel: label ?? agentLabel(activity, input),
    isDir: (rel) => {
      try {
        return fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory() ?? false
      } catch {
        return false
      }
    },
    ignored: (rel, isDir) => {
      try {
        return isIgnored(root, rel, isDir)
      } catch {
        return false
      }
    }
  })
  if (changed) pushSoon(project.id)
  if (core.needsHead(project.id)) noteHeadSoon(project)
  // Steps that may change git's picture: look again once they've had time to run.
  const tool = input?.tool_name
  if (event === 'PreToolUse' && EDITS.has(tool)) nudge(project.id, 1_500)
  else if (event === 'PreToolUse' && SHELL.has(tool) && /\bgit\b/.test(String(input?.tool_input?.command ?? ''))) nudge(project.id, 2_500)
  else if (event === 'Stop' || event === 'SubagentStop') nudge(project.id, 1_000)
}

onHookEvent((project, event, activity, input) => onEvent(project, event, activity, input))

// The selected project's files changed on disk (files.ts): git may see it differently.
onWatchedFilesChanged((projectId) => nudge(projectId, 600))

// ---- "Find a file": every file's path, listed on demand and kept briefly ----

const fileLists = new Map<string, { at: number; paths: string[]; partial: boolean }>()
const LIST_MAX = 30_000
const LIST_BUDGET_MS = 1_500

async function allFiles(project: Project): Promise<{ paths: string[]; partial: boolean }> {
  const cached = fileLists.get(project.id)
  if (cached && Date.now() - cached.at < 20_000) return cached
  const root = project.path
  const paths: string[] = []
  const started = Date.now()
  const queue: string[] = ['']
  let partial = false
  while (queue.length) {
    if (paths.length >= LIST_MAX || Date.now() - started > LIST_BUDGET_MS) {
      partial = true
      break
    }
    const rel = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name
      const dir = e.isDirectory()
      if (isIgnored(root, child, dir)) continue
      if (dir) queue.push(child)
      else paths.push(child)
    }
  }
  const list = { at: Date.now(), paths, partial }
  fileLists.set(project.id, list)
  return list
}

// ---- The window's requests ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(event, ...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

handle('fileactivity:watch', (event, projectId: string) => {
  findProject(projectId) // only projects you've added
  ui = event.sender
  watched.add(projectId)
  if (!polls.has(projectId)) polls.set(projectId, { timer: null, due: 0, delay: POLL_FAST_MS, running: false, again: false, lastRun: 0 })
  requestRefresh(projectId, 0)
  core.expire(projectId)
  scheduleExpiry(projectId)
  return viewOf(projectId)
})

handle('fileactivity:unwatch', (_event, projectId: string) => {
  watched.delete(projectId)
  const poll = polls.get(projectId)
  if (poll?.timer) clearTimeout(poll.timer)
  polls.delete(projectId)
  try { deskClosed?.(projectId) } catch { /* never in the way */ }
  for (const timers of [pushTimers, expiryTimers]) {
    const t = timers.get(projectId)
    if (t) clearTimeout(t)
    timers.delete(projectId)
  }
})

handle('fileactivity:refresh', async (_event, projectId: string): Promise<FileActivityView> => {
  fileLists.delete(projectId)
  if (polls.has(projectId)) {
    polls.get(projectId)!.delay = POLL_FAST_MS
    await runRefresh(projectId)
  }
  core.expire(projectId)
  return viewOf(projectId)
})

handle('fileactivity:find', async (_event, projectId: string, query: string) => {
  const { paths, partial } = await allFiles(findProject(projectId))
  return { paths: matchFiles(paths, String(query ?? '').slice(0, 200)), partial }
})

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): fake hook events for
// scripts/file-activity-check.mjs. They go straight here, never to the other
// listeners (no Next steps review, no model, nothing sent anywhere). ----

if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckFileActivityTest = {
    hook: (projectId: string, input: any, label?: string) => onEvent(findProject(projectId), String(input?.hook_event_name ?? ''), getActivity(projectId), input, label),
    view: (projectId: string) => viewOf(projectId),
    refresh: (projectId: string) => (polls.has(projectId) ? runRefresh(projectId) : Promise.resolve()),
    cpu: () => process.cpuUsage()
  }
}
