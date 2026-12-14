// Wires Stop, and "remove everything the stopped work did" (stopWorkCore.ts,
// src/shared/stopWork.ts), to the real chats, Threads, journal, Next steps,
// X drafts, research cards and transcripts, and Pause / Resume (workPause.ts)
// to the window and EVANI AI:
//
//   work:pause / work:resume   the project's work (chat, Threads, Burn mode, EVANI AI)
//   work:stop                  ends it for good; the window then asks whether to
//                              remove what it did (work:offers / workStop:update)
//   work:keep / work:remove    your answer (nothing is removed without it)
//   work:undo                  puts it back, for a while afterwards
//   job:pause / job:resume     one job (thread) only (jobPause.ts)
//   job:stop                   ends one job for good, then asks the same way,
//                              scoped to that job's own things
//
// The recovery copies live in Evani.App's data folder (stopped-work/<id>/) for a
// week. Only the project folder and Evani.App's own data folder are ever
// changed; commits never are (no git commands that change anything).

import { app, type WebContents } from 'electron'
import { gitText } from './boundedRunCore'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentRun, ChatItem, NextStep, Project } from '../shared/types'
import type { AskRequest } from '../shared/askUser'
import type { XWebPost } from '../shared/xweb'
import type { StopOffer } from '../shared/stopWork'
import type { StoredPriorArt } from './researchCore'
import * as chat from './chat'
import { endRuns, getActivity, liftStopForOwnerMessage, onCarryOnStartLift, removeRuns, restoreRuns } from './activity'
import { keptOnHost, ownSessionWorkers, stopOwnSessionWorker, stopOwnSessionWorkers } from './ownSessionWorkers'
import { askRequests, removeAsks, restoreAsks } from './askUserControl'
import { removeSteps, restoreSteps, stepsAddedSince } from './nextsteps'
import { draftsSince, removeDrafts, restoreDrafts } from './xWeb'
import { researchCards, removeResearchCards, restoreResearchCards } from './research'
import { agentFile, sessionFile } from './transcript'
import { findProject, getState, updateState } from './store'
import { journal } from './workJournal'
import { toolGate } from './toolGate'
import { dropPause, pauseWork, resumeWork, setOtherPauseCheck, setWorkPauseUi, workPauseOf, workPauses } from './workPause'
import { dropJobPause, jobPauses, pauseJob, pausedJobsIn, resumeJob, setJobBlockedCheck, setJobPauseUi } from './jobPause'
import { jobShown, jobStoppedMessage } from './jobPauseCore'
import { pauseState } from './pauseControl'
import { usagePauseOf } from './usagePauseControl'
import { inside } from './workJournalCore'
import { createFilesPart, createStopWork, jobScopeTitle, moveFile, parentOf, scopeOf, scopeTitle, type RemovalPart, type StopScope } from './stopWorkCore'
import { sentReplacementCanceled } from './sentMessageBridge'
import { liftJobStopped, markJobsStopped } from './promptStagesBridge'
import { createCarryOn, createStopUndo } from './stopUndoCore'
import { stopConfirmOf, type CarryOnHow, type StopConfirm, type StopTarget } from '../shared/stopUndo'
import { threadOf } from '../shared/threadChain'
import { noteStopBy, noteUserInterrupt } from '../shared/stopBy'
import { stopSyncedJobs } from './syncJobLookup'

let ui: WebContents | null = null

const SETTLE_MS = 1500 // after the Stop, the last writes' "after" reach the journal

// At most 20 seconds and 16 MB of output each (boundedRunCore.ts).
function git(cwd: string, args: string[]): Promise<string> {
  return gitText(cwd, args, { timeoutMs: 20_000, maxBytes: 16 * 1024 * 1024 })
}

// Of `files`, those tracked by git with no uncommitted change (their change is in a commit).
async function committedFiles(projectPath: string, files: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  const root = (await git(projectPath, ['rev-parse', '--show-toplevel']).catch(() => '')).trim()
  if (!root) return out
  const rels = files.filter((f) => inside(root, f)).map((f) => path.relative(root, f).split(path.sep).join('/'))
  if (!rels.length) return out
  const tracked = new Set((await git(root, ['ls-files', '-z', '--', ...rels]).catch(() => '')).split('\0').filter(Boolean))
  const status = await git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...rels]).catch(() => null)
  if (status === null) return out
  const dirty = new Set(
    status
      .split('\0')
      .filter((x) => x.length > 3)
      .map((x) => x.slice(3))
  )
  for (const rel of rels) if (tracked.has(rel) && !dirty.has(rel)) out.add(path.join(root, ...rel.split('/')))
  return out
}

