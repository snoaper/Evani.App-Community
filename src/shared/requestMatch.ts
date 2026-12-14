// Which user request a task serves, from words alone (Threads grouping, src/shared/promptGroups.ts,
// and the launch binding, src/main/promptEngineer.ts). A task description shares its distinctive
// words with the request it was started for ("Windows and macOS release readiness check" and
// "start the release check"); a series started together shares its leading words ("Cloud model
// tool test: kimi-k3"). Two shared words is the evidence threshold; a tie never moves anything.

const STOP = new Set(`a an the and or but nor to of in on onto into for with without by at from as is are be been being was were am
it its it's this that these those there here then than so if else when where which who whom whose what why how
i me my mine we us our ours you your yours they them their he him his she her
do does did done doing don't doesn't didn't not no yes yeah ok okay please thanks just also only even still too very really
all any every each some one ones other others another more most much many lot lots few
can can't cannot could would should will won't shall may might must have has had having get gets got getting
make makes made making add adds added adding fix fixes fixed fixing new use uses used using like want wanna need needs needed
thing things stuff way go goes going went say says said tell think thought sure let lets let's now up out off over under about again
mean know see look ask asked etc via per`.split(/\s+/).filter(Boolean))

const stem = (word: string): string => {
  let w = word
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  if (w.length > 3 && /([bcdfgklmnprtz])\1$/.test(w)) w = w.slice(0, -1)
  return w
}

function wordsOf(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().replace(/[’']/g, "'").split(/[^a-z0-9']+/)) {
    const word = raw.replace(/^'+|'+$/g, '')
    if (word.length < 2 || /^\d+$/.test(word) || STOP.has(word)) continue
    const s = stem(word.replace(/'s$/, ''))
    if (s.length >= 2 && !STOP.has(s)) out.add(s)
  }
  return out
}

// The same texts are matched over and over (every pair of tasks, each time the Threads groups are
// worked out, several times a second on a busy day): each text's words are worked out once and
// kept, up to WORDS_KEPT texts (lag fix, 2026-10-22).
const WORDS_KEPT = 5000
const wordsKept = new Map<string, ReadonlySet<string>>()
const seriesKept = new Map<string, string | undefined>()
const keep = <V>(map: Map<string, V>, key: string, value: V): V => {
  if (map.size >= WORDS_KEPT) map.clear()
  map.set(key, value)
  return value
}

// The distinctive words of a text, read-only and shared: don't change the set (matchWords gives a copy).
export function cachedWords(text: string | null | undefined): ReadonlySet<string> {
  const key = String(text ?? '').slice(0, 4000)
  return wordsKept.get(key) ?? keep(wordsKept, key, wordsOf(key))
}

// The distinctive words of a text: lower case, simple stems, no common words or bare numbers.
export function matchWords(text: string | null | undefined): Set<string> {
  return new Set(cachedWords(text))
}

export const sharedWords = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let n = 0
  for (const w of a) if (b.has(w)) n++
  return n
}

// How much of the user's own words says what a request is about: its opening. A pasted handover,
// log or report below it shares two words with almost any task, so a 7,700-character handover
// drew an unrelated helper into its row (2026-10-23: "Faster, fail-safe update pipeline: build
// while the old app keeps running" matched it on safe, build, while, app, keep and run).
export const REQUEST_MATCH_CHARS = 1000

// What a request is about: the confirmed brief's title, a short title, and the opening of the user's own words.
export function requestMatchText(r: { text?: string; briefTitle?: string; title?: string }): string {
  const text = r.text ?? ''
  const briefTitle = r.briefTitle ?? text.match(/Confirmed brief \(([^)\n]{1,200})\)/)?.[1]
  const original = text.match(/<original>\s*([\s\S]{0,3000}?)\s*<\/original>/)?.[1]
  return [briefTitle, r.title, (original ?? text).slice(0, REQUEST_MATCH_CHARS)].filter(Boolean).join('\n')
}

// The words before a task's colon ("Faster, fail-safe update pipeline: build …"): the piece of work it is part of.
export function taskLead(task: string | null | undefined): string | undefined {
  return String(task ?? '').match(/^([^:\n]{3,80}):\s*\S/)?.[1]
}

// The leading words of a numbered or named series ("Cloud model tool test: glm-5-3-flash"): at
// least two distinctive words before a colon, so "Fix: …" alone is no series.
export function seriesKey(task: string | null | undefined): string | undefined {
  const text = String(task ?? '')
  if (seriesKept.has(text)) return seriesKept.get(text)
  const lead = text.match(/^([^:\n]{3,80}):\s*\S/)?.[1]
  const words = lead ? [...cachedWords(lead)] : []
  return keep(seriesKept, text, words.length >= 2 ? words.join(' ') : undefined)
}

export const MIN_SHARED = 2

// Two tasks of one piece of work: the same series, or two distinctive words in common.
export function relatedTasks(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = seriesKey(a)
  if (ka && ka === seriesKey(b)) return true
  return sharedWords(cachedWords(a), cachedWords(b)) >= MIN_SHARED
}

// Words that only say "go on with it" ("Carry on", "Finish the rest", "Resume the handover").
const CARRY = new Set(['carry', 'continue', 'continu', 'continuation', 'resume', 'resum', 'pick', 'back', 'remain', 'rest', 'handover', 'hand', 'take', 'part', 'finish',
  'wrap', 'complete', 'complet', 'task', 'work', 'job', 'step', 'previou', 'earlier', 'last', 'left', 'where', 'same', 'retry', 'restart'])
// A fresh worker taken for the carry-on of a thread: the same task, a name that only says "carry on",
// or at least one distinctive word in common. A brand-new task with nothing in common is a new
// thread, not that thread's carry-on.
export function sameTaskCarryOn(task: string | null | undefined, before: string | null | undefined): boolean {
  const a = String(task ?? '').trim(), b = String(before ?? '').trim()
  if (!a || !b || a === b) return true
  const wa = new Set([...matchWords(a)].filter(w => !CARRY.has(w))), wb = matchWords(b)
  return !wa.size || !wb.size || sharedWords(wa, wb) >= 1
}

export interface RequestCandidate<K> { key: K; words: ReadonlySet<string> }
// The candidate a task (its words) serves better than `own` (the request it is filed under now):
// at least MIN_SHARED shared words and strictly more than `own` shares. Ties keep it where it is;
// among equal candidates the earlier-listed one wins (callers list the most likely first).
export function betterRequest<K>(words: ReadonlySet<string> | ReadonlySet<string>[], own: ReadonlySet<string>, candidates: readonly RequestCandidate<K>[]): K | undefined {
  const sets = Array.isArray(words) ? words : [words]
  const score = (target: ReadonlySet<string>) => Math.max(0, ...sets.map(s => sharedWords(s, target)))
  const floor = Math.max(MIN_SHARED, score(own) + 1)
  let best: { key: K; n: number } | undefined
  for (const c of candidates) {
    const n = score(c.words)
    if (n >= floor && (!best || n > best.n)) best = { key: c.key, n }
  }
  return best?.key
}
