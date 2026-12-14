// Dictation: the microphone button in the message boxes (the orchestrator's
// composer and each thread's). Click, talk, and the words are typed where the
// caret is. Never sent. It uses the same local models as "Hey Evani" (Silero
// VAD + Whisper in the speech worker); no audio leaves the computer.
//
// Everything here is pure (no runtime imports), so the speech worker, the UI
// and the Node tests (tests/dictation.test.mjs) share it:
//
//   insertDictation    where the words go: replace the selection, or insert at
//                      the caret with sensible spaces, capitals and full stops
//   dictationPrompt    Whisper's "previous text": project names and glossary
//                      terms, so it spells them right
//   createDictation    one recording: VAD -> segments at pauses -> Whisper,
//                      stopping by itself after a pause, at the time limit,
//                      or when you click again

// ---- Putting the words in the message box ----

export interface Insertion {
  start: number // replace value[start, end) with `insert`
  end: number
  insert: string
  value: string // the whole new value
  caret: number // just after the inserted words
}

const SENTENCE_END = /[.!?…]["'’”)\]]*$/
const OPENERS = /[(\["'‘“\/\-–—]$/
const CLOSERS = /^[.,;:!?…)\]"'’”%]/

// A word that keeps its capital in the middle of a sentence.
function keepsCapital(word: string, vocabulary: string[]): boolean {
  if (/^I(?:['’](?:m|ve|ll|d))?$/.test(word)) return true
  if (word.length > 1 && word === word.toUpperCase() && /\p{L}/u.test(word)) return true // API, UI
  if (/^\p{Lu}.*\p{Lu}/u.test(word)) return true // Evani.App, FamilyMacro
  const bare = word.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()
  return vocabulary.some((v) => v.split(/[\s,]+/).some((part) => part.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase() === bare && /^\p{Lu}/u.test(part)))
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Names spelled as you spell them: "gauntlet" -> Gauntlet, "family macro" ->
// FamilyMacro (only names with a capital; small models often drop it).
export function spellNames(text: string, vocabulary: string[]): string {
  let t = text
  for (const name of vocabulary) {
    if (name.length < 3 || !/\p{Lu}/u.test(name)) continue
    const spaced = name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    for (const form of new Set([name, spaced])) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(form).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu')
      t = t.replace(re, name)
    }
  }
  return t
}

// Tidy what was heard for where it goes: names spelled right, no capital
// mid-sentence (unless the word keeps one), and no full stop when the
// sentence carries on after it.
export function fitDictation(text: string, before: string, after: string, vocabulary: string[] = []): string {
  let t = spellNames(text.replace(/\s+/g, ' ').trim(), vocabulary)
  if (!t) return ''
  const prev = before.replace(/\s+$/, '')
  const next = after.replace(/^\s+/, '')
  const sentenceStart = !prev || SENTENCE_END.test(prev) || /\n[ \t]*$/.test(before)
  const first = /^\p{L}[\p{L}\p{N}'’]*/u.exec(t)?.[0] ?? ''
  if (sentenceStart) t = t[0].toUpperCase() + t.slice(1)
  else if (first && !keepsCapital(first, vocabulary)) t = t[0].toLowerCase() + t.slice(1)
  // The sentence goes on after it: "fix the [crash.] now" -> "fix the crash now".
  if (next && (/^\p{Ll}/u.test(next) || CLOSERS.test(next))) t = t.replace(/[.,;:]+$/, '')
  return t
}

// Put dictated words into `value`: over the selection if there is one (all of
// it if everything is selected), otherwise at the caret, with a space either
// side where one is needed. The caret ends just after the words.
export function insertDictation(value: string, selStart: number, selEnd: number, text: string, vocabulary: string[] = []): Insertion | null {
  const start = Math.max(0, Math.min(selStart, selEnd, value.length))
  const end = Math.min(value.length, Math.max(selStart, selEnd, start))
  const before = value.slice(0, start)
  const after = value.slice(end)
  let insert = fitDictation(text, before, after, vocabulary)
  if (!insert) return null
  const prevChar = before.slice(-1)
  const nextChar = after.slice(0, 1)
  if (prevChar && !/\s/.test(prevChar) && !OPENERS.test(prevChar)) insert = ' ' + insert
  if (nextChar && !/\s/.test(nextChar) && !CLOSERS.test(nextChar)) insert = insert + ' '
  const result = before + insert + after
  return { start, end, insert, value: result, caret: start + insert.length }
}

// ---- Help for the speech model ----

// Whisper reads a short "previous text" (at most ~120 tokens here). Names and
// terms you use make it far more likely to spell them right; written as
// punctuated text, it also keeps Whisper writing punctuation.
export function dictationPrompt(projectNames: string[], terms: string[] = [], current?: string): string {
  const clean = (list: string[]) => [...new Set(list.map((n) => n.replace(/\s+/g, ' ').trim()).filter((n) => n && n.length <= 40))]
  const names = clean([...(current ? [current] : []), ...projectNames]).slice(0, 12)
  const words = clean(terms).slice(0, 20)
  let prompt = names.length ? `Projects: ${names.join(', ')}.` : ''
  for (const w of words) {
    const next = `${prompt}${prompt.includes('Terms:') ? ', ' : `${prompt ? ' ' : ''}Terms: `}${w}`
    if (next.length > 300) break
    prompt = next
  }
  if (prompt.includes('Terms:')) prompt += '.'
  return prompt
}

// The words dictated so far, as a "previous text" for the next stretch.
export function continuationPrompt(base: string, sofar: string): string {
  const tail = sofar.length > 160 ? sofar.slice(sofar.length - 160).replace(/^\S*\s/, '') : sofar
  return [base, tail].filter(Boolean).join(' ').slice(-420)
}

// Stretches transcribed one by one, joined back into one text.
export function joinSegments(parts: string[]): string {
  return parts
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
}

// ---- One recording ----
// Audio arrives as 16 kHz mono samples. Every 32 ms frame goes through the
// VAD. Speech is cut into segments at pauses (0.7 s), and each segment is
// transcribed while you carry on talking, so the words show up as you go and
// the last one is quick. It stops by itself 1.5 s after you stop talking,
// after 8 s with nothing said, at 60 s, or when stop() is called. Time is
// counted in samples, so a slow transcription never changes what was heard.

export const DICTATION_DEFAULTS = {
  sampleRate: 16000,
  frameSize: 512, // 32 ms, what Silero VAD expects
  startProb: 0.5,
  endProb: 0.35,
  preRollMs: 300, // audio kept from just before speech was detected
  tailMs: 250, // and after it ended
  segmentPauseMs: 700, // a pause this long ends a segment
  stopSilenceMs: 1500, // a pause this long ends the recording
  noSpeechMs: 8000, // nothing said at all: give up
  maxMs: 60000,
  maxSegmentMs: 20000, // Whisper hears at most 30 s; cut long stretches at a quiet moment
  minSpeechMs: 200 // shorter blips (a click, a cough) are ignored
}

export type DictationOptions = Partial<typeof DICTATION_DEFAULTS>
export type DictationEnd = 'silence' | 'stop' | 'limit'

export type DictationEvent =
  | { type: 'speech'; speaking: boolean }
  | { type: 'partial'; text: string } // what's been transcribed so far
  | { type: 'finishing'; ended: DictationEnd } // recording stopped; transcribing the rest
  | { type: 'result'; text: string; ended: DictationEnd }
  | { type: 'empty'; ended: DictationEnd } // nothing (understandable) was said
  | { type: 'cancelled' }
  | { type: 'error'; message: string }

export interface DictationDeps {
  vad(frame: Float32Array): Promise<number>
  transcribe(audio: Float32Array, prompt: string): Promise<string>
  emit(event: DictationEvent): void
}

export function createDictation(deps: DictationDeps, prompt = '', options: DictationOptions = {}) {
  const o = { ...DICTATION_DEFAULTS, ...options }
  const samples = (ms: number) => Math.round((ms * o.sampleRate) / 1000)
  const max = samples(o.maxMs) + o.frameSize
  const audio = new Float32Array(max)
  const probs: number[] = [] // per frame
  let written = 0
  let leftover = new Float32Array(0)
  let frames: Promise<void> = Promise.resolve()

  let speaking = false
  let lastSpeech = 0 // end of the last speech frame
  let heardAny = false
  // The open segment: from just before its first speech.
  let segFrom = -1
  let segSpeech = 0 // speech frames in it

  let state: 'recording' | 'finishing' | 'done' = 'recording'
  const done = () => state === 'done' // (a function: state changes across awaits)
  const texts: string[] = []
  let chain: Promise<void> = Promise.resolve()
  let failed = ''

  function closeSegment(to: number): void {
    const from = segFrom
    const enough = segSpeech * o.frameSize >= samples(o.minSpeechMs)
    segFrom = -1
    segSpeech = 0
    if (from < 0 || !enough || to <= from) return
    const clip = audio.slice(from, to)
    chain = chain.then(async () => {
      if (state === 'done') return
      try {
        const text = (await deps.transcribe(clip, continuationPrompt(prompt, joinSegments(texts)))).trim()
        if (done()) return
        if (text) {
          texts.push(text)
          deps.emit({ type: 'partial', text: joinSegments(texts) })
        }
      } catch (e) {
        failed = `Transcription failed: ${(e as Error)?.message ?? e}`
      }
    })
  }

  function finish(ended: DictationEnd): void {
    if (state !== 'recording') return
    state = 'finishing'
    if (segFrom >= 0) closeSegment(Math.min(written, lastSpeech + samples(o.tailMs)))
    deps.emit({ type: 'finishing', ended })
    chain.then(() => {
      if (state === 'done') return
      state = 'done'
      const text = joinSegments(texts)
      if (text) deps.emit({ type: 'result', text, ended })
      else if (failed) deps.emit({ type: 'error', message: failed })
      else deps.emit({ type: 'empty', ended })
    })
  }

  async function onFrame(frame: Float32Array): Promise<void> {
    if (state !== 'recording') return
    if (written + frame.length > audio.length) return finish('limit')
    audio.set(frame, written)
    written += frame.length
    const t = written
    const p = await deps.vad(frame)
    probs.push(p)
    if (state !== 'recording') return

    if (!speaking && p >= o.startProb) {
      speaking = true
      heardAny = true
      lastSpeech = t
      if (segFrom < 0) segFrom = Math.max(0, t - o.frameSize - samples(o.preRollMs))
      segSpeech++
      deps.emit({ type: 'speech', speaking: true })
    } else if (speaking) {
      if (p >= o.endProb) {
        lastSpeech = t
        segSpeech++
      } else if (t - lastSpeech >= samples(200)) {
        speaking = false
        deps.emit({ type: 'speech', speaking: false })
      }
    }

    // A pause ends the segment: transcribe it while you carry on.
    if (segFrom >= 0 && !speaking && t - lastSpeech >= samples(o.segmentPauseMs)) closeSegment(Math.min(t, lastSpeech + samples(o.tailMs)))
    // A long stretch without a pause: cut at the quietest moment of its last 3 s.
    if (segFrom >= 0 && t - segFrom >= samples(o.maxSegmentMs)) {
      const lastFrames = Math.min(probs.length, Math.round(samples(3000) / o.frameSize))
      let best = probs.length - 1
      for (let i = probs.length - lastFrames; i < probs.length; i++) if (probs[i] < probs[best]) best = i
      const cut = (best + 1) * o.frameSize
      closeSegment(cut)
      segFrom = cut
      segSpeech = probs.slice(best + 1).filter((x) => x >= o.endProb).length
    }

    if (heardAny && !speaking && t - lastSpeech >= samples(o.stopSilenceMs)) return finish('silence')
    if (!heardAny && t >= samples(o.noSpeechMs)) return finish('silence')
    if (t >= samples(o.maxMs)) return finish('limit')
  }

  function push(chunk: Float32Array): void {
    if (state !== 'recording') return
    let data = chunk
    if (leftover.length) {
      data = new Float32Array(leftover.length + chunk.length)
      data.set(leftover)
      data.set(chunk, leftover.length)
    }
    const whole = data.length - (data.length % o.frameSize)
    const batch: Float32Array[] = []
    for (let i = 0; i < whole; i += o.frameSize) batch.push(data.slice(i, i + o.frameSize))
    leftover = data.slice(whole)
    if (!batch.length) return
    frames = frames
      .then(async () => {
        for (const frame of batch) await onFrame(frame)
      })
      .catch((e) => deps.emit({ type: 'error', message: `Listening failed: ${(e as Error)?.message ?? e}` }))
  }

  return {
    push,
    // Click again: finish now (frames already pushed are still heard).
    stop(): void {
      frames = frames.then(() => finish('stop'))
    },
    // Esc: drop it all.
    cancel(): void {
      if (state === 'done') return
      state = 'done'
      deps.emit({ type: 'cancelled' })
    },
    active: () => state !== 'done',
    // Wait until every frame and transcription so far has been handled (for tests).
    idle: async () => {
      for (let i = 0; i < 3; i++) {
        await frames
        await chain
      }
    }
  }
}

export type Dictation = ReturnType<typeof createDictation>

// What the button says when a recording ends without words.
export const DIDNT_CATCH = 'Didn’t catch that. Nothing was added.'

// ---- Secret fields (passwords, keys) ----
// Dictated into a password box, the words go in as heard (no capitals, spaces
// or full stops added, a full stop Whisper put at the end dropped), and the
// button never shows them: no "what I heard" bubble, nothing kept.

export function insertSecret(value: string, selStart: number, selEnd: number, text: string): Insertion | null {
  const start = Math.max(0, Math.min(selStart, selEnd, value.length))
  const end = Math.min(value.length, Math.max(selStart, selEnd, start))
  const insert = text.replace(/\s+/g, ' ').trim().replace(/[.!?…]+$/, '')
  if (!insert) return null
  const result = value.slice(0, start) + insert + value.slice(end)
  return { start, end, insert, value: result, caret: start + insert.length }
}

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing'

// The bubble above the button while it works ('' for none). `partial` is what's
// been heard so far; a secret field never shows it.
export function dictationBubble(phase: DictationPhase, opts: { partial?: string; speaking?: boolean; secret?: boolean; hint?: string }): string {
  const partial = opts.secret ? '' : opts.partial ?? ''
  // A small note (the picked microphone wasn't there: the default is used) shows until words come.
  if (phase === 'recording') return partial || opts.hint || (opts.speaking ? 'Listening…' : 'Listening… start talking.')
  if (phase === 'transcribing') return partial || 'Transcribing…'
  if (phase === 'idle') return opts.hint ?? ''
  return '' // starting: the button shows its own "getting ready" text
}