const quote = (text: string, max = 60) => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// ---- The parts ----

const filesPart = createFilesPart({ entries: (projectId) => journal.entries(projectId), blob: (hash) => journal.blob(hash), committed: committedFiles })

// One job's Stop takes only its own questions; research cards, Next steps and
// drafts can't be told apart by who made them, so they're only offered for the whole work.
const asksOf = (scope: StopScope) => (r: AskRequest) =>
  r.projectId === scope.projectId && (scope.agents.includes(r.agentId) || (!scope.job && r.agentId === 'orchestrator' && r.createdAt >= scope.since))
const cardsOf = (scope: StopScope) => (c: StoredPriorArt) => !scope.job && c.projectId === scope.projectId && (c.at ?? 0) >= scope.since

interface ChatUndo {
  items?: { at: number; items: ChatItem[] }
  conversation?: { sessionId?: string; rewind?: Project['rewind'] }
  runs?: { index: number; run: AgentRun }[]
  asks?: AskRequest[]
  cards?: StoredPriorArt[]
}

function setConversation(projectId: string, change: { sessionId?: string; rewind?: Project['rewind'] }): void {
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    p.sessionId = change.sessionId
    if (change.rewind) p.rewind = change.rewind
    else delete p.rewind
  })
}

const chatPart: RemovalPart = {
  group: 'chat',
  list(scope) {
    const items = []
    const shown = scope.prompt ? chat.itemsFrom(scope.projectId, scope.prompt.itemId) : []
    if (scope.prompt && shown.length) {
      items.push({
        id: 'conversation',
        group: 'chat' as const,
        label: `Your message “${quote(scope.prompt.text)}” and everything after it in the chat (${shown.length} item${shown.length === 1 ? '' : 's'})`,
        detail: 'The orchestrator forgets this part of the conversation too.'
      })
    }
    for (const run of getActivity(scope.projectId).runs.filter((r) => scope.agents.includes(r.id))) {
      items.push({ id: `thread:${run.id}`, group: 'chat' as const, label: `Thread “${quote(run.task)}” in the Threads list` })
    }
    const asks = askRequests().filter(asksOf(scope))
    if (asks.length) {
      items.push({
        id: 'asks',
        group: 'chat' as const,
        label: `${asks.length} question${asks.length === 1 ? '' : 's'} and card${asks.length === 1 ? '' : 's'} it raised (with their sidebar tags)`,
        detail: asks.slice(0, 3).map((r) => quote(r.question, 50)).join(' · ')
      })
    }
    const cards = researchCards(scope.projectId).filter(cardsOf(scope))
    if (cards.length) {
      items.push({ id: 'research', group: 'chat' as const, label: `${cards.length} research card${cards.length === 1 ? '' : 's'} (Prior art)` })
    }
    return items
  },
  remove(scope, ids) {
    const undo: ChatUndo = {}
    const removed: string[] = []
    const kept: { id: string; why: string }[] = []
    if (ids.includes('conversation') && scope.prompt) {
      const project = getState().projects.find((p) => p.id === scope.projectId)
      undo.conversation = { sessionId: project?.sessionId, rewind: project?.rewind }
      const dropped = chat.dropItemsFrom(scope.projectId, scope.prompt.itemId)
      if (dropped) undo.items = dropped
      // The orchestrator's memory: its conversation carries on from just before your message.
      const sessionId = scope.sessionId ?? project?.sessionId
      const file = project && sessionId ? sessionFile(project, sessionId) : null
      const parent = file ? parentOf(file, scope.prompt.uuid) : undefined
      if (parent === null) setConversation(scope.projectId, { sessionId: randomUUID() }) // it was the first message: a fresh conversation
      else if (parent && sessionId) setConversation(scope.projectId, { sessionId, rewind: { sessionId, at: parent, prompt: scope.prompt.uuid } })
      else kept.push({ id: 'conversation', why: 'It’s gone from the chat, but the orchestrator’s saved conversation couldn’t be cut there, so it may still remember it.' })
      chat.reloadConversation(scope.projectId)
      if (dropped || parent !== undefined) removed.push('conversation')
    }
    const threads = ids.filter((x) => x.startsWith('thread:')).map((x) => x.slice('thread:'.length))
    if (threads.length) {
      undo.runs = removeRuns(scope.projectId, threads)
      removed.push(...undo.runs.map((r) => `thread:${r.run.id}`))
    }
    if (ids.includes('asks')) {
      undo.asks = removeAsks(asksOf(scope))
      if (undo.asks.length) removed.push('asks')
    }
    if (ids.includes('research')) {
      undo.cards = removeResearchCards(cardsOf(scope))
      if (undo.cards.length) removed.push('research')
    }
    return { removed, kept, undo }
  },
  undo(scope, data) {
    const u = data as ChatUndo
    let restored = 0
    if (u.conversation) {
      setConversation(scope.projectId, u.conversation)
      chat.reloadConversation(scope.projectId)
      restored++
    }
    if (u.items) chat.restoreItems(scope.projectId, u.items.at, u.items.items)
    if (u.runs?.length) restored += restoreRuns(scope.projectId, u.runs)
    if (u.asks?.length) restored += restoreAsks(u.asks)
    if (u.cards?.length) restored += restoreResearchCards(u.cards)
    return { restored, kept: [] }
  }
}

