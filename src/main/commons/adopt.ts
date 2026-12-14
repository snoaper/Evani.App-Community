// Evani.commons: which round of the old flow the owner's Submit keeps for a migrated column, and how (tab 1.5.135).
//
// The owner, relayed by Evani.Dev, 2026-11-23: "ok i am going to bed resubmit all you can". A column the migration
// brought over has only legacy rounds (migrate.ts: history, never folded, packed or sent as they are). Rather than build
// every one of them again, Submit keeps the column's best old round when its evidence allows, in this order:
//   rescore  its picture is still in Evani.App's store and the old record names its commit, still in the repository: the
//            author measures that very commit (no change to it) and a fresh trusted reviewer scores that picture;
//   reshoot  its picture is gone, its commit is still there: the author shoots view 0 again from that commit, at the tier
//            asked, and the trusted reviewer scores the new picture;
//   fresh    neither: a new round is built, and the card says why.
// The best round is the best-scored one whose evidence allows it (ties: the later one); a better round with no saved
// build does not stop a good one that has it from being kept.
//
// The maker stays the old record's: its model as the old tab read it (authorsend.js authorRec), written
// "family@major.minor" when it can be read and "" (author unknown) when it can't; never Evani.App's attested reading,
// because Evani.App did not see that helper's session. So a round adopted this way is never a block's first version: a
// first version must be made by a trusted model Evani.App saw itself (platform/protocol/commonsTrust.ts firstMakerProblem,
// checked again by the website). For a block Evani.app already holds, only the reviewer must be trusted (REPO-29).
//
// Pure: no file, clock or repository of its own (the caller says what is kept and what is in the repository).

import { modelFamilyVersion } from '../../../platform/protocol/commonsTrust.ts'
import type { RoundLegacy, RoundRecord, ScoreRecord } from '../../shared/commonsRecords.ts'
import { scoreText100 } from '../../../platform/protocol/commonsScore100.ts'

export type AdoptPath = 'rescore' | 'reshoot'
export interface AdoptAuthor {
  // "family@major.minor", or "" when the old record names no model that can be read (author unknown).
  model: string
  provider: string
  // The old helper's thread, as the old record had it ("" when it had none).
  thread: string
}
export interface AdoptPick {
  round: RoundRecord
  path: AdoptPath
  commit: string
  picture: string | null
  author: AdoptAuthor
  // A missed hand-in (2026-11-24, column 77): the main branch holds its work already (the old flow folded it) and it
  // was never sent. Kept as it stands there, with no fold. `live`: whether Evani.app has a version of the block (null:
  // not known), for the card's words.
  in_main?: { live: boolean | null }
}
// `spent`: every old round that could be kept was scored again already by a round of this flow (the same commit, or its
// own picture), so none is kept again; one plain line naming the best of them and that score.
export type AdoptPlan = { adopt: AdoptPick } | { fresh: string; round: RoundRecord | null; spent?: string }
// A round of this flow that already scored an old round's work again: its number and its total out of 100 (null: none).
export interface Rescored {
  n: number
  total: number | null
}
export interface AdoptFacts {
  // Is this picture in Evani.App's store (on the disk)?
  kept(sha256: string): boolean
  // Is this commit in the project's repository? null: not known (not asked yet, or the importer, which cannot ask).
  there(commit: string): boolean | null
  // Is the block's next version its first on Evani.app (nothing live)? null: not known.
  first: boolean | null
  // The commit of an old round whose record names none, as the project's repository has it (the old flow's own commit
  // message, "Asset Studio column <n> round <n>: …"; FlowRepo.roundCommit). null: none found, or not known yet.
  found?(round: RoundRecord): string | null
  // Does the main branch hold this commit already? null: not known (not asked yet). Left out: not known.
  inMain?(commit: string): boolean | null
  // Has Evani.app a version of the block (something live)? null: not known.
  live?: boolean | null
  // 2026-11-26, column 78: has a round of this flow already been built from this commit (or scored this very picture)
  // and reviewed? Then the old round's score is stale (a trusted reviewer has scored that work since), and it is never
  // kept again: rounds 6 to 9 each kept round 4 again, the same commit and picture, and scored 64 against 70 each time.
  rescored?(commit: string | null, picture: string | null): Rescored | null
}

