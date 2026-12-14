// The reviewer's model, recorded at submit time (the owner, 2026-11-20: "let a round's review count when the reviewer's result
// was submitted through the tab, even if the helper wasn't started by the tab, by recording the reviewer's real model at submit
// time instead of reading the helper's session file"). No Electron here; wired in customTabs.ts / commons.ts, read by
// commonsCore.ts confirmReviewer. docs/as-reviewer-model.md.
//
// Before: when a round was sent, Evani.App looked up the helper the TAB named for it, only if the tab had started it, and searched
// the session of the run carrying that helper NOW for its own submit_review / submit_rescore of that round. A review posted by a
// helper the tab didn't start, a re-score answered by another helper than the one the request went to, or a helper whose work a
// newer run carries on all failed with "the reviewer's session has no review of round N".
//
// Now, while the call itself is being answered (customTabActionsCore.ts run):
//   - WHO made it is Evani.App's own record of the call (the PreToolUse hook's agent id for that tool-use id, or the Codex run the
//     call came in on), never a name the agent or the tab supplies; a call Evani.App can't tie to one helper is refused;
//   - WHICH MODEL is Evani.App's own record of that session (commons.ts callerModel: every response's model, which must be the
//     family Evani.App started it as). Never guessed or defaulted: when it can't be established, the review is refused plainly;
//   - a reviewer_model the agent typed that names another model than that record is refused;
//   - a helper that posted a round of that column (submit_round, recorded the same way), or any run of its line (one it carries
//     on, or one that carries it on), never reviews or re-scores that column;
//   - it counts only for what the TAB reports it took (its answer's `reviewed`: item, column, round, score; `posted` for a round):
//     a refused call, a scoring check or an earlier pass records nothing. Kept in Evani.App's own file, which the tab can't write.
// The tab is handed { thread, model } as SEEN_ARG (the manifest's schema refuses that field from an agent; Evani.App overwrites it).

import { modelsDisagree, parseReviewerModel, type ReviewProvider } from '../../platform/protocol/commons'

type MaybePromise<T> = T | Promise<T>

export const REVIEW_SEEN_ACTIONS: ReadonlySet<string> = new Set(['submit_review', 'submit_rescore'])
export const ROUND_ACTION = 'submit_round'
export const SEEN_ARG = 'evani_seen'
// A posted round: the helper Evani.App saw post it, handed to the tab the same way (tab 1.5.105, authorsend.js amRecord), so the
// round's author in every send is exactly the one this record holds. Before, the tab named the column's author helper as it knew it
// (its own start record), which is not the run that posts when a helper is carried on, taken over or moved to another account;
// the send was then refused with "the trust record names another author helper for round N than the one Evani.App saw post it".
export const AUTHOR_ARG = 'evani_author'
// What goes to the tab for a posted round: Evani.App's record of its author, or nothing when it couldn't tie the call to one helper.
export const authorArg = (author: string): Record<string, { thread: string }> | null => (author && author !== UNKNOWN_AUTHOR && THREAD_RE.test(author) ? { [AUTHOR_ARG]: { thread: author } } : null)
const MAX_RECORDS = 4000
// The same ids the tab keeps (trustsend.js trClean, reviewseen.js): one rule on both sides.
export const THREAD_RE = /^[A-Za-z0-9._:-]{1,80}$/
const ITEM_RE = /^[^\n]{1,200}$/
const NOT_A_HELPER = new Set(['orchestrator', 'owner', 'codex'])
// A round posted by a call Evani.App couldn't tie to one helper: its author is unknown, so no review of it is ever shown to be
// independent (commonsCore.ts confirmReviewer needs Evani.App's own author record, never the tab's author_thread).
export const UNKNOWN_AUTHOR = 'unknown'

export interface ReviewSeen {
  thread: string
  model: string
  provider: ReviewProvider
}
export interface ReviewSeenRecord extends ReviewSeen {
  action: string
  item: string
  column: number
  round: number
  roundAt: number | null // when Evani.App saw that round posted (its author record), when it had seen it
  score: number | null // the latest
  scores: number[] // every score that helper gave that round
  at: number
}
interface ColumnAuthors {
  threads: string[] // every helper that posted a round of this column
  rounds: Record<string, string> // round -> the helper that posted it (UNKNOWN_AUTHOR: a call not tied to one helper)
  postedAt?: Record<string, number> // round -> when Evani.App saw it posted
}
interface Stored {
  v: 3
  items: Record<string, ReviewSeenRecord>
  authors: Record<string, ColumnAuthors>
}