const stepsPart: RemovalPart = {
  group: 'steps',
  list: (scope) => (scope.job ? [] : stepsAddedSince(scope.projectId, scope.since)).map((s) => ({ id: s.id, group: 'steps' as const, label: `“${quote(s.title, 80)}”` })),
  remove(scope, ids) {
    const gone = removeSteps(scope.projectId, ids)
    return { removed: gone.map((g) => g.step.id), kept: [], undo: gone }
  },
  undo: (scope, data) => ({ restored: restoreSteps(scope.projectId, (data as { index: number; step: NextStep }[]) ?? []), kept: [] })
}

const draftsPart: RemovalPart = {
  group: 'drafts',
  list: (scope) =>
    (scope.job ? [] : draftsSince(scope.projectId, scope.since)).map((p) => ({ id: p.id, group: 'drafts' as const, label: `X post draft: “${quote(p.text, 70)}”` })),
  remove(scope, ids) {
    const gone = removeDrafts(scope.projectId, ids)
    return { removed: gone.map((p) => p.id), kept: [], undo: gone }
  },
  undo: (scope, data) => ({ restored: restoreDrafts(scope.projectId, (data as XWebPost[]) ?? []), kept: [] })
}

interface MovedFile {
  from: string
  name: string // in the recovery folder's records/
}

const dataFolder = () => app.getPath('userData')

const recordsPart: RemovalPart = {
  group: 'records',
  list(scope) {
    const project = findProject(scope.projectId)
    const items = []
    for (const run of getActivity(scope.projectId).runs.filter((r) => scope.agents.includes(r.id))) {
      const found = agentFile(project, run.id, scope.sessionId)
      if (!found) continue
      const ours = inside(dataFolder(), found.file)
      items.push({
        id: `transcript:${run.id}`,
        group: 'records' as const,
        label: `Saved transcript of thread “${quote(run.task)}”`,
        ...(ours ? {} : { kept: 'It’s in Claude Code’s own folder, outside Evani.App’s, so Evani.App leaves it there.' })
      })
    }
    for (const c of researchCards(scope.projectId).filter(cardsOf(scope))) {
      if (!c.file) continue
      const full = path.join(project.path, ...c.file.split('/'))
      if (!fs.existsSync(full) || !inside(project.path, full)) continue
      items.push({ id: `report:${c.file}`, group: 'records' as const, label: `Research report ${c.file}` })
    }
    return items
  },
  remove(scope, ids, dir) {
    const project = findProject(scope.projectId)
    const moved: MovedFile[] = []
    const removed: string[] = []
    const kept: { id: string; why: string }[] = []
    let n = 0
    const take = (from: string) => {
      const name = `${++n}-${path.basename(from)}`
      moveFile(from, path.join(dir, 'records', name))
      moved.push({ from, name })
    }
    for (const id of ids) {
      try {
        if (id.startsWith('transcript:')) {
          const found = agentFile(project, id.slice('transcript:'.length), scope.sessionId)
          if (!found || !inside(dataFolder(), found.file)) {
            kept.push({ id, why: 'It’s outside Evani.App’s folder, so it’s kept.' })
            continue
          }
          take(found.file)
          const meta = found.file.replace(/\.jsonl$/, '.meta.json')
          if (fs.existsSync(meta)) take(meta)
          removed.push(id)
        } else if (id.startsWith('report:')) {
          const full = path.join(project.path, ...id.slice('report:'.length).split('/'))
          if (!inside(project.path, full) || !fs.existsSync(full)) continue
          take(full)
          removed.push(id)
        }
      } catch (e) {
        kept.push({ id, why: `It couldn’t be removed (${(e as Error).message}).` })
      }
    }
    return { removed, kept, undo: moved }
  },
  undo(_scope, data, dir) {
    let restored = 0
    const kept: { label: string; why: string }[] = []
    for (const m of (data as MovedFile[]) ?? []) {
      if (fs.existsSync(m.from)) {
        kept.push({ label: path.basename(m.from), why: 'A file with that name is there again, so it was left as it is.' })
        continue
      }
      try {
        moveFile(path.join(dir, 'records', m.name), m.from)
        restored++
      } catch (e) {
        kept.push({ label: path.basename(m.from), why: `It couldn’t be put back (${(e as Error).message}).` })
      }
    }
    return { restored, kept }
  }
}

