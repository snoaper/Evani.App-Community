// Project sync: which PC runs a prompt (docs/sync-with.md section 5). Hard filters first, then the lowest expected
// finish time (Evani.Link SPEC 14.3: wait + bring the missing files + the work + bring the result back), with the
// SPEC's tie-breaks. The owner's pick for a job overrules the ranking; if the picked PC is off, the owner's chosen
// default applies (his card, 18 Nov 2026): another synced PC that has the files, otherwise hold until it is back.
// Pure; tests/syncPlace.test.mjs.

import { createHash } from 'node:crypto'

// What this PC knows about one PC (itself included) when it places a job.
export interface PcFacts {
  id: string
  name: string
  here: boolean // this PC: the one the prompt was typed on
  linked: boolean // Evani.Link's link to it is ready (always true for `here`)
  sameNetwork: boolean
  bound: boolean // both PCs said yes to syncing this project (true for `here`)
  running: boolean // Evani.App is open there and said so lately
  appVersion: string
  account: string // a hash of the Evani account it is signed in to
  openOk: boolean // its own conditions hold: not paused, its Evani.Link "open" conditions when it set any
  holds: boolean // it has the project's files
  sameCommit: boolean // …at the very point this PC is at, with nothing uncommitted that matters
  missingBytes: number // what would have to be sent there first (0 when sameCommit)
  canReceive: boolean // those files may be sent within the transfer policy
  mains: boolean
  cpuFreePercent: number // 0–100
  jobs: number // jobs it is running or has waiting
  jobsOff?: boolean // its "Let my other PC run jobs on this PC" is off for this PC
  declined?: boolean // it turned this job down in this round
}

export type SkipWhy = 'not-synced' | 'offline' | 'not-running' | 'version' | 'account' | 'jobs-off' | 'closed' | 'no-files' | 'declined'

export interface Ranked {
  pc: PcFacts
  finishSecs: number
  parts: { wait: number; bring: number; work: number; back: number }
}

export const PLACE = {
  jobSecs: 600, // a job, when nothing better is known
  lanBytesPerSec: 20 * 1024 * 1024,
  wanBytesPerSec: 1024 * 1024,
  bringBackBytes: 512 * 1024,
  tie: 0.1 // finish times within 10 % are a tie
}

export const skipWords = (why: SkipWhy, name: string): string => {
  switch (why) {
    case 'not-synced':
      return `${name} hasn’t said yes to syncing this project.`
    case 'offline':
      return `${name} is off or not linked right now.`
    case 'not-running':
      return `Evani.App isn’t open on ${name}.`
    case 'version':
      return `${name} has a different version of Evani.App. Update both PCs.`
    case 'account':
      return `${name} is signed in to a different Evani account.`
    case 'jobs-off':
      return `${name} has “Let my other PC run jobs on this PC” switched off.`
    case 'closed':
      return `${name} isn’t taking jobs right now.`
    case 'no-files':
      return `${name} doesn’t have the files, and they can’t be sent within the limits.`
    default:
      return `${name} turned this job down.`
  }
}

// The hard filters, in order: the first that fails is the plain reason kept for the owner. '' when it is a candidate.
export function skipReason(pc: PcFacts, me: Pick<PcFacts, 'appVersion' | 'account'>): SkipWhy | '' {
  if (pc.here) return pc.declined ? 'declined' : ''
  if (!pc.bound) return 'not-synced'
  if (!pc.linked) return 'offline'
  if (!pc.running) return 'not-running'
  if (!pc.appVersion || pc.appVersion !== me.appVersion) return 'version'
  if (!pc.account || pc.account !== me.account) return 'account'
  if (pc.jobsOff) return 'jobs-off'
  if (!pc.openOk) return 'closed'
  if (!pc.sameCommit && !pc.canReceive) return 'no-files'
  if (pc.declined) return 'declined'
  return ''
}

export function finishTime(pc: PcFacts): Ranked {
  const speed = pc.here ? Infinity : pc.sameNetwork ? PLACE.lanBytesPerSec : PLACE.wanBytesPerSec
  const wait = Math.max(0, pc.jobs) * PLACE.jobSecs
  const bring = pc.here || pc.sameCommit ? 0 : Math.max(0, pc.missingBytes) / speed + 5
  // The work takes longer on a PC whose processor is busy: all of it free = 1×, none free = 2×.
  const free = Math.min(100, Math.max(0, pc.cpuFreePercent))
  const work = PLACE.jobSecs * (2 - free / 100)
  const back = pc.here ? 0 : PLACE.bringBackBytes / speed + 2
  return { pc, finishSecs: wait + bring + work + back, parts: { wait, bring, work, back } }
}

// The SPEC's last tie-break: the same on every PC, and no PC is favoured because the job id changes each time.
const lastWord = (job: string, pcId: string): string => createHash('sha256').update(`${job}\n${pcId}`).digest('hex')