export interface ReviewSeenDeps {
  callerModel(projectId: string, who: string): MaybePromise<{ model: string; provider: ReviewProvider } | { why: string }>
  // The runs of a helper's line (itself, the run it carries on, the runs carrying it on), from Evani.App's own records.
  lineage?(projectId: string, who: string): string[]
  // Why the caller's line can't be vouched for (lineUnsure above), or null; a review from such a line is refused.
  lineUnsure?(projectId: string, who: string): string | null
  load(): unknown
  save(v: Stored): void
  now(): number
  log?(line: string): void
}

const reviewKey = (p: string, t: string, item: string, column: number, round: number, thread: string) => `${p}\n${t}\n${item}\n${column}\n${round}\n${thread}`
const colKey = (p: string, t: string, column: number) => `${p}\n${t}\n${column}`
const intOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1_000_000 ? v : null)
const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 160)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

function readStored(raw: unknown): Stored {
  const out: Stored = { v: 3, items: {}, authors: {} }
  const o = obj(raw)
  if (!o || o.v !== 3) return out // older files (never released) keyed reviews without the column: nothing in them is trusted
  for (const [k, r] of Object.entries(obj(o.items) ?? {})) {
    const x = obj(r)
    if (x && typeof x.thread === 'string' && typeof x.model === 'string' && parseReviewerModel(x.model) && typeof x.item === 'string') out.items[k] = x as unknown as ReviewSeenRecord
  }
  for (const [k, a] of Object.entries(obj(o.authors) ?? {})) {
    const x = obj(a)
    if (x && Array.isArray(x.threads) && obj(x.rounds))
      out.authors[k] = { threads: x.threads.filter((t): t is string => typeof t === 'string'), rounds: obj(x.rounds) as Record<string, string>, ...(obj(x.postedAt) ? { postedAt: obj(x.postedAt) as Record<string, number> } : {}) }
  }
  return out
}

// A helper's line, from Evani.App's own run records: itself, the runs it carries on and that carry it on (Threads' continues),
// the helper whose Agent call started it and the helpers it starts (launchedBy), each followed both ways until nothing more
// joins. So a helper that started (or was started by) a column's author, or one that shares a starter with it, is of its line.
export function runLine(runs: readonly { id: string; continues?: string; launchedBy?: string }[], who: string, cap = 400): Set<string> {
  const out = new Set<string>([who])
  for (let grew = true; grew && out.size < cap; ) {
    grew = false
    for (const r of runs) {
      for (const link of [r.continues, r.launchedBy]) {
        if (!link || link === r.id) continue
        if (out.has(r.id) && !out.has(link)) {
          out.add(link)
          grew = true
        }
        if (out.has(link) && !out.has(r.id)) {
          out.add(r.id)
          grew = true
        }
      }
    }
  }
  return out
}

// Why a helper's line can't be vouched for (round-3 review, L3: a missing launchedBy must not read as "unrelated"): a run of it
// whose start Evani.App didn't see (launchedFrom missing or "unknown", e.g. a run from before this was recorded), one matched to
// its launch by order while another caller's launch was pending (launchRival), or a run its links name that Evani.App no longer
// has. A helper the tab itself started (Evani.App's own tab-helper record) is vouched for by that record. null: all known.
export function lineUnsure(runs: readonly { id: string; continues?: string; launchedBy?: string; launchedFrom?: string; launchRival?: true }[], who: string, tabStarted: (id: string) => boolean): string | null {
  const byId = new Map(runs.map((r) => [r.id, r]))
  for (const id of runLine(runs, who)) {
    if (tabStarted(id)) continue
    const r = byId.get(id)
    const self = id === who ? 'you were' : `${id}, a run of your line, was`
    if (!r) return `Evani.App no longer has a record of how ${self} started`
    if (!r.launchedFrom || r.launchedFrom === 'unknown') return `Evani.App didn’t see who started ${self === 'you were' ? 'you' : id}`
    if (r.launchRival) return `Evani.App can’t be sure who started ${self === 'you were' ? 'you' : id} (two callers started helpers of that type at once)`
  }
  return null
}