const controller = createStopWork({
  root: path.join(app.getPath('userData'), 'stopped-work'),
  parts: [filesPart, chatPart, stepsPart, draftsPart, recordsPart],
  now: Date.now,
  newId: randomUUID,
  emit: (offers) => {
    if (ui && !ui.isDestroyed()) ui.send('workStop:update', offers)
  },
  log: (line) => console.log(`[stop] ${line}`)
})

// ---- Undo a Stop, and Carry on (src/shared/stopUndo.ts; the Evani Bible's REPO-25) ----

// His own click only (the handlers below, from Evani.App's window): out of Archived, his stop lifted as his reply lifts it,
// its job's saved stop lifted, then his own words in its thread carry it on in its saved conversation (ORCH-30 holds:
// no tool, orchestrator or automatic pick-up calls this).
const carryOnOne = createCarryOn({
  run: (projectId, runId) => getActivity(projectId).runs.find((r) => r.id === runId),
  liftStop: (projectId, runId) => { liftStopForOwnerMessage(projectId, runId) },
  liftJob: (projectId, runId) => { liftJobStopped(projectId, runId) },
  send: async (projectId, runId, text) => {
    const { queue } = await import('./queueControl')
    await queue.sendToThread(projectId, runId, text, 'steer', [], true, 'thread')
  }
})
// The orchestrator's own start of a fresh helper for a stopped thread lifted its stop (activity.ts liftStopForCarryOnStart):
// its job's saved stop goes too, as Carry on's does, so its review and fix rounds run as usual.
onCarryOnStartLift((projectId, runId) => { liftJobStopped(projectId, runId) })
export const carryOnStopped = (projectId: string, runId: string, how: CarryOnHow): Promise<void> => carryOnOne(projectId, runId, how)

const stopUndo = createStopUndo({
  now: Date.now,
  newId: randomUUID,
  emit: (views) => {
    if (ui && !ui.isDestroyed()) ui.send('stopUndo:update', views)
  },
  carryOn: (projectId, runId) => carryOnOne(projectId, runId, 'undo'),
  log: (line) => console.log(`[stop undo] ${line}`)
})
setInterval(() => stopUndo.expire(), 5_000).unref?.()

// The helpers his Stop just ended (stopped by him, not the orchestrator's own reply): Undo opens for them.
function offerUndo(projectId: string, projectName: string, ids: readonly string[]): void {
  const runs = getActivity(projectId).runs.filter((r) => ids.includes(r.id) && r.end?.kind === 'stopped' && (r.end.by ?? 'user') === 'user' && !r.end.restored)
  stopUndo.record(projectId, projectName, runs.map((r) => ({ id: r.id, task: r.task })))
}

// A new message of yours moves the conversation on: Undo for earlier removals in that project ends.
chat.onMessageSent((projectId, _text, options) => {
  if (!options.auto) controller.moveOn(projectId)
})
setTimeout(() => controller.expire(), 60_000).unref?.()
setInterval(() => controller.expire(), 6 * 3600_000).unref?.()

