// Disk clean-up's two verdicts (see SAFE-52). Every item a check lists
// ends with exactly one decision, Keep or Remove, and a short reason; nothing waits for the owner's OK any more. The
// rules, in order, and the report the "Check only" review shows: .evani/tmp/disk-autonomous/SPEC.md (design) and
// docs/disk-cleanup.md "Autonomous clean-up: Keep or Remove". Pure: no fs, no Electron.

import { DAY_MS, REFERENCES_KEPT_HOLD, REFERENCES_KEPT_WHY, REFERENCE_WHY, classInfo, firmOf, isReferencePath, type DiskItem } from './diskRetention'
import { FIRM_GROUP, categoryInfo, type FileCategoryId } from './diskCategories'
import { isProjectShotsPath } from './evaniDir'

export type DecideVerdict = 'keep' | 'delete'

// Which rule decided (the first that matched).
export type DecideRule =
  | 'not-ours' // nothing shows Evani.App made it
  | 'yours' // the owner marked it Keep
  | 'partial' // too big to measure in one go
  | 'reference' // a reference picture, a deliverable or a source that can't be made again
  | 'job-keeps' // its job asked to keep it for good (the file register)
  | 'job-running' // its job is still running or on hold (or such a job was working when it was made)
  | 'job-until' // its job keeps it until a set date
  | 'job-done' // its job is finished and its keep date has passed
  | 'rules' // its kind's clean-up rule lets it go
  | 'hold' // something still needs it (the check's hold says what)
  | 'aged' // nothing says which job made it; not used for over the wait, and nothing running uses it
  | 'young' // nothing says which job made it; made or changed within the wait

export interface Decision {
  verdict: DecideVerdict
  reason: string // plain words, never empty
  rule: DecideRule
  until?: number // a Keep that ends on a date (ms)
}

// How long leftovers wait when nothing gave them a date: 30 days (the owner's confirmed default).
export const DECIDE_TTL_DAYS = 30

// One group of the report: items of one kind kept or removed for one reason.
export interface DecideGroup {
  reason: string
  kind: string // what they are, in plain words
  bytes: number
  count: number
  until?: number // the earliest end of a dated Keep in the group
  examples: string[] // up to three item names (the last part of each path)
  // A Remove group the weekly automatic run leaves for the owner's own press of "Clean up now", in plain words
  // (weeklySkip). None: the weekly run removes it too.
  weekly?: string
}

// A project's Keep and Remove lists, as "Check only" shows them (and as saved with the check, so they survive a restart).
export interface DecideReport {
  remove: DecideGroup[]
  keep: DecideGroup[]
}

// ---- What the file register says about an item (src/main/diskLedgerCore.ts reads it) ----

// One entry of a project's file register (.evani/registry/files.json), as the decision reads it.
export interface LedgerEntry {
  containerTimer?: boolean // default rules or a worker's timer for an entire temporary job container
  key: string // its key on the register ("src/x", "work:name")
  kind: 'file' | 'dir'
  status: 'open' | 'reviewed' | 'missed-review' | 'not-reviewed' | 'waiting-delete' | 'not-a-job'
  retention: 'unreviewed' | 'delete-now' | 'expires' | 'keep-for-good'
  expiresAt?: number
  createdAt: number
  jobs: string[] // every job it is put down to
  jobOpen: boolean // one of them has no end on the register
  jobEndedAt?: number // when the last of them ended, on the register
  ttlDays?: number // how long it stays after its job ended, when its job gave no date
  keepUntil?: number // stamped at its job's end: endedAt + ttlDays
  tracked?: boolean // saved in git
}

// What the register knows about one path: its own entry (or the nearest folder entry that holds it), and the entries
// inside it when it is a folder.
export interface LedgerFacts {
  own?: LedgerEntry
  inside: LedgerEntry[]
}

export interface DecideContext {
  now: number
  ttlDays?: number // default DECIDE_TTL_DAYS
  ledger?: (abs: string) => LedgerFacts | null
  kept?: ReadonlySet<string> // ids the owner marked Keep (the project's record)
  // Is this job running, paused or on hold NOW, as Evani.App's own list of jobs says (the register can lag behind)?
  jobOpen?: (job: string) => boolean
}

// ---- Words ----

