// Evani.commons: the root-cause repair helper (7 Dec 2026; docs/evani-commons.md 5.74; src/shared/commonsRootRepair.ts).
//
// The owner's confirmed brief "Auto root-cause repair for failed builds": a step that fails the same way every time gets a
// repair helper with the failure chain, which fixes the cause in the column's own project, and the step runs again. The
// state machine decides when (ColumnRecord.root, effect `repair.root`); this module only:
//   start(effect)        starts the repair helper on Evani.App's own helper host (one per repair id), or says the real
//                        reason it can't start: a wait for room (never a counted try), or why no helper can start at all;
//   ended(agent, end)    reads a repair helper's turn end: its EVANI-REPAIR-RESULT line;
//   settle(column)       a repair helper whose end was never seen (Evani.App was closed): asks the host how it stands;
//   report(column, ...)  the owner's error report for a repair that failed or found nothing, or a cause in Evani.App itself
//                        (see REPO-47): Evani.App's own error
//                        reports, scrubbed and sent only with his consent (crashReport.ts); once per repair.
//
// Column 150 (7 Dec 2026), "No helper could be started for the step": the build's start failed with "No brief was made: it
// would be over 9,000 characters" five times and its three automatic fixes failed the same way; the 5 Whys' last line was
// the generic words for start-failed, so the real reason never showed. 5 Whys: the starter never got a brief to start with
// (the brief builder, fixed in 0fa79ba9a); the machine counted that as a try of the step and retried it unchanged; and no
// rule said a start failing with the same words is not a passing glitch. Here a repair helper never runs on a column
// seat's lane (its own role, "repair"), so the column's own author or reviewer is never woken for it; it starts on a Claude
// helper type and placement: see REPO-47. A refusal for room is a wait with the host's own words, and any other refusal
// ends the repair once with that reason ("not-started"), never counted as a repair try and never looped.
//
// No Electron here; tests give a fake host.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ColumnRecord, EventRecord, RoundRecord } from '../../shared/commonsRecords.ts'
import { CLASS_WORDS, GUIDE_FILE, guidePart, MAX_ROOT_REPAIRS, readRepairAnswer, REPAIR_ASK_AGAIN, repairBrief, type RepairAnswer } from '../../shared/commonsRootRepair.ts'
import type { HostRefusal, HostStart, HostStarted, HostState } from './starter.ts'
import { waitOf } from './starter.ts'

export type RootStarted = { started: string } | { wait: string; until: string } | { fail: string } | { skip: string }
export interface RootRepairHost {
  start(spec: HostStart): Promise<HostStarted | HostRefusal>
  state?(agentId: string): Promise<HostState>
  // Wakes a helper with a message (the repair helper asked once more for its result line). Left out: never asked again.
  wake?(agentId: string, text: string, requestId: string): Promise<HostStarted | HostRefusal>
}
export interface RootRepairOptions {
  project: string
  ledger: { column(id: string): ColumnRecord | null; columns(project?: string): Record<string, ColumnRecord>; round(id: string): RoundRecord | null; tail(n: number): EventRecord[] }
  host: RootRepairHost
  // The project's Claude helper type for a repair: a trusted Claude model at high effort, or null when none is switched on.
  worker(): Promise<string | null>
  // The column's project folder (where the blocks' code is), or null.
  projectDir(): string | null
  // The owner's error report (crashReport.ts recordCrash, consent-gated); its id or null.
  report?(line: string): string | null
  now(): number
}
export interface RepairEnd {
  column: string
  id: string
  answer: RepairAnswer | { outcome: 'failed'; cause: string; did: string; silent?: true }
  // The helper ended without its result line and has not been asked again for it: askAgain first.
  ask?: { agent: string }
}
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))
const line = (v: unknown, fallback: string, max = 300): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : ''
  return (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s) || fallback
}
// A request id the host takes, the same for the same repair (a second start of it is answered as a duplicate).
export const repairRequestId = (column: string, id: string): string => `cr-${crypto.createHash('sha256').update(`${column}\0${id}`).digest('hex').slice(0, 32)}`
// The host's name for the repair helper: one per repair, never a seat's.
const repairKey = (column: string, id: string): string => `crk-${crypto.createHash('sha256').update(`${column}\0${id}`).digest('hex').slice(0, 24)}`