// Pause can't start while Evani.App is already pausing everything, or the usage pause holds the project.
setOtherPauseCheck((projectId) => {
  if (pauseState().phase !== 'none') return 'Evani.App is already pausing all work (for an update or to close).'
  const usage = usagePauseOf(projectId)
  if (usage?.phase === 'paused') return 'This project is already paused until the plan usage limit resets.'
  if (usage?.switchTo) return `This project is moving to ${usage.switchTo}: its account is nearly at its plan usage limit. Try again in a moment.`
  if (usage) return usage.phase === 'resuming' ? 'This project is carrying on after its plan usage pause. Try again in a moment.' : 'This project is being paused already: its account is nearly at its plan usage limit.'
  return null
})

// A paused job can't be resumed while the whole project is paused: that pause comes first.
setJobBlockedCheck((projectId) => {
  if (workPauseOf(projectId)) return 'The whole project is paused. Resume the project first, then this job.'
  if (pauseState().phase !== 'none') return 'Evani.App is pausing all work (for an update or to close). Resume this job once it has started again.'
  if (usagePauseOf(projectId)) return 'This project is paused until the plan usage limit resets. Resume this job after that.'
  return null
})

// ---- Stop ----

// The helpers a Stop would end now (as stopWork / stopJob work them out), each with when its thread started working.
function stopTargets(projectId: string, agentId?: string): StopTarget[] {
  const runs = getActivity(projectId).runs
  const ids = agentId
    ? [agentId]
    : [...new Set([...chat.liveAgentTasks(projectId), ...runs.filter((r) => !r.endedAt && !r.sessionId).map((r) => r.id), ...pausedJobsIn(projectId)])]
  const out: StopTarget[] = []
  for (const id of ids) {
    const run = runs.find((r) => r.id === id)
    if (!run || run.sessionId || (run.endedAt && !run.paused && !chat.liveAgentTasks(projectId).includes(id))) continue
    const segments = threadOf(runs, id)?.segments ?? [run]
    out.push({ id, task: run.task, startedAt: Math.min(...segments.map((s) => s.startedAt)) })
  }
  return out
}

// Before a Stop: should it ask first (REPO-25)? Null: stop at once.
export function stopPreview(projectId: string, agentId?: string): StopConfirm | null {
  return stopConfirmOf(stopTargets(projectId, agentId), Date.now())
}

// Stop the project's work for good (or, while it's paused, end the pause), then
// offer to remove what it did. `since`: the work started then (Burn mode's step).
export async function stopWork(projectId: string, options: { since?: number } = {}): Promise<StopOffer | null> {
  const project = findProject(String(projectId))
  sentReplacementCanceled(project.id)
  // Project sync (docs/sync-with.md; fresh review MF-1): his Stop also reaches the jobs typed here that run, or wait,
  // on another PC: each is stopped there, and confirmed. Beside this Stop: it never waits for the other PC.
  void stopSyncedJobs(project.id)
  const sessionId = project.sessionId
  const replyStarted = chat.busySince(project.id)
  // Its threads: the ones Claude Code runs, and any Threads still shows as working (not App Studio's own edits).
  let running = [...new Set([...chat.liveAgentTasks(project.id), ...getActivity(project.id).runs.filter((r) => !r.endedAt && !r.sessionId).map((r) => r.id)])]
  const workPaused = !!workPauseOf(project.id)
  if (workPaused) running = [...new Set([...running, ...dropPause(project.id)])]
  // Your Stop: each of its ends reads "You stopped it" (src/shared/stopBy.ts), whichever writes it first.
  for (const id of running) noteStopBy(id, 'user')
  noteUserInterrupt(project.id)
  if (!workPaused) await chat.stopWorkNow(project.id)
  // Jobs you paused on their own are part of the work too: they end with it.
  for (const agentId of pausedJobsIn(project.id)) {
    dropJobPause(project.id, agentId)
    if (!running.includes(agentId)) running.push(agentId)
  }
  for (const id of chat.releasePermissions('The user stopped this work.', [project.id])) toolGate.finish(id)
  // Nothing of it runs any more (a stopped thread sends no SubagentStop): no step of it is waited for later.
  toolGate.clearProject(project.id)
  endRuns(project.id, running, undefined, 'stopped', 'user')
  offerUndo(project.id, project.name, running)
  // Helpers still on the helper host after a restart (not taken back yet) are ended there too, a paused project's among
  // them: the host is asked and checked until it confirms (hostStopCore.ts; the review's C-R2). (Already asked: once.)
  for (const id of running) if (keptOnHost(id)) stopOwnSessionWorker(id)
  // The jobs it stopped, and any whose shared review runs or is about to start: nothing more runs for them
  // (a running review saves its work, then ends; src/shared/jobStop.ts).
  markJobsStopped(project.id, 'owner', { runIds: running, reviews: true })
  await new Promise((r) => setTimeout(r, SETTLE_MS))
  const now = Date.now()
  const runs = getActivity(project.id).runs
  const s = scopeOf({
    now,
    runs,
    running,
    messages: chat.userMessages(project.id),
    ...(replyStarted ? { busySince: replyStarted } : {}),
    ...(options.since !== undefined ? { since: options.since } : {})
  })
  const scope: StopScope = {
    projectId: project.id,
    projectName: project.name,
    projectPath: project.path,
    stoppedAt: now,
    since: s.since,
    agents: s.agents,
    ...(s.prompt ? { prompt: s.prompt } : {}),
    ...(sessionId ? { sessionId } : {}),
    title: scopeTitle(s.prompt, s.agents.length)
  }
  return controller.offer(scope)
}