const ANTHROPIC = new Set(['opus', 'fable', 'sonnet', 'haiku'])
const OPENAI = new Set(['sol', 'astra', 'terra', 'luna'])
const THREAD_RE = /^[A-Za-z0-9._:@-]{1,100}$/
const COMMIT_RE = /^[0-9a-f]{40}$/

// The old record's maker, as far as it says.
export function authorOf(l: RoundLegacy): AdoptAuthor {
  const a = l.author
  const thread = a && THREAD_RE.test(a.thread) ? a.thread : ''
  const fv = a ? modelFamilyVersion(a.model) : null
  if (fv === null || fv.version.length === 0) return { model: '', provider: '', thread }
  const model = `${fv.family}@${fv.version[0]}.${fv.version[1] ?? 0}`
  if (!/^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(model)) return { model: '', provider: '', thread }
  return { model, provider: ANTHROPIC.has(fv.family) ? 'anthropic' : OPENAI.has(fv.family) ? 'openai' : '', thread }
}

// A legacy round's score as one number to rank by: its total, else its stars out of 5 as a total; -1: never scored.
export const rankOf = (s: ScoreRecord | null): number => (s === null ? -1 : typeof s.total === 'number' ? s.total : typeof s.stars === 'number' ? s.stars * 20 : -1)
// 1.5.161: shown out of 100, a score kept out of 5 ×20 (the owner, 2026-11-26: "score out of 100 should be standard,"); words only.
const starsWords = (s: ScoreRecord | null): string => { const t = scoreText100(s); return t ? ` (${t})` : '' }

// The column's old rounds, best first.
export function oldRoundsOf(rounds: readonly RoundRecord[], column: string): RoundRecord[] {
  return rounds.filter((r) => r.column === column && r.legacy !== undefined).sort((a, b) => rankOf((b.legacy as RoundLegacy).score) - rankOf((a.legacy as RoundLegacy).score) || b.n - a.n)
}

// An old round's commit: the one its record names, else the one the repository has for it (2026-11-24: the old board
// kept a commit on none of the 278 rounds it handed over, so every Submit said "no saved build"; the commits were in
// the project's history all along, under the old flow's own message for each round).
export function commitOf(r: RoundRecord, facts: Pick<AdoptFacts, 'found'>): string | null {
  const c = (r.legacy as RoundLegacy).commit
  if (typeof c === 'string' && COMMIT_RE.test(c)) return c
  const f = facts.found ? facts.found(r) : null
  return typeof f === 'string' && COMMIT_RE.test(f) ? f : null
}

// The old flow's own commit message for a round of a column, in the forms its authors wrote it (Evani.Dev's history,
// 2026-11-24): "Asset Studio column 78 round 4: …", "Apartment buildings round 3 (Asset Studio column 81): …",
// "Distance fog in the Voxel style (Asset Studio column 86, round 2): …". `ROUND_GREP` is what git is asked for; this
// says whether a subject is that column's and that round's (a step of a round, "round 3, step 1", is still round 3: the
// newest of its commits is taken).
export const ROUND_GREP = (column: number): string => `Asset Studio column ${column}`
export function isRoundSubject(subject: string, column: number, n: number): boolean {
  return new RegExp(`\\bAsset Studio column ${column}(?!\\d)`).test(subject) && new RegExp(`\\bround ${n}(?!\\d)`, 'i').test(subject)
}
// Of the repository's commits whose message is a round's own (newest first), the one that is that round's build: the
// newest made before the round was posted (an hour's grace for clocks), or the only one when the record has no time.
// More than one and no time to tell them apart, or none: null (never a guess).
export function pickRoundCommit(found: readonly { commit: string; at: string }[], postedAt: string | null): string | null {
  const ok = found.filter((c) => COMMIT_RE.test(c.commit) && Number.isFinite(Date.parse(c.at)))
  const posted = postedAt === null ? NaN : Date.parse(postedAt)
  if (!Number.isFinite(posted)) return ok.length === 1 ? ok[0].commit : null
  const before = ok.filter((c) => Date.parse(c.at) <= posted + 3_600_000).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return before.length > 0 ? before[0].commit : null
}

