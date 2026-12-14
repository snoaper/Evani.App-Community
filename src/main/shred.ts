// Shred project, wired to the app (src/main/shredCore.ts does the work; the rule is the Evani Bible's SAFE-28):
//
//   projects:shredPlan   the question, at once: only the folder's safety is checked, nothing measured (SAFE-50); or a
//                        shred of it that stopped part way
//   projects:shred       after he typed the project's name: the shred starts as a background job (shredJobCore.ts, on a
//                        worker thread) and this answers at once; all its work stops first (paused and running, the
//                        owner's answer of 2026-11-28), then what goes is worked out and goes; Try again carries on a
//                        shred that stopped part way (shred-progress.json, shredCore.ts)
//   projects:shredAgain  Try again from the notice
//   projects:shredJobs   the jobs' progress and results (pushed as `shred:jobs`); projects:shredSeen closes a notice
//   projects:shredLeave  Leave it, on a shred that stopped part way
//
// The folders it never shreds are Evani.App's own (its install, app files, data, work and source folders), the
// system's and the owner's own; a hidden test instance looks only at the work and temp folders its check names
// (diskContainCore.ts ownPlaces), never this PC's real ones.

import { app } from 'electron'
import os from 'node:os'
import path from 'node:path'
import type { AppState, Project } from '../shared/types'
import type { ShredJobView, ShredPlan, ShredResult } from '../shared/shred'
import { SHRED_STOPPED, SHRED_WHY, nameMatches, type ShredWork } from '../shared/shred'
import { isAssistant } from '../shared/assistant'
import { getState, updateState } from './store'
import { getActivity } from './activity'
import * as chat from './chat'
import { ownSessionWorkers } from './ownSessionWorkers'
import { ownedSessions, stopOwnedSession } from './procOwner'
import { stillWorkingFor, stopAllForShred } from './stopWork'
import { addPauseLookup } from './pauseFlags'
import { openAfterShred, shredRefusal, shutForShred } from './shredGate'
import { stopForShred } from './shredStopCore'
import { clearFor } from './shredClear'
import { workPauseOf } from './workPause'
import { pausedJobsIn } from './jobPause'
import { configDirFor, knownAccounts } from './accountDirs'
import { selfBuildSource } from './shellSelfBuild'
import { listRunning } from './diskScanCore'
import { ownPlaces } from './diskContainCore'
import { headless } from './health'
import { askShred, clearProgress, idToken, leaveShred, progressPlan, readProgress, scrubId, sweepShredded, type ShredInput } from './shredCore'
import { runShredJob } from './shredJobCore'
import { devWorkBase } from '../../scripts/devWork.mjs'

export interface ShredWiring {
  // Remove from list's own steps, unchanged (index.ts): stop its chat and pages, then forget it and take it off the list.
  stopProject: (id: string) => Promise<void>
  removeFromList: (id: string) => Promise<AppState>
  webChatsOf: (id: string) => readonly object[]
  log?: (line: string) => void
  // To the window: the background jobs' progress and results (`shred:jobs`, ShredNotice.tsx).
  send?: (channel: string, ...args: unknown[]) => void
  // The app's state changed outside a call of the window's (a job finished): it reloads it.
  changed?: () => void
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The conversations Evani.App's records name for it: its own, its web chats' and its helpers'.
function sessionIdsIn(values: readonly unknown[]): string[] {
  const out = new Set<string>()
  const look = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 3) return
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === 'string' && /sessionid$/i.test(k) && UUID.test(x)) out.add(x.toLowerCase())
      else if (x && typeof x === 'object') look(x, depth + 1)
    }
  }
  for (const v of values) look(v, 0)
  return [...out]
}

// Nothing blocks a shred because of its work any more: paused and running work is stopped by the shred itself (the
// owner, 2026-11-28; see SAFE-28). The blocks that stay protect
// something else: an unsafe folder (shredRefusal), an old or changed list, the name not typed, and a program still
// running from its files once its work has stopped (runShred, with Try again).
const blockersOf = (_projectId: string): string[] => []

