// Topics: what each job is about, so the Threads tab groups jobs by subject rather than by the
// orchestrator conversation that happened to start them.
//
// Before this, a group was every job filed under one user request (promptGroups.ts): a job takes the
// request that was active in the orchestrator's turn when it started (activity.ts SubagentStart,
// completionRequestBridge.ts submittedRequestForJob), so one long orchestrator conversation that
// starts follow-ups, checks and unrelated work put them all under one heading, titled with its
// first job's task (promptSmartTitle.ts displayTitle).
//
// Now each job has a topic: a short feature-area or workstream name ("Live Stream", "Browser",
// "App updates"). The orchestrator names it when it starts the job (a "Topic: <name>" line in the
// brief, or run_worker_on_account's topic input), reusing an open topic when the job belongs to one.
// Without one it is inferred: follow-up wording ("part N", "review", "QQ", "check", "confirm",
// "(redo)", "carry on") is set aside and the job joins the open topic its subject matches; a job
// matching nothing is a topic, and a row, of its own. A carried-on thread keeps its topic.
//
// Display only: the request each job was filed under, its delivery stages, QQ gates and help notices
// are untouched (promptGroups.ts and promptStagesRuntimeCore.ts still group by request).
import type { AgentRun, Settings } from './types'
import type { ThreadGroup } from './threadChain'
import { promptGroups, promptKey, promptTitle, type PromptGroup } from './promptGroups'
import { isTabParentRequest } from './tabParent'
import type { SentMessageView } from './sentMessageEdits'

// How a job's saved topic was set: named by the orchestrator in the brief (or the tool's topic
// input), carried on from the thread it continues, inferred when it started, or by the one-off
// re-sort of threads saved before topics existed (activity.ts load; remove those to undo it).
export type TopicFrom = 'brief' | 'carried' | 'inferred' | 'resort'
// Room for a descriptive name of about four to six words. Only a ceiling: a shorter name is never refused.
export const TOPIC_MAX_CHARS = 60
// A topic with a job active or ended within this long is open: new jobs may join it.
export const OPEN_TOPIC_MS = 24 * 3600_000

