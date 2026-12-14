// Voice control ("Hey Evani"): settings, the speech models, and the plain logic
// that turns what you said into an action. Everything here is pure (no
// runtime imports), so the main process, the UI, the speech worker and the
// Node tests (tests/voice.test.mjs) all share it.
//
//   findWake          "Hey Evani, in Gauntlet, add a pause menu" -> "in Gauntlet, add a pause menu"
//   endOfCommand      a trailing "send"/"go" ends the command, "cancel"/"never mind" drops it
//   parseVoiceCommand what to do: open a project or tab, say what's running, or send work
//   matchProject      fuzzy project names: "family macro" -> FamilyMacro
//   classifier*       the prompt and answer of the one cheap Haiku call when no project is named

// ---- Settings ----

export type VoiceModelId = 'whisper-tiny.en' | 'whisper-base.en'

export interface VoiceSettings {
  enabled: boolean // off by default: no microphone, nothing loaded
  wakeWord: boolean // listen for "Hey Evani" (off: the microphone opens only for push-to-talk)
  micId: string // '' = the system default microphone
  micLabel: string // its name too: ids differ between apps and change after permission resets (micResolve.ts)
  hotkey: string // push-to-talk, an Electron accelerator ('' = none)
  model: VoiceModelId
  autoSend: boolean // send after `autoSendSeconds` unless you cancel; off = always confirm
  autoSendSeconds: number
  busyMode: 'queue' | 'steer' // when the orchestrator is working
  chime: boolean // a short sound when EVANI AI hears its name
  speak: boolean // spoken replies ("Yes?", "Sent to Gauntlet.")
  // EVANI AI understands commands with Claude (TESS_MODEL in tessTools.ts, only the words
  // and a summary of the window are sent). Off: only the local parser on this computer.
  agent: boolean
  // EVANI AI may run commands in a project's folder (src/shared/tessCommand.ts): ones that
  // only look run at once, the rest wait for your OK. Needs `agent`.
  commands: boolean
  // ...and every command waits for your OK, even ones that only look.
  commandsAsk: boolean
  // A spoken request that can't be undone (deleting, spending, publishing or
  // sending outward): EVANI AI repeats what she heard and acts on "yes" (src/shared/tessOrigin.ts).
  heardCheck: boolean
  // Your own spellings of the name, from "Teach EVANI AI your voice" (enrolTake):
  // only accepted right after a strong greeting ("Hey ..."). At most MAX_WAKE_ALIASES.
  wakeAliases: string[]
  // The sidebar microphone is muted (paused): kept across restarts. Missing = not muted.
  micPaused?: boolean
}

export const VOICE_DEFAULTS: VoiceSettings = {
  enabled: false,
  wakeWord: true,
  micId: '',
  micLabel: '',
  hotkey: 'Ctrl+Alt+T',
  model: 'whisper-tiny.en',
  autoSend: true,
  autoSendSeconds: 3,
  busyMode: 'queue',
  chime: true,
  speak: true,
  agent: true,
  commands: true,
  commandsAsk: false,
  heardCheck: true,
  wakeAliases: []
}

export function voiceSettings(settings: { voice?: Partial<VoiceSettings> } | null | undefined): VoiceSettings {
  return { ...VOICE_DEFAULTS, ...settings?.voice }
}

// Below this, EVANI AI asks which project instead of picking one.
export const CONFIDENCE_THRESHOLD = 0.75

// ---- Models ----
// Prepared during installation/startup repair: reuse compatible local ONNX
// files, otherwise fetch pinned revisions verified against bundled hashes.
// Provisioning never enables the microphone or changes the user's voice choice.

export interface VoiceModelInfo {
  id: string
  label: string
  repo: string
  revision: string
  files: string[]
  approxMB: number
}

const WHISPER_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx'
]

export const VOICE_MODELS: Record<VoiceModelId, VoiceModelInfo> = {
  'whisper-tiny.en': {
    id: 'whisper-tiny.en',
    label: 'Whisper tiny (English): fast',
    repo: 'onnx-community/whisper-tiny.en',
    revision: '2575352d61be1bf7225cf8f8b268a4678025fc58',
    files: WHISPER_FILES,
    approxMB: 44
  },
  'whisper-base.en': {
    id: 'whisper-base.en',
    label: 'Whisper base (English): more accurate, slower',
    repo: 'onnx-community/whisper-base.en',
    revision: '51eefc0af78b103839eda9e7e4f4186acc6517fe',
    files: WHISPER_FILES,
    approxMB: 80
  }
}

// Silero voice activity detection: finds where speech starts and stops, so
// the speech model only runs on what you say.
export const VAD_MODEL: VoiceModelInfo = {
  id: 'silero-vad',
  label: 'Silero voice activity detection',
  repo: 'onnx-community/silero-vad',
  revision: 'e71cae966052b992a7eca6b17738916ce0eca4ec',
  files: ['onnx/model.onnx'],
  approxMB: 2.2
}

export interface VoiceModelStatus {
  model: VoiceModelId
  ready: boolean // this model and the VAD are on disk
  downloading: boolean // a real setup (a first download or a repair) is running
  // Already installed, and its files are being re-checked as Evani.App starts (about a second):
  // not a setup (src/shared/speechReadiness.ts).
  checking?: boolean
  repairing?: boolean // a setup that is fetching again files that were installed but found damaged or missing
  bytes?: number // downloaded (or checked) so far, while downloading or checking
  total?: number
  sizeMB?: number // on disk (when ready)
  error?: string
}

// ---- History (Settings > Voice) ----

// brief: the prompt engineer turned it into a card to confirm (see promptEngineer.ts)
// done: EVANI AI did something in the app (e.g. marked a next step done); answered: she
// answered a question; asked: she asked you something back; declined: you said no to "Shall I...?"
export type VoiceAction =
  | 'sent'
  | 'queued'
  | 'brief'
  | 'navigated'
  | 'status'
  | 'cancelled'
  | 'failed'
  | 'unclear'
  | 'done'
  | 'answered'
  | 'asked'
  | 'declined'