// What Submit does with a migrated column's old rounds.
export function adoptPlan(rounds: readonly RoundRecord[], column: string, facts: AdoptFacts): AdoptPlan {
  const all = oldRoundsOf(rounds, column)
  if (all.length === 0) return { fresh: '', round: null }
  // An old round whose work this flow has scored again already is never kept again (one re-score of the same work, never
  // a loop of them): its old score no longer stands against the trusted one.
  const spentOf = (r: RoundRecord): Rescored | null => (facts.rescored ? facts.rescored(commitOf(r, facts), (r.legacy as RoundLegacy).picture) : null)
  const old = all.filter((r) => spentOf(r) === null)
  if (old.length === 0) {
    const best = all[0]
    const s = spentOf(best) as Rescored
    const c = commitOf(best, facts)
    return { fresh: '', round: null, spent: `Round ${best.n} from the old flow was scored again already${c ? ` from its own commit (${c.slice(0, 12)})` : ''}: ${s.total === null ? '' : `${Math.round(s.total * 10) / 10} of 100 `}in round ${s.n}, so it is not scored again` }
  }
  const usable = old.find((r) => {
    const c = commitOf(r, facts)
    return c !== null && facts.there(c) !== false
  })
  if (usable === undefined) {
    // The best old round, and why it cannot be kept.
    const best = old[0]
    const l = best.legacy as RoundLegacy
    const c = commitOf(best, facts)
    const why = c !== null ? `its commit ${c.slice(0, 12)} is no longer in the project’s repository` : 'has no saved build'
    return { fresh: `Round ${best.n} from the old flow${why.startsWith('its') ? `${starsWords(l.score)}: ${why}` : ` ${why}`}`, round: best }
  }
  const l = usable.legacy as RoundLegacy
  if (facts.first === true) {
    return { fresh: `Round ${usable.n} from the old flow can’t be this block’s first version on Evani.app: a first version needs a maker Evani.App saw itself, and the old flow’s record is not that`, round: usable }
  }
  const picture = l.picture !== null && facts.kept(l.picture) ? l.picture : null
  const commit = commitOf(usable, facts) as string
  const inMain = facts.inMain ? facts.inMain(commit) === true : false
  return { adopt: { round: usable, path: picture !== null ? 'rescore' : 'reshoot', commit, picture, author: authorOf(l), ...(inMain ? { in_main: { live: facts.live ?? null } } : {}) } }
}

// The card's lead for a missed hand-in: the block's work is in this project and was never sent (the owner, 2026-11-24:
// "if there's nothing online and it has something in its own library, then that means that that's not been submitted
// before when it should have been").
export function missedWords(a: AdoptPick): string | null {
  if (a.in_main === undefined) return null
  return a.in_main.live === false ? 'Already in this project but never sent: sending it now as its first version.' : 'Already in this project but never sent.'
}

// The card's words for a migrated column's Submit, one plain line (the tail: what Hold all leaves).
export function adoptWords(plan: AdoptPlan, tail: string): string {
  if ('adopt' in plan) {
    const a = plan.adopt
    const l = a.round.legacy as RoundLegacy
    const who = a.author.model ? '' : ' Its maker is not on record (author unknown).'
    const missed = missedWords(a)
    if (missed !== null) {
      const how = a.path === 'rescore' ? 'a trusted reviewer scores its own picture again' : 'its author re-shoots it and a trusted reviewer scores that'
      const send = a.in_main?.live === false ? 'then it waits for Evani.app approval' : 'and it is sent if it beats Evani.app'
      return `${missed} Round ${a.round.n} from the old flow${starsWords(l.score)} stays as it is in the main branch (no fold): ${how}, ${send}.${who}${tail}`
    }
    if (a.path === 'rescore') return `Round ${a.round.n} from the old flow is kept${starsWords(l.score)}: Submit has its author measure its saved commit unchanged, a trusted reviewer scores its own picture again, and it is sent if it beats Evani.app.${who}${tail}`
    return `Round ${a.round.n} from the old flow is kept: its picture is gone, so Submit has its author re-shoot it from its saved commit, a trusted reviewer scores the new picture, and it is sent if it beats Evani.app.${who}${tail}`
  }
  if (plan.round === null) return `Submit builds a new round, has it scored by a trusted reviewer, and sends it if it beats Evani.app.${tail}`
  return `${plan.fresh}: Submit builds a new round, has it scored by a trusted reviewer, and sends it if it beats Evani.app.${tail}`
}
