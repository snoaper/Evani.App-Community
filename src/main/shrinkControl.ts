// Wires shrinking long sessions (src/shared/shrink.ts, shrinkRun.ts) to the
// real chats, Threads, transcripts and tool gate, for the usage pause
// (usagePauseControl.ts). Restart & update and Pause all and quit use the fast
// pause (pause.ts), which writes no notes and compacts nothing.
//
//   createShrinker(scope)  the pause's side of it (pause.ts PauseShrinker):
//                          prepare() finds the long running workers (their
//                          context from their transcripts) and has the gate
//                          ask each for a handoff note as its next step is
//                          refused; finish() compacts the long orchestrators
//                          and works out what it all saved.

import type { ContextInfo } from '../shared/context'
import type { PausePurpose, Project, WorkSummary } from '../shared/types'
import {
  COMPACT_FOCUS,
  FALLBACK_PER_DOLLAR,
  estimateShrink as estimate,
  fitToBudget,
  percentOfLimit,
  pickShrinkTargets,
  reloadCost,
  shrinkCost,
  shrinkSettingsOf,
  tokensAfter,
  type ShrinkCandidate,
  type ShrinkProgress,
  type ShrinkSummary
} from '../shared/shrink'
import type { PauseShrinker, Shrunk } from './pause'
import * as chat from './chat'
import { nextTurnEnd, onWorkerStop } from './turnEvents'
import { getContextInfo, getThreadContexts, onCompacted } from './contextInfo'
import { getCalibration } from './agentUsage'
import { DEFAULT_ACCOUNT, accountOf } from './accountDirs'
import { getState } from './store'
import { toolGate } from './toolGate'
import { createNoteCollector, runCompactions, type NoteCollector } from './shrinkRun'

const HOUR = 3600 * 1000
const WARM_MARGIN = 20 * 1000 // a cache this close to expiring counts as cold
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const within = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => Promise.race([p.catch(() => fallback), sleep(ms).then(() => fallback)])

// ---- Hook events and turn ends, to whoever is listening ----

const collectors = new Set<NoteCollector>()
// A worker's final reply: its handoff note, if one was asked for.
onWorkerStop((_projectId, agentId, last) => {
  for (const c of collectors) c.onStop(agentId, last)
})

const compactWaiters = new Map<string, ((sizes: { pre: number; post?: number }) => void)[]>()
onCompacted((projectId, pre, post) => {
  const list = compactWaiters.get(projectId)
  compactWaiters.delete(projectId)
  for (const resolve of list ?? []) resolve({ pre, post })
})

// ---- Candidates: how long each session is ----

function candidate(kind: ShrinkCandidate['kind'], project: Project, id: string, title: string, worker: string | undefined, info: ContextInfo): ShrinkCandidate {
  const tokens = info.compacted?.post ?? info.used
  return {
    kind,
    projectId: project.id,
    id,
    title,
    worker,
    tokens,
    model: info.model,
    warm: !info.compacted && info.lastAt > 0 && Date.now() - info.lastAt < info.ttl - WARM_MARGIN,
    ttl1h: info.ttl >= HOUR
  }
}

const projectOf = (id: string) => getState().projects.find((p) => p.id === id)

// A work summary's workers that Claude Code still has running (in `only`'s projects).
function summaryOfLive(summary: WorkSummary, only?: Set<string>): WorkSummary {
  const projects = summary.projects
    .filter((p) => !only || only.has(p.projectId))
    .map((p) => {
      const live = new Set(chat.liveTasks(p.projectId))
      return { ...p, agents: p.agents.filter((a) => live.has(a.id)) }
    })
  return { ...summary, projects }
}

// Running workers (from a work summary), with their context sizes.
async function workerCandidates(summary: WorkSummary, only?: Set<string>): Promise<ShrinkCandidate[]> {
  const out: ShrinkCandidate[] = []
  for (const p of summary.projects) {
    const project = projectOf(p.projectId)
    if (!project || !p.agents.length || (only && !only.has(p.projectId))) continue
    const infos = await getThreadContexts(project, p.agents.map((a) => a.id)).catch(() => ({}) as Record<string, ContextInfo>)
    for (const a of p.agents) {
      const info = infos[a.id]
      if (info) out.push(candidate('worker', project, a.id, a.task, a.worker, info))
    }
  }
  return out
}

