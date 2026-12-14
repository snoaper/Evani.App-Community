// "Sync with…" wired in (docs/sync-with.md): the engine (syncEngineCore.ts) joined to the real app: Evani.Link's
// agent, the saved records, git, the chat, the queue and the window's requests. Loaded once from index.ts
// (registerProjectSync).
//
// Who can change a sync: only Evani.App's own window (every request goes through index.ts handle(), which answers
// its own window only), and the last word is never the window's: syncing a project with a PC waits for a Windows box
// from this process that only the person at the PC can press, on both PCs. No tool, MCP route, custom tab or phone
// request reaches any of it. The window names a PC by its place in the list; it never gets a device id, a path on
// another PC or the agent's token.
//
// What another PC can do here: a PC this project is synced with can hand this PC a prompt, which goes into this
// PC's own queue as a plain request (promptEngineer.ts sendSyncedPrompt): never with the owner-message header, under
// every rule, permission card and pause of this PC. Files it sends are screened again and land in Evani.App's own
// work folders, never in the project's folder (syncFilesCore.ts). Nothing is pushed and no remote is used.
//
// The agent's token is read here and handed straight to the checked client (scripts/linkPipe.mjs), as linkPair.ts
// does; every request is checked on its own connection before a byte is sent. Two pipe helpers: one holds the
// "any messages?" request open, the other does everything else (a helper answers one request at a time).

import { app, BrowserWindow, dialog, Notification, powerMonitor } from 'electron'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import * as chat from './chat'
import { queue } from './queueControl'
import * as promptEngineer from './promptEngineer'
import { getActivity, onActivityChange } from './activity'
import { getState } from './store'
import { headless } from './health'
import { writeFileAtomicSync } from './atomicWriteCore'
import { gitEnvironment } from './boundedRunCore'
import { agentCheckProblem } from './linkPairCore'
import { beatIsFresh, heartbeatFile, parseHeartbeat } from './linkAgentCore'
import { linkConfigDir, readLinkEndpoint } from './liveLinkCore'
import { refreshLinkAgentView, setPeerHealthSource, view as linkAgentView } from './linkAgent'
import { lastUnexpectedClose } from './freezeWatch'
import { crashNotice, isNewClose, pcWho, type PcHealth } from '../shared/pcHealth'
import { getClient } from './evaniPlatform'
import { SyncLogs, type LogDisk } from './syncLogCore'
import { makeSyncLink, type LinkCall, type SyncLink } from './syncLinkCore'
import { createSyncFiles, spawnGit } from './syncFilesCore'
import { safeStepGit, stepGitOf } from './syncGitStepCore'
import { setSyncPublishCheck } from './syncPublishGuard'
import { configureReader, stopSharedReader } from './syncReaderCore'
import { setSyncCeoLookup, setSyncJobLookup, setSyncJobModeHook, setSyncStop, setSyncWorkLookup } from './syncJobLookup'
import { setPeerThreadsDesk } from './peerThreadsTool'
import { bindDirectPeers } from './directProjectWorkCore'
import { createStopJobHere } from './syncStopHereCore'
import { appendCeoLog } from './ceoLog'
import { ceoOf } from '../shared/ceoMode'
import { createSyncEngine, type RunThread, type StoreName, type SyncProject } from './syncEngineCore'
import { jobsAllowedFrom, jobsGateChanged, offerJobsSwitch, onJobsGateChange, setJobsSyncSource } from './linkJobsGate'
import { createParkJobHere, createRemoteResources } from './linkResourcesCore'
import { AGENT_EXE, createPipeHelper, makeCheckedClient } from '../../scripts/linkPipe.mjs'
import { isAssistant } from '../shared/assistant'
import { isQuickChat } from '../shared/quickChats'
import { ownerBoxOptions, ownerBoxSaidYes, type OwnerQuestion } from '../shared/linkPair'
import { HEX32, NOT_ALLOWED, jobSubmissionId, submissionJob, type SyncJobCard, type SyncProblem, type ThreadState } from '../shared/projectSync'
import type { AgentRun, ChatItem } from '../shared/types'