// One call to the EVANI AI agent (see tessTools.ts), kept with the command it handled.
export interface VoiceAgentCall {
  model: string // as Claude Code reported it
  effort: string
  latencyMs: number // from sending the words to the answer
  inputTokens: number // uncached input
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  costUsd: number // Claude Code's estimate
  tools: string[] // the tools it called, in order
  models?: string[] // every model the call used (Claude Code may add a tiny Haiku call)
}

export interface VoiceHistoryEntry {
  id: string
  at: number
  heard: string // what the speech model heard (after the wake phrase)
  command?: string // what was sent, after cleanup and your edits
  projectId?: string
  projectName?: string
  action: VoiceAction
  via: 'word' | 'key' // the wake phrase, or push-to-talk
  // agent: EVANI AI picked it and you confirmed; answer: your answer to that project's question
  route?: 'named' | 'current' | 'only' | 'classifier' | 'chosen' | 'agent' | 'answer'
  confidence?: number
  detail?: string
  // Who understood it: the EVANI AI agent, the local parser (fast path or agent off),
  // or the local parser because the agent failed (detail says why).
  router?: 'agent' | 'local' | 'fallback'
  agent?: VoiceAgentCall
}

// ---- Words ----

interface Word {
  text: string // lower case, without apostrophes/possessive s
  raw: string
  start: number // position in the original text
  end: number
}

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’]*/gu

function words(text: string): Word[] {
  const out: Word[] = []
  for (const m of text.matchAll(WORD)) {
    const raw = m[0]
    const lower = raw.toLowerCase().replace(/['’]s$/, '').replace(/['’]/g, '')
    out.push({ text: lower, raw, start: m.index!, end: m.index! + raw.length })
  }
  return out
}

// Lower case, letters and digits only.
export const collapse = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

// 0..1, 1 = the same.
export function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length)
  return max ? 1 - levenshtein(a, b) / max : 1
}

// Trim spaces and leftover punctuation from the edges, and start with a capital.
function tidy(text: string): string {
  const t = text.replace(/^[\s,.;:!?\-–—]+/, '').replace(/[\s,;:\-–—]+$/, '').trim()
  return t ? t[0].toUpperCase() + t.slice(1) : ''
}

// ---- The wake phrase: "EVANI AI" or "Hey Evani" ----
// Small speech models write the name many ways, more so for some accents:
// "Evani", "Avani", "Ivanny", "Evony", "Efani", "E vani", "Eva nee",
// "Heyevani", "Evani eye"... Rather than list them, each word gets a sound key
// (wakeKey): vowels count as one sound except the last, v/w/f/ph as one, double
// letters as one. Every spelling of the name keys to "avani"; "Ivana", "Vinny",
// "even", "every", "heavenly" and "a van" don't.
//
//   After a strong greeting (hey, hi, okay...): any word (or two or three run
//   together) with the name's key, or one letter off "evani" ("Hey Evan").
//   At the start, alone ("Evani AI, open Frontier"): the name's key too, but
//   spellings that are also real names ("Avani") need a pause, the end, or
//   "AI" after them, so "Avani said..." stays asleep.
//   Your own aliases ("Teach EVANI AI your voice"): only after a strong greeting.
//
// The bench in scripts/wakebench/ (docs/wake-word-bench.md) checks this against
// a dozen English accents and hours of ordinary speech; run it after changes.
//
// Old name, kept for one release: "Hey Tess" (the assistant used to be called
// Tess) still wakes it quietly, so nobody who got used to it is locked out. Once
// the next release has shipped, delete the TESS_* lines below and the Tess
// branch in findWake and stripWake.

const STRONG_GREETINGS = new Set(['hey', 'hay', 'hei', 'heya', 'hi', 'hiya', 'ay', 'eh', 'hej', 'ok', 'okay', 'oi', 'hello'])
const WEAK_GREETINGS = new Set(['a', 'uh', 'pay', 'they', 'hate', 'he', 'yay', 'hai'])
const FILLERS = new Set(['oh', 'um', 'uh', 'so', 'and', 'well', 'right', 'alright'])

// The name's sound key, and its spellings that are also people's names.
const EVANI_KEY = 'avani'
const REAL_NAMES = new Set(['avani', 'avni', 'ivanie'])
// Words the name must not be glued from ("even I", "heavy any", "a vanny"...).
const NOT_NAME_PARTS = new Set(['even', 'heavy', 'every', 'have', 'eve', 'any', 'i', 'a', 'an', 'he', 'knee', 'nee', 'ever', 'eva', 'van', 'vanny', 'navy', 'heaven', 'evan', 'ivan', 'vinny', 'annie', 'ani', 'ebony', 'ivy'])
// Glued pieces that are only ever the name split up ("E vani", "Eva nee", "Evan E").
const NAME_PIECES = new Set(['e', 'ee', 'ev', 'eva', 'evan', 'ivan', 'i', 'a', 'av', 'iv', 'vani', 'vanny', 'vanni', 'vanie', 'vonny', 'nee', 'ni', 'ny', 'knee', 'nie', 'ee', 'e'])

// A spelling's sound key: see above. "Evanni" -> "avani", "Ivana" -> "avana".
export function wakeKey(word: string): string {
  const w = word
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z]/g, '')
    .replace(/ph|bh/g, 'f')
    .replace(/^h(?=[aeiouy])/, '')
  let out = ''
  for (let i = 0; i < w.length; ) {
    if (/[aeiouy]/.test(w[i]) && !(w[i] === 'y' && i === 0 && /[aeiou]/.test(w[i + 1] ?? ''))) {
      let j = i
      while (j < w.length && /[aeiouy]/.test(w[j])) j++
      const run = w.slice(i, j)
      out += j === w.length && /i|y|ee|ey/.test(run) ? 'i' : 'a'
      i = j
      continue
    }
    // A non-rhotic "r" ("Evarni", "Okay Varni") is part of the vowel.
    if (w[i] === 'r' && /[aeiouy]/.test(w[i - 1] ?? '') && !/[aeiouy]/.test(w[i + 1] ?? 'a')) {
      i++
      continue
    }
    const c = 'vwf'.includes(w[i]) ? 'v' : w[i]
    if (!out.endsWith(c)) out += c
    i++
  }
  return out
}

