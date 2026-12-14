// Evani.commons: the one quality bar (the clean rebuild's step P-1; Bible REPO-09). Pure, no imports: the website, Evani.App
// and the tab's view all ask the same three questions here, so they can never disagree again (the fault list's F-26: the fold
// compared against the local library and the send against the website; F-28: a round at its goal was sent although it did
// not beat the live version).
//
// The owner's rule 4 (2026-11-23, the Evani.commons clean rebuild programme brief, confirmed in Evani.Dev's chat): "Only
// trusted rounds that beat live are sent."
//
//   trusted(receipt, list, lock)  was the round scored by a trusted, attested reviewer against the block's current lock?
//   beats(a, b)                   is score a better than score b?
//   verdict(round, base, list)    both, with one plain reason: what the round record keeps.
//
// Good enough to fold = good enough to send = trusted AND beats the version the round started from (`handInOk`). There is
// no floor, no minimum score and no "reaches its goal" send. A column's goal only says when the column may stop making
// rounds (`goalReached`); it never folds or sends anything. Nothing here reads a clock, a file or the network.

// The five categories a review scores (each out of 20), in the order they are written.
export const QUALITY_CATS = ['silhouette', 'structure', 'material', 'colour', 'lighting'] as const
export type QualityCat = (typeof QUALITY_CATS)[number]

// What a score was made against. Two scores made against different reference pictures or prompt versions say nothing
// about each other.
export interface QualityAgainst {
  reference_sha256?: string
  prompt_id?: string
  prompt_version?: number
  picture_sha256?: string
}
// A score: the round record's `review`, or a block's live or local score. `total` is out of 100; `stars` (out of 5) stands
// in only when there is no total.
export interface QualityScore {
  total?: number | null
  stars?: number | null
  cats?: Partial<Record<QualityCat, number>> | null
  against?: QualityAgainst | null
}
// A helper as Evani.App's own record of its session names it: `model` is "family@major.minor" (never a typed name) and
// `attested` says Evani.App itself saw that session run it.
export interface QualityWho {
  model: string
  provider: string
  attested: boolean
  seat?: string
}
export interface QualityReview extends QualityScore {
  against: QualityAgainst
  reviewer: QualityWho
}
// The parts of a round record this bar reads (the whole record is commonsRecords.ts, beside this file). `block` and the
// `code` parts: a code item's (tab 1.5.138, a block "mechanic-<id>@code"), held to its code review's own terms below.
export interface QualityReceipt {
  block?: string
  build?: { picture_sha256?: string; author?: QualityWho | null; code?: { run?: { pass?: boolean; why?: string } | null } | null } | null
  review: (QualityReview & { code?: QualityCodeReview | null }) | null
}
export interface QualityCodeReview {
  findings?: readonly { severity?: string }[]
  checks?: readonly { id?: string; pass?: boolean }[]
}
// The trusted-model list, in the shape of TRUSTED_MODELS (commonsTrust.ts). It is always handed in: this file holds no
// list of its own. `min` is the lowest trusted version "major.minor"; "" means every version of that family.
export interface TrustedList {
  version: number
  models: readonly { provider: string; family: string; name?: string; min: string }[]
}
// The block's lock as the online check stored it: the locked reference picture and the certified prompt's version.
// `first`: Evani.app holds nothing of this block, so the lock is the column's own reference and prompt (version 1).
export interface QualityLock {
  reference_sha256: string
  prompt_version: number
  first: boolean
}
// What a round started from (the online check chose it): its score, or null when there is no version at all.
export interface QualityBase {
  score: QualityScore | null
  lock: QualityLock
}
export interface QualityVerdict {
  trusted: boolean
  beats_base: boolean
  why: string
}
export interface QualityCompare {
  beats: boolean
  by: 'first' | 'total' | 'not-comparable' | 'no-score'
  why: string
  // The areas where the round scored lower / higher than the version it is compared with (only when both have all five
  // category scores), for the card's words and its spider chart. They never decide the result: the total does (the owner,
  // 2026-12-07).
  lower?: QualityCat[]
  better?: QualityCat[]
}