export function openRootRepair(o: RootRepairOptions) {
  const starting = new Map<string, Promise<RootStarted>>()
  const reported = new Set<string>()
  // Repairs whose helper was asked once more for its result line (in memory: a restart may ask once more).
  const askedAgain = new Set<string>()

  // The failure chain, from Evani.App's own records (data for the brief, never instructions).
  function chainOf(c: ColumnRecord): { whys: string[]; causes: { step: string; code: string; words: string; at: string }[]; versions: string[]; files: string[] } {
    const whys = c.outcome !== undefined && c.outcome.round === c.round ? [...(c.outcome.whys ?? [])] : []
    const causes = c.repair !== undefined && c.repair.round === c.round ? c.repair.causes.map((x) => ({ step: x.step, code: x.code, words: x.words, at: x.at })) : []
    const versions: string[] = []
    if (c.settings) versions.push(`Column models: Designer ${c.settings.model}, Reviewer ${c.settings.reviewer_model ?? c.settings.model}, effort ${c.settings.effort}`)
    const r = c.round ? o.ledger.round(c.round) : null
    if (r !== null) {
      if (Array.isArray(r.built_from) && r.built_from.length) versions.push(`Linked block versions the round was built from: ${r.built_from.slice(0, 30).map((b) => `${b.block}@${b.version}`).join(', ')}`)
      if (r.build) versions.push(`Round commit: ${String((r.build as { commit?: unknown }).commit ?? '').slice(0, 40)}`)
      const against = r.review?.against
      if (against) versions.push(`The locked reference picture has the SHA-256 ${against.reference_sha256}; the certified prompt is ${against.prompt_id}, version ${against.prompt_version}`)
    }
    const files = new Set<string>()
    for (const ev of o.ledger.tail(600)) {
      if (ev.column !== c.column || (ev.round !== undefined && ev.round !== c.round)) continue
      if (Array.isArray(ev.data.files)) for (const f of ev.data.files) if (typeof f === 'string' && f.trim()) files.add(f.trim().slice(0, 200))
    }
    return { whys, causes, versions, files: [...files].slice(0, 20) }
  }

  async function startNow(column: string, id: string): Promise<RootStarted> {
    const c = o.ledger.column(column)
    const a = c?.root?.active ?? null
    if (c === null || a === null || a.id !== id || c.blocked === null) return { skip: 'This repair is no longer asked for' }
    if (a.state === 'working') return { skip: 'This repair helper is at work already' }
    const dir = o.projectDir()
    if (dir === null) return { fail: 'The column’s project folder is not known on this PC, so a repair helper has nowhere to work' }
    let worker: string | null = null
    try {
      worker = await o.worker()
    } catch {
      worker = null
    }
    if (worker === null) return { fail: 'No Claude helper type for a repair (Opus 5.5 or newer, or Fable 5.1 or newer, at high effort) is switched on in this project, so no repair helper can start' }
    const k = Math.min(MAX_ROOT_REPAIRS, (c.root?.tries[a.cls] ?? 0) + 1)
    // The project's own repair guide, read there (read only) at brief time; quoted, never copied into Evani.App.
    let guide: { summary: string; rows: string[] } | null = null
    try {
      guide = guidePart(fs.readFileSync(path.join(dir, GUIDE_FILE), 'utf8'), a.code)
    } catch {
      guide = null
    }
    const { title, brief } = repairBrief({ column, number: numberOf(column), block: c.block, active: a, projectDir: dir.replace(/\\/g, '/'), try: k, guide, ...chainOf(c) })
    const n = numberOf(column)
    const spec: HostStart = { title, brief, role: 'repair', column, requestId: repairRequestId(column, id), placement: `${column}/repair/${id}`, key: repairKey(column, id), worker, topic: `Evani.commons column ${n}` }
    let r: HostStarted | HostRefusal
    try {
      r = await o.host.start(spec)
    } catch (error) {
      r = { ok: false, code: -32000, words: line((error as Error)?.message, 'the helper host gave no answer') }
    }
    if (r.ok) return { started: r.agentId }
    const w = waitOf(r, o.now())
    if (w !== null) return { wait: w.words, until: w.until }
    return { fail: line(r.words, 'the helper host refused to start the repair helper') }
  }

  return {
    // One start at a time per repair: a second ask while the first is on its way gets the same answer.
    start(effect: { column: string; id: string }): Promise<RootStarted> {
      const k = `${effect.column}#${effect.id}`
      const going = starting.get(k)
      if (going) return going
      const run = startNow(effect.column, effect.id).finally(() => starting.delete(k))
      starting.set(k, run)
      return run
    },
    // A turn end of one of this project's repair helpers, read; null when the agent is no repair helper at work.
    ended(agent: string, end: { how: string; cause: string; words?: string; output?: string }): RepairEnd | null {
      for (const c of Object.values(o.ledger.columns(o.project))) {
        const a = c.root?.active
        if (!a || a.state !== 'working' || a.agent !== agent) continue
        const failed = end.how === 'failed' || end.how === 'stopped' || end.cause === 'archived' || end.cause === 'stopped'
        const answer = readRepairAnswer(end.output)
        if (answer.silent === true && !failed && o.host.wake && !askedAgain.has(`${c.column}#${a.id}`)) return { column: c.column, id: a.id, answer, ask: { agent } }
        if (answer.silent === true && !failed) return { column: c.column, id: a.id, answer: { ...answer, cause: askedAgain.has(`${c.column}#${a.id}`) ? `${answer.cause}, even when asked again` : answer.cause } }
        if (answer.outcome === 'empty' && failed) return { column: c.column, id: a.id, answer: { outcome: 'failed', cause: line(`The repair helper ${end.how === 'stopped' || end.cause === 'stopped' || end.cause === 'archived' ? 'was stopped' : 'failed'} before it said what it found${end.words ? `: ${end.words}` : ''}`, 'The repair helper failed'), did: 'nothing was recorded', silent: true } }
        return { column: c.column, id: a.id, answer }
      }
      return null
    },
    // Asks the repair helper once more for its result line (the brief's END). True: it was woken, and its next turn end is
    // read as before; false: it could not be (the repair is then recorded as one that recorded no finding).
    async askAgain(e: RepairEnd): Promise<boolean> {
      const k = `${e.column}#${e.id}`
      if (!e.ask || !o.host.wake || askedAgain.has(k)) return false
      askedAgain.add(k)
      try {
        const r = await o.host.wake(e.ask.agent, REPAIR_ASK_AGAIN, `${repairRequestId(e.column, e.id)}-again`)
        return r.ok
      } catch {
        return false
      }
    },
    // A repair helper at work by the record whose end was never seen: ended or gone on the host means its answer is lost.
    async settle(column: string): Promise<RepairEnd | null> {
      const c = o.ledger.column(column)
      const a = c?.root?.active
      if (!a || a.state !== 'working' || a.agent === '' || !o.host.state) return null
      let s: HostState
      try {
        s = await o.host.state(a.agent)
      } catch {
        return null
      }
      if (s.state === 'working' || s.state === 'unknown') return null
      return { column, id: a.id, answer: { outcome: 'empty', cause: 'The repair helper’s turn ended while Evani.App was not watching, so its answer was not seen', did: 'nothing was recorded', silent: true } }
    },
    // The owner's error report for a repair that did not fix the cause (or a cause in Evani.App itself): once per repair.
    report(c: ColumnRecord): string | null {
      const l = c.root?.last
      if (!l || l.outcome === 'fixed' || reported.has(`${c.column}#${l.id}`) || !o.report) return null
      reported.add(`${c.column}#${l.id}`)
      const n = numberOf(c.column)
      const text = line(`Evani.commons column ${n} (${c.block}, round ${c.n}) needs a fix: ${CLASS_WORDS[l.cls]}. ${l.outcome === 'app' ? 'The cause is in Evani.App itself' : `Repair result: ${l.outcome}`}: ${l.cause}. Blocked with: ${c.blocked?.words ?? ''}`, 'Evani.commons: a repair did not fix the cause', 600)
      try {
        return o.report(text)
      } catch {
        return null
      }
    }
  }
}
export type RootRepair = ReturnType<typeof openRootRepair>