const isNameKey = (w: string) => wakeKey(w) === EVANI_KEY
// After a strong greeting: one letter off "evani" too ("Hey Evan", "Hey Evana"),
// the name without its first vowel ("Hey Vani", "Okay Varni", "Hey Fani"; not
// "Vinny" or "funny"), or with an r in it ("Hey Verani", "Hey Vanier").
const nearName = (w: string) =>
  isNameKey(w) ||
  (w.length >= 4 && w.length <= 6 && levenshtein(w, 'evani') <= 1) ||
  (/^[vfw][aeo]/.test(w) && w.length >= 4 && wakeKey(w) === 'vani') ||
  ['varani', 'vanar', 'avarani'].includes(wakeKey(w))
// The name's last part, then "AI", at the start: "Vani AI", "Wani AI", "Lani AI".
const SHORT_NAME = new Set(['vani', 'lani', 'alani'])
// "Heyevani", "Evaniai": greeting and name (or name and "AI") run together in one word.
const FUSED = /^(?:hey|hay|hi|ay|heh|ok|okay)?(.+?)(?:ai)?$/
const fusedName = (w: string) => {
  const m = FUSED.exec(w)
  return !!m && m[1] !== w && m[1].length >= 4 && isNameKey(m[1])
}
// "Evani AI" said as "Evani eye", "Evani A I", "Evani aye": the tail belongs to the name.
const AI_TAIL = new Set(['ai', 'eye', 'aye'])

// The old wake phrase (see above): "Hey Tess" and its usual mishearings.
const TESS_CLEAR = new Set(['tess', 'tes', 'tessa', 'tesse', 'tez', 'tass', 'tessie'])
const tessLike = (w: string) => TESS_CLEAR.has(w) || (w.length >= 3 && w.length <= 6 && levenshtein(w, 'tess') <= 1)
const TESS_FUSED = /^(hey|hay|hi|ay|a|heh)(tess|tes|tessa|tests?)$/

// Personal aliases ("Teach EVANI AI your voice"): how Whisper writes the name
// in your voice. Lower case letters only; they only count after a strong
// greeting, and common words are never taken (see enrolTake).
export const MAX_WAKE_ALIASES = 8
export const aliasKey = (text: string) => text.toLowerCase().normalize('NFD').replace(/[^a-z]/g, '')

export interface WakeMatch {
  rest: string // what you said after the wake phrase
  heard: string // the words taken as the wake phrase
}

// Find the wake phrase near the start of what was heard. `aliases`: your own
// spellings of the name, from "Teach EVANI AI your voice".
export function findWake(text: string, aliases?: readonly string[]): WakeMatch | null {
  const w = words(text)
  const own = new Set((aliases ?? []).map(aliasKey).filter((a) => a.length >= 3))
  // Skip a few filler words ("so, hey Evani...").
  let i = 0
  while (i < w.length && i < 3 && FILLERS.has(w[i].text)) i++
  const atStart = i
  // A pause (comma, full stop...) right after word n, or nothing after it.
  const pauseAfter = (n: number) => n === w.length - 1 || /^\s*[,.!?;:…—–-]/.test(text.slice(w[n].end))
  const aiAfter = (n: number) => AI_TAIL.has(w[n + 1]?.text ?? '') || (w[n + 1]?.text === 'a' && w[n + 2]?.text === 'i')
  // The name as one word, or two or three run together ("E vani", "E va ni").
  // Returns the index of its last word, or -1.
  const nameAt = (n: number, greeted: boolean): number => {
    const one = w[n]?.text
    if (!one) return -1
    if (greeted ? nearName(one) || own.has(one) : isNameKey(one) && (!REAL_NAMES.has(one) || pauseAfter(n) || aiAfter(n))) return n
    for (let k = 2; k <= 3 && n + k <= w.length; k++) {
      const parts = w.slice(n, n + k).map((x) => x.text)
      const glued = parts.join('')
      if (greeted && own.has(glued)) return n + k - 1
      // Pieces of the name (at most one unknown piece), never ordinary words
      // like "even I" or "heavy any", and no pause inside (a hyphen is fine).
      const ordinary = parts.some((p) => NOT_NAME_PARTS.has(p) && !NAME_PIECES.has(p))
      const unknown = parts.filter((p) => !NAME_PIECES.has(p)).length
      // (an initial's full stop, "E. Vani", isn't a pause)
      const paused = parts.slice(0, -1).some((p, x) => /^\s*[,.!?;:…—–]/.test(text.slice(w[n + x].end)) && !(p.length === 1 && /^\.\s/.test(text.slice(w[n + x].end))))
      if (!ordinary && unknown <= 1 && !paused && isNameKey(glued)) return n + k - 1
    }
    return -1
  }
  for (let j = atStart; j < Math.min(w.length, atStart + 2); j++) {
    const word = w[j].text
    const next = w[j + 1]?.text
    const done = (last: number): WakeMatch => ({
      rest: tidy(text.slice(w[last].end)),
      heard: text.slice(w[j].start, w[last].end)
    })
    // The name was heard ending at word `n`: take a spoken "AI" after it too.
    const nameEnd = (n: number): WakeMatch => {
      const a = w[n + 1]?.text
      if (a && AI_TAIL.has(a)) return done(n + 1)
      if (a === 'a' && w[n + 2]?.text === 'i') return done(n + 2)
      return done(n)
    }
    // "Heyevani", "Evaniai", and your own run-together aliases ("heyevanny")
    if (fusedName(word)) return nameEnd(j)
    if (own.size && STRONG_GREETINGS.has(word) === false && [...STRONG_GREETINGS].some((g) => word.startsWith(g) && own.has(word.slice(g.length)))) return nameEnd(j)
    if (STRONG_GREETINGS.has(word)) {
      const n = nameAt(j + 1, true)
      if (n >= 0) return nameEnd(n)
    }
    // The bare name starting a sentence: "Evani AI, open Frontier"
    if (j === atStart) {
      const n = nameAt(j, false)
      if (n >= 0) return nameEnd(n)
      if (SHORT_NAME.has(wakeKey(word)) && word.length >= 4 && aiAfter(j)) return nameEnd(j)
    }
    if (next && j === atStart && WEAK_GREETINGS.has(word) && isNameKey(next) && !REAL_NAMES.has(next)) return nameEnd(j + 1)
    // Old name, fallback for one release: "Hey Tess"
    if (TESS_FUSED.test(word)) return done(j)
    if (j === atStart && TESS_CLEAR.has(word)) return done(j) // "Tess, open Frontier"
    if (!next) continue
    if (STRONG_GREETINGS.has(word) && tessLike(next)) return done(j + 1)
    if (j === atStart && WEAK_GREETINGS.has(word) && TESS_CLEAR.has(next)) return done(j + 1)
  }
  // The exact spelling the prompt asks for, after a word or two Whisper got
  // wrong ("Have Evani", "I'm Evani", "The key Evani, show the threads"), and
  // then a pause, "AI" or the end. The second look (wakeVeto) checks these.
  for (let n = atStart + 1; n <= atStart + 2 && n < w.length; n++) {
    if (w[n].text !== 'evani' || !(pauseAfter(n) || aiAfter(n))) continue
    const last = AI_TAIL.has(w[n + 1]?.text ?? '') ? n + 1 : w[n + 1]?.text === 'a' && w[n + 2]?.text === 'i' ? n + 2 : n
    return { rest: tidy(text.slice(w[last].end)), heard: text.slice(w[atStart].start, w[last].end) }
  }
  return null
}