// Running orchestrators, with their context sizes.
async function orchestratorCandidates(only?: Set<string>): Promise<ShrinkCandidate[]> {
  const out: ShrinkCandidate[] = []
  for (const c of chat.chatSummaries()) {
    const project = projectOf(c.projectId)
    if (!c.connected || !project || (only && !only.has(c.projectId))) continue
    const info = await getContextInfo(project).catch(() => null)
    if (info) out.push(candidate('orchestrator', project, project.id, project.name, undefined, info))
  }
  return out
}

// % of an account's limit per $1 (calibrated, else the fallback).
async function perDollar(account: string, limit: 'session' | 'week'): Promise<number> {
  const cal = await within(getCalibration(account), 5000, null)
  return cal?.[limit]?.perDollar ?? FALLBACK_PER_DOLLAR[limit]
}

// ---- Compacting one orchestrator ----

// Also Evani.App's own tidying (autoTidy.ts), with its focus, no waiting for a
// turn to end (`wait: false`: busy means not now) and its own notice.
export async function compactOne(
  projectId: string,
  focus = COMPACT_FOCUS,
  options: { wait?: boolean; quiet?: boolean; notice?: string } = {}
): Promise<{ pre: number; post?: number } | null> {
  // A worker's "finished" notice may have started a short turn: let it end.
  if (options.wait !== false) for (let i = 0; i < 60 && chat.chatStatus(projectId).busy; i++) await sleep(500)
  const status = chat.chatStatus(projectId)
  if (!status.connected || status.busy) return null
  const sizes = new Promise<{ pre: number; post?: number }>((resolve) => compactWaiters.set(projectId, [...(compactWaiters.get(projectId) ?? []), resolve]))
  const ended = nextTurnEnd(projectId)
  await chat.compactChat(projectId, focus, { quiet: options.quiet, notice: options.notice })
  // Claude Code reports the sizes (compact_boundary), then ends the turn.
  const first = await Promise.race([sizes.then((done) => ({ done })), ended.then((outcome) => ({ outcome }))])
  let result: { pre: number; post?: number } | null
  if ('done' in first) {
    await Promise.race([ended, sleep(10_000)]) // let the turn end, so it's idle again
    result = first.done
  } else {
    // The turn ended first: the sizes may still be on their way.
    result = await Promise.race([sizes, sleep(first.outcome === 'ok' ? 3000 : 500).then(() => null)])
  }
  compactWaiters.delete(projectId)
  return result
}

// ---- The shrinker a pause uses ----

export interface ShrinkScope {
  projects?: string[] // only these projects (a usage pause: one account's)
  account?: string // whose limit the saving is measured against (default Account 1)
  limit?: 'session' | 'week'
  budget?: () => Promise<number | null> // $ the shrinking may cost (a usage pause: the headroom left)
}