// Negative: a before b.
function tieBreak(job: string, a: PcFacts, b: PcFacts): number {
  const flag = (x: boolean, y: boolean) => (x === y ? 0 : x ? -1 : 1)
  return (
    flag(a.here || a.sameCommit, b.here || b.sameCommit) || // already holds the files at this very point
    flag(a.here, b.here) || // this PC: nothing to move, and the owner is at it
    flag(a.sameNetwork || a.here, b.sameNetwork || b.here) ||
    flag(a.mains, b.mains) ||
    a.jobs - b.jobs ||
    (lastWord(job, a.id) < lastWord(job, b.id) ? -1 : 1)
  )
}

export interface Ranking {
  ranked: Ranked[] // best first
  skipped: { pc: PcFacts; why: SkipWhy }[]
}

export function rankPcs(job: string, pcs: PcFacts[]): Ranking {
  const me = pcs.find((p) => p.here)
  const skipped: Ranking['skipped'] = []
  const ok: Ranked[] = []
  for (const pc of pcs) {
    const why = me ? skipReason(pc, me) : pc.here ? '' : 'offline'
    if (why) skipped.push({ pc, why })
    else ok.push(finishTime(pc))
  }
  ok.sort((a, b) => {
    const close = Math.abs(a.finishSecs - b.finishSecs) <= PLACE.tie * Math.min(a.finishSecs, b.finishSecs)
    return close ? tieBreak(job, a.pc, b.pc) : a.finishSecs - b.finishSecs
  })
  return { ranked: ok, skipped }
}

export type RunOn = 'auto' | 'here' | string // a PC id: the owner's pick

export type Placement =
  | { kind: 'run'; pc: PcFacts; why: string; ranking: Ranking }
  // Nothing can run it now: it waits for `on` (the picked PC, or '' for "any synced PC") and is tried again.
  | { kind: 'hold'; on: string; why: SkipWhy | 'no-pc'; text: string; ranking: Ranking }

// `stayHere`: this prompt must run where it was typed (pictures attached; it steers a turn running here; it
// carries on work already running here).
// `pinned`: the picked PC is the only one (a Reply to an answer that PC gave: the reply goes to the chat that did the
// work). While it can't take it, the job is held for it, never run on another PC; the card offers Run elsewhere.
export function placeJob(o: { job: string; pcs: PcFacts[]; runOn: RunOn; stayHere?: string; pinned?: boolean }): Placement {
  const ranking = rankPcs(o.job, o.pcs)
  const me = o.pcs.find((p) => p.here)
  const hereRanked = ranking.ranked.find((r) => r.pc.here)
  if (o.stayHere && hereRanked) return { kind: 'run', pc: hereRanked.pc, why: o.stayHere, ranking }
  if (o.runOn === 'here' && hereRanked) return { kind: 'run', pc: hereRanked.pc, why: 'You chose this PC.', ranking }

  if (o.runOn !== 'auto' && o.runOn !== 'here') {
    const picked = o.pcs.find((p) => p.id === o.runOn)
    const ok = ranking.ranked.find((r) => r.pc.id === o.runOn)
    if (ok) return { kind: 'run', pc: ok.pc, why: `You chose ${ok.pc.name}.`, ranking }
    if (picked) {
      const why = ranking.skipped.find((s) => s.pc.id === picked.id)?.why ?? 'offline'
      // The owner's default: another synced PC that has the files, otherwise hold until the picked one is back.
      const other = o.pinned ? undefined : ranking.ranked.find((r) => r.pc.holds && r.pc.id !== picked.id)
      if (other) return { kind: 'run', pc: other.pc, why: `${skipWords(why, picked.name)} ${other.pc.here ? 'This PC' : other.pc.name} has the files, so it runs ${other.pc.here ? 'here' : 'there'}.`, ranking }
      return { kind: 'hold', on: picked.id, why, text: skipWords(why, picked.name), ranking }
    }
    // The picked PC isn't synced with this project any more: as Automatic.
  }

  const best = ranking.ranked[0]
  if (best) {
    const first = ranking.skipped.find((s) => !s.pc.here)
    const why = best.pc.here
      ? ranking.ranked.length > 1
        ? 'This PC would finish it soonest.'
        : first
          ? `Running here: ${skipWords(first.why, first.pc.name)}`
          : ''
      : best.pc.sameCommit
        ? `${best.pc.name} has the files and would finish it soonest.`
        : `${best.pc.name} would finish it soonest.`
    return { kind: 'run', pc: best.pc, why, ranking }
  }
  const first = ranking.skipped[0]
  return { kind: 'hold', on: '', why: first && !first.pc.here ? first.why : 'no-pc', text: first ? skipWords(first.why, first.pc.here ? (me?.name ?? 'This PC') : first.pc.name) : 'No synced PC can run it right now.', ranking }
}