// ---- Second look before waking (wakeVeto) ----
// The wake check's prompt names "Evani", which helps Whisper spell it for
// every accent, but also makes it write "Evani" for "Hey Evan", "Ebony, come
// here" or "even Annie knows". So when the wake check matches, the same audio
// is transcribed once more with a prompt that doesn't name it (a fraction of a
// second on tiny.en). Without the hint Whisper writes the words it really
// heard: if the name's place then holds a real word or name that only sounds
// like it, it was a near miss and the assistant stays asleep. Garbled
// spellings ("Pay a varney", "If any, open Gauntlet") don't veto.

const LOOKALIKES = new Set([
  'evan', 'evans', 'evin', 'ebony', 'ebney', 'even', 'eva', 'evie', 'eve', 'every', 'everyone', 'everybody', 'evening', 'evenings',
  'evil', 'event', 'events', 'evidently', 'evian', 'heavy', 'heavenly', 'ivan', 'ivana', 'vanessa', 'vinny', 'avenue', 'havana',
  'vanilla', 'vanity', 'beaver', 'either', 'eleven', 'danny', 'benny', 'annie', 'bonnie', 'ronnie', 'johnny', 'steve'
])
const LOOKALIKE_AFTER_A = new Set(['van', 'vans', 'fan', 'fanny', 'vanity', 'vanilla', 'vanish'])

// True when the hint-free transcript (`plain`) shows a near miss.
export function wakeVeto(plain: string, aliases?: readonly string[]): boolean {
  if (!plain.trim()) return false
  const w = words(plain)
  let i = 0
  while (i < w.length && i < 3 && FILLERS.has(w[i].text)) i++
  if (STRONG_GREETINGS.has(w[i]?.text ?? '') || WEAK_GREETINGS.has(w[i]?.text ?? '')) {
    // "a van" is the near miss itself, not a greeting
    if (!(w[i].text === 'a' && LOOKALIKE_AFTER_A.has(w[i + 1]?.text ?? ''))) i++
  }
  const a = w[i]?.text
  if (!a) return false
  const own = (aliases ?? []).map(aliasKey)
  // A look-alike word where the name would be, or right after it ("Hey Evan",
  // "Hey, I'm Vanessa"); a word you taught it yourself never counts.
  const lookalike = (x?: string) => !!x && LOOKALIKES.has(x) && !own.includes(x)
  if (lookalike(a) || lookalike(w[i + 1]?.text)) return true
  if ((a === 'a' || a === 'an') && LOOKALIKE_AFTER_A.has(w[i + 1]?.text ?? '')) return true
  // Talking about someone called Avani: the name, then straight on with a verb.
  const pause = /^\s*[,.!?;:…—–-]/.test(plain.slice(w[i].end))
  if (wakeKey(a) === EVANI_KEY && !pause && ABOUT_VERBS.has(w[i + 1]?.text ?? '')) return true
  if (findWake(plain, aliases)) return false // it heard the name even without the hint
  // Another name ending in "a" ("Ivana", "Avana", "Havana").
  return wakeKey(a) === 'avana'
}
const ABOUT_VERBS = new Set(['said', 'says', 'is', 'was', 'has', 'had', 'will', 'would', 'went', 'told', 'thinks', 'thought', 'knows', 'wants', 'and', 'agrees', 'did', 'does', 'can', 'could', 'likes', 'called'])

// Strip the wake phrase from a command heard after it. `relaxed`: we know it
// was said, so also drop two leading words that only look a bit like it.
export function stripWake(text: string, relaxed = false, aliases?: readonly string[]): string {
  const found = findWake(text, aliases)
  if (found) return found.rest
  if (relaxed) {
    const w = words(text)
    if (w.length >= 2) {
      const two = w[0].text + w[1].text
      // 'heytess' is the old wake phrase, still accepted for one release.
      if (similarity(two, 'heyevani') >= 0.55 || similarity(two, 'heytess') >= 0.55) return tidy(text.slice(w[1].end))
    }
  }
  return tidy(text)
}

// ---- Teach EVANI AI your voice ----
// You say "Hey Evani" three times; each take is transcribed exactly as the
// wake check would (same model, same prompt). If it already wakes, nothing is
// stored. If Whisper wrote the name some other way ("Hey Ivory"), you're
// asked "That sounded different — add it?" and the spelling becomes a
// personal alias: kept in your settings on this computer, and only ever
// accepted right after a strong greeting. Common words are never taken, so
// "Hey, any..." or "Hey you" can't become a way to wake it.

const COMMON_WORDS = new Set(
  (
    'the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an will my one all would ' +
    'there their what so up out if about who get which go me when make can like time no just him know take people into year your good some ' +
    'could them see other than then now look only come its over think also back after use two how our work first well way even new want ' +
    'because any these give day most us is are was were been has had did does am yes yeah yep ok okay hi hey hello there here where why ' +
    'every everyone everybody anyone anybody anything everything nothing something someone very many money honey funny any heavy heaven ' +
    'evening even ever never seven eleven many penny navy vanilla van vans fan fans man men guys mate dude buddy baby ready happy sorry ' +
    'thanks thank please again really right left let lets game games file files open show stop send cancel cool nice great fine morning ' +
    'night tonight today tomorrow yesterday sir madam love dear bro siri alexa google cortana computer phone'
  ).split(/\s+/)
)