export function createShrinker(scope: ShrinkScope = {}): PauseShrinker {
  const only = scope.projects ? new Set(scope.projects) : undefined
  // A worker in the middle of a step (a build, say) gets time to write its note after it.
  const collector = createNoteCollector({ now: Date.now, stepping: (agentId) => toolGate.inFlight().some((s) => s.agentId === agentId) })
  let workers: ShrinkCandidate[] = [] // asked for notes
  let compacting: { skip(): void } | null = null
  let skipped = false
  let spent = 0 // estimated $ of the notes asked for (a usage pause's budget)

  const release = () => {
    toolGate.stopAskingNotes(workers.map((w) => w.id))
    collectors.delete(collector)
  }

  return {
    async prepare(summary: WorkSummary) {
      // A new pause: forget the last one's notes (e.g. its update couldn't start).
      release()
      collector.reset()
      workers = []
      spent = 0
      skipped = false
      // Workers that are really running (Threads may still list stopped ones).
      const live = summaryOfLive(summary, only)
      const settings = shrinkSettingsOf(getState().settings)
      let targets: ShrinkCandidate[] = []
      if (settings.enabled) {
        targets = pickShrinkTargets(await within(workerCandidates(live), 4000, []), settings.threshold)
        if (scope.budget && targets.length) {
          const budget = await scope.budget()
          if (budget !== null) targets = fitToBudget(targets, budget).kept
        }
      }
      const asked = new Set(targets.map((t) => t.id))
      const others = live.projects.flatMap((p) => p.agents.map((a) => a.id)).filter((id) => !asked.has(id))
      if (!targets.length && !others.length) return
      workers = targets
      spent = estimate(targets).costNow
      collectors.add(collector)
      // The rest are waited for too: stopped mid-turn, a worker can't be resumed later.
      collector.start(targets, others)
      toolGate.askNotes(targets.map((t) => t.id))
    },
    writing: () => collector.writing().length,
    progress: () => ({ notes: collector.progress(), compacts: { done: 0, total: 0 } }),
    finish(purpose: PausePurpose, onProgress: (p: ShrinkProgress) => void) {
      // Whoever was still writing has been stopped by now.
      collector.skip()
      release()
      const done = (async (): Promise<Shrunk | null> => {
        const settings = shrinkSettingsOf(getState().settings)
        let orchestrators: ShrinkCandidate[] = []
        if (settings.enabled && !skipped) {
          orchestrators = pickShrinkTargets(await within(orchestratorCandidates(only), 5000, []), settings.threshold)
          if (scope.budget && orchestrators.length) {
            const budget = await scope.budget()
            if (budget !== null) orchestrators = fitToBudget(orchestrators, Math.max(0, budget - spent)).kept
          }
        }
        let compacted: Record<string, { pre: number; post?: number }> = {}
        let compactFailed = 0
        if (orchestrators.length && !skipped) {
          // The notes are done by now: "Compacting 2 long conversations…"
          const progress = (n: number) => onProgress({ notes: { done: 0, total: 0 }, compacts: { done: n, total: orchestrators.length } })
          progress(0)
          const run = runCompactions(orchestrators, {
            compact: compactOne,
            stopCompact: (projectId) => chat.interrupt(projectId, 'app').catch(() => {}),
            later: (ms, fn) => {
              const timer = setTimeout(fn, ms)
              return () => clearTimeout(timer)
            },
            onProgress: (n) => progress(n)
          })
          compacting = run
          const result = await run.done
          compacting = null
          compacted = result.compacted
          compactFailed = result.failed.length
        }
        const notes = collector.notes()
        if (!Object.keys(notes).length && !Object.keys(compacted).length && !collector.failed().length && !compactFailed) return null
        const summary = await summarize(workers, notes, orchestrators, compacted, collector.failed().length + compactFailed, skipped, scope, purpose)
        return { notes, compacted, summary }
      })().finally(() => (skipped = false)) // the next pause starts afresh
      return {
        done,
        skip: () => {
          skipped = true
          compacting?.skip()
        }
      }
    },
    skip() {
      skipped = true
      collector.skip()
      compacting?.skip()
    },
    reset() {
      release()
      collector.reset()
      workers = []
      spent = 0
    }
  }
}

// What the notes and compactions saved, by the shared sums with the real
// sizes where they're known.
async function summarize(
  workers: ShrinkCandidate[],
  notes: Record<string, string>,
  orchestrators: ShrinkCandidate[],
  compacted: Record<string, { pre: number; post?: number }>,
  failed: number,
  skipped: boolean,
  scope: ShrinkScope,
  _purpose: PausePurpose
): Promise<ShrinkSummary> {
  const noted = workers.filter((w) => notes[w.id])
  const shrunk = orchestrators.filter((o) => compacted[o.projectId]).map((o) => ({ ...o, tokens: compacted[o.projectId].pre || o.tokens }))
  const all = [...noted, ...shrunk]
  const e = estimate(all)
  // A compaction's real size afterwards, where Claude Code reported it.
  let after = 0
  let afterCost = 0
  for (const t of all) {
    const post = t.kind === 'orchestrator' ? compacted[t.projectId]?.post : undefined
    const size = post ?? tokensAfter(t)
    after += size
    afterCost += reloadCost(t, size)
  }
  const beforeCost = all.reduce((s, t) => s + reloadCost(t, t.tokens), 0)
  const costNow = all.reduce((s, t) => s + shrinkCost(t), 0)
  const savedCost = Math.max(0, beforeCost - afterCost - costNow)
  const limit = scope.limit ?? 'session'
  const percent = percentOfLimit(savedCost, await perDollar(scope.account ?? DEFAULT_ACCOUNT, limit))
  return {
    notes: noted.length,
    compacts: shrunk.length,
    failed,
    ...(skipped ? { skipped: true } : {}),
    beforeTokens: e.beforeTokens,
    afterTokens: after,
    savedTokens: Math.max(0, e.beforeTokens - after),
    costNow,
    savedCost,
    ...(percent !== null ? { savedPercent: Math.round(percent * 10) / 10 } : {}),
    limit
  }
}