const dir = () => path.join(app.getPath('userData'), 'project-sync')
const log = (line: string) => console.log(`[sync] ${line}`)

// ---- Evani.Link's agent, checked on every request ----

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type Helper = ReturnType<typeof createPipeHelper>
const mainPipe: Helper = createPipeHelper()
const holdPipe: Helper = createPipeHelper({ timeoutMs: 40_000 })

// The token that may only carry app messages and files, when this Evani.Link has one; else its usual token.
const readToken = (f: string): string => (path.basename(f) === 'api-token' && fs.existsSync(`${f}-app`) ? fs.readFileSync(`${f}-app`, 'utf8') : fs.readFileSync(f, 'utf8'))

function clientOn(helper: Helper): LinkCall {
  return {
    async call(method, route, body) {
      const folder = linkConfigDir()
      const ep = readLinkEndpoint(folder, readToken)
      if (!ep) throw { status: 0, code: 'not_running', message: '' }
      let hbPid: number | null = null
      try {
        const hb = parseHeartbeat(await fs.promises.readFile(heartbeatFile(folder), 'utf8'))
        if (hb && beatIsFresh(hb, Date.now()) && alive(hb.pid)) hbPid = hb.pid
      } catch {}
      if (agentCheckProblem(ep, hbPid)) throw { status: 0, code: 'not_running', message: '' }
      return makeCheckedClient({ address: ep.address, token: ep.token, pid: ep.pid }, helper, AGENT_EXE).call(method, route, body)
    }
  }
}

const link: SyncLink = { ...makeSyncLink(clientOn(mainPipe), linkConfigDir()), receive: makeSyncLink(clientOn(holdPipe), linkConfigDir()).receive }

// Evani.Link as Evani.App runs it (linkAgent.ts): off, not answering yet, or running.
function linkOff(): SyncProblem | null {
  const v = linkAgentView()
  if (v.run === 'running') return null
  return v.run === 'off' || v.enabled === false ? 'off' : 'not-running'
}

// ---- Saved records (userData/project-sync) ----

const store = {
  load(name: StoreName): unknown {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir(), `${name}.json`), 'utf8'))
    } catch {
      return undefined
    }
  },
  save(name: StoreName, value: unknown): void {
    fs.mkdirSync(dir(), { recursive: true })
    writeFileAtomicSync(path.join(dir(), `${name}.json`), JSON.stringify(value))
  }
}