export type EnrolTake =
  | { kind: 'known'; heard: string } // it already wakes to this
  | { kind: 'new'; heard: string; alias: string } // sounded different: offer to add it
  | { kind: 'unclear'; heard: string; why: 'nothing' | 'greeting' | 'common' } // nothing usable

// What one "Hey Evani" take means for your aliases.
export function enrolTake(text: string, aliases: readonly string[] = []): EnrolTake {
  const heard = text.trim()
  const w = words(heard)
  if (!w.length) return { kind: 'unclear', heard, why: 'nothing' }
  if (findWake(heard, aliases)) return { kind: 'known', heard }
  // The greeting, then the name as one word or two ("Hey Ivory", "Hey E Vanny");
  // or both run together ("Heyvanny").
  let alias = ''
  if (STRONG_GREETINGS.has(w[0].text) && w.length >= 2) {
    alias = w[1].text
    // "Hey, any news": an ordinary word is never the start of a spelling.
    if (COMMON_WORDS.has(alias)) return { kind: 'unclear', heard, why: 'common' }
    const glue =w[2] && !/^\s*[,.!?;:…]/.test(heard.slice(w[1].end)) && (alias.length <= 3 || w[2].text.length <= 3)
    if (glue) alias += w[2].text
  } else {
    const g = [...STRONG_GREETINGS].find((x) => w[0].text.startsWith(x) && w[0].text.length >= x.length + 3)
    if (!g) return { kind: 'unclear', heard, why: 'greeting' }
    alias = w[0].text.slice(g.length)
  }
  alias = aliasKey(alias)
  if (alias.length < 3 || alias.length > 14 || COMMON_WORDS.has(alias) || STRONG_GREETINGS.has(alias) || TESS_CLEAR.has(alias)) return { kind: 'unclear', heard, why: 'common' }
  return { kind: 'new', heard, alias }
}

// Add an alias (newest last, at most MAX_WAKE_ALIASES, no repeats).
export function addWakeAlias(aliases: readonly string[], alias: string): string[] {
  const a = aliasKey(alias)
  const rest = aliases.map(aliasKey).filter((x) => x && x !== a)
  return [...rest, a].slice(-MAX_WAKE_ALIASES)
}

// ---- Ending a command by voice ----

const SEND_WORDS = /(^|[.,!?;:]\s*)((?:ok(?:ay)?[,\s]+)?(?:send(?: it)?(?: now)?|go(?: ahead)?|submit))[.!]?\s*$/i
const CANCEL_WORDS = /(^|[.,!?;:]\s*)(cancel(?: that)?|never ?mind|forget (?:it|that)|scratch that|stop)[.!]?\s*$/i

// A trailing "send"/"go" (said on its own, after a pause) sends; "cancel" or
// "never mind" drops the command.
export function endOfCommand(text: string): { text: string; end: 'send' | 'cancel' | null } {
  const t = text.trim()
  const cancel = CANCEL_WORDS.exec(t)
  if (cancel) return { text: tidy(t.slice(0, cancel.index + cancel[1].length)), end: 'cancel' }
  const send = SEND_WORDS.exec(t)
  if (send) return { text: tidy(t.slice(0, send.index + send[1].length)), end: 'send' }
  return { text: tidy(t), end: null }
}

// ---- Projects ----

export interface VoiceProject {
  id: string
  name: string
  path: string
}

function aliases(p: VoiceProject): string[] {
  const folder = p.path.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return [...new Set([p.name, folder].map(collapse).filter((a) => a.length >= 2))]
}

// How well a spoken phrase names a project (0..1).
function nameScore(phrase: string, p: VoiceProject): number {
  const said = collapse(phrase.replace(/^the\s+/i, '').replace(/\s+(project|repo|app)$/i, ''))
  if (!said) return 0
  let best = 0
  for (const alias of aliases(p)) {
    for (const s of [said, said.replace(/s$/, '')]) {
      if (!s) continue
      let score = similarity(s, alias)
      // Short names must be (nearly) exact.
      if (alias.length <= 3 && s !== alias) score = 0
      else if (alias.length <= 5 && levenshtein(s, alias) > 1) score = Math.min(score, 0.5)
      best = Math.max(best, score)
    }
  }
  return best
}

const MATCH_AT = 0.78
const NAV_MATCH_AT = 0.7 // "open <name>": the whole rest of the sentence is the name

export interface ProjectMatch {
  project: VoiceProject
  score: number
  start: number // where the name is in the text
  end: number
}

// The project named by the words from `from` on (one to five words); the
// longest best match wins.
function projectAt(text: string, w: Word[], from: number, projects: VoiceProject[]): ProjectMatch | null {
  let best: ProjectMatch | null = null
  const lastStart = w[from]?.text === 'the' ? from + 1 : from
  for (const start of new Set([from, lastStart])) {
    for (let n = 1; n <= 5 && start + n <= w.length; n++) {
      const phrase = text.slice(w[start].start, w[start + n - 1].end)
      for (const project of projects) {
        const score = nameScore(phrase, project)
        // Ties go to the longer phrase ("kids learning games" over "games").
        if (score >= MATCH_AT && (!best || score >= best.score - 0.001)) {
          best = { project, score, start: w[from].start, end: w[start + n - 1].end }
        }
      }
    }
  }
  return best
}

// The project a phrase names, e.g. "family macro" -> FamilyMacro.
export function matchProject(phrase: string, projects: VoiceProject[]): ProjectMatch | null {
  const w = words(phrase)
  if (!w.length) return null
  // The whole phrase first, then any part of it.
  let best: ProjectMatch | null = null
  for (const project of projects) {
    const score = nameScore(phrase, project)
    // The whole phrase is the name, so a looser match is safe ("frontear").
    if (score >= NAV_MATCH_AT && (!best || score > best.score)) best = { project, score, start: 0, end: phrase.length }
  }
  if (best) return best
  for (let i = 0; i < w.length; i++) {
    const m = projectAt(phrase, w, i, projects)
    if (m && (!best || m.score > best.score)) best = m
  }
  return best
}

