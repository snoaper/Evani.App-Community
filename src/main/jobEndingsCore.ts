// Stage 5 S5, the ending desk (the rules: src/shared/jobEndings.ts; wired in src/main/jobEndings.ts).
//
// One pass over a project's helpers: each thread's latest helper whose turn ended (or whose wake-up never came) gets its
// ending decided once per end, from its record, with no model call:
//   - an ending (Done, Done with notes, Failed, Stopped) is saved on its run (AgentRun.ending) and its job's timeline
//     (report.arrived, ending.decided), whatever engine or session it ran in;
//   - its report is captured: last words in the report format, read from its transcript or log, are saved as its
//     summary when the summary lost them (an own session's or Codex's end that saved an error or nothing);
//   - with the switch on: a real gap of its own sends it back once (Working · fixing), then asks the orchestrator once
//     (Working · orchestrator helping, one check-in on the job's one counter), then Failed with what was tried; a turn
//     that ended waiting for a wake-up that never came is ended as lost, so it is picked back up (S4's engine or
//     today's runner);
//   - in the shadow: the same decisions are saved with mode "shadow" and compared with today's label (counts in
//     jobs/<project>/shadow.json `endings`, a line in logs/job-shadow.jsonl when they change); nothing is sent, nobody
//     is asked, no run is ended;
//   - off: nothing is decided, and any decision saved before is cleared, so every screen reads as today.
// Electron-free: the clock, the runs, the report reader and the actions are passed in (tests/jobEndings.test.mjs).

import type { AgentRun } from '../shared/types'
import { groupThreads } from '../shared/threadChain'
import { looksLikeFinalReport } from '../shared/finalReport'
import { unfinishedPlan } from '../shared/workerEnd'
import { compareEnding, decideEnding, ENDING_RULES, endingWords, isEndingCall, ORCHESTRATOR_WAIT_MS, PICK_UP_MS, wakeOverdue, type EndingDecision, type EndingDifference, type EndingFacts, type EndingMode, type RunEnding } from '../shared/jobEndings'
import type { EndingsSwitch } from './jobEndingsMode'

export interface EndingShadowRow { runId: string; endedAt: number; today: string; s5: RunEnding['call'] | 'going'; words: string; difference: EndingDifference; at: number }

export interface EndingDeskDeps {
  now(): number
  mode(): EndingsSwitch
  runs(projectId: string): readonly AgentRun[]
  // Its last words as its engine handed them over: its transcript or log (any engine), else its saved summary.
  report(projectId: string, run: AgentRun): Promise<string>
  // Today's label for each thread head (promptGroups.ts childProgress, with nothing of S5's on): the shadow comparison.
  todayLabels(projectId: string): Promise<ReadonlyMap<string, string>>
  // Next steps sent from the Next steps list since it started (their titles).
  nextStepsSent(projectId: string, since: number): string[]
  paused(projectId: string, run: AgentRun): boolean
  // Today's look on its thread (you checked it, resolved it, or its changes are committed), if any: settled work.
  look?(projectId: string, run: AgentRun): EndingFacts['look']
  // Its own question card to you is still open (it waits for your answer).
  waitsForYou?(projectId: string, run: AgentRun): boolean
  // The helpers with a question card of their own open now (read once per pass): a card raised just after a decided end
  // makes it wait for your answer (the 2026-10-31 readiness review: p-app J422, Done while its card was open).
  openCards?(projectId: string): ReadonlySet<string>
  // Whether the project's thread reviews (the look, and the full report) have been read this session. A decision made
  // before is marked blind and decided again once they are (RunEnding.blind). Undefined: always read.
  reviewsReady?(projectId: string): boolean
  setRun(projectId: string, runId: string, change: Partial<AgentRun>): void
  // The job record: its timeline gets the report and the decision (by id: the task its agent is on).
  record(projectId: string, run: AgentRun, e: RunEnding, report: string | null): void
  sendBack(projectId: string, run: AgentRun, text: string): Promise<boolean>
  askOrchestrator(projectId: string, run: AgentRun, text: string): Promise<boolean>
  // Its turn ended waiting for a wake-up that never came: end it as lost (it is then picked back up).
  endTurn(projectId: string, run: AgentRun, why: string): void
  shadow(projectId: string, rows: readonly EndingShadowRow[], changed: EndingShadowRow[]): void
  log(line: string): void
}

export const MAX_PER_PASS = 25
// Last words are read from a transcript or log only for ends this recent; an older end is decided from its saved summary.
export const READ_LOG_MS = 48 * 3600_000
// An older end's words: its saved summary, or the full report today's thread reviews kept (ThreadReview.report) when the
// summary was cut short (it stops at 2,000 characters and a report's criteria come last).
export const olderReport = (summary: string | null | undefined, kept: string | null | undefined): string =>
  (kept ?? '').length > (summary ?? '').length ? kept ?? '' : summary ?? ''