const logFile = (syncId: string) => path.join(dir(), 'logs', `${syncId}.jsonl`)
const logDisk: LogDisk = {
  load(syncId) {
    if (!HEX32.test(syncId)) return []
    try {
      return fs.readFileSync(logFile(syncId), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  },
  append(syncId, line) {
    if (!HEX32.test(syncId)) return
    try {
      fs.mkdirSync(path.dirname(logFile(syncId)), { recursive: true })
      fs.appendFileSync(logFile(syncId), `${line}\n`)
    } catch (e) {
      log(`a log line couldn’t be saved: ${(e as Error).message}`)
    }
  },
  // A log past its size limit loses its oldest entries (syncLogCore.ts): the file is written again, whole.
  rewrite(syncId, lines) {
    if (!HEX32.test(syncId)) return
    try {
      fs.mkdirSync(path.dirname(logFile(syncId)), { recursive: true })
      writeFileAtomicSync(logFile(syncId), lines.length ? `${lines.join('\n')}\n` : '')
    } catch (e) {
      log(`a log couldn’t be written again: ${(e as Error).message}`)
    }
  }
}

// ---- This PC ----

const projectOf = (id: string): SyncProject | null => {
  const p = getState().projects.find((x) => x.id === id)
  return p && !isAssistant(p) && !isQuickChat(p) ? { id: p.id, name: p.name, folder: p.path } : null
}

// A hash of the Evani account, never the id itself: two PCs compare it to see they are signed in to the same one.
const accountHash = (): string => {
  let id = ''
  try {
    id = String(getClient().signedInUserId() ?? '')
  } catch {}
  return id ? createHash('sha256').update(`evani-sync-account\n${id}`).digest('hex').slice(0, 32) : ''
}

// How much of the processor is free, from two looks a few seconds apart.
let cpuLast = os.cpus().map((c) => ({ ...c.times }))
let cpuFree = 50
function sampleCpu(): void {
  const now = os.cpus().map((c) => ({ ...c.times }))
  let idle = 0
  let total = 0
  now.forEach((t, i) => {
    const was = cpuLast[i]
    if (!was) return
    idle += t.idle - was.idle
    total += t.user + t.nice + t.sys + t.irq + t.idle - (was.user + was.nice + was.sys + was.irq + was.idle)
  })
  cpuLast = now
  if (total > 0) cpuFree = Math.round(Math.min(100, Math.max(0, (idle / total) * 100)))
}

// ---- This PC's health note in the sync hello, and the other PCs' (shared/pcHealth.ts) ----

const startedAt = Date.now() - process.uptime() * 1000
const MB = 1048576
function healthNow(): PcHealth {
  const heap = v8.getHeapStatistics()
  const closed = lastUnexpectedClose()
  let jobs = 0
  try {
    for (const p of new Set(chat.runningChats())) jobs += chat.liveAgentTasks(p).length
  } catch {}
  const total = os.totalmem()
  return {
    startedAt: Math.round(startedAt),
    cpu: 100 - cpuFree,
    ram: total > 0 ? Math.round((1 - os.freemem() / total) * 100) : null,
    appMb: Math.round(process.memoryUsage.rss() / MB),
    heapMb: Math.round(heap.used_heap_size / MB),
    heapLimitMb: Math.round(heap.heap_size_limit / MB),
    jobs,
    closes24h: closed.closes24h,
    lastClose: closed.close
  }
}

// A synced PC's hello: the Evani.Link box shows its health at once, and a new unexpected close there is said once,
// in the chat of a project synced with it (Evani.App's own first) and as a Windows notice.
function healthHeard(pc: string, name: string, h: PcHealth, knownCloseAt: number, projectIds: string[]): void {
  refreshLinkAgentView()
  if (!h.lastClose || !isNewClose(h.lastClose, knownCloseAt, Date.now())) return
  const form = linkAgentView().peers.find((p) => p.id === pc)?.device?.form
  const text = crashNotice(pcWho(name, form), h.lastClose, Date.now())
  if (!text) return
  log(`${name || 'a synced PC'}: Evani.App closed unexpectedly there at ${new Date(h.lastClose.at).toISOString()} (${h.lastClose.kind})`)
  const own = getState().projects.find((p) => projectIds.includes(p.id) && /example-desktop/i.test(p.path ?? ''))
  const target = own?.id ?? projectIds[0]
  if (target) {
    try {
      chat.postNotice(target, text, 'error')
    } catch {}
  }
  if (headless || !Notification.isSupported()) return
  try {
    new Notification({ title: 'Evani.App', body: text }).show()
  } catch {}
}

// The Windows box (as linkPair.ts ask): No is the first button and the default; only "Yes" counts. `signal` closes
// it as if No was pressed (another PC's sync request: after a few minutes; fresh review SF-7).
async function ask(q: OwnerQuestion, o: { signal?: AbortSignal } = {}): Promise<boolean> {
  const options = { ...ownerBoxOptions(q), ...(o.signal ? { signal: o.signal } : {}) }
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible()) ?? null
  return ownerBoxSaidYes(win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options))
}

// CEO mode in a project, and its decisions on sync cards in the CEO log ("While you were away"; OWN-13).
const syncCeo = {
  on: (projectId: string): boolean => !!ceoOf(getState().projects.find((p) => p.id === projectId)),
  log: (e: { projectId: string; card: string; question: string; options: string[]; choice: string; reason: string }): void => {
    appendCeoLog({ at: Date.now(), projectId: e.projectId, agentId: 'orchestrator', card: e.card, outcome: 'decided', by: 'ceo', cardType: 'ask', question: e.question, options: e.options, choice: e.choice, reason: e.reason, risk: 'everyday', facts: ['A “Sync with…” job card of this project'], undo: 'Nothing to undo: the job’s card in the chat shows what happened.' })
  }
}