// ---- What you asked for ----

export type VoiceTab = 'threads' | 'files' | 'git' | 'mcp' | 'next' | 'viewer' | 'design' | 'studio' | 'browser'

const TAB_WORDS: [RegExp, VoiceTab][] = [
  [/^(threads?|agents?|workers?)$/, 'threads'],
  [/^(files?|file tree)$/, 'files'],
  [/^(git|get|changes|commits?|diffs?)$/, 'git'],
  [/^(mcp|m c p|mcp servers?|servers?)$/, 'mcp'],
  [/^(next steps?|next|to ?dos?)$/, 'next'],
  [/^(viewer|view|assets?|asset viewer|preview)$/, 'viewer'],
  [/^(design|design system|designs)$/, 'design'],
  [/^(app studio|studio|app designer|mobile app designer)$/, 'studio'],
  [/^(browser|web browser|internal browser|web page)$/, 'browser']
]

function tabFor(phrase: string): VoiceTab | null {
  const p = phrase
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .replace(/^(the|my)\s+/, '')
    .replace(/\s+(tab|panel|page|list)$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  for (const [re, tab] of TAB_WORDS) if (re.test(p)) return tab
  return null
}

export type VoiceIntent =
  | { kind: 'empty' }
  | { kind: 'cancel' }
  | { kind: 'status'; projectId?: string }
  // Switch the UI only. No project = the one that's open.
  | { kind: 'navigate'; projectId?: string; tab?: VoiceTab }
  // "go to Narnia" when there's no such project.
  | { kind: 'not-found'; name: string }
  // Work for an orchestrator. `named`: you said which project; `current`: "here",
  // "this project"; `unknown`: EVANI AI has to work it out (or ask).
  | { kind: 'work'; text: string; projectId?: string; how: 'named' | 'current' | 'unknown'; mentioned: string[] }

// What the local parser answers exactly, with no Claude call even when the EVANI AI
// agent is on: switching projects or tabs, and "what's running?" (read straight
// from the window's own state). Anything else goes to her (docs/deterministic-audit.md).
export const answersLocally = (intent: VoiceIntent): boolean => intent.kind === 'navigate' || intent.kind === 'status'

const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const STATUS =
  /^(?:(?:so|ok|okay)\s+)?(?:(?:tell me|show me)\s+)?(?:what'?s|what is|what are|whats)\s+(?:currently\s+)?(?:running|going on|happening|working|in progress|the status|everyone doing|the agents doing|the threads doing|everybody doing)(?:\s+(?:in|for|on)\s+(.+?))?(?:\s+right now|\s+now)?$|^(?:give me\s+)?(?:a\s+)?status(?: report| update)?(?:\s+(?:in|for|on)\s+(.+))?$|^(?:is\s+)?anything running$|^who'?s working$/
// Longer phrases first: "open up Last Light" must take "open up" as the verb, not "open".
const NAV_VERBS =
  '(?:open up|pull up|bring up|show me|take me to|switch over to|go over to|navigate to|head to|go to|goto|switch to|jump to|flip to|change to|let me see|open|show|view|select|display)'
const STRONG_NAV = /^(?:open up|pull up|bring up|take me to|switch over to|go over to|navigate to|head to|go to|goto|switch to|jump to|flip to|change to)\s/
const TAB_NAV = new RegExp(`^${NAV_VERBS}\\s+(?:the\\s+)?(.+?)(?:\\s+(?:in|for|of|on)\\s+(.+))?$`)
const PROJECT_NAV = new RegExp(`^${NAV_VERBS}\\s+(.+)$`)
const DEICTIC = /\b(?:here|this project|the current project|current project|this one|this app|this repo|this codebase|in this)\b/i
const ROUTE_WORDS = new Set(['in', 'for', 'on', 'inside', 'to', 'at', 'within'])
// "please", "can you", "could you"... in front of a command, and "please"/"for me" after it.
const POLITE_LEAD = /^(?:(?:please|can you|could you|would you|will you|can we|let's|lets|ok|okay|so|now|and|just|evani|tess)\s+)+/
const POLITE_TAIL = /(?:\s+(?:please|for me|now|right now|thanks|thank you))+$/
// Words that may sit around a project's name in a navigation request.
const NAV_FILLER = new Set(['the', 'project', 'repo', 'app', 'workspace', 'one', 'up', 'please', 'for', 'me', 'now', 'again', 'over', 'back', 'to', 'its', 'tab', 'page', 'panel'])

// Work out what a command (the words after "Hey Evani") asks for.
export function parseVoiceCommand(text: string, projects: VoiceProject[]): VoiceIntent {
  const plain = flat(text).replace(POLITE_LEAD, '').replace(POLITE_TAIL, '').trim()
  if (!plain || /^(um+|uh+|hmm+|thanks?|thank you|okay|ok)$/.test(plain)) return { kind: 'empty' }
  if (/^(cancel|never ?mind|forget it|nothing|no|stop)$/.test(plain)) return { kind: 'cancel' }

  // "what's running?"
  const status = STATUS.exec(plain)
  if (status) {
    const named = status[1] || status[2]
    const m = named ? matchProject(named, projects) : null
    return m ? { kind: 'status', projectId: m.project.id } : { kind: 'status' }
  }

  // "show git in Gauntlet", "open the threads tab"
  const tabNav = TAB_NAV.exec(plain)
  if (tabNav) {
    const tab = tabFor(tabNav[1])
    if (tab) {
      if (!tabNav[2]) return { kind: 'navigate', tab }
      const m = matchProject(tabNav[2], projects)
      if (m) return { kind: 'navigate', tab, projectId: m.project.id }
    }
    // "show Gauntlet's git", "open Frontier git"
    const w = tabNav[1].split(' ')
    for (let n = 1; n <= 2 && n < w.length; n++) {
      const tab2 = tabFor(w.slice(-n).join(' '))
      const m = tab2 ? matchProject(w.slice(0, -n).join(' '), projects) : null
      if (tab2 && m && nameScore(w.slice(0, -n).join(' '), m.project) >= MATCH_AT) return { kind: 'navigate', tab: tab2, projectId: m.project.id }
    }
  }

  // "open Frontier", "switch to family macro"
  const nav = PROJECT_NAV.exec(plain)
  if (nav) {
    const target = nav[1].replace(/^(the\s+)?(project\s+)?/, '').replace(/\s+(project|repo|app)$/, '')
    const exact = projects
      .map((project) => ({ project, score: nameScore(target, project) }))
      .sort((a, b) => b.score - a.score)[0]
    if (exact && exact.score >= NAV_MATCH_AT) return { kind: 'navigate', projectId: exact.project.id }
    // "open up the Last Light project please", "bring up last light's git tab":
    // a navigation verb and a project name with only small words around it is
    // navigation, never work for that project.
    const tw = words(target)
    for (let i = 0; i < tw.length; i++) {
      const m = projectAt(target, tw, i, projects)
      if (!m) continue
      const rest = words(target.slice(0, m.start) + ' ' + target.slice(m.end)).map((x) => x.text)
      const tabWords = rest.filter((x) => !NAV_FILLER.has(x)).join(' ')
      const tab = tabWords ? tabFor(tabWords) : null
      if (!tabWords || tab) return tab ? { kind: 'navigate', projectId: m.project.id, tab } : { kind: 'navigate', projectId: m.project.id }
      break
    }
    if (STRONG_NAV.test(plain) && target.split(' ').length <= 4) return { kind: 'not-found', name: tidy(target) }
  }

  return routeWork(text, projects)
}

// Whether a sentence is only a request to show something (a project, a tab):
// such a sentence is never sent to a project as work.
export function isNavigation(text: string, projects: VoiceProject[]): boolean {
  const kind = parseVoiceCommand(text, projects).kind
  return kind === 'navigate' || kind === 'not-found'
}

// ---- Project names for the EVANI AI agent ----

// Every project a phrase could mean, best first, with a 0..1 score each.
export function projectCandidates(phrase: string, projects: VoiceProject[], limit = 5): { project: VoiceProject; score: number }[] {
  const cleaned = phrase.replace(/^\s*(the\s+)?/i, '').replace(/\s+(project|repo|app)\s*$/i, '')
  const scored = projects.map((project) => {
    let score = nameScore(cleaned, project)
    // Part of a longer phrase ("the last light game"): a name inside it counts, a little less.
    const m = score < MATCH_AT ? matchProject(cleaned, [project]) : null
    if (m) score = Math.max(score, m.score * 0.95)
    return { project, score: Math.round(score * 100) / 100 }
  })
  return scored
    .filter((s) => s.score >= 0.35)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

// The projects a sentence names anywhere ("in Gauntlet, add...", "open up last light").
export function mentionedProjects(text: string, projects: VoiceProject[]): string[] {
  const w = words(text)
  const found = new Set<string>()
  for (let i = 0; i < w.length; i++) {
    const m = projectAt(text, w, i, projects)
    if (m) found.add(m.project.id)
  }
  return [...found]
}

// Work: find which project you named, if any, and take that out of the text.
function routeWork(text: string, projects: VoiceProject[]): VoiceIntent {
  const w = words(text)
  const mentioned = new Set<string>()
  for (let i = 0; i < w.length; i++) {
    const m = projectAt(text, w, i, projects)
    if (m) mentioned.add(m.project.id)
  }

  const finish = (m: ProjectMatch, cutStart: number, cutEnd: number): VoiceIntent => {
    let rest = text.slice(0, cutStart) + ' ' + text.slice(cutEnd)
    rest = rest.replace(/\s+([,.;:!?])/g, '$1').replace(/\s{2,}/g, ' ')
    rest = rest.replace(/^\s*(the\s+)?(project|repo)\b/i, '').replace(/\s*[,;:]\s*$/, '')
    return { kind: 'work', text: tidy(rest), projectId: m.project.id, how: 'named', mentioned: [...mentioned] }
  }

  if (w.length) {
    // "in Gauntlet, add a pause menu", "for FamilyMacro: ...", "over in Frontier ..."
    let i = 0
    if (w[0]?.text === 'over' && w[1]?.text === 'in') i = 1
    if (ROUTE_WORDS.has(w[i]?.text) && w[i + 1]) {
      const m = projectAt(text, w, i + 1, projects)
      if (m) return finish(m, 0, m.end)
    }
    // "tell Gauntlet to add...", "ask FamilyMacro to ..."
    if (/^(tell|ask)$/.test(w[0].text) && w[1]) {
      const m = projectAt(text, w, 1, projects)
      if (m) {
        const after = text.slice(m.end).replace(/^\s*(to|that)\b/i, '')
        return finish(m, 0, text.length - after.length)
      }
    }
    // "Gauntlet: add a pause menu", "Gauntlet, add..."
    const lead = projectAt(text, w, 0, projects)
    if (lead && /^\s*[,:\-–—]/.test(text.slice(lead.end))) return finish(lead, 0, lead.end)
    // "... in Gauntlet" anywhere: the first "in/for/on <project>"
    for (let j = 1; j < w.length - 1; j++) {
      if (!ROUTE_WORDS.has(w[j].text)) continue
      const m = projectAt(text, w, j + 1, projects)
      if (!m) continue
      // Only a routing phrase if it ends the sentence or is set off by punctuation.
      const after = text.slice(m.end)
      if (/^\s*([,.;:!?]|$)/.test(after) || /^\s*(project|repo)\b/i.test(after)) {
        const cutEnd = m.end + (/^\s*(project|repo)\b/i.exec(after)?.[0].length ?? 0)
        return finish(m, w[j].start, cutEnd)
      }
    }
  }

  if (DEICTIC.test(text)) {
    const cleaned = text.replace(/^\s*(?:(?:in|for|on)\s+(?:this project|the current project|this one|this app|this repo)|here)\s*[,:]?/i, '')
    return { kind: 'work', text: tidy(cleaned), how: 'current', mentioned: [...mentioned] }
  }
  return { kind: 'work', text: tidy(text), how: 'unknown', mentioned: [...mentioned] }
}

// ---- Answers to "Gauntlet or Frontier?" and "Send it?" ----

const ORDINALS: [RegExp, number][] = [
  [/\b(first|one|1|top|former)\b/, 0],
  [/\b(second|two|2|latter)\b/, 1],
  [/\b(third|three|3)\b/, 2],
  [/\b(fourth|four|4)\b/, 3]
]

// Which of the offered projects you picked: an index, 'cancel', or null (unclear).
export function matchChoice(reply: string, choices: VoiceProject[]): number | 'cancel' | null {
  const plain = flat(reply)
  if (!plain) return null
  if (/\b(cancel|never ?mind|forget it|neither|none|stop)\b/.test(plain) || /^no\b/.test(plain)) return 'cancel'
  const m = matchProject(plain.replace(/^(the\s+)?(one\s+)?(in|for)\s+/, ''), choices)
  if (m) return choices.indexOf(m.project)
  for (const [re, index] of ORDINALS) if (re.test(plain) && index < choices.length) return index
  return null
}

// Your answer while a command waits to be sent.
export function matchConfirm(reply: string): 'send' | 'cancel' | null {
  const plain = flat(reply)
  if (/\b(cancel|never ?mind|forget it|stop|don'?t|no|nope|wait|hold on)\b/.test(plain)) return 'cancel'
  if (/^(yes|yeah|yep|yup|sure|ok|okay|send|send it|go|go ahead|do it|confirm|correct|right|that'?s right)\b/.test(plain)) return 'send'
  return null
}

// ---- Help for the speech model ----
// Whisper takes a short "previous text" prompt; listing the wake phrase and
// your project names makes it far more likely to spell them right.
export function whisperPrompt(projectNames: string[]): string {
  const names = projectNames.map((n) => n.trim()).filter(Boolean).slice(0, 15)
  return `Hey Evani. Evani AI. ${names.length ? `Projects: ${names.join(', ')}. ` : ''}Tabs: Threads, Files, Git, Viewer, Next steps.`.slice(0, 400)
}

// The same prompt without the wake name, for the second look (wakeVeto).
export const withoutWakeName = (prompt: string) => prompt.replace(/^Hey Evani\. Evani AI\. /, '')

// ---- The classifier (one Haiku call when you didn't name a project) ----

export interface ClassifierProject {
  id: string
  name: string
  folder: string
  topics: string[] // recent thread titles and next steps
}

export interface ClassifyResult {
  projectId: string | null
  confidence: number // 0..1
  cleanedCommand: string
  alternatives: string[] // other likely project ids, best first
}

export const CLASSIFIER_SYSTEM =
  'You route spoken commands to the right software project. You only answer with JSON. ' +
  'You never carry out the command yourself.'

export function classifierPrompt(command: string, projects: ClassifierProject[], currentId: string | null): string {
  const lines = [
    'The user said this to their coding assistant (speech-to-text, so it may contain mistakes):',
    `<command>${command.replace(/</g, '‹')}</command>`,
    '',
    'Their projects:'
  ]
  projects.forEach((p, i) => {
    const topics = p.topics.filter(Boolean).slice(0, 8).map((t) => t.replace(/\s+/g, ' ').slice(0, 90))
    lines.push(`${i + 1}. ${p.name} (folder: ${p.folder})${p.id === currentId ? ' [open in the app right now]' : ''}`)
    lines.push(topics.length ? `   Recent work: ${topics.join('; ')}` : '   Recent work: (none known)')
  })
  lines.push(
    '',
    'Which project is the command for?',
    '- "project": the number of the project, or null if it could be any of them.',
    '- "confidence": 0 to 1. Use 0.9 or more only when the command clearly belongs to that project (its subject matches its recent work or name). Use below 0.6 when two or more projects fit about equally, or nothing points to one.',
    '- "alternatives": numbers of other projects that could fit, most likely first (up to 3).',
    '- "cleanedCommand": the command rewritten as a clear instruction for that project\'s assistant: fix obvious speech-to-text errors (names, technical words), drop filler words and any "in <project>" routing words. Keep the meaning; don\'t add requirements.',
    '',
    'Reply with only this JSON:',
    '{"project": 2, "confidence": 0.85, "alternatives": [1], "cleanedCommand": "..."}'
  )
  return lines.join('\n')
}

// Read the classifier's answer; numbers are mapped back to project ids.
export function parseClassifierReply(text: string, projects: ClassifierProject[], command: string): ClassifyResult {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  let raw: any
  try {
    raw = JSON.parse(json)
  } catch {
    throw new Error('The classifier did not answer with JSON.')
  }
  const idOf = (value: unknown): string | null => {
    const n = typeof value === 'string' ? parseInt(value, 10) : typeof value === 'number' ? value : NaN
    return Number.isInteger(n) && n >= 1 && n <= projects.length ? projects[n - 1].id : null
  }
  const projectId = idOf(raw?.project)
  let confidence = Number(raw?.confidence)
  if (!Number.isFinite(confidence)) confidence = 0
  confidence = Math.min(1, Math.max(0, confidence))
  const alternatives = (Array.isArray(raw?.alternatives) ? raw.alternatives : [])
    .map(idOf)
    .filter((id: string | null): id is string => !!id && id !== projectId)
  const cleaned = typeof raw?.cleanedCommand === 'string' && raw.cleanedCommand.trim() ? raw.cleanedCommand.trim() : command
  return { projectId, confidence: projectId ? confidence : 0, cleanedCommand: cleaned.slice(0, 4000), alternatives: [...new Set(alternatives)].slice(0, 3) as string[] }
}

// ---- "What's running?" ----

export interface RunningInfo {
  name: string
  orchestratorBusy: boolean
  agents: string[] // titles of working threads
}

// A short spoken summary.
export function runningSummary(projects: RunningInfo[]): string {
  const busy = projects.filter((p) => p.orchestratorBusy || p.agents.length)
  if (!busy.length) return 'Nothing is running right now.'
  const parts = busy.map((p) => {
    const n = p.agents.length
    const agents = n ? `${n} agent${n > 1 ? 's' : ''}${n <= 3 ? `: ${p.agents.map((a) => a.replace(/[.;]+$/, '')).join('; ')}` : ''}` : ''
    if (p.orchestratorBusy && n) return `${p.name}: the orchestrator and ${agents}.`
    if (p.orchestratorBusy) return `${p.name}: the orchestrator is working.`
    return `${p.name}: ${agents}.`
  })
  return parts.join(' ')
}