// The weight of each category in a total out of 100 (each category scored out of 20). The same weights every total is
// made with (src/main/commons/index.ts totalOfCats, the tab's radar.js): never changed here, only read.
export const QUALITY_WEIGHTS: Readonly<Record<QualityCat, number>> = { silhouette: 25, structure: 25, material: 20, colour: 15, lighting: 15 }

const SHA_RE = /^[0-9a-f]{64}$/
const WHO_RE = /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/
const MIN_RE = /^(\d{1,3})(?:\.(\d{1,3}))?$/
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
const show = (n: number): string => String(Math.round(n * 100) / 100)
const list3 = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`)

// One number for a score: its total, or its stars times 20 when it has no total. null: neither can be read (never a guess,
// and never worked out from the categories).
export function scoreTotal(score: QualityScore | null | undefined): number | null {
  if (!isObj(score)) return null
  if (score.total !== undefined && score.total !== null) return num(score.total, 0, 100) ? score.total : null
  return num(score.stars, 0, 5) ? score.stars * 20 : null
}

function fiveCats(score: QualityScore): number[] | null {
  if (!isObj(score.cats)) return null
  const out: number[] = []
  for (const c of QUALITY_CATS) {
    const v = score.cats[c]
    if (!num(v, 0, 100)) return null
    out.push(v)
  }
  return out
}

// The total a score is compared by, in tenths of a point out of 100 (the one decimal every score is shown with,
// commonsScore100.ts num100), or why it can't be read. With category scores, all five must be there (each 0 to 20) and the
// total is worked out from them by QUALITY_WEIGHTS, as the review's own total was made (index.ts totalOfCats); a total
// written beside them must say the same to the tenth, or neither is read (never a win). Without them: the written total,
// else the stars × 20.
type Tenths = { tenths: number } | { why: string }
function tenthsOf(score: QualityScore, name: string): Tenths {
  if (isObj(score.cats)) {
    const five: number[] = []
    for (const c of QUALITY_CATS) {
      const v = score.cats[c]
      if (!num(v, 0, 20)) return { why: `${name}’s category scores can’t be read: each of the five must be a number from 0 to 20` }
      five.push(v)
    }
    // In tenths, worked out exactly: Σ cat·weight / 2 (the same as Σ cat/20·weight × 10, with no division that can't be
    // held exactly), so two totals that are exactly equal (half-point categories included) never round apart.
    const fromCats = Math.round(QUALITY_CATS.reduce((sum, c, i) => sum + five[i] * QUALITY_WEIGHTS[c], 0) / 2)
    if (score.total !== undefined && score.total !== null && !(num(score.total, 0, 100) && Math.round(score.total * 10) === fromCats)) {
      return { why: `${name}’s total (${num(score.total, -1e9, 1e9) ? show(score.total) : 'unreadable'}) does not match its five category scores (${fromCats / 10})` }
    }
    return { tenths: fromCats }
  }
  const t = scoreTotal(score)
  return t === null ? { why: `${name} has no total to compare` } : { tenths: Math.round(t * 10) }
}
// The total a score is compared by (out of 100, one decimal), or null when it has none that can be read: the number a card
// shows beside a comparison, so the words and the decision always use the same one.
export function qualityTotal(score: QualityScore | null | undefined): number | null {
  if (!isObj(score)) return null
  const t = tenthsOf(score, 'the score')
  return 'tenths' in t ? t.tenths / 10 : null
}

// Is score `a` better than score `b`? `b` null: nothing to beat (a first version). Otherwise the totals decide (tenthsOf):
// only a strictly higher total wins, an equal one never takes over (compared to the tenth they are shown with, so a tie as
// shown is a tie), and there is no margin. The owner, 2026-12-07 (Evani.Dev, his confirmed brief "Fix beats-live
// comparison in hand-in gate"), replacing his 2026-11-09 "equal or better in every category": "67.8 is better than 58.5.
// and 74.5 is better than 74.3 even if it's just a little bit"; "Yes, the higher total wins"; a tie: "Count it as not
// better and hold it back". The areas that went down are named and charted for him, never a veto.
// Why two scores can't be compared (scored against different reference pictures or prompt versions), or null. The one
// guard of compare and notLower alike.
function notComparable(a: QualityScore, b: QualityScore): string | null {
  const x = isObj(a.against) ? a.against : null
  const y = isObj(b.against) ? b.against : null
  if (!x || !y) return null
  if (typeof x.reference_sha256 === 'string' && typeof y.reference_sha256 === 'string' && x.reference_sha256 && y.reference_sha256 && x.reference_sha256.toLowerCase() !== y.reference_sha256.toLowerCase()) return 'the two were scored against different reference pictures; the round needs a re-score'
  if (typeof x.prompt_version === 'number' && typeof y.prompt_version === 'number' && x.prompt_version !== y.prompt_version) return `the two were scored against different versions of the reference prompt (${x.prompt_version} and ${y.prompt_version}); the round needs a re-score`
  return null
}
export function compare(a: QualityScore | null | undefined, b: QualityScore | null | undefined): QualityCompare {
  const no = (by: QualityCompare['by'], why: string): QualityCompare => ({ beats: false, by, why })
  if (!isObj(a) || (scoreTotal(a) === null && !fiveCats(a))) return no('no-score', 'the round has no score that can be read')
  if (b === null || b === undefined) return { beats: true, by: 'first', why: 'nothing to beat yet: it is the first version' }
  if (!isObj(b) || (scoreTotal(b) === null && !fiveCats(b))) return no('no-score', 'the version it is compared with has no score that can be read')
  const apart = notComparable(a, b)
  if (apart !== null) return no('not-comparable', apart)
  const ta = tenthsOf(a, 'the round')
  if ('why' in ta) return no('no-score', ta.why)
  const tb = tenthsOf(b, 'the version it is compared with')
  if ('why' in tb) return no('no-score', tb.why)
  // Both have five readable category scores (tenthsOf checked them): which areas went down or up, for the words and chart.
  const ca = isObj(a.cats) ? fiveCats(a) : null
  const cb = isObj(b.cats) ? fiveCats(b) : null
  const lower: QualityCat[] = ca && cb ? QUALITY_CATS.filter((_, i) => ca[i] < cb[i]) : []
  const better: QualityCat[] = ca && cb ? QUALITY_CATS.filter((_, i) => ca[i] > cb[i]) : []
  const areas = ca && cb ? { lower, better } : {}
  const x = String(ta.tenths / 10)
  const y = String(tb.tenths / 10)
  const down = lower.length ? ` (lower in ${list3([...lower])})` : ''
  if (ta.tenths > tb.tenths) return { beats: true, by: 'total', why: `higher total: ${x} against ${y}${lower.length ? `, though lower in ${list3([...lower])}` : ''}`, ...areas }
  if (ta.tenths === tb.tenths) return { beats: false, by: 'total', why: `the same total: ${x} equals ${y}, and an equal score never takes over${down}`, ...areas }
  return { beats: false, by: 'total', why: `a lower total: ${x} against ${y}${down}`, ...areas }
}

export function beats(a: QualityScore | null | undefined, b: QualityScore | null | undefined): boolean {
  return compare(a, b).beats
}

// Why this helper does not count as trusted, or null. Its model must be Evani.App's own reading of the session
// ("family@major.minor"), attested, and on the list under the provider it names.
function whoProblem(w: QualityWho | null | undefined, list: TrustedList, role: string): string | null {
  if (!isObj(w)) return `Evani.App’s own record names no ${role} for this round`
  const m = typeof w.model === 'string' ? WHO_RE.exec(w.model) : null
  if (!m) return `the ${role}’s model is not from Evani.App’s own record of its session (a typed name is never taken)`
  if (w.attested !== true) return `Evani.App’s own record does not confirm the ${role}’s session`
  const models = isObj(list) && Array.isArray(list.models) ? list.models : []
  const said = `${w.model}, ${typeof w.provider === 'string' && w.provider ? w.provider.slice(0, 30) : 'no provider'}`
  for (const e of models) {
    if (!isObj(e) || e.family !== m[1] || typeof e.provider !== 'string' || e.provider !== w.provider || typeof e.min !== 'string') continue
    if (e.min === '') return null
    const min = MIN_RE.exec(e.min)
    if (!min) continue
    const [major, minor] = [Number(m[2]), Number(m[3])]
    const [wantMajor, wantMinor] = [Number(min[1]), Number(min[2] ?? 0)]
    if (major > wantMajor || (major === wantMajor && minor >= wantMinor)) return null
    return `the ${role} (${said}) is older than the trusted list takes (${e.min} or newer)`
  }
  return `the ${role} (${said}) is not on the trusted list`
}

// The maker of a first version (the owner's his card of 2 Dec 2026, "Should designs made by models outside the trusted list, like DeepSeek, be shareable on the website when a trusted model reviews them?": "Yes, a trusted reviewer is enough"): any capable model may make it, but who made it must be Evani.App's
// own reading of the author's session ("family@major.minor", attested), never a typed name, so the record names the real
// maker. null: attested.
function makerProblem(w: QualityWho | null | undefined): string | null {
  if (!isObj(w)) return 'Evani.App’s own record names no author for this round'
  if (typeof w.model !== 'string' || !WHO_RE.test(w.model)) return 'the author’s model is not from Evani.App’s own record of its session (a typed name is never taken)'
  if (w.attested !== true) return 'Evani.App’s own record does not confirm the author’s session'
  return null
}

// Is this round trusted? Its reviewer is on the trusted list for its provider and attested by Evani.App, and it was scored
// against the block's current locked reference and certified prompt version, on the very picture that was built. A first
// version (nothing on Evani.app yet) needs its author confirmed by Evani.App's own record too (any model: a trusted reviewer
// is enough, 2 Dec 2026). `why` is one plain reason, "" when trusted.
export function trustedWhy(receipt: QualityReceipt | null | undefined, list: TrustedList, lock: QualityLock): { ok: boolean; why: string } {
  const no = (why: string) => ({ ok: false, why })
  if (!isObj(lock) || typeof lock.reference_sha256 !== 'string' || !SHA_RE.test(lock.reference_sha256.toLowerCase()) || !Number.isInteger(lock.prompt_version) || lock.prompt_version < 1) {
    return no('the online check gave no locked reference picture and certified prompt to score against')
  }
  const review = isObj(receipt) ? receipt.review : null
  if (!isObj(review)) return no('there is no review of this round yet')
  if (scoreTotal(review) === null && !fiveCats(review)) return no('the review has no score that can be read')
  const reviewer = whoProblem(review.reviewer, list, 'reviewer')
  if (reviewer) return no(reviewer)
  const against: QualityAgainst = isObj(review.against) ? review.against : {}
  const code = isObj(receipt) && (isCode(receipt.block) || isObj(review.code))
  if (typeof against.reference_sha256 !== 'string' || against.reference_sha256.toLowerCase() !== lock.reference_sha256.toLowerCase()) {
    return no(code ? 'it was reviewed against an older spec (the catalogue’s spec lines, run marks or checks changed since): a new round is needed' : 'it was scored against another reference picture than the block’s locked one')
  }
  if (against.prompt_version !== lock.prompt_version) {
    return no(`it was scored against version ${typeof against.prompt_version === 'number' ? against.prompt_version : 'none'} of the reference prompt; the certified one is version ${lock.prompt_version}`)
  }
  const build = isObj(receipt) && isObj(receipt.build) ? receipt.build : null
  const built = build && typeof build.picture_sha256 === 'string' ? build.picture_sha256.toLowerCase() : ''
  if (!SHA_RE.test(built)) return no('the build names no picture hash, so the score cannot be tied to a picture')
  if (typeof against.picture_sha256 !== 'string' || against.picture_sha256.toLowerCase() !== built) return no('the picture that was scored is not the picture that was built')
  // A code item (tab 1.5.138) counts on the old flow's terms (mechanics.js certOf): an independent code review, the
  // automatic run passed, every check passed and no blocker standing.
  if (code) {
    const why = codeProblem(receipt as QualityReceipt)
    if (why) return no(why)
  }
  if (lock.first === true) {
    const author = makerProblem(build?.author)
    if (author) return no(`a first version’s maker must be confirmed from Evani.App’s own records: ${author}`)
  } else if (lock.first !== false) return no('the online check did not say whether this is a first version')
  return { ok: true, why: '' }
}

// A code item's block: "<asset>@code".
const isCode = (block: unknown): boolean => typeof block === 'string' && block.endsWith('@code')
// Why a code item's round does not count, or null (the old flow's mechanics.js certOf, after its trusted reviewer).
function codeProblem(r: QualityReceipt): string | null {
  const review = r.review as NonNullable<QualityReceipt['review']>
  const c = isObj(review.code) ? review.code : null
  if (c === null || !Array.isArray(c.checks) || !Array.isArray(c.findings)) return 'no code review is recorded for this round (findings and checks)'
  const author = isObj(r.build) && isObj(r.build.author) ? r.build.author.seat : undefined
  const seat = isObj(review.reviewer) ? review.reviewer.seat : undefined
  if (typeof author === 'string' && author !== '' && author === seat) return 'only the author’s own score: a mechanic needs an independent code review'
  const run = isObj(r.build) && isObj(r.build.code) && isObj(r.build.code.run) ? r.build.code.run : null
  if (run === null || run.pass !== true) return `the automatic run did not pass${run && typeof run.why === 'string' && run.why ? `: ${run.why.slice(0, 200)}` : ''}`
  const failed = c.checks.filter((x) => !isObj(x) || x.pass !== true).map((x) => (isObj(x) && typeof x.id === 'string' ? x.id : '?'))
  if (failed.length) return `check${failed.length === 1 ? '' : 's'} failed: ${failed.join(', ')}`
  if (c.findings.some((f) => isObj(f) && f.severity === 'blocker')) return 'a blocker finding stands'
  return null
}

export function trusted(receipt: QualityReceipt | null | undefined, list: TrustedList, lock: QualityLock): boolean {
  return trustedWhy(receipt, list, lock).ok
}

// The round record's `verdict`: trusted, better than what it started from, and the one reason shown for it (why it is not
// trusted when it is not; otherwise how it compares). Deterministic from the record: the same input, the same answer.
export function verdict(round: QualityReceipt | null | undefined, base: QualityBase | null | undefined, list: TrustedList): QualityVerdict {
  const t = trustedWhy(round, list, (isObj(base) ? base.lock : null) as QualityLock)
  const review = isObj(round) && isObj(round.review) ? round.review : null
  const c: { beats: boolean; why: string } = review ? compare(review, isObj(base) ? base.score : null) : { beats: false, why: 'there is no review of this round yet' }
  return { trusted: t.ok, beats_base: c.beats, why: t.ok ? c.why : t.why }
}

// THE bar, for the fold into the shared working copy and for the send to Evani.app alike: a verdict that is trusted and
// better. `foldOk` and `sendOk` are this same function under the names their callers read.
export function handInOk(v: QualityVerdict | null | undefined): boolean {
  return isObj(v) && v.trusted === true && v.beats_base === true && (v as RebaseVerdict).not_lower === undefined
}

// ---- A re-base round (the owner's card answer, 29 Nov 2026: "Yes, go ahead"; Bible REPO-09; commonsRebase.ts) ----
// The same approved look re-packed on the current engine: never a win and never sent automatically, so it never passes
// `handInOk` (its verdict says `beats_base: false` and carries `not_lower`). Its own bar: trusted, by the same reading as
// any round (a fresh trusted review against the certified prompt and locked reference), and a score no lower than the live
// version's. Only the owner's own Send hands it in, and only his Approve on Evani.app puts it live.
export interface RebaseVerdict extends QualityVerdict {
  not_lower?: boolean
}

// Is score `a` no lower than score `b`? Both with all five category scores: none lower. Otherwise the totals: `a` at least
// `b`. `b` null: there is nothing live, and a re-base re-packs a live version, so it is never "no lower" then.
export function notLower(a: QualityScore | null | undefined, b: QualityScore | null | undefined): { ok: boolean; why: string } {
  if (!isObj(a) || (scoreTotal(a) === null && !fiveCats(a))) return { ok: false, why: 'the re-pack has no score that can be read' }
  if (!isObj(b) || (scoreTotal(b) === null && !fiveCats(b))) return { ok: false, why: 'there is no live score to hold it to' }
  const apart = notComparable(a, b)
  if (apart !== null) return { ok: false, why: apart }
  const ca = fiveCats(a)
  const cb = fiveCats(b)
  if (ca && cb) {
    const lower = QUALITY_CATS.filter((_, i) => ca[i] < cb[i])
    if (lower.length) return { ok: false, why: `it scores lower than the live version in ${list3([...lower])}` }
    return { ok: true, why: 'it scores no lower than the live version in any of the five categories' }
  }
  const ta = scoreTotal(a)
  const tb = scoreTotal(b)
  if (ta === null || tb === null) return { ok: false, why: 'one of the two has no total to compare' }
  return ta >= tb ? { ok: true, why: `it scores ${show(ta)}, no lower than the live version’s ${show(tb)}` } : { ok: false, why: `it scores ${show(ta)}, lower than the live version’s ${show(tb)}` }
}

// A re-base round's verdict: trusted as any round is (against the block's current lock, never a first version), and no
// lower than the live version's score. `beats_base` is always false: a re-base is never counted as beating Evani.app.
export function rebaseVerdict(round: QualityReceipt | null | undefined, live: QualityBase | null | undefined, list: TrustedList): RebaseVerdict {
  const lock = isObj(live) && isObj(live.lock) ? live.lock : null
  if (lock === null || lock.first !== false) return { trusted: false, beats_base: false, not_lower: false, why: 'a re-pack is made only of a version that is live on Evani.app, against its locked reference' }
  const t = trustedWhy(round, list, lock)
  const review = isObj(round) && isObj(round.review) ? round.review : null
  const n = review ? notLower(review, isObj(live) ? live.score : null) : { ok: false, why: 'there is no review of this re-pack yet' }
  return { trusted: t.ok, beats_base: false, not_lower: n.ok, why: t.ok ? `same look, re-packed on the current engine: ${n.why}` : t.why }
}

// The bar a re-base is packed and sent by (only on the owner's own Send): trusted, no lower than live, and never a win.
export function rebaseOk(v: RebaseVerdict | null | undefined): boolean {
  return isObj(v) && v.trusted === true && v.not_lower === true && v.beats_base === false
}
export const foldOk = handInOk
export const sendOk = handInOk

// Has a score reached the column's goal (a total out of 100)? Only ever used to decide whether a column makes another
// round. No goal: never reached.
export function goalReached(score: QualityScore | null | undefined, goal: number | null | undefined): boolean {
  const t = scoreTotal(score)
  return t !== null && num(goal, 0, 100) && goal > 0 && t >= goal
}