// A recent end's words: its own final report read whole from its transcript, the way its Threads row reads it
// (threadReview.ts runReport: a later short note never replaces a report, finalReport.ts keepFinalReport), else its last
// words, else its saved summary. Last words alone are its very last reply cut to its last 1,500 characters: a long report
// lost its "Acceptance:" line (5555afa6 J268, J269, J264), and a note after the report hid the report (J277); today read
// "partly delivered" from the whole report and S5 read Done (readiness/2026-11-10.md, cause H).
export const freshReport = (whole: string | null | undefined, lastWords: string | null | undefined, summary: string | null | undefined): string =>
  whole?.trim() ? whole : lastWords || summary || ''

export interface EndingDesk {
  reconcile(projectId: string): Promise<{ decided: number; cleared: number }>
  rows(projectId: string): readonly EndingShadowRow[]
}

const callOf = (d: EndingDecision): RunEnding['call'] | 'going' =>
  d.kind === 'ending' ? d.ending.call : d.kind === 'send-back' ? 'fixing' : d.kind === 'orchestrator' ? 'orchestrator-helping' : d.kind === 'pick-up' ? 'picking-back-up' : 'going'

export function createEndingDesk(d: EndingDeskDeps): EndingDesk {
  const shadowRows = new Map<string, EndingShadowRow[]>()
  // A head that is still going (handed over, its review running, sent back by you …) is looked at again only when it moves.
  const going = new Map<string, string>()
  // An ended head being picked back up, as it was when last looked at: it is looked at again when it moves (its plan's
  // open steps closed after its report: the 2026-11-01 audit's 5555afa6 J124·T5, Working for ever in the shadow), and
  // once after a start (nothing is kept across starts), so one stuck under older code is decided again.
  const pickedUp = new Map<string, string>()
  const NO_CARDS: ReadonlySet<string> = new Set()
  // A call that isn't an ending (fixing, orchestrator helping, picking back up), with what could settle its end as it was
  // when decided: a card of its own, today's look (checked, committed, resolved), a delivery confirmed for that end. When
  // one of them changes it is looked at again (the 2026-11-08 readiness review: ~25 jobs read Working · fixing for days
  // in the shadow after the owner checked, committed or resolved them, the orchestrator confirmed them, or their own card
  // opened). Nothing is kept across starts: one already settled is looked at once after a start.
  const openCalls = new Map<string, string>()
  const settleSig = (r: AgentRun, card: boolean, look: string | undefined): string => [card ? 1 : 0, look ?? '', r.deliveryConfirmed && r.deliveryConfirmed.endedAt === r.endedAt ? 1 : 0].join('|')
  const UNSETTLED = settleSig({ endedAt: 0 } as AgentRun, false, undefined)
  const sig =(r: AgentRun, mode: EndingMode, card = false): string => [r.endedAt ?? 0, mode, card ? 1 : 0, r.lastAt ?? 0, r.qq?.stage ?? '', r.handedOver ? 1 : 0, r.sentBack ? 1 : 0, r.paused ? 1 : 0, r.wait?.mode ?? '', r.finishedElsewhere ? 1 : 0, r.end?.kind ?? '', r.summary?.length ?? 0, unfinishedPlan(r.plan).length,
    // The merge line moving its branch (waiting, merged, sent back) decides it again: "done" is "merged" (shared/mergeLine.ts).
    r.mergeLine ? `${r.mergeLine.state}${r.mergeLine.state === 'sent-back' ? `@${r.mergeLine.at}` : ''}` : ''].join('|')

  // Does this head need a decision now? Once per end and mode; a wake-up overdue once; the orchestrator's try timed out.
  function due(run: AgentRun, mode: EndingMode, now: number, ready = true, cards: ReadonlySet<string> = NO_CARDS, look?: string): boolean {
    const e = run.ending
    const card = cards.has(run.id)
    // Archived: left alone, except a decision older rules made for its end, decided once more (a stale "Failed" or
    // "fixing" made before it was archived held its job: 5555afa6 J109 and J111 in the 2026-10-29 review).
    if (run.archived) return !!run.endedAt && !!e && e.endedAt === run.endedAt && (e.v !== ENDING_RULES || (!!e.blind && ready)) && going.get(run.id) !== sig(run, mode)
    if (run.endedAt) {
      if (going.get(run.id) === sig(run, mode, card)) return false
      // Decided by older rules: once more by these (a fault fixed in the rules leaves no run behind).
      if (!e || e.endedAt !== run.endedAt || e.mode !== mode || e.v !== ENDING_RULES) return true
      // Stopped because it was archived, and you restored it: decided again.
      if (e.aside) return true
      // Decided before the thread reviews were read: again, now they are.
      if (e.blind && ready) return true
      // Ended (not stopped), and a question card of its own is open now: it waits for your answer.
      if (card && isEndingCall(e.call) && e.call !== 'stopped') return true
      if (e.call === 'orchestrator-helping' && run.endingTries?.orchestrator === run.endedAt && now - (run.endingTries.orchestratorAt ?? now) >= ORCHESTRATOR_WAIT_MS) return true
      if (e.call === 'picking-back-up' && pickedUp.get(run.id) !== sig(run, mode, card)) return true
      if (e.call === 'picking-back-up' && mode === 'on' && now - e.at > PICK_UP_MS) return true
      // Not ended, and its end has settled (or unsettled) since: decided again.
      if (!isEndingCall(e.call) && ready) {
        const was = openCalls.get(run.id)
        const s = settleSig(run, card, look)
        if (was === undefined ? s !== UNSETTLED : was !== s) return true
      }
      return false
    }
    return wakeOverdue(run, now) && !(e?.call === 'picking-back-up' && e.endedAt === 0 && e.mode === mode)
  }

  async function reconcile(projectId: string): Promise<{ decided: number; cleared: number }> {
    const mode = d.mode()
    const runs = d.runs(projectId)
    let decided = 0
    let cleared = 0
    if (mode === 'off') {
      // Off: every screen reads as today (a decision saved in the shadow or on is taken back).
      for (const r of runs) if (r.ending) { d.setRun(projectId, r.id, { ending: undefined }); cleared++ }
      return { decided, cleared }
    }
    const now = d.now()
    const ready = d.reviewsReady?.(projectId) ?? true
    const cards = d.openCards?.(projectId) ?? NO_CARDS
    const heads = groupThreads([...runs]).map((g) => g.head)
    const changed: EndingShadowRow[] = []
    let labels: ReadonlyMap<string, string> | null = null
    let reads = 0
    for (const head of heads) {
      if (!due(head, mode, now, ready, cards, head.endedAt ? d.look?.(projectId, head) : undefined)) continue
      // A few at a time: the next pass (a change, or the minute's look) takes the rest, so start-up stays light.
      if (++reads > MAX_PER_PASS) break
      const report = head.endedAt || wakeOverdue(head, now) ? await d.report(projectId, head).catch(() => head.summary ?? '') : ''
      const run = d.runs(projectId).find((r) => r.id === head.id) ?? head
      // Something moved while its report was read (a new step, a new end): the next pass decides it.
      if ((run.endedAt ?? 0) !== (head.endedAt ?? 0)) continue
      const since = run.ending?.call === 'picking-back-up' && run.ending.endedAt === (run.endedAt ?? 0) && run.ending.mode === mode && run.ending.v === ENDING_RULES ? run.ending.at : undefined
      const look = d.look?.(projectId, run)
      // The pick-up's time-out only with the switch on: in the shadow nothing is picked up by S5, so it never "did not work".
      const decision = decideEnding(run, { now, report: report || run.summary || '', paused: d.paused(projectId, run), nextStepsSent: d.nextStepsSent(projectId, run.startedAt), pickUpTimesOut: mode === 'on', ...(look ? { look } : {}), ...(d.waitsForYou?.(projectId, run) ? { waitsForYou: true } : {}), ...(since !== undefined ? { pickUpSince: since } : {}) })
      // Before the thread reviews are read, an end's words may be its cut-short summary: an ending is saved (marked blind,
      // decided again once they are), but a pick-up, a send-back or the orchestrator's try waits for them. Nothing is
      // sent and the record doesn't read a finished task Working for the minute after a start (the 2026-11-01 audit:
      // 134a1f4f J32, "picking back up" at start, Done once the reviews were in).
      if (!ready && run.endedAt && (decision.kind === 'pick-up' || decision.kind === 'send-back' || decision.kind === 'orchestrator')) continue
      if (decision.kind === 'pick-up' && run.endedAt) pickedUp.set(run.id, sig(run, mode, cards.has(run.id)))
      else pickedUp.delete(run.id)
      if (run.endedAt && (decision.kind === 'pick-up' || decision.kind === 'send-back' || decision.kind === 'orchestrator')) openCalls.set(run.id, settleSig(run, cards.has(run.id), look))
      else openCalls.delete(run.id)
      // Still picking it back up (the same call for the same end): nothing new to save or tell.
      if (since !== undefined && decision.kind === 'pick-up') continue
      const call = callOf(decision)
      labels ??= await d.todayLabels(projectId).catch(() => new Map<string, string>())
      const today = labels.get(run.id) ?? ''
      const row: EndingShadowRow = { runId: run.id, endedAt: run.endedAt ?? 0, today, s5: call, words: decision.kind === 'ending' ? decision.ending.words : decision.kind === 'going' ? `going: ${decision.why}` : endingWords({ call: call as RunEnding['call'], notes: [], by: 'evani' }), difference: compareEnding(today, decision), at: now }
      const list = shadowRows.get(projectId) ?? []
      const i = list.findIndex((x) => x.runId === row.runId)
      if (i >= 0) list.splice(i, 1)
      list.push(row)
      shadowRows.set(projectId, list.slice(-100))
      changed.push(row)
      if (decision.kind === 'going') {
        // Still going by these rules: a decision older rules saved for this end no longer holds (it waits for your answer).
        // An ending saved for this end that no longer holds (its own card opened after it, it was paused or sent back since) is
        // taken back too: the job reads today's answer until it ends again.
        // So is a call that wasn't an ending (fixing, orchestrator helping, picking back up): its own card opened since.
        if (run.ending && run.ending.endedAt === (run.endedAt ?? 0)) d.setRun(projectId, run.id, { ending: undefined })
        going.set(run.id, sig(run, mode, cards.has(run.id)))
        continue
      }
      going.delete(run.id)
      const base = { at: now, endedAt: run.endedAt ?? 0, mode, report: decision.kind === 'ending' ? decision.ending.report : decision.report, v: ENDING_RULES, ...(ready ? {} : { blind: true as const }) }
      const e: RunEnding = decision.kind === 'ending'
        ? { ...decision.ending, ...base }
        : { call: call as RunEnding['call'], notes: [], by: 'evani', ...base, words: endingWords({ call: call as RunEnding['call'], notes: [], by: 'evani' }), why: decision.why }
      const change: Partial<AgentRun> = { ending: e }
      // Its report, captured whatever its engine: last words in the report format that its saved summary lost.
      const said = String(report ?? '').trim()
      if (said && looksLikeFinalReport(said) && !looksLikeFinalReport(run.summary)) change.summary = said.slice(0, 2000)
      if (mode === 'on' && decision.kind === 'send-back') change.endingTries = { ...(run.endingTries ?? {}), sentBack: run.endedAt }
      if (mode === 'on' && decision.kind === 'orchestrator') change.endingTries = { ...(run.endingTries ?? {}), orchestrator: run.endedAt, orchestratorAt: now }
      // Done (with or without notes), with the switch on: today's end-of-run tries let go of it (a stale plan's
      // "Remaining milestones" end, an error after its report), so nothing picks a finished task back up or asks for it.
      if (mode === 'on' && (e.call === 'done' || e.call === 'done-with-notes') && run.end?.kind === 'failed') change.end = undefined
      d.setRun(projectId, run.id, change)
      decided++
      try { d.record(projectId, { ...run, ...change }, e, said || null) } catch (err) { d.log(`${run.id}: the job record could not take its ending (${String(err).slice(0, 120)})`) }
      if (mode !== 'on') continue
      if (decision.kind === 'send-back') {
        const ok = await d.sendBack(projectId, run, decision.text).catch(() => false)
        d.log(`${run.id}: ${ok ? 'sent back once' : 'could not be sent back'} (${decision.why})`)
      } else if (decision.kind === 'orchestrator') {
        const ok = await d.askOrchestrator(projectId, run, decision.text).catch(() => false)
        d.log(`${run.id}: ${ok ? 'the orchestrator was asked once' : 'the orchestrator could not be asked'} (${decision.why})`)
      } else if (decision.kind === 'pick-up' && !run.endedAt) {
        d.endTurn(projectId, run, decision.why)
        d.log(`${run.id}: its turn ended (${decision.why}); it is picked back up`)
      }
    }
    if (changed.length) d.shadow(projectId, shadowRows.get(projectId) ?? [], changed)
    return { decided, cleared }
  }

  return { reconcile, rows: (projectId) => shadowRows.get(projectId) ?? [] }
}

export function endingCounts(rows: readonly EndingShadowRow[]): { same: number; expected: number; unexpected: number; decided: number } {
  return {
    same: rows.filter((r) => r.difference === 'same').length,
    expected: rows.filter((r) => r.difference === 'expected').length,
    unexpected: rows.filter((r) => r.difference === 'unexpected').length,
    decided: rows.filter((r) => r.s5 !== 'going').length
  }
}