// The owner's Stop for a job typed on another PC that runs here (fresh review MF-1): what his own Stop does for that
// job here: each helper it started ends as stopped by him, and the chat's turn when it is still that job's
// (syncStopHereCore.ts).
const stopJobHere = createStopJobHere({
  runs: (projectId) => getActivity(projectId).runs,
  stopJob: async (projectId, runId) => (await import('./stopWork')).stopJob(projectId, runId),
  interrupt: (projectId) => chat.interrupt(projectId, 'user'),
  submissionOf: jobSubmissionId,
  log
})

// The owner's other PC took back a job of its that runs here ("Use Remote Computer's Resources" turned off there;
// src/shared/linkResources.ts): its helpers get a safe step, then end, and so does its turn (linkResourcesCore.ts).
let jobPauses: typeof import('./jobPause') | null = null // loaded when the first helper is paused (as stopWork.ts is)
const parkJobHere = createParkJobHere({
  runs: (projectId) => getActivity(projectId).runs,
  pause: async (projectId, runId, reason) => (jobPauses ??= await import('./jobPause')).pauseJobByOrchestrator(projectId, runId, reason),
  pausing: (runId) => jobPauses?.jobPauseOf(runId)?.phase === 'pausing',
  stop: (projectId, job, o) => stopJobHere(projectId, job, o),
  submissionOf: jobSubmissionId,
  now: Date.now,
  sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
  log
})

// "Use Remote Computer's Resources" (linkResourcesCore.ts): whether jobs typed here may run on another PC; turning it
// off drains the ones out there first. Kept beside Evani.Link's own settings; every window is told of each change.
const resourcesFile = (): string => path.join(app.getPath('userData'), 'evani-link', 'use-remote-resources.json')
const resources = createRemoteResources({
  load: () => {
    try {
      return fs.readFileSync(resourcesFile(), 'utf8')
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : '{'
    }
  },
  save: (text) => {
    fs.mkdirSync(path.dirname(resourcesFile()), { recursive: true })
    writeFileAtomicSync(resourcesFile(), text)
  },
  park: () => engine.parkRemote(),
  status: (ids) => engine.parkStatus(ids),
  now: Date.now,
  every: (ms, fn) => {
    const t = setInterval(fn, ms)
    t.unref?.()
    return () => clearInterval(t)
  },
  emit: (v) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('linkResources:changed', v)
  },
  log
})

const threadState =(r: AgentRun): ThreadState => (!r.endedAt ? 'working' : r.end?.kind === 'stopped' ? 'stopped' : r.end?.kind === 'failed' ? 'failed' : 'done')
const threadsOf = (runs: AgentRun[]): RunThread[] =>
  runs.flatMap((r) => (r.submittedRequest?.submissionId ? [{ id: r.id, title: r.task || 'Helper', state: threadState(r), report: r.endedAt ? (r.summary ?? '') : '', submissionId: r.submittedRequest.submissionId }] : []))

const itemOf = (card: SyncJobCard): ChatItem => ({ kind: 'sync-job', id: card.id, card })

let createProject: (name: string) => Promise<SyncProject | null> = async () => null

// Moving a running job to another PC (jobHandoff.ts, docs/job-handoff.md): its messages, set once that file loads.
let handoffReceiver: ((from: string, projectId: string, body: unknown) => void) | null = null
export const setHandoffReceiver = (fn: (from: string, projectId: string, body: unknown) => void): void => void (handoffReceiver = fn)
// The account's Evani.commons block state (commonsBlocksCore.ts, docs/as-account-blocks.md): its messages, set by customTabs.ts.
let blocksReceiver: ((from: string, body: unknown) => void) | null = null
export const setBlocksReceiver = (fn: (from: string, body: unknown) => void): void => void (blocksReceiver = fn)
// A synced project's mail domains and sign-ins (SAFE-45, mailSync.ts): its messages and the window's mail line.
let mailReceiver: { receive(from: string, projectId: string, body: unknown): void; view(projectId: string, pc: string): { kind: string; line: string } | undefined } | null = null
export const setMailReceiver = (r: NonNullable<typeof mailReceiver>): void => void (mailReceiver = r)

