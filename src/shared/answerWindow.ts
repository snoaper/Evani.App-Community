// Answering EVANI AI without "Hey Evani": when she asks you a direct question out
// loud ("Did you mean LastLight or Frontier?", "Shall I restart and update?",
// or a spoken reply that ends in a question), she keeps listening for about
// 8 s once she has finished speaking, so you can just answer.
//
//   wantsAnswer(text, target)  only direct questions: a question card, or words
//                              ending in "?". Statements never open it.
//   createAnswerWindow(deps)   the window itself: it waits for her voice to end
//                              (plus a 0.2 s guard, so she never hears herself),
//                              then opens the listening loop's answer capture
//                              (voiceEngine.ts listenForAnswer, the push-to-talk
//                              path without the key) and reports how it ended:
//                                answer     what you said, for its target
//                                cancel     "cancel"/"never mind" (or Esc)
//                                timeout    nothing said: back to "Hey Evani", quietly
//                                preempted  dictation, push-to-talk or a new
//                                           "Hey Evani" took the microphone
//   routeAnswer(target, text)  where the answer goes: EVANI AI's card, back to her
//                              as a follow-up, or the project that asked.
//
// Pure (no runtime imports): used by src/renderer/src/voice/VoiceLayer.tsx and
// tested with a scripted clock in tests/voice.test.mjs.

export const ANSWER_WINDOW_MS = 8000
// EVANI AI's voice has ended; the room's echo has died down (tts.ts stays deaf 180 ms).
export const ANSWER_GUARD_MS = 200

// Who asked, so the answer goes back there.
export type AnswerTarget =
  | { kind: 'card' } // EVANI AI's question or confirmation card on screen: the answer resolves it
  | { kind: 'tess' } // a question in EVANI AI's spoken reply: back to her as a follow-up
  | { kind: 'project'; projectId: string } // a project's question, read out: to that project's chat
  | { kind: 'command' } // a question from the local parser (EVANI AI's agent off): a new command