// Its work, for the dialog's notice: paused (the project's pause, or one job's) and running (helpers, its chat's reply).
function workOf(projectId: string): ShredWork {
  let runs: { id: string; endedAt?: number; paused?: boolean; sessionId?: string }[] = []
  try {
    runs = getActivity(projectId).runs
  } catch {
    runs = []
  }
  const pausedIds = new Set([...pausedJobsIn(projectId), ...runs.filter((r) => r.paused && !r.sessionId).map((r) => r.id)])
  const live = [...runs.filter((r) => !r.endedAt && !r.paused && !r.sessionId).map((r) => r.id), ...chat.liveAgentTasks(projectId), ...ownSessionWorkers(projectId)]
  const running = new Set(live.filter((id) => !pausedIds.has(id)))
  return { paused: !!workPauseOf(projectId) || pausedIds.size > 0, running: running.size > 0 || !!chat.busySince(projectId), helpers: new Set([...pausedIds, ...running]).size }
}

// The scheduler, Next steps, Burn mode and the others that start work by themselves start nothing while it is shredded.
addPauseLookup((projectId) => shredRefusal(projectId))

// The list marks a project whose shred stopped part way (Sidebar.tsx) until it is finished or he leaves it.
function markShred(projectId: string, on: boolean): AppState {
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (on) p.shredStopped = Date.now()
    else delete p.shredStopped
  })
}

function dataDirOf(): string | null {
  try {
    return app.getPath('userData')
  } catch {
    return null
  }
}

function inputFor(project: Project, w: ShredWiring): ShredInput {
  const state = getState()
  const env = process.env
  const home = os.homedir()
  const places = ownPlaces({ headless, env, workBase: () => devWorkBase(env), tmpdir: () => os.tmpdir() })
  const win = process.platform === 'win32'
  const named = (...keys: string[]) => keys.map((k) => env[k]).filter((x): x is string => !!x)
  const evaniFolders: { path: string; what: string }[] = []
  const add = (p: string | null | undefined, what: string) => {
    if (p) evaniFolders.push({ path: p, what })
  }
  try {
    add(path.dirname(app.getPath('exe')), 'install folder')
    add(app.getAppPath(), 'app folder')
    add(app.getPath('userData'), 'data folder')
    for (const n of ['Evani.App', 'Evani.App Beta', 'VibeDeck']) add(path.join(app.getPath('appData'), n), 'data folder')
  } catch {
    // Not known in this process: the content check below still stands.
  }
  if (env.LOCALAPPDATA) for (const n of ['Evani.App', 'Evani.App Beta']) add(path.join(env.LOCALAPPDATA, n), 'install folder')
  add(selfBuildSource(), 'source folder')
  let dataDir: string | null = null
  try {
    dataDir = app.getPath('userData')
  } catch {
    dataDir = null
  }
  return {
    project: { id: project.id, name: project.name, path: project.path },
    others: state.projects.filter((p) => p.id !== project.id).map((p) => ({ id: p.id, name: p.name, path: p.path })),
    assistant: isAssistant(project.id),
    home,
    temp: places.tempDir,
    projectsRoot: state.settings.projectsRoot || null,
    dataDir,
    workBase: places.workBase,
    evaniFolders,
    systemFolders: win
      ? [...named('SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData')]
      : ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/opt', '/cores', '/dev', '/proc', '/sys', '/boot', '/lib', '/snap'],
    yourFolders: [
      ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'Movies', 'Public', 'OneDrive', 'Dropbox', 'iCloud Drive', path.join('Library', 'Mobile Documents')].map((n) => path.join(home, n)),
      ...named('OneDrive', 'OneDriveCommercial', 'OneDriveConsumer', 'USERPROFILE', 'PUBLIC'),
      ...(win ? [path.join(env.SystemDrive || 'C:', path.sep, 'Users')] : ['/Users', '/home'])
    ],
    claudeConfigDirs: [...new Set(knownAccounts().map((a) => configDirFor(a)))],
    sessionIds: sessionIdsIn([project, ...w.webChatsOf(project.id), ...(() => {
      try {
        return getActivity(project.id).runs
      } catch {
        return []
      }
    })()]),
    env
  }
}

// The last question shown for each project: Shred carries out only that one.
const shown = new Map<string, ShredPlan>()

// ---- The background jobs (SAFE-50): one per project being shredded, then its result until he closes its notice ----

const jobs = new Map<string, ShredJobView>()
const running = new Set<string>()
export const shredJobs = (): ShredJobView[] => [...jobs.values()].filter((j) => !j.seen)
export const isShredJobRunning = (projectId: string): boolean => running.has(projectId)

const ALREADY = 'It is already being shredded.'
const notResult = (why: string): ShredResult => ({ ok: false, why, binned: [], deleted: [], left: [], removedFromList: false })