// File content is read in a process of its own (syncReaderCore.ts). Its notes on files it failed on are kept here,
// so none of them is read again at the next start. A file it was reading when Evani.App closed is not one of them:
// closing never counts against a file (projectSyncOnQuit stops the reader, which clears that note).
const readerNotes = () => path.join(dir(), 'reader-notes.json')
configureReader({
  log,
  memo: {
    load: () => {
      try {
        return fs.readFileSync(readerNotes(), 'utf8')
      } catch {
        return null
      }
    },
    save: (text) => {
      fs.mkdirSync(dir(), { recursive: true })
      writeFileAtomicSync(readerNotes(), text)
    }
  }
})

// git's clean environment is read at each run, as every other git of Evani.App does (git.ts), not once when this
// file loads: a PATH that gains git later is seen (and spawnGit finds Git for Windows where it installs itself).
const syncGitEnv = (): NodeJS.ProcessEnv => gitEnvironment()

const engine = createSyncEngine({
  link,
  logs: new SyncLogs(logDisk),
  files: createSyncFiles({ git: spawnGit(syncGitEnv), base: path.join(dir(), 'files'), now: Date.now }),
  // Keeping the project's own git in step with the PCs it is synced with (SAFE-42, syncGitStepCore.ts): git in the
  // owner's folder only through its allow-list. Rules files and git's settings files come across with the other PC's
  // commits (the owner's card answer, SAFE-42); keys never do.
  step: { git: safeStepGit(stepGitOf(spawnGit(syncGitEnv))), rulesTravel: () => true },
  store,
  now: Date.now,
  newId: () => randomBytes(16).toString('hex'),
  app: () => ({ version: app.getVersion(), account: accountHash(), takes: !queue.isHeld() }), // not while everything is held for an update
  linkOff,
  // "Let my other PC run jobs on this PC" (the Evani.Link card): asked before every job from another PC.
  jobsFrom: jobsAllowedFrom,
  jobsChanged: () => jobsGateChanged('peers'),
  projects: {
    get: projectOf,
    list: () => getState().projects.flatMap((p) => projectOf(p.id) ?? []),
    create: (name) => createProject(name)
  },
  ask,
  ceo: syncCeo,
  run: {
    start: (projectId, text, job, o) => promptEngineer.sendSyncedPrompt(projectId, text, jobSubmissionId(job), o.own),
    // A job still waiting in this PC's queue is taken out of it (Stop syncing, or the typing PC's cancel): true
    // only when it was there, so it never starts. One the chat already began isn't in the queue any more.
    cancel: (projectId, job) => {
      const submissionId = jobSubmissionId(job)
      const item = queue.getQueue(projectId).chat.find((m) => m.submissionId === submissionId)
      if (!item) return false
      queue.remove(projectId, item.id)
      return !queue.getQueue(projectId).chat.some((m) => m.submissionId === submissionId)
    },
    stop: stopJobHere,
    park: parkJobHere,
    request: (projectId, text) => promptEngineer.sendSyncedPrompt(projectId, text, randomUUID(), false),
    busy: (projectId) => chat.chatStatus(projectId).busy,
    open: (projectId) => !queue.isHeld(projectId),
    waiting: (projectId) => queue.getQueue(projectId).chat.length + (chat.chatStatus(projectId).busy ? 1 : 0),
    replies: (projectId) => chat.turnReplies(projectId)
  },
  load: () => ({ cpuFreePercent: cpuFree, mains: !powerMonitor.isOnBatteryPower() }),
  health: healthNow,
  healthHeard,
  remoteOk: () => resources.remoteOk(),
  card: (projectId, card) => chat.postItem(projectId, itemOf(card)),
  changed: (projectId) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('projectSync:changed', projectId)
    resources.changed() // a job's card moved: a drain looks again now
  },
  log,
  handoff: { receive: (from, projectId, body) => handoffReceiver?.(from, projectId, body) },
  blocks: { receive: (from, body) => blocksReceiver?.(from, body) },
  mail: { receive: (from, projectId, body) => mailReceiver?.receive(from, projectId, body), view: (projectId, pc) => mailReceiver?.view(projectId, pc) },
  // A synced PC asks for this PC's jobs in that project (ORCH-38): the views list_threads and get_thread give here,
  // scrubbed the same way, read-only. Loaded when first asked: threadOverview.ts reads the activity store and the asks.
  jobs: {
    list: async (projectId, filter, maxBytes) => (await import('./threadOverview')).peerThreadAnswers.list(projectId, filter, maxBytes),
    get: async (projectId, id, maxBytes) => (await import('./threadOverview')).peerThreadAnswers.get(projectId, id, maxBytes)
  }
})