// Stop one job for good (its thread only; the orchestrator and the other jobs
// carry on), then offer to remove what that job did. Paused or running.
export async function stopJob(projectId: string, agentId: string): Promise<StopOffer | null> {
  const project = findProject(String(projectId))
  const id = String(agentId)
  const run = getActivity(project.id).runs.find((r) => r.id === id)
  if (!run) throw new Error('That job isn’t in this project.')
  sentReplacementCanceled(project.id, id)
  const wasPaused = dropJobPause(project.id, id)
  const live = chat.liveAgentTasks(project.id).includes(id)
  noteStopBy(id, 'user')
  if (live) await chat.stopAgentTask(project.id, id, 'user')
  for (const step of chat.releasePermissions('The user stopped this job.', [project.id], id)) toolGate.finish(step)
  toolGate.clearAgent(id)
  endRuns(project.id, [id], undefined, 'stopped', 'user')
  offerUndo(project.id, project.name, [id])
  // Its job, once nothing of it runs: no review or fix round starts for it (src/shared/jobStop.ts).
  markJobsStopped(project.id, 'owner', { runIds: [id] })
  // The orchestrator hears it in plain words (a paused job's end isn't reported by Claude Code).
  if ((wasPaused || live) && chat.chatStatus(project.id).connected) {
    try {
      chat.sendMessage(project, jobStoppedMessage({ agentId: id, task: run.task }), [], { auto: true, shown: jobShown.stopped(run.task) })
    } catch {
      // It's stopped either way.
    }
  }
  await new Promise((r) => setTimeout(r, SETTLE_MS))
  const scope: StopScope = {
    projectId: project.id,
    projectName: project.name,
    projectPath: project.path,
    stoppedAt: Date.now(),
    since: run.startedAt,
    agents: [id],
    ...(project.sessionId ? { sessionId: project.sessionId } : {}),
    title: jobScopeTitle(run.task),
    job: true
  }
  return controller.offer(scope)
}

// ---- Shred project: everything of the project stops, for good, with no offer to remove what it did ----