// The project's row: greyed out and marked "Shredding" while its job runs (Sidebar.tsx); "Partly shredded" when it
// stopped part way (markShred).
function markShredding(projectId: string, on: boolean): AppState {
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (on) {
      p.shredding = Date.now()
      delete p.shredStopped
    } else delete p.shredding
  })
}

// The bundled worker (electron.vite.config.ts shredWorker), next to index.js.
const workerFile = (): string | null => (typeof __dirname === 'string' ? path.join(__dirname, 'shredWorker.js') : null)

export function registerShred(handle: (channel: string, fn: (...args: any[]) => unknown) => void, w: ShredWiring): void {
  const log = w.log ?? ((line: string) => console.log(line))
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  const pushJobs = (now = false): void => {
    const go = (): void => {
      pushTimer = null
      try {
        w.send?.('shred:jobs', shredJobs())
      } catch {
        // No window: the notice asks for the list when it opens.
      }
    }
    if (now) {
      if (pushTimer) clearTimeout(pushTimer)
      go()
    } else if (!pushTimer) pushTimer = setTimeout(go, 250)
  }

  // Evani.App closed while a shred ran: the project is marked unfinished and offers Try again (it never restarts by itself).
  try {
    if (getState().projects.some((p) => p.shredding)) {
      const data = dataDirOf()
      updateState((s) => {
        for (const p of s.projects) {
          if (!p.shredding) continue
          delete p.shredding
          if (readProgress(data, p.id)) p.shredStopped = p.shredStopped ?? Date.now()
        }
      })
    }
  } catch (e) {
    log(`[shred] couldn't look for a shred cut short: ${(e as Error)?.message ?? e}`)
  }

  // Start the confirmed shred as a job of its own and answer at once.
  const start = (project: Project, confirm: { token: string; typed: string }, seen: ShredPlan | null): AppState => {
    const id = project.id
    // From this moment nothing new starts for it: chat, helpers, schedules, tabs, messages, hand-offs, merges.
    shutForShred(id)
    running.add(id)
    const state = markShredding(id, true)
    const job: ShredJobView = { projectId: id, name: project.name, phase: 'stopping', done: 0, total: 0, at: Date.now() }
    jobs.set(id, job)
    pushJobs(true)
    log(`[shred] ${project.name}: confirmed; shredding in the background`)
    const input = inputFor(project, w)
    void runShredJob({
      input,
      confirm,
      seen,
      workerFile: workerFile(),
      inProcess: { running: listRunning },
      log,
      onProgress: (p) => {
        job.phase = p.phase
        job.done = p.done
        job.total = p.total
        pushJobs()
      },
      hooks: {
        begin: () => {
          shutForShred(id)
        },
        // All its work stops: Evani.App's own Stop for it (no undo offer), Remove from list's stop of its chat, web chats
        // and pages, then its process sessions by their recorded ids, and a bounded wait until all of it is gone.
        stop: () =>
          stopForShred({
            stopWork: async () => {
              const stopped = await stopAllForShred(id)
              await w.stopProject(id)
              return { stopped }
            },
            working: () => stillWorkingFor(id),
            sessions: async () => {
              const all = await ownedSessions()
              return all === null ? null : all.filter((s) => s.projectId === id).map((s) => ({ id: s.id, label: s.name }))
            },
            stopSession: async (sid) => {
              const r = await stopOwnedSession(sid)
              return { ok: r.ok, ...(r.error ? { why: r.error } : {}) }
            },
            log
          }),
        // What Evani.App itself left running from its files (its sessions' leftovers, ended ones too, and its scheduled
        // tasks' servers) is closed; anything else is named (shredClearCore.ts).
        clear: (paths) => clearFor(project.path, paths, log),
        forget: async () => {
          await w.removeFromList(id)
        },
        scrubState: () => {
          updateState((s) => {
            scrubId(s, id)
          })
        }
      }
    }).then(
      (result) => finish(project, job, result),
      (e: unknown) => finish(project, job, notResult(String((e as Error)?.message ?? e)))
    )
    return state
  }

  const finish = (project: Project, job: ShredJobView, result: ShredResult): void => {
    const id = project.id
    running.delete(id)
    shown.delete(id)
    job.result = result
    if (result.ok) {
      job.phase = 'done'
      job.done = result.binned.length + result.deleted.length
      job.total = Math.max(job.total, job.done)
    } else {
      job.phase = 'stopped'
      if (result.partial || readProgress(dataDirOf(), id)) markShred(id, true)
      else openAfterShred(id) // nothing was written down or removed (its folder was refused): work may start again
    }
    if (getState().projects.some((p) => p.id === id)) markShredding(id, false)
    log(`[shred] ${project.name}: ${result.ok ? 'done' : `stopped: ${result.why ?? ''}`}`)
    pushJobs(true)
    w.changed?.()
  }

  // The question, at once: nothing is measured or listed first (the owner, 2026-12-08, SAFE-50). A shred of it that
  // stopped part way: what happened, then Try again or Leave it.
  handle('projects:shredPlan', async (id: unknown) => {
    const project = getState().projects.find((p) => p.id === String(id))
    if (!project) throw new Error(SHRED_WHY.unknown)
    const saved = readProgress(dataDirOf(), project.id)
    if (saved) return progressPlan(saved, workOf(project.id))
    const plan = askShred(inputFor(project, w), { blockers: () => blockersOf(project.id) })
    shown.set(project.id, plan)
    return { ...plan, work: workOf(project.id), kept: [] }
  })
  // He confirmed (the name typed): the shred starts in the background and this answers at once; or Try again (the same
  // confirmation token as the one written down) carries on from where it stopped.
  handle('projects:shred', async (id: unknown, token: unknown, typed: unknown): Promise<ShredResult & { state?: AppState }> => {
    const project = getState().projects.find((p) => p.id === String(id))
    if (!project) return notResult(SHRED_WHY.unknown)
    if (running.has(project.id)) return notResult(ALREADY)
    const t = String(token ?? '')
    const saved = readProgress(dataDirOf(), project.id)
    const again = !!saved && saved.token === t
    const seen = shown.get(project.id) ?? null
    if (!again) {
      if (!seen || seen.token !== t || seen.projectId !== project.id) return notResult(SHRED_STOPPED.stale)
      if (!nameMatches(String(typed ?? ''), project.name)) return notResult(SHRED_STOPPED.typed)
      if (seen.refusal) return notResult(seen.refusal)
    }
    const state = start(project, { token: t, typed: String(typed ?? '') }, again ? null : seen)
    return { ok: true, started: true, binned: [], deleted: [], left: [], removedFromList: false, state }
  })
  // Try again from the notice: carries on the shred written down, with the confirmation he gave then.
  handle('projects:shredAgain', async (id: unknown): Promise<ShredResult & { state?: AppState }> => {
    const project = getState().projects.find((p) => p.id === String(id))
    if (!project) return notResult(SHRED_WHY.unknown)
    if (running.has(project.id)) return notResult(ALREADY)
    const saved = readProgress(dataDirOf(), project.id)
    if (!saved) return notResult(SHRED_STOPPED.stale)
    const state = start(project, { token: saved.token, typed: '' }, null)
    return { ok: true, started: true, binned: [], deleted: [], left: [], removedFromList: false, state }
  })
  handle('projects:shredJobs', () => shredJobs())
  // He closed its notice (a stopped one stays reachable from the row's "Partly shredded" mark).
  handle('projects:shredSeen', (id: unknown) => {
    const j = jobs.get(String(id))
    if (j && !running.has(j.projectId)) jobs.delete(j.projectId)
    pushJobs(true)
    return shredJobs()
  })
  // Leave it. Nothing removed yet: the project stays as it is (its work stays stopped) and work may start for it again.
  // Something removed: it leaves the list as a full shred's would, and what is still there stays where it is.
  handle('projects:shredLeave', async (id: unknown): Promise<ShredResult & { state?: AppState }> => {
    const project = getState().projects.find((p) => p.id === String(id))
    if (!project) return notResult(SHRED_WHY.unknown)
    if (running.has(project.id)) return notResult(ALREADY)
    let state: AppState | undefined
    const result = await leaveShred(
      inputFor(project, w),
      {
        forget: async () => {
          state = await w.removeFromList(project.id)
        },
        scrubState: () => {
          state = updateState((s) => {
            scrubId(s, project.id)
          })
        }
      },
      { log }
    )
    jobs.delete(project.id)
    pushJobs(true)
    if (!result.removedFromList) {
      clearProgress(dataDirOf(), project.id)
      openAfterShred(project.id)
      state = markShred(project.id, false)
    } else if (idToken(project.id)) setTimeout(() => sweepShredded(app.getPath('userData'), Date.now(), log, false), 15_000).unref?.()
    return state ? { ...result, state } : result
  })
}