// The engine, for moving a running job to another PC (jobHandoff.ts): its link, packer and handoff messages.
setPeerHealthSource(() => engine.peerHealth())
export const syncEngineForHandoff = () => engine
// The engine, for the account's block state (customTabs.ts): this PC, its linked PCs and the `blocks` messages.
export const syncEngineForBlocks = () => engine
// The engine, for a synced project's mail (mailSync.ts): this PC, the PCs, and the `mail` messages.
export const syncEngineForMail = () => engine

// ---- "Let my other PC run jobs on this PC" (linkJobsGate.ts) ----

// Sync with… is in this Evani.App: the card's jobs switch is live. It is on for the PCs a project is synced with
// (paired now) unless the owner switched it off; a change is told to those PCs at once.
offerJobsSwitch()
setJobsSyncSource({ synced: () => engine.syncedPeers(), refusedBy: () => engine.jobsRefusedBy(), sameAccount: (id) => engine.sameAccount(id) })
onJobsGateChange((why) => {
  if (why === 'gate' && !headless && !linkOff()) void engine.helloNow()
})

// The orchestrator's list_other_pc_threads and get_other_pc_thread ask the engine (peerThreadsTool.ts).
setPeerThreadsDesk({ ask: (projectId, q) => engine.peerThreads(projectId, q) })
bindDirectPeers(id => engine.isSynced(id) ? engine.peerThreads(id, { what: 'list', filter: 'working' }) : null)

// ---- The chat and the queue ----

// The merge gate asks which requests are another PC's jobs (addinHooks.ts): none of their work is merged here.
setSyncJobLookup((submissionId) => engine.jobFromOtherPc(submissionId))
// The data guard asks which work folder a helper may write in (dataGuard.ts): only the folder of the job its request
// is, while that job runs here. The chat's own turn and every other helper get none.
setSyncWorkLookup((projectId, agentId) => {
  const submissionId = getActivity(projectId).runs.find((r) => r.id === agentId)?.submittedRequest?.submissionId
  const w = submissionId ? engine.jobWorkingHere(projectId, submissionId) : null
  return w ? { folder: w.work, job: w.job } : null
})
// The owner's Stop in a synced project's chat also stops its jobs on the other PCs (stopWork.ts; MF-1).
setSyncStop((projectId) => engine.stopTyped(projectId))
// Before a publish or push step in a synced project, both PCs' git are brought onto the same version first
// (syncPublishGuard.ts, every session's PreToolUse).
setSyncPublishCheck({ synced: (projectId) => engine.isSynced(projectId), before: (projectId) => engine.beforePublish(projectId) })
// A job typed in CEO mode on the owner's other PC runs under CEO mode's rules here (askUserControl.ts; SF-4).
setSyncCeoLookup({ job: (submissionId) => engine.ceoJob(submissionId), turn: (projectId) => engine.ceoTurn(projectId) })
// One job's own mode changed on this PC (CEO mode's per-job permission, OWN-13): the PC running it follows (SF-2).
setSyncJobModeHook(async (submissionId, ceo) => {
  const job = submissionJob(submissionId)
  return job ? engine.setJobMode(job, ceo) : false
})