// Why a helper's session can't vouch for its model (round-3 review, M2): a helper on the owner's own model provider (a local or
// custom endpoint, model_provider_add), or in a project that runs on one, gets whatever model id that endpoint answers with, so
// its session saying "claude-opus-…" proves nothing. Also when Evani.App has no run record of it. null: Anthropic's or OpenAI's
// own service, as Evani.App launched it.
export function endpointRefusal(o: { run: { modelProvider?: unknown } | undefined | null; projectChatProvider?: unknown }): string | null {
  if (!o.run) return 'Evani.App has no record of that helper’s start'
  if (o.run.modelProvider) return 'it runs on a model provider of your own (its own address), whose answers can name any model'
  if (o.projectChatProvider) return 'this project runs on a model provider of your own (its own address), whose answers can name any model'
  return null
}

export function createReviewSeen(d: ReviewSeenDeps) {
  let mem: Stored | null = null
  const st = (): Stored => {
    if (!mem) {
      let raw: unknown = null
      try {
        raw = d.load()
      } catch (e) {
        d.log?.(`[commons] couldn’t read the reviews Evani.App saw: ${plain(e)}`)
      }
      mem = readStored(raw)
    }
    return mem
  }
  const persist = () => {
    const s = st()
    const keys = Object.keys(s.items)
    if (keys.length > MAX_RECORDS) {
      keys.sort((a, b) => s.items[a].at - s.items[b].at)
      for (const k of keys.slice(0, keys.length - MAX_RECORDS)) delete s.items[k]
    }
    const cols = Object.keys(s.authors)
    if (cols.length > MAX_RECORDS) for (const k of cols.slice(0, cols.length - MAX_RECORDS)) delete s.authors[k]
    try {
      d.save(s)
    } catch (e) {
      d.log?.(`[commons] couldn’t save the review Evani.App saw: ${plain(e)}`)
    }
  }
  const lineOf = (projectId: string, who: string): Set<string> => {
    const out = new Set([who])
    try {
      for (const x of d.lineage?.(projectId, who) ?? []) if (typeof x === 'string' && x) out.add(x)
    } catch {
      // its own id only
    }
    return out
  }
  // The helper (or a run of its line) posted a round of that column: its thread, else null.
  function authorIn(projectId: string, tabId: string, column: number | null, who: string): string | null {
    if (column === null) return null
    const a = st().authors[colKey(projectId, tabId, column)]
    if (!a) return null
    const line = lineOf(projectId, who)
    return a.threads.find((t) => t !== UNKNOWN_AUTHOR && (line.has(t) || lineOf(projectId, t).has(who))) ?? null
  }

  // At the call, before the tab runs it. A review or re-score: who and the model, or why it is refused. A round: who posted it
  // (no model needed; a call Evani.App can't tie to one helper is recorded as nobody's, so its rounds' author stays unknown).
  async function attest(x: { projectId: string; tabId: string; action: string; who: string; sure: boolean; args: Record<string, unknown> }): Promise<{ refuse: string } | { seen: ReviewSeen } | { author: string } | null> {
    const helper = x.sure && THREAD_RE.test(x.who) && !NOT_A_HELPER.has(x.who)
    if (x.action === ROUND_ACTION) return { author: helper ? x.who : UNKNOWN_AUTHOR }
    const lead = `Not taken: Evani.App records the model of every ${x.action} from its own record of the session that posts it`
    if (!helper) return { refuse: `${lead}, and it couldn’t tie this call to one helper’s own session${x.who === 'orchestrator' && x.sure ? ' (the orchestrator’s chat isn’t a reviewer helper)' : ''}. Nothing was recorded. The column’s reviewer helper posts its own review.` }
    let unsure: string | null
    try {
      unsure = d.lineUnsure ? d.lineUnsure(x.projectId, x.who) : null
    } catch (e) {
      unsure = plain(e)
    }
    if (unsure) return { refuse: `Not taken: a review must come from a helper whose line Evani.App can show is independent of the column’s author, and ${unsure}. Nothing was recorded. A reviewer helper the tab starts, or one the orchestrator starts, posts it.` }
    const column = intOf(x.args.column)
    const author = authorIn(x.projectId, x.tabId, column, x.who)
    if (author) return { refuse: `Not taken: ${author === x.who ? 'you posted' : `you carry on (or are carried on by) ${author}, which posted`} rounds of column ${column}, and a column’s author never scores it (it wouldn’t be an independent review). Nothing was recorded; the column’s own reviewer scores it.` }
    let m: { model: string; provider: ReviewProvider } | { why: string }
    try {
      m = await d.callerModel(x.projectId, x.who)
    } catch (e) {
      m = { why: plain(e) }
    }
    if ('why' in m) return { refuse: `${lead}, and it couldn’t establish which model you run on (${m.why}). Nothing was recorded; it never guesses one.` }
    if (!parseReviewerModel(m.model)) return { refuse: `${lead}, and its record names “${String(m.model).slice(0, 60)}”, which isn’t an exact model id. Nothing was recorded.` }
    const typed = typeof x.args.reviewer_model === 'string' ? x.args.reviewer_model.trim() : ''
    if (typed && modelsDisagree(m.model, typed))
      return { refuse: `Not taken: you gave reviewer_model “${typed.slice(0, 60)}”, but Evani.App’s own record of your session says it runs ${m.model}. Nothing was recorded; post it again with your real model.` }
    return { seen: { thread: x.who, model: m.model, provider: m.provider } }
  }

  // After the tab took the call: only what its answer reports it took, for the column the call named.
  function record(x: { projectId: string; tabId: string; action: string; args: Record<string, unknown>; seen?: ReviewSeen; author?: string; answer: unknown }): void {
    const a = obj(x.answer)
    const column = intOf(x.args.column)
    if (!a || a.ok !== true || column === null) return
    if (x.action === ROUND_ACTION && x.author) {
      const p = obj(a.posted)
      const round = intOf(p?.round)
      if (!p || intOf(p.column) !== column || round === null) return
      const k = colKey(x.projectId, x.tabId, column)
      const c = (st().authors[k] ??= { threads: [], rounds: {} })
      if (x.author !== UNKNOWN_AUTHOR && !c.threads.includes(x.author)) c.threads.push(x.author)
      c.rounds[String(round)] = x.author
      ;(c.postedAt ??= {})[String(round)] = d.now()
      // A round posted again (the same number) is a new round: no review Evani.App saw of the earlier one counts for it.
      const prefix = `${x.projectId}\n${x.tabId}\n`
      for (const [rk, rec] of Object.entries(st().items)) if (rk.startsWith(prefix) && rec.column === column && rec.round === round) delete st().items[rk]
      persist()
      return
    }
    if (!x.seen || !REVIEW_SEEN_ACTIONS.has(x.action)) return
    const r = obj(a.reviewed)
    const round = intOf(r?.round)
    const item = typeof r?.item === 'string' && ITEM_RE.test(r.item) ? r.item : null
    if (!r || intOf(r.column) !== column || round === null || !item) return // a scoring check, an earlier pass, an older tab: nothing
    const score = typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : null
    const key = reviewKey(x.projectId, x.tabId, item, column, round, x.seen.thread)
    const was = st().items[key]
    const roundAt = st().authors[colKey(x.projectId, x.tabId, column)]?.postedAt?.[String(round)] ?? null
    // Every score that helper gave that round (its review, then a re-score): a send carries one of them.
    const same = !!was && was.model === x.seen.model && (was.roundAt ?? null) === roundAt
    const scores = [...new Set([...(same && Array.isArray(was.scores) ? was.scores : []), ...(score === null ? [] : [score])])].slice(-8)
    st().items[key] = { ...x.seen, action: x.action, item, column, round, roundAt, score, scores, at: d.now() }
    persist()
  }

  // At a send: the review of that item's round (in that column, when the package names it) by that helper, as Evani.App saw the
  // tab take it, with what it knows of the round's author (the helper Evani.App saw post it: null when it saw none or couldn't
  // tie the post to one helper; and whether the reviewer is of its line). null when it saw no review, when the column isn't named
  // and more than one column has one, or when the round was posted again after that review.
  function lookup(projectId: string, tabId: string, item: string, thread: string, round: number | null, column: number | null = null): (ReviewSeenRecord & { author: string | null; selfReview: boolean }) | null {
    if (round === null || !THREAD_RE.test(thread)) return null
    let rec: ReviewSeenRecord | undefined
    if (column !== null) rec = st().items[reviewKey(projectId, tabId, item, column, round, thread)]
    else {
      const all = Object.values(st().items).filter((r) => r.item === item && r.round === round && r.thread === thread && st().items[reviewKey(projectId, tabId, item, r.column, round, thread)] === r)
      if (all.length !== 1) return null
      rec = all[0]
    }
    if (!rec) return null
    const a = st().authors[colKey(projectId, tabId, rec.column)]
    if ((a?.postedAt?.[String(round)] ?? null) !== (rec.roundAt ?? null)) return null
    const by = a?.rounds[String(round)] ?? null
    const author = by && by !== UNKNOWN_AUTHOR ? by : null
    return { ...rec, author, selfReview: !!authorIn(projectId, tabId, rec.column, thread) }
  }

  return { attest, record, lookup }
}

export type ReviewSeenDesk = ReturnType<typeof createReviewSeen>