// A hold's words made short: its first sentence, without what is in brackets.
export function shortHold(why: string | undefined | null): string {
  let s = String(why ?? '')
    .replace(/\s*\([^()]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const end = s.search(/[.!?](\s|$)/)
  if (end > 0) s = s.slice(0, end)
  const colon = s.indexOf(': ')
  if (colon >= 15) s = s.slice(0, colon)
  s = s.replace(/[.,;:\s]+$/, '').trim()
  if (s.length > 160) s = `${s.slice(0, 157).replace(/\s+\S*$/, '')}…`
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''
}

const REMOVE_BY_CATEGORY: Partial<Record<FileCategoryId, string>> = {
  screenshot: 'Old screenshots and recordings',
  'progress-shot': 'Old progress pictures',
  scratch: 'Old temp files and test copies',
  'job-notes': 'Old job notes, not opened for 30 days',
  'test-scratch': 'Left over from finished test runs',
  cache: 'Caches not used for a week',
  build: 'Older builds (the live one and the newest stay)',
  release: 'Older release builds',
  sourcemaps: 'Older release source maps',
  archive: 'Older versions (the newest two stay)',
  'build-cache': 'Build output that can be made again',
  worktree: 'Working copies whose work is all in the main version',
  'dev-work': 'Old builds and test copies in the work folder',
  engine: 'Older engines no game uses',
  'external-temp': 'Temp and build folders made outside the project',
  'external-result': 'Temp and build folders made outside the project',
  outside: 'Temp and build folders made outside the project',
  leftover: 'Leftovers no job needs'
}
const REMOVE_BY_TIER: Record<string, string> = {
  'older-version': 'Older versions (the newest two stay)',
  rebuildable: 'Files that can be made again',
  'test-docs': 'Test logs, notes and pictures',
  'branch-saved': 'Working copies whose work is saved on a branch'
}
export const REMOVE_FALLBACK = 'Its clean-up rule lets it go'

// Why an item its kind's rule lets go is removed, in a few plain words (by its retention policy tier, else its category).
export function removeReason(i: Pick<DiskItem, 'category' | 'policy'>): string {
  const tier = i.policy?.tier
  if (tier && REMOVE_BY_TIER[tier]) return REMOVE_BY_TIER[tier]
  return (i.category && REMOVE_BY_CATEGORY[i.category]) || REMOVE_FALLBACK
}

export const NOT_OURS_WHY = 'Not made by Evani.App, so it is never removed'
export const YOURS_WHY = 'You marked it Keep'
export const PARTIAL_WHY = 'Too big to measure in one go; looked at again at the next check'
export const JOB_KEEPS_WHY = 'Its job asked to keep it'
export const JOB_RUNNING_WHY = 'Its job is still running or on hold'
export const JOB_UNTIL_WHY = 'Its job keeps it until a set date'
export const JOB_DONE_DECIDE_WHY = 'Its job is finished and its keep date has passed'
export const AGED_WHY = 'Not used for over 30 days, and nothing running uses it'
export const YOUNG_WHY = 'Made or changed in the last 30 days'
export const JOB_YOUNG_WHY = 'Its job finished less than 30 days ago'
// Nothing ties it to a job, and a job that is paused, on hold or not finished was working when it was made or last
// changed: it may be that job's, so it stays while that job is unfinished, whatever its age (SAFE-26; the review of 10
// Dec 2026, finding 1).
export const JOB_AROUND_KEEP_WHY = 'A job that is paused, on hold or not finished was working when it was made, so it may be that job’s: kept until that job ends'
const days = (n: number, text: string): string => (n === 30 ? text : text.replace('30 days', `${n} day${n === 1 ? '' : 's'}`))

// The words a check gives something nothing ties to a job while a job that is not finished, or is on hold, was working
// when it was made or last changed: src/main/diskScanCore.ts JOB_AROUND_WHY and JOB_AROUND_NOTED_WHY, outside the
// project diskFirmCore.ts EXT_AROUND_WHY, and the holds diskFirmCore.ts gapHold and keepHold give it. (A job whose
// thread has left the list, or that can't be placed, is not among them: see SAFE-26.) tests/diskAutonomous.test.mjs checks each of those words still holds one.
export const JOB_AROUND_MARKS: readonly string[] = [
  'A job that is not finished, or is on hold, was working when it was made',
  'A job that is not finished, or is on hold, was working while it was made',
  'A job that is not finished, or is on hold, may have been working in it',
  'a job that is not finished or is on hold was working then'
]
export const jobAroundGap = (i: Pick<DiskItem, 'why'> & { hold?: { why?: string } | null }): boolean =>
  [i.why, i.hold?.why].some((w) => typeof w === 'string' && JOB_AROUND_MARKS.some((m) => w.includes(m)))

// ---- The weekly automatic run: narrower than the owner's press ----
//
// What the weekly run leaves for the owner's own press of "Clean up now" (SAFE-52), in plain words; null: the weekly run
// removes it too. The standing rules it keeps are SAFE-05 (a project's screenshots) and SAFE-47 (the policy's picks);
// the full list is SAFE-52's. Only the owner's press has the full scope. "Check only" marks each such Remove group
// (DecideGroup.weekly).
export const WEEKLY_SKIP = {
  shots: 'Screenshots are never cleared by the weekly run',
  release: 'Release builds are never removed by the weekly run',
  older: 'Older versions are never removed by the weekly run',
  engine: 'Older engines are never removed by the weekly run',
  results: 'Older results are never removed by the weekly run'
} as const
export const WEEKLY_SOME_WHY = 'Some of these are never removed by the weekly run'
export function weeklySkip(i: Pick<DiskItem, 'id' | 'cls' | 'category' | 'policy'>): string | null {
  if (i.cls === 'shot' || i.category === 'screenshot' || i.category === 'progress-shot' || isProjectShotsPath(i.id)) return WEEKLY_SKIP.shots
  if (i.category === 'release' || i.category === 'sourcemaps') return WEEKLY_SKIP.release
  if (i.category === 'engine') return WEEKLY_SKIP.engine
  if (i.category === 'archive' || (i.cls === 'archive' && i.category !== 'build-cache')) return WEEKLY_SKIP.older
  if (i.policy) return WEEKLY_SKIP.results
  return null
}

// ---- The rules ----

const KEEP_TIERS = new Set(['keep-deliverable', 'keep-source', 'needs-look'])

const keep = (reason: string, rule: DecideRule, until?: number): Decision => ({ verdict: 'keep', reason: reason || 'Something still needs it', rule, ...(until && Number.isFinite(until) ? { until } : {}) })
const remove = (reason: string, rule: DecideRule): Decision => ({ verdict: 'delete', reason: reason || REMOVE_FALLBACK, rule })

// The item's own hold, as a Keep (rule 7).
const holdKeep = (i: DiskItem): Decision => keep(shortHold(i.hold?.why) || shortHold(i.why) || 'Something still needs it', 'hold', i.hold?.until)

// Decide one item: Keep or Remove, with a reason. The first rule that matches wins (SPEC "decideItem"). Pure: reads the
// item and the context, changes nothing (decideAll writes the decision onto the item).
export function decideItem(i: DiskItem, ctx: DecideContext): Decision {
  const now = ctx.now
  const ttl = Math.max(0, ctx.ttlDays ?? DECIDE_TTL_DAYS)
  const firm = firmOf(i)
  // 1. Not Evani.App's: never removed.
  if (firm === 'not-ours' || i.listOnly) return keep(NOT_OURS_WHY, 'not-ours')
  // 2. The owner's Keep.
  if (ctx.kept?.has(i.id) || i.keptByYou) return keep(YOURS_WHY, 'yours')
  // 3. Too big to measure.
  if (i.partial) return keep(PARTIAL_WHY, 'partial')
  // 4. A reference picture, a deliverable the project ships, a source that can't be made again, or something Evani.App
  // can't tell from a rebuildable one: always kept.
  if (isReferencePath(i.path, i.kind === 'dir') || isReferencePath(i.id, i.kind === 'dir') || i.why === REFERENCES_KEPT_WHY || i.why === REFERENCE_WHY || i.hold?.why === REFERENCES_KEPT_HOLD)
    return keep(shortHold(i.hold?.why === REFERENCES_KEPT_HOLD ? i.hold.why : i.why) || 'A reference picture', 'reference')
  if (i.policy && KEEP_TIERS.has(i.policy.tier)) return keep(shortHold(i.policy.why) || shortHold(i.hold?.why) || 'A result the project keeps', 'reference')
  // 4b. Nothing ties it to a job, and a job that is paused, on hold or not finished was working when it was made: it may
  // be that job's, so it stays while that job is unfinished, whatever its age or the register says (SAFE-26). The press
  // asks again right before anything goes (diskCleanCore.ts heldNow: 'waited').
  if (jobAroundGap(i)) return keep(JOB_AROUND_KEEP_WHY, 'job-running')
  // 5. What the file register says (its own entry or the folder entry holding it, and the entries inside it).
  const facts = ctx.ledger?.(i.path) ?? null
  const own = facts?.own && facts.own.status !== 'not-a-job' ? facts.own : undefined
  const entries = facts ? [own, ...facts.inside].filter((e): e is LedgerEntry => !!e && e.status !== 'not-a-job') : []
  if (entries.length) {
    // (Any entry, its own or one inside it, can keep it.)
    if (entries.some((e) => e.retention === 'keep-for-good' || e.tracked)) return keep(JOB_KEEPS_WHY, 'job-keeps')
    const open = (e: LedgerEntry): boolean => e.status === 'open' || e.jobOpen || (!!ctx.jobOpen && e.jobs.some((j) => ctx.jobOpen!(j)))
    if (entries.some(open)) return keep(JOB_RUNNING_WHY, 'job-running')
    const until = entries.reduce((at, e) => Math.max(at, e.keepUntil ?? 0, e.retention === 'expires' ? e.expiresAt ?? 0 : 0), 0)
    const isDue = (e: LedgerEntry): boolean => e.retention === 'delete-now' || e.status === 'waiting-delete' || (e.retention === 'expires' && (e.expiresAt ?? 0) <= now)
    const isUnrev = (e: LedgerEntry): boolean => !isDue(e) && (e.status === 'missed-review' || e.status === 'not-reviewed')
    // A missed review has a grace period, not an explicit job deadline.
    // Keep the longest date even when several children disagree.
    if (until > now) {
      const implicit = entries.some(e=>isUnrev(e) && e.keepUntil===until) &&
        !entries.some(e=>(!isUnrev(e) && e.keepUntil===until) || (e.retention==='expires' && e.expiresAt===until))
      return implicit ? keep(days(ttl, JOB_YOUNG_WHY), 'young', until) : keep(JOB_UNTIL_WHY, 'job-until', until)
    }
    const unrev = entries.filter(isUnrev)
    if (firm === 'review' && unrev.length) {
      // Nothing gave it a date: it goes ttlDays after its job ended (or, with no job, after it was put on the register).
      const goesAt = Math.max(...unrev.map((e) => e.keepUntil ?? (e.jobEndedAt ?? e.createdAt) + (e.ttlDays ?? ttl) * DAY_MS))
      if (goesAt > now) return keep(days(ttl, JOB_YOUNG_WHY), 'young', goesAt)
    }
    // Only its own entry (or the folder entry holding it) can let it go: an entry for one file inside a folder says
    // nothing of the other files in it, which may be on no register at all (review of 10 Dec 2026). With only entries
    // inside, its own rules below decide.
    if (own && (isDue(own) || isUnrev(own))) {
      // A real hold now (work not in the main version, changes not saved, in use, a job open...): kept, whatever the
      // register says.
      if (firm === 'keep') return holdKeep(i)
      if (isDue(own) || firm === 'review') return remove(JOB_DONE_DECIDE_WHY, 'job-done')
      // (Safe to delete with only an unsorted entry: its own rule decides, below.)
    }
  }
  // 6. Its kind's rule lets it go and nothing holds it.
  if (firm === 'safe') return remove(removeReason(i), 'rules')
  // 7. Something holds it.
  if (firm === 'keep') return holdKeep(i)
  // 8. Nothing says which job made it: by its age.
  const until = (i.newest || 0) + ttl * DAY_MS
  if (until <= now) return remove(days(ttl, AGED_WHY), 'aged')
  return keep(days(ttl, YOUNG_WHY), 'young', until)
}

// Write a Keep onto an item: its firm verdict is Keep (or stays Not Evani's), with the reason as its hold.
export function applyKeep(i: DiskItem, d: Decision): void {
  i.decision = { ...d, verdict: 'keep' }
  delete i.aged
  const firm = firmOf(i)
  // (Not Evani.App's, or only listed, or already a firm Keep: left exactly as the check sorted it, its hold and its older
  // fields as they were.)
  if (firm === 'not-ours' || i.listOnly || (firm === 'keep' && i.hold)) return
  if (firm !== 'keep' || !i.hold) i.hold = { why: d.reason, ...(d.until ? { until: d.until } : {}) }
  i.firm = 'keep'
  i.deletable = false
  delete i.tickOnly
  delete i.firmWhy
  delete i.waited
  i.verdict = FIRM_GROUP.keep
}

// Write a Remove onto an item, so every existing path takes it (removableNow, ownerCheckRemovable): Safe to delete.
export function applyRemove(i: DiskItem, d: Decision, aged: boolean): void {
  i.decision = { ...d, verdict: 'delete' }
  i.firm = 'safe'
  i.expired = true
  i.deletable = true
  delete i.tickOnly
  delete i.hold
  i.firmWhy = d.reason
  i.verdict = 'disposable'
  if (aged) i.aged = true
  else delete i.aged
}

// What a delete-time check kept (in use, changed since the check, its job picked back up...): Keep, with that reason.
// Never "Needs your OK".
export function keptAtDelete(i: DiskItem, why: string): void {
  // (A firm Keep keeps its own hold, with its end; anything else, "Needs your OK" included, becomes Keep with these words.)
  applyKeep(i, keep(shortHold(why) || 'Kept when looked at again', 'hold'))
}

export interface DecideCounts {
  keep: number
  delete: number
  keepBytes: number
  deleteBytes: number
  aged: number // decided Remove where nothing proved which job made it (asked only about what uses it now)
}

// Decide every item, and write each decision onto it (SPEC mapping): Remove is Safe to delete; Keep is Keep (or Not
// Evani's). Nothing is left "Needs your OK".
export function decideAll(items: readonly DiskItem[], ctx: DecideContext): DecideCounts {
  const out: DecideCounts = { keep: 0, delete: 0, keepBytes: 0, deleteBytes: 0, aged: 0 }
  for (const i of items) {
    const was = firmOf(i)
    const d = decideItem(i, ctx)
    if (d.verdict === 'delete') {
      const aged = was === 'review'
      applyRemove(i, d, aged)
      out.delete++
      out.deleteBytes += i.bytes || 0
      if (aged) out.aged++
    } else {
      applyKeep(i, d)
      out.keep++
      out.keepBytes += i.bytes || 0
    }
  }
  return out
}

// The check's own last look at what it decided Remove by age where nothing proved which job made it (`aged`): asked
// what the press asks right before it goes (src/main/diskScanCore.ts jobsRefusal 'waited'; diskCleanCore.ts heldNow), so
// the Remove list is what one press removes (SAFE-51). A job that is unfinished or on hold and was working when it was
// made keeps it (SAFE-26); jobs that can't be read keep it. `ask` null or incomplete: nothing aged may go, so all stay.
// Pure: the question comes in; returns how many it kept.
export interface AgedAsk {
  jobState?: (job: string, topic?: boolean) => string
  jobUses?: (abs: string) => boolean
  jobAround?: (at: number, abs: string, until?: number) => string
  now?: number
}
export function agedGate(items: readonly DiskItem[], ask: AgedAsk | null | undefined, refusal?: (i: DiskItem, a: AgedAsk) => string | null): number {
  let kept = 0
  const why = refusal ?? agedRefusal
  for (const i of items) {
    if (!i.aged || i.decision?.verdict !== 'delete') continue
    const no = ask?.jobState && ask.jobUses && ask.jobAround ? why(i, ask) : 'Who still needs it can’t be asked here'
    if (!no) continue
    if (jobAroundGap({ why: no })) applyKeep(i, keep(JOB_AROUND_KEEP_WHY, 'job-running'))
    else keptAtDelete(i, no)
    kept++
  }
  return kept
}
// The same question jobsRefusal asks with 'waited', for an aged item (kept here so this file stays pure): its job open
// or on hold now, a job working in it now, the jobs unreadable, or a job unfinished or on hold working when it was made.
function agedRefusal(i: DiskItem, a: AgedAsk): string | null {
  const jobs = i.jobs ?? (i.job ? [i.job] : [])
  const states = jobs.map((j) => a.jobState!(j))
  if (states.includes('open')) return 'The job that made it is not finished'
  if (states.includes('held')) return 'The job that made it is paused, on hold or was stopped'
  if (a.jobUses!(i.path)) return 'A job that is not finished, or is on hold, works in it'
  const timed = i.cls !== 'copy' && i.source !== 'version'
  const around = [a.jobAround!(i.newest, i.path), ...(timed ? [a.jobAround!(i.made ?? 0, i.path, i.newest)] : [])]
  if (around.includes('unknown')) return 'Evani.App couldn’t read this project’s jobs'
  return around.includes('some') ? JOB_AROUND_MARKS[0] : null
}

// ---- The report ----

export const REPORT_GROUPS_MAX = 12
const nameOf = (i: Pick<DiskItem, 'id' | 'path'>): string => String(i.path || i.id).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || i.id
const kindOf = (i: DiskItem): string => {
  if (i.category) {
    try {
      return categoryInfo(i.category).label
    } catch {
      // An unknown category: its class.
    }
  }
  try {
    return classInfo(i.cls).label
  } catch {
    return 'Other'
  }
}

function groupsOf(items: readonly DiskItem[], now: number): DecideGroup[] {
  const by = new Map<string, { g: DecideGroup; items: DiskItem[] }>()
  for (const i of items) {
    const reason = i.decision!.reason
    const kind = kindOf(i)
    // (A Remove the weekly run leaves for the owner's press is grouped apart, saying so.)
    const weekly = i.decision!.verdict === 'delete' ? weeklySkip(i) : null
    const key = `${reason}\u0000${kind}\u0000${weekly ?? ''}`
    let x = by.get(key)
    if (!x) by.set(key, (x = { g: { reason, kind, bytes: 0, count: 0, examples: [], ...(weekly ? { weekly } : {}) }, items: [] }))
    x.g.bytes += i.bytes || 0
    x.g.count++
    const until = i.decision!.until
    if (until && until > now && (x.g.until === undefined || until < x.g.until)) x.g.until = until
    x.items.push(i)
  }
  const list = [...by.values()].map(({ g, items: its }) => {
    const names: string[] = []
    for (const i of [...its].sort((a, b) => (b.bytes || 0) - (a.bytes || 0))) {
      const n = nameOf(i)
      if (!names.includes(n)) names.push(n)
      if (names.length >= 3) break
    }
    return { ...g, examples: names }
  })
  list.sort((a, b) => b.bytes - a.bytes || b.count - a.count || a.reason.localeCompare(b.reason) || a.kind.localeCompare(b.kind))
  if (list.length <= REPORT_GROUPS_MAX) return list
  const top = list.slice(0, REPORT_GROUPS_MAX - 1)
  const rest = list.slice(REPORT_GROUPS_MAX - 1)
  const untils = rest.map((g) => g.until).filter((u): u is number => typeof u === 'number')
  const other: DecideGroup = {
    reason: 'Other reasons',
    kind: 'Other',
    bytes: rest.reduce((n, g) => n + g.bytes, 0),
    count: rest.reduce((n, g) => n + g.count, 0),
    ...(untils.length ? { until: Math.min(...untils) } : {}),
    examples: [...new Set(rest.flatMap((g) => g.examples))].slice(0, 3),
    ...(rest.some((g) => g.weekly) ? { weekly: rest.every((g) => g.weekly === rest[0].weekly) ? rest[0].weekly : WEEKLY_SOME_WHY } : {})
  }
  return [...top, other]
}

// A project's Keep and Remove lists from its decided items: grouped by verdict, reason and kind, biggest first, at most
// REPORT_GROUPS_MAX groups a side (the rest as one "Other" group). Items with no decision are left out.
export function decisionReport(items: readonly DiskItem[], now: number): DecideReport {
  // Match the decision tiles. Listed-only items and things whose ownership
  // is unproven have their own figures; neither is an Evani Keep.
  const decided = items.filter(i => !!i.decision?.reason && !i.listOnly && i.decision.rule !== 'not-ours')
  return {
    remove: groupsOf(decided.filter((i) => i.decision!.verdict === 'delete'), now),
    keep: groupsOf(decided.filter((i) => i.decision!.verdict === 'keep'), now)
  }
}