// The owner's own prompt in a synced project: the engine says which PC runs it (promptEngineer.ts deliver).
promptEngineer.setSyncPromptHook((projectId, text, o) => engine.prompt(projectId, text, o))
// What this PC runs is told to the others: its start, its answers, its helpers and its end.
chat.onMessageSent((projectId, _text, options) => engine.sent(projectId, options.submissionId, !options.byYou && !options.submissionId))
chat.onTurnEnd((projectId, outcome) => engine.turnEnd(projectId, outcome))
onActivityChange((projectId, activity) => {
  if (engine.isSynced(projectId)) engine.activity(projectId, threadsOf(activity.runs))
}, 'project sync')
// A chat opened (at start, or after its conversation restarted): its jobs' cards go back in.
chat.onChatOpened((projectId) => {
  for (const card of engine.cards(projectId)) if (!chat.chatHasItem(projectId, card.id)) chat.postItem(projectId, itemOf(card))
})

// ---- Running ----

let timer: ReturnType<typeof setInterval> | null = null
let stopped = false
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.())

// Messages from the other PCs, as they arrive: Evani.Link holds the request open until there is one.
async function pump(): Promise<void> {
  while (!stopped) {
    if (linkOff()) {
      await sleep(5000)
      continue
    }
    const n = await engine.poll(20_000).catch(() => -1)
    if (n < 0) await sleep(engine.problem() === 'old-link' ? 60_000 : 5000)
  }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerProjectSync(handle: Handle, o: { createProject: (name: string) => Promise<SyncProject | null> }): void {
  createProject = o.createProject
  const id = (v: unknown): string => {
    if (typeof v !== 'string' || !projectOf(v)) throw new Error(NOT_ALLOWED)
    return v
  }
  // `quick`: what is known already, without asking Evani.Link (the line above the message box).
  handle('projectSync:view', (projectId: unknown, quick: unknown) => engine.view(String(projectId ?? ''), quick === true))
  handle('projectSync:bind', (projectId: unknown, n: unknown) => engine.bind(id(projectId), n))
  handle('projectSync:unbind', (projectId: unknown, n: unknown) => engine.unbind(id(projectId), n ?? null))
  handle('projectSync:runOn', (projectId: unknown, choice: unknown) => engine.setRunOn(id(projectId), choice))
  handle('projectSync:answer', (projectId: unknown, cardId: unknown, option: unknown) => engine.answer(id(projectId), cardId, option))
  // "Use Remote Computer's Resources" (the drop-down under the Evani.Link box): read, and the owner's click.
  handle('linkResources:read', () => resources.view())
  handle('linkResources:set', (on: unknown) => resources.set(on === true))
  // Only the real app talks to Evani.Link: a test copy never does.
  if (headless) return
  app.whenReady().then(() => {
    const tick = (): void => {
      if (linkOff()) return
      sampleCpu()
      void engine.tick().catch((e) => log(`tick failed: ${(e as Error)?.message ?? e}`))
    }
    // The first look at once, not after five seconds: Send answers from what the engine already knows (which PC
    // this is, the linked PCs, how this PC's folder stands), and never waits to find it out.
    tick()
    timer = setInterval(tick, 5000)
    timer.unref?.()
    void pump()
  })
}

// A project left the list: its syncs end, and the other PCs are told.
export function projectSyncRemoved(projectId: string): void {
  void engine.projectRemoved(projectId).catch(() => undefined)
}

export function projectSyncOnQuit(): void {
  stopped = true
  if (timer) clearInterval(timer)
  engine.stop()
  resources.dispose()
  stopSharedReader()
  mainPipe.stop()
  holdPipe.stop()
}