// A topic as saved and shown: one line, no quotes or markdown, at most TOPIC_MAX_CHARS.
export function cleanTopic(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const t = raw.replace(/\s+/g, ' ').replace(/^[\s"'“”‘’`*_#>\-–—]+/, '').replace(/[\s"'“”‘’`*_.,;:!?\-–—]+$/, '').trim()
  if (!t || /[<>{}]/.test(t)) return undefined
  return t.length > TOPIC_MAX_CHARS ? t.slice(0, TOPIC_MAX_CHARS).trimEnd() : t
}

// "Topic: Live Stream" on a line of its own in a worker's brief.
export function topicFromBrief(prompt: unknown): string | undefined {
  if (typeof prompt !== 'string') return undefined
  const m = /^[ \t>*_-]*topic[ \t*_]*:[ \t]*(.+)$/im.exec(prompt)
  return cleanTopic(m?.[1])
}

// run_worker_on_account's topic input becomes the same line at the top of the brief.
export function withTopicLine(prompt: string, topic: unknown): string {
  const t = cleanTopic(topic)
  if (!t || topicFromBrief(prompt)) return prompt
  return `Topic: ${t}\n\n${prompt}`
}

// ---- Words ----

interface Tok { norm: string; text: string }
const STOP = new Set(('a an the and or of on in into onto for to from with without after before about by at as is are be was it its this that these those then than so via vs per ' +
  'new old again all any some our your my their there here what why how when where which who while though also just only not no yes now still ' +
  'app apps evani evani.app thing things stuff work job task').split(' '))
const STATE = new Set('failed failing fail broken stuck flaky wrong bad missing'.split(' '))
// Follow-up wording: never what a job is about, only how it relates to the one it follows.
const FOLLOW = new Set(('review re-review rereview qq check re-check recheck confirm verify verification redo re-do retry rerun re-run retest re-test ' +
  'follow-up followup continue continuation carry finish part round phase pass step').split(' '))
// Leading words that describe the action, not the subject ("Fix …", "Security review: …").
const LEAD = new Set(('fix add make build create implement improve investigate research write remove delete show hide move rename refactor tidy clean ' +
  'set setup look find debug diagnose run try use start stop get port migrate wire hook test security code final quick full independent second another ' +
  'fresh deep proper small').split(' '))
const SERIES = new Set(['part', 'round', 'phase', 'pass', 'step'])
const NUMBER = /^#?\d+[a-z]?$/

function tokens(text: string): Tok[] {
  return text.split(/[\s/,;:!?()[\]{}"“”‘’`*|+=…]+/).flatMap((raw) => {
    const t = raw.replace(/^['.\-–—]+|['.\-–—]+$/g, '')
    if (!t) return []
    let norm = t.toLowerCase().replace(/'s$/, '')
    if (!STOP.has(norm)) {
      if (norm.length > 4 && norm.endsWith('ies')) norm = `${norm.slice(0, -3)}y`
      else if (norm.length > 3 && norm.endsWith('s') && !norm.endsWith('ss')) norm = norm.slice(0, -1)
    }
    return [{ norm, text: t }]
  })
}
const meaningful = (t: Tok) => !STOP.has(t.norm) && !STATE.has(t.norm) && !FOLLOW.has(t.norm) && !NUMBER.test(t.norm)

// The words of one part of a title, without "part N" and without the leading action words.
function subjectTokens(text: string): Tok[] {
  const all = tokens(text)
  const t = all.filter((x, i) => !(SERIES.has(x.norm) && NUMBER.test(all[i + 1]?.norm ?? '')) && !(NUMBER.test(x.norm) && SERIES.has(all[i - 1]?.norm ?? '')))
  while (t.length && (!meaningful(t[0]) || LEAD.has(t[0].norm))) t.shift()
  return t
}

// What a job is about, from its title: the lead before a colon ("Live Stream part 11: fix the
// findings" is about Live Stream) unless the lead is only follow-up wording ("Review: Live Stream
// tab code"), then what follows it; a title without a colon is read whole.
export function subjectOf(task: string | undefined): Tok[] {
  const line = (task ?? '').replace(/\s+/g, ' ').trim()
  const colon = line.search(/:\s/)
  if (colon > 0 && colon <= 70) {
    const lead = subjectTokens(line.slice(0, colon))
    if (lead.some(meaningful)) return lead
    return subjectTokens(line.slice(colon + 1))
  }
  return subjectTokens(line)
}

// Follow-up wording: a review, QQ check, check or confirmation, "part N", a redo or a carry-on.
export function isFollowUp(task: string | undefined): boolean {
  return /\b(?:part|round|phase)\s*#?\d+\b|\b(?:review|qq|re-?check|check|confirm|verif\w*|re-?do|retry|re-?run|re-?test|carry(?:ing)?\s+on|continu\w*|follow[- ]?up)\b/i.test(task ?? '')
}

const keyWords = (toks: Tok[]) => [...new Set(toks.filter(meaningful).map((t) => t.norm))]
// Topic names compare by their meaningful words: "App updates" and "update" are one topic.
export const topicKey = (name: string): string => keyWords(tokens(name)).join(' ') || name.toLowerCase().replace(/\s+/g, ' ').trim()

// A short name from a subject: its first three words, without trailing filler or numbers.
function nameFrom(toks: Tok[]): string {
  let t = toks.slice(0, 3)
  while (t.length && (!meaningful(t[t.length - 1]) || NUMBER.test(t[t.length - 1].norm))) t = t.slice(0, -1)
  const s = t.map((x) => x.text).join(' ')
  return s ? s[0].toUpperCase() + s.slice(1) : ''
}

// ---- Assigning topics ----

type TopicRun = Pick<AgentRun, 'id' | 'task' | 'startedAt' | 'endedAt'> & { worker?: string; topic?: string; topicFrom?: TopicFrom; topicTitle?: string; topicTitleAt?: number }
export interface TopicEntry {
  key: string
  name: string // what the group's heading shows: the title set for it, else its base name
  base: string // the topic's own name (what its jobs saved): its identity, whatever the heading shows
  title?: string // a clearer heading the orchestrator set (thread_edit group_title): the latest one
  titles: { title: string; at: number }[]
  lastAt: number // its latest job start or end (a running job: now)
  subjects: Tok[][] // each member job's subject
  saved: { name: string; explicit: boolean; at: number }[]
}

// The saved topic of a thread: its first worker's that has one (a carry-on keeps it anyway).
function savedTopic(t: ThreadGroup<TopicRun>): { name: string; explicit: boolean } | undefined {
  for (const s of t.segments) {
    const name = cleanTopic(s.topic)
    if (name) return { name, explicit: s.topicFrom !== 'inferred' && s.topicFrom !== 'resort' }
  }
  return undefined
}

// How well a job's subject fits a topic: all of the topic's name words in it, else a member whose
// subject starts with the same word or shares two words with it. 0: no fit.
// Each subject's and name's words, worked out once (the Threads tab regroups on every redraw).
const subjectWords = new WeakMap<Tok[], { first?: string; words: string[] }>()
const wordsOfSubject = (s: Tok[]) => {
  let w = subjectWords.get(s)
  if (!w) subjectWords.set(s, (w = { first: s.find(meaningful)?.norm, words: keyWords(s) }))
  return w
}
const nameWords = new Map<string, string[]>()
const wordsOfName = (name: string) => {
  let w = nameWords.get(name)
  if (!w) {
    if (nameWords.size > 2000) nameWords.clear()
    nameWords.set(name, (w = keyWords(tokens(name))))
  }
  return w
}
function fit(e: TopicEntry, subject: Tok[]): number {
  const own = wordsOfSubject(subject)
  if (!own.words.length) return 0
  const words = new Set(own.words)
  let best = 0
  for (const s of e.saved) {
    const n = wordsOfName(s.name)
    if (n.length && n.every((w) => words.has(w))) best = Math.max(best, 100 + n.length)
  }
  return Math.max(best, memberFit(e.subjects, subject))
}
// How well a job's subject fits a set of member jobs: a member whose subject starts with the same
// word (50 and up) or shares two words with it. 0: no fit.
function memberFit(members: readonly Tok[][], subject: Tok[]): number {
  const own = wordsOfSubject(subject)
  if (!own.words.length) return 0
  const words = new Set(own.words)
  let best = 0
  for (const m of members) {
    const mw = wordsOfSubject(m)
    const shared = mw.words.filter((w) => words.has(w)).length
    if (own.first && mw.first === own.first) best = Math.max(best, 50 + shared)
    else if (shared >= 2) best = Math.max(best, shared)
  }
  return best
}

// The heading: the orchestrator's latest name for it; else the words its jobs' subjects start with
// ("Browser tabs …" and "Browser download …": "Browser"); else the name saved for it.
function nameOf(e: TopicEntry): string {
  const explicit = e.saved.filter((s) => s.explicit).sort((a, b) => b.at - a.at)[0]
  if (explicit) return explicit.name
  const [first, ...rest] = e.subjects.filter((s) => s.length)
  if (first) {
    let n = 0
    while (n < first.length && rest.every((s) => s[n]?.norm === first[n].norm)) n++
    const lead = nameFrom(first.slice(0, n))
    if (lead) return lead
  }
  return e.saved[0]?.name ?? (first ? nameFrom(first) : '')
}

const rootTask = (t: ThreadGroup<TopicRun>): string | undefined => {
  const r = t.segments[0]
  return r.task && r.task.trim() !== r.worker ? r.task : undefined
}
const subjects = new Map<string, Tok[]>()
const cachedSubject = (task: string | undefined): Tok[] => {
  const k = task ?? ''
  let s = subjects.get(k)
  if (!s) {
    if (subjects.size > 2000) subjects.clear()
    subjects.set(k, (s = subjectOf(k)))
  }
  return s
}

// Every thread's topic, worked out in the order the threads started (so a job can only join a topic
// that was open when it started). Keyed by thread id.
export function assignTopics<R extends TopicRun>(threads: readonly ThreadGroup<R>[], now: number): Map<string, TopicEntry> {
  const entries: TopicEntry[] = []
  const byKey = new Map<string, TopicEntry>()
  const out = new Map<string, TopicEntry>()
  const order = [...threads].sort((a, b) => a.segments[0].startedAt - b.segments[0].startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const t of order) {
    const start = t.segments[0].startedAt
    const subject = cachedSubject(rootTask(t))
    const saved = savedTopic(t)
    let entry: TopicEntry | undefined
    if (saved) {
      const k = topicKey(saved.name)
      entry = byKey.get(k)
      if (!entry) { entry = { key: k, name: '', base: '', titles: [], lastAt: start, subjects: [], saved: [] }; entries.push(entry); byKey.set(k, entry) }
      entry.saved.push({ ...saved, at: start })
    } else {
      let best = 0
      for (const e of entries) {
        if (e.lastAt < start - OPEN_TOPIC_MS) continue
        const f = fit(e, subject)
        if (f > best || (f === best && f > 0 && entry && e.lastAt > entry.lastAt)) { best = f; entry = e }
      }
      if (!best) entry = undefined
      if (!entry) { entry = { key: `job:${t.id}`, name: '', base: '', titles: [], lastAt: start, subjects: [], saved: [] }; entries.push(entry) }
    }
    entry.subjects.push(subject)
    for (const s of t.segments) {
      const title = cleanTopic(s.topicTitle)
      if (title) entry.titles.push({ title, at: s.topicTitleAt ?? start })
    }
    const head = t.segments[t.segments.length - 1]
    entry.lastAt = Math.max(entry.lastAt, start, ...t.segments.map((s) => s.endedAt ?? (s === head ? now : s.startedAt)))
    out.set(t.id, entry)
  }
  for (const e of entries) {
    e.base = nameOf(e)
    e.title = [...e.titles].sort((a, b) => b.at - a.at)[0]?.title
    e.name = e.title ?? e.base
  }
  return out
}

// Topics with work active or ended within OPEN_TOPIC_MS, latest first: the orchestrator's choice list.
export function openTopics<R extends TopicRun>(threads: readonly ThreadGroup<R>[], now: number, max = 12): string[] {
  const seen = new Set<TopicEntry>()
  return [...assignTopics(threads, now).values()]
    .filter((e) => (seen.has(e) ? false : (seen.add(e), e.base && e.lastAt >= now - OPEN_TOPIC_MS)))
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, max)
    .map((e) => e.base) // the topic's own name, which a follow-up repeats to join it (not a heading set for it)
}

// The topic a job gets as it starts (activity.ts SubagentStart): the brief's "Topic:" line, else the
// thread it carries on, else the open topic it fits (or a new one named from its title). `threads`
// already includes the new job's own thread.
export function startTopic<R extends TopicRun>(o: { prompt?: string; before?: TopicRun; threadId: string; threads: readonly ThreadGroup<R>[]; now: number }): { topic: string; topicFrom: TopicFrom } | undefined {
  const named = topicFromBrief(o.prompt)
  if (named) return { topic: named, topicFrom: 'brief' }
  const carried = cleanTopic(o.before?.topic)
  if (carried) return { topic: carried, topicFrom: 'carried' }
  const e = assignTopics(o.threads, o.now).get(o.threadId)
  // The saved name is its identity: the one its other jobs saved, else its heading now.
  // (Never its set heading: that is only what the group shows.)
  const name = cleanTopic(e?.saved[0]?.name ?? e?.base)
  return name ? { topic: name, topicFrom: 'inferred' } : undefined
}

// The one-off re-sort of threads saved before topics (activity.ts load): each thread without one
// gets its inferred topic, saved alongside as topicFrom 'resort'. The request and thread links stay
// as they were; removing the 'resort' topics puts every thread back exactly as it was.
export function resortTopics<R extends TopicRun>(threads: readonly ThreadGroup<R>[], now: number): number {
  if (threads.every((t) => t.segments.every((s) => cleanTopic(s.topic)))) return 0
  const topics = assignTopics(threads, now)
  let n = 0
  for (const t of threads) {
    const name = cleanTopic(topics.get(t.id)?.saved[0]?.name ?? topics.get(t.id)?.base)
    if (!name) continue
    for (const s of t.segments) {
      if (cleanTopic(s.topic)) continue
      s.topic = name
      s.topicFrom = 'resort'
      n++
    }
  }
  return n
}

// ---- The Threads tab's groups ----

// The request groups (promptGroups.ts), regrouped by topic for display. A request's jobs on other
// topics are set apart as groups of their own (split: its stages, cards and archive stay the
// request's), and such a group joins another group on the same topic whose work is recent. Each
// group's heading is its topic. Groups without a request (legacy rows) are left as they are.
export function topicGroups(groups: PromptGroup[], now: number): PromptGroup[] {
  const topics = assignTopics(groups.flatMap((g) => g.threads), now)
  const entryOf = (t: ThreadGroup<AgentRun>) => topics.get(t.id)!
  const first = (ts: ThreadGroup<AgentRun>[]) => ts.reduce((a, b) => (b.segments[0].startedAt < a.segments[0].startedAt ? b : a))
  const lastAt = (ts: ThreadGroup<AgentRun>[]) => Math.max(...ts.flatMap((t) => t.segments.map((s) => s.endedAt ?? now)))
  const out: PromptGroup[] = []
  const parts: PromptGroup[] = []
  const topicOf = new Map<PromptGroup, TopicEntry>()
  const named = (g: PromptGroup, e: TopicEntry): PromptGroup => {
    const shown = e.name ? { ...g, topic: e.name } : { ...g }
    topicOf.set(shown, e)
    return shown
  }
  for (const g of groups) {
    if (!g.request || !g.threads.length) { out.push(g); continue }
    // A custom tab's own parent row (tabParent.ts) is one column: shown whole under its title, never split by topic and
    // never joined by another group's jobs.
    if (isTabParentRequest(g.request)) { out.push({ ...g, topic: promptTitle(g.request.text) }); continue }
    const by = new Map<TopicEntry, ThreadGroup<AgentRun>[]>()
    for (const t of g.threads) by.set(entryOf(t), [...(by.get(entryOf(t)) ?? []), t])
    // The request keeps the topic of the job it started first (the one its title came from).
    const home = entryOf(first(g.threads))
    // Its jobs set apart below show in rows of their own: this row's stages don't wait on them (promptGroups.ts rowStages).
    const apart = g.threads.filter((t) => entryOf(t) !== home).flatMap((t) => t.segments.map((s) => s.id))
    out.push(named({ ...g, threads: by.get(home)!, ...(apart.length ? { apart: [...(g.apart ?? []), ...apart] } : {}) }, home))
    for (const [e, ts] of by) {
      if (e === home) continue
      const part = named({ id: `topic:${first(ts).id}`, request: g.request, threads: ts, split: true }, e)
      out.push(part)
      parts.push(part)
    }
  }
  // A set-apart group joins a group on its topic whose work is near it in time (within OPEN_TOPIC_MS on
  // either side: today's group never takes in a job from days before, as one wide topic like "Update"
  // spans weeks). Among those, the group whose jobs' subjects fit it best ("Update: confirm …" joins the
  // "Update: install …" jobs, not a research on update speed that shares only the word: 2026-10-23,
  // two unrelated finished update jobs sat with that day's speed-up helpers); then a request's own
  // group, then the latest.
  const gone = new Set<PromptGroup>()
  const firstAt = (ts: ThreadGroup<AgentRun>[]) => Math.min(...ts.map((t) => t.segments[0].startedAt))
  const subjectsOf = (ts: ThreadGroup<AgentRun>[]) => ts.map((t) => cachedSubject(rootTask(t)))
  // A row whose every job is archived takes in no job that isn't: joined there, the newcomer's work pulled the whole
  // row, its archived jobs with it, back out of Archived (owner's report 2026-11-07: archived jobs "come back").
  const allArchived = (ts: ThreadGroup<AgentRun>[]) => ts.length > 0 && ts.every((t) => !!t.head.archived)
  for (const p of parts) {
    const e = topicOf.get(p)!
    const from = firstAt(p.threads) - OPEN_TOPIC_MS, until = lastAt(p.threads) + OPEN_TOPIC_MS
    const own = subjectsOf(p.threads)
    const score = (q: PromptGroup) => { const members = subjectsOf(q.threads); return Math.max(0, ...own.map((s) => memberFit(members, s))) }
    const pArchived = allArchived(p.threads)
    let to: PromptGroup | undefined
    let toScore = 0
    for (const q of out) {
      if (q === p || gone.has(q) || topicOf.get(q) !== e || lastAt(q.threads) < from || firstAt(q.threads) > until) continue
      if (!pArchived && allArchived(q.threads)) continue
      const n = score(q)
      if (!to || n > toScore || (n === toScore && ((!!to.split && !q.split) || (!!to.split === !!q.split && lastAt(q.threads) > lastAt(to.threads))))) { to = q; toScore = n }
    }
    if (!to) continue
    to.threads = [...to.threads, ...p.threads]
    // Another request's jobs: shown here, never held by this request's own stages (promptGroups.ts ownSubmission).
    if (!to.request || !p.request || promptKey(to.request) !== promptKey(p.request)) to.guests = [...(to.guests ?? []), ...p.threads.map((t) => t.id)]
    gone.add(p)
  }
  const shown = out.filter((g) => !gone.has(g))
  // A short heading ("Update") is worked out afresh from what each group's tasks are about, unless the
  // orchestrator set one. Only the displayed title changes: members, ids and topic keys stay.
  const taken = new Set(shown.map((g) => (g.topic ?? '').toLowerCase()))
  const retitle = (g: PromptGroup, loose: boolean): void => {
    const e = topicOf.get(g)
    if (!e || e.title || !g.topic || !isShortTitle(g.topic) || g.threads.length < 2) return
    const title = deriveGroupTitle(g.threads.map((t) => rootTask(t) ?? t.segments[0].task), g.topic, taken, loose)
    if (!title) return
    taken.add(title.toLowerCase())
    g.topic = title
  }
  for (const g of shown) retitle(g, false)
  // Two groups still sharing one heading ("Update" and "Update") must differ: the later ones take their
  // best-fitting task phrase even where fewer of their tasks agree.
  const count = new Map<string, number>()
  const multi = shown.filter((g) => g.threads.length > 1 && g.topic)
  for (const g of multi) count.set(g.topic!.toLowerCase(), (count.get(g.topic!.toLowerCase()) ?? 0) + 1)
  for (const g of multi) {
    const was = g.topic!.toLowerCase()
    if ((count.get(was) ?? 0) < 2) continue
    retitle(g, true)
    if (g.topic!.toLowerCase() !== was) count.set(was, count.get(was)! - 1)
  }
  return shown
}

// ---- Descriptive group titles ----

// Titles of about four to six plain words. Anything shorter is allowed; one to three words only
// count as "short" here, so topicGroups tries to work a clearer one out from the group's task titles.
export const TITLE_MIN_WORDS = 4
export const TITLE_MAX_WORDS = 6
export const isShortTitle = (name: string): boolean => name.trim().split(/\s+/).filter(Boolean).length < TITLE_MIN_WORDS

// Words that open a task title but say what is being done, not what it is about.
// Words a short title never ends on (it was cut off before the end of the phrase).
const TITLE_TRAIL = new Set(['using', 'under', 'instead', 'over', 'between', 'across', 'when', 'while', 'because', 'not', 'up', 'then', 'plus', 'if', 'since', 'so'])
const TITLE_SKIP = new Set([...STOP, ...LEAD, ...FOLLOW,
  'consolidate', 'standardise', 'standardize', 'enforce', 'keep', 'let', 'single', 'today', 'todays', 'archive', 'settle', 'close', 'deploy'])
const wordNorm = (w: string) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(/'s$/, '')

// What a task title is about, as a short phrase: its lead before a colon, else what follows the
// colon when the lead is too short; leading action words dropped; at most six words.
function phrasesOf(task: string, minWords: number): string[] {
  const line = task.replace(/\b(?:part|round|phase|pass|step)\s*#?\d+\b/gi, '').replace(/\s+/g, ' ').replace(/["“”`<>{}]/g, '').trim()
  const colon = line.search(/:\s/)
  const parts = colon > 0 && colon <= 70 ? [line.slice(0, colon), line.slice(colon + 1)] : [line]
  const out: string[] = []
  for (const part of parts) {
    const words = part.split(' ').filter(Boolean)
    while (words.length && TITLE_SKIP.has(wordNorm(words[0]))) words.shift()
    let w = words.slice(0, TITLE_MAX_WORDS)
    // Cut off mid-phrase ("… with the checked"): drop the dangling article and its word.
    if (words.length > w.length && w.length > 3 && /^(?:the|a|an|its|our|their|this|that|your)$/i.test(w[w.length - 2])) w = w.slice(0, -2)
    while (w.length && (TITLE_SKIP.has(wordNorm(w[w.length - 1])) || TITLE_TRAIL.has(wordNorm(w[w.length - 1])) || !wordNorm(w[w.length - 1]))) w = w.slice(0, -1)
    if (w.length) w[w.length - 1] = w[w.length - 1].replace(/[\s,;:.!?\-–—]+$/, '')
    const text = w.join(' ').replace(/\s*[(\[]$/, '')
    if (w.length >= minWords && text.length <= TOPIC_MAX_CHARS) { out.push(text[0].toUpperCase() + text.slice(1)); break }
  }
  return out
}

// A clearer heading for a group, from its tasks' titles: the phrase most of its tasks share words
// with (so a mixed-up group gets none), preferring ones that keep the old heading's words. Never
// one already in `taken` (two groups called "Update" end up with different headings). undefined:
// nothing good enough, so the old heading stays.
export function deriveGroupTitle(tasks: readonly (string | undefined)[], old: string, taken: ReadonlySet<string> = new Set(), loose = false): string | undefined {
  const list = tasks.map((t) => (t ?? '').trim()).filter(Boolean)
  const n = list.length
  if (n < 2) return undefined
  const words = list.map((t) => new Set(keyWords(tokens(t))))
  const oldWords = keyWords(tokens(old))
  const cands: { text: string; score: number }[] = []
  list.forEach((t, i) => {
    for (const text of phrasesOf(t, loose ? 3 : TITLE_MIN_WORDS)) {
      const keys = keyWords(tokens(text))
      if (!keys.length) continue
      const need = Math.min(2, keys.length)
      const support = words.filter((ws) => keys.filter((k) => ws.has(k)).length >= need).length
      if (support < (loose ? 1 : Math.max(2, Math.ceil(n / 2)))) continue
      const kept = oldWords.length ? oldWords.filter((k) => keys.includes(k)).length / oldWords.length : 0
      const wordCount = text.split(' ').length
      cands.push({ text, score: support * 10 + kept * 5 + (wordCount >= TITLE_MIN_WORDS ? 1 : 0) - i * 0.01 })
    }
  })
  cands.sort((a, b) => b.score - a.score)
  const same = old.trim().toLowerCase()
  return cands.find((c) => !taken.has(c.text.toLowerCase()) && c.text.toLowerCase() !== same)?.text
}

// The groups the Threads tab shows (and its Archive finds): by topic, or by request when switched back
// (Settings > App > Look, threadGrouping 'request').
export function shownPromptGroups(runs: AgentRun[], submissions: SentMessageView[], projectId: string, folder: string, grouping: Settings['threadGrouping'], now: number): PromptGroup[] {
  const groups = promptGroups(runs, submissions, projectId, folder)
  return grouping === 'request' ? groups : topicGroups(groups, now)
}

// The rule in the orchestrator's prompt (orchestrator.ts).
import { TOPIC_PROMPT_NOTE } from './bible/orchestration' // words: the Evani Bible
export { TOPIC_PROMPT_NOTE }

// The open topics, for the orchestrator's turn (only when they changed since its session last saw them).
export function freshTopicsLine(seen: Map<string, string>, project: string, session: string, names: readonly string[]): string | undefined {
  if (!names.length) return undefined
  const mark = `${session}\n${names.join('\n')}`
  if (seen.get(project) === mark) return undefined
  seen.set(project, mark)
  return `Open topics in the Threads tab (latest first): ${names.map((n) => `"${n}"`).join(', ')}. Start each new worker's brief with "Topic: <name>": one of these when the job belongs to it, or a new topic named in about four to six plain words (a descriptive heading, not one word).`
}