// Did she ask something? Words ending in a question mark (quotes and brackets
// after it don't count).
export function isDirectQuestion(text: string): boolean {
  const t = String(text ?? '').replace(/[\s"'’”)\]»]+$/u, '')
  return /[?？]$/.test(t)
}

// Only direct questions open the window: a question card always, otherwise a question mark.
export const wantsAnswer = (text: string, target: AnswerTarget): boolean => target.kind === 'card' || isDirectQuestion(text)

// Words that drop the question instead of answering it.
export const DROP_ANSWER = /^\s*(cancel|never ?mind|forget it|stop|nothing|neither|none)\b/i

export type AnswerRoute =
  | { to: 'drop' }
  | { to: 'card'; text: string }
  | { to: 'tess'; text: string } // EVANI AI's agent, as a follow-up (it remembers what she asked)
  | { to: 'project'; projectId: string; text: string } // that project's chat (prompt engineer, or queued if busy)
  | { to: 'command'; text: string }

export function routeAnswer(target: AnswerTarget, text: string): AnswerRoute {
  const t = String(text ?? '').trim()
  // A card has its own words for "no" (matchConfirm, matchChoice): it gets them all.
  if (target.kind === 'card') return { to: 'card', text: t }
  if (!t || DROP_ANSWER.test(t)) return { to: 'drop' }
  if (target.kind === 'project') return { to: 'project', projectId: target.projectId, text: t }
  return { to: target.kind, text: t }
}

// ---- The window ----

export interface AnswerWindowState {
  id: number
  target: AnswerTarget
  status: 'waiting' | 'open' // waiting: EVANI AI is still asking; open: listening
  deadline: number // open: when the 8 s run out (if you haven't started answering)
  hearing: boolean // you've started answering: the countdown stops
  text: string // what you've said so far
}

type Ending =
  | { kind: 'answer'; text: string }
  | { kind: 'cancel' }
  | { kind: 'timeout' }
  | { kind: 'preempted'; by: 'dictation' | 'push-to-talk' | 'wake' | 'speaking' }

// tag: what the owner said was on screen when it asked (see ask()).
export type AnswerOutcome = Ending & { target: AnswerTarget; tag: unknown }

// The listening loop's events the window cares about (a subset of EngineEvent).
export type AnswerEngineEvent =
  | { type: 'speech'; speaking: boolean }
  | { type: 'wake'; via: 'word' | 'key' }
  | { type: 'capture'; text: string }
  | { type: 'answer'; id: number; text: string }
  | { type: 'cancelled'; why: string; answer?: number }
  | { type: string }

export interface AnswerWindowDeps {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  now(): number
  isSpeaking(): boolean // EVANI AI's voice is playing
  isDictating(): boolean // the message boxes' dictation has the microphone
  listen(id: number, waitMs: number): Promise<void> // open the microphone and the answer capture
  stop(id: number): void // close the answer capture
  onChange(state: AnswerWindowState | null): void
  onOutcome(outcome: AnswerOutcome): void
}

export interface AnswerWindowOptions {
  waitMs?: number
  guardMs?: number
}

export function createAnswerWindow(deps: AnswerWindowDeps, options: AnswerWindowOptions = {}) {
  const waitMs = options.waitMs ?? ANSWER_WINDOW_MS
  const guardMs = options.guardMs ?? ANSWER_GUARD_MS
  let nextId = 0
  let current: (AnswerWindowState & { tag: unknown }) | null = null
  let timer: unknown = null

  const clear = () => {
    if (timer !== null) deps.clearTimer(timer)
    timer = null
  }
  const publish = () => {
    if (!current) return deps.onChange(null)
    const { tag: _tag, ...state } = current
    deps.onChange(state)
  }

  // The window ends; `outcome` says how (none: closed by the window's owner).
  function end(outcome?: Ending, stopEngine = false): void {
    const c = current
    if (!c) return
    current = null
    clear()
    if (stopEngine && c.status === 'open') deps.stop(c.id)
    publish()
    if (outcome) deps.onOutcome({ ...outcome, target: c.target, tag: c.tag })
  }

  function open(id: number): void {
    const c = current
    if (!c || c.id !== id || c.status !== 'waiting') return
    // She's talking again (another sentence), or dictation has the microphone: no window.
    if (deps.isSpeaking()) return end({ kind: 'preempted', by: 'speaking' })
    if (deps.isDictating()) return end({ kind: 'preempted', by: 'dictation' })
    c.status = 'open'
    c.deadline = deps.now() + waitMs
    publish()
    // Should the listening loop never report back (it stopped): give up a little
    // after the 8 s, or (once you've started answering) after its 28 s limit.
    const watch = (ms: number, extended: boolean) => {
      timer = deps.setTimer(() => {
        timer = null
        if (current?.id !== id) return
        if (current.hearing && !extended) return watch(30_000, true)
        end({ kind: 'timeout' }, true)
      }, ms)
    }
    watch(waitMs + 3000, false)
    deps.listen(id, waitMs).catch(() => {
      if (current?.id === id) end({ kind: 'timeout' })
    })
  }

  return {
    // EVANI AI is asking `target` something; `spoken` resolves when her voice has
    // ended (at once if she isn't speaking). `tag`: the owner's note of what was
    // on screen (VoiceLayer's phase), handed back with the outcome.
    ask(target: AnswerTarget, spoken: Promise<unknown>, tag?: unknown): number {
      end(undefined, true)
      const id = ++nextId
      current = { id, target, status: 'waiting', deadline: 0, hearing: false, text: '', tag }
      publish()
      spoken
        .catch(() => {})
        .then(() => {
          if (current?.id !== id) return
          clear()
          timer = deps.setTimer(() => {
            timer = null
            open(id)
          }, guardMs)
        })
      return id
    },
    // The owner closes it (a new question, the card was answered by a click...).
    close(): void {
      end(undefined, true)
    },
    // Esc or the card's Cancel while listening.
    cancel(): void {
      end({ kind: 'cancel' }, true)
    },
    state: (): AnswerWindowState | null => {
      if (!current) return null
      const { tag: _tag, ...state } = current
      return state
    },
    tag: (): unknown => current?.tag,
    // The listening loop's events.
    onEngine(e: AnswerEngineEvent): void {
      const c = current
      if (!c) return
      switch (e.type) {
        case 'wake': {
          // "Hey Evani" (also said inside the window) or push-to-talk: a new command.
          const via = (e as { via: string }).via
          return end({ kind: 'preempted', by: via === 'key' ? 'push-to-talk' : 'wake' }, true)
        }
        case 'speech':
          if (c.status === 'open' && (e as { speaking: boolean }).speaking && !c.hearing) {
            c.hearing = true
            publish()
          }
          return
        case 'capture':
          if (c.status === 'open' && c.hearing) {
            c.text = (e as { text: string }).text
            publish()
          }
          return
        case 'answer': {
          const a = e as { id: number; text: string }
          if (a.id === c.id) end({ kind: 'answer', text: a.text })
          return
        }
        case 'cancelled': {
          const x = e as { why: string; answer?: number }
          if (x.answer !== c.id) return
          if (x.why === 'timeout' || x.why === 'empty') return end({ kind: 'timeout' })
          if (x.why === 'dictation') return end({ kind: 'preempted', by: 'dictation' })
          if (x.why === 'preempted') return end({ kind: 'preempted', by: deps.isSpeaking() ? 'speaking' : 'push-to-talk' })
          return end({ kind: 'cancel' }) // "cancel", "never mind", the Cancel button
        }
      }
    },
    dispose(): void {
      end(undefined, true)
    }
  }
}

export type AnswerWindow = ReturnType<typeof createAnswerWindow>