// The owner's own Stop of the whole project, as stopWork above, for Shred project (shred.ts, shredStopCore.ts; the
// Evani Bible's SAFE-28): its paused work and paused jobs too (their pauses and pending resumes are dropped, so nothing
// can pick them up again), every helper that works, waits for usage, an answer or room, or still runs on the helper host,
// its chat's turn and tasks, its waiting permission cards and asks, its places in the computer queue (which holds the
// merge line's and the commons' checks too) and its merge line. No removal offer and no Undo: the shred removes it all.
// Asked only by the shred, after the owner typed the project's name; nothing else calls it, so the holds that keep an
// owner's Stop or pause from being lifted (ORCH-30, ORCH-36) are untouched everywhere else. Returns the helpers it ended.
export async function stopAllForShred(projectId: string): Promise<string[]> {
  const project = findProject(String(projectId))
  const id = project.id
  sentReplacementCanceled(id)
  const runs = getActivity(id).runs
  const ids = new Set<string>([
    ...chat.liveAgentTasks(id),
    ...ownSessionWorkers(id),
    ...runs.filter((r) => !r.sessionId && (!r.endedAt || r.paused)).map((r) => r.id)
  ])
  if (workPauseOf(id)) for (const a of dropPause(id)) ids.add(a)
  for (const a of pausedJobsIn(id)) {
    dropJobPause(id, a)
    ids.add(a)
  }
  for (const a of ids) noteStopBy(a, 'user')
  noteUserInterrupt(id)
  await chat.stopWorkNow(id)
  for (const step of chat.releasePermissions('The owner shredded this project.', [id])) toolGate.finish(step)
  toolGate.clearProject(id)
  endRuns(id, [...ids], undefined, 'stopped', 'user')
  // Its own sessions and the helpers on the helper host (the host is asked and checked until it confirms).
  stopOwnSessionWorkers([id])
  for (const a of ids) stopOwnSessionWorker(a)
  markJobsStopped(id, 'owner', { runIds: [...ids], reviews: true })
  removeAsks((r) => r.projectId === id)
  try {
    const { queue } = await import('./computerQueue')
    queue.endProject(id, 'its project was shredded')
  } catch (e) {
    console.log(`[shred] its computer queue places: ${(e as Error)?.message ?? e}`)
  }
  try {
    const { stopMergeLineFor } = await import('./mergeLine')
    stopMergeLineFor(id)
  } catch (e) {
    console.log(`[shred] its merge line: ${(e as Error)?.message ?? e}`)
  }
  return [...ids]
}

// What of it still works after that: its helpers (this window's, the host's) and its chat's reply.
export function stillWorkingFor(projectId: string): { id: string; label: string }[] {
  const id = String(projectId)
  const runs = getActivity(id).runs
  const label = (a: string) => {
    const t = runs.find((r) => r.id === a)?.task
    return t ? `Helper “${quote(t, 50)}”` : 'A helper'
  }
  const out = [...new Set([...chat.liveAgentTasks(id), ...ownSessionWorkers(id)])].map((a) => ({ id: a, label: label(a) }))
  if (chat.busySince(id)) out.push({ id: 'chat', label: 'Its chat' })
  return out
}

// ---- The bridge ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function setWorkUi(webContents: WebContents): void {
  ui = webContents
  setWorkPauseUi(webContents)
  setJobPauseUi(webContents)
}

export function registerWorkControls(handle: Handle): void {
  handle('work:pause', (projectId: string) => pauseWork(String(projectId)))
  handle('work:resume', (projectId: string) => resumeWork(String(projectId)))
  handle('work:pauses', () => workPauses())
  // `since`: the stopped work started then (unset: worked out from the chat and its threads).
  // What a Stop would end, and whether it asks first (src/shared/stopUndo.ts stopConfirmOf).
  handle('work:stopPreview', (projectId: string, agentId?: string) => stopPreview(findProject(String(projectId)).id, agentId ? String(agentId) : undefined))
  handle('work:stop', (projectId: string, options?: { since?: unknown }) => stopWork(String(projectId), Number(options?.since) > 0 ? { since: Number(options!.since) } : {}))
  // One job (thread): Pause / Resume / Stop, leaving the orchestrator and the other jobs alone.
  handle('job:pause', (projectId: string, agentId: string) => pauseJob(String(projectId), String(agentId)))
  handle('job:resume', (projectId: string, agentId: string) => resumeJob(String(projectId), String(agentId)))
  handle('job:pauses', () => jobPauses())
  handle('job:stop', (projectId: string, agentId: string) => stopJob(String(projectId), String(agentId)))
  handle('work:offers', () => controller.views())
  handle('work:keep', (offerId: string) => controller.keep(String(offerId)))
  handle('work:remove', (offerId: string, ids: unknown) => controller.remove(String(offerId), Array.isArray(ids) ? ids.map(String) : []))
  handle('work:undo', (offerId: string) => controller.undo(String(offerId)))
  // Undo a Stop (for a minute) and Carry on a thread he stopped: his own clicks in this window only (REPO-25).
  handle('stopUndo:list', () => stopUndo.views())
  handle('stopUndo:undo', (undoId: string) => stopUndo.undo(String(undoId)))
  handle('stopUndo:dismiss', (undoId: string) => stopUndo.dismiss(String(undoId)))
  handle('threads:carryOn', (projectId: string, agentId: string) => carryOnStopped(findProject(String(projectId)).id, String(agentId), 'carry-on'))
}

export { pauseWork, resumeWork, workPauseOf, pauseJob, resumeJob }
