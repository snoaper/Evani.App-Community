// The listening loop behind "Hey Evani", independent of where the audio comes
// from and which models run: the speech worker (src/renderer/src/voice/
// voice.worker.ts) feeds it the microphone, the Node tests feed it WAV files.
//
// Audio arrives as 16 kHz mono samples. Every 32 ms frame goes through the
// voice activity detector (VAD); the speech model only runs on what you say:
//
//   wake   Each utterance (speech, then half a second of quiet) is transcribed
//          once, after 1.6 s of it or when it ends, and checked for the wake
//          phrase. Found: a command starts, from the start of that utterance.
//   reply  Each utterance is transcribed and handed over (answers to "Gauntlet
//          or Frontier?" or "Send it?").
//   off    Nothing runs except keeping the last few seconds of audio.
//
// The answer window: right after EVANI AI has asked you something out loud,
// listenForAnswer() listens for the reply with no wake phrase, the way
// push-to-talk does, for up to 8 s. Speech in that time is captured until the
// usual 1.2 s of quiet and handed over as an 'answer'. If nothing is heard, it
// ends quietly ('cancelled', why 'timeout'). Saying "Hey Evani" instead starts a
// new command as usual; push-to-talk, dictation or EVANI AI talking again take the
// microphone ('preempted' / 'dictation').
//
// A command (after the wake phrase, or push-to-talk) is transcribed live about
// once a second and ends after 1.2 s of quiet, a trailing "send"/"go", the
// hotkey again, or 28 s. "Cancel"/"never mind" drops it. If you only said
// "Hey Evani", it waits up to 5 s for the rest.
//
// Time is counted in samples, not by the clock, so a slow transcription
// never changes what was heard, and tests are exact. No runtime imports.

export type EngineMode = 'off' | 'wake' | 'reply'

export type EngineEvent =
  | { type: 'speech'; speaking: boolean }
  | { type: 'wake'; via: 'word' | 'key'; rest: string } // rest: the command heard so far ('' if none yet)
  | { type: 'capture'; text: string } // live transcript of the command
  | { type: 'finishing' } // the command ended; transcribing it
  | { type: 'command'; text: string; heard: string; ended: 'silence' | 'word' | 'key' | 'limit' }
  // answer: the id of the answer window that ended (see listenForAnswer)
  | { type: 'cancelled'; why: CancelWhy; heard?: string; answer?: number }
  | { type: 'reply'; text: string }
  | { type: 'answer'; id: number; text: string; ended: 'silence' | 'key' | 'limit' } // the reply to EVANI AI's question
  | { type: 'heard'; text: string } // an utterance without the wake phrase
  | { type: 'error'; message: string }

// preempted: push-to-talk, or EVANI AI talking again, closed an answer window;
// dictation: the message boxes' dictation took the microphone.
export type CancelWhy = 'word' | 'timeout' | 'key' | 'empty' | 'preempted' | 'dictation'

export interface EngineDeps {
  vad(frame: Float32Array): Promise<number> // speech probability of one frame
  transcribe(audio: Float32Array): Promise<string>
  findWake(text: string): { rest: string } | null
  // Optional second look before waking (wakeVeto in voice.ts): the same audio
  // transcribed again without the name in the prompt; false keeps it asleep.
  confirmWake?(audio: Float32Array, text: string): Promise<boolean>
  stripWake(text: string, relaxed?: boolean): string
  endOfCommand(text: string): { text: string; end: 'send' | 'cancel' | null }
  emit(event: EngineEvent): void
}

export const ENGINE_DEFAULTS = {
  sampleRate: 16000,
  frameSize: 512, // 32 ms, what Silero VAD expects
  startProb: 0.5, // speech starts above this...
  endProb: 0.35, // ...and continues while above this
  preRollMs: 300, // audio kept from just before speech was detected
  utteranceSilenceMs: 500,
  commandSilenceMs: 1200,
  wakeCheckMs: 1600,
  minSpeechMs: 200, // shorter blips (a click, a cough) are ignored
  commandWaitMs: 5000,
  answerWaitMs: 8000, // the answer window: how long to wait for you to start answering
  maxCommandMs: 28000, // Whisper hears at most 30 s at a time
  maxUtteranceMs: 12000,
  partialEveryMs: 1000,
  keepMs: 32000
}

export type EngineOptions = Partial<typeof ENGINE_DEFAULTS>

// The last `size` samples, addressed by their absolute position.
class AudioRing {
  private data: Float32Array
  private written = 0

  constructor(size: number) {
    this.data = new Float32Array(size)
  }

  get end(): number {
    return this.written
  }

  push(chunk: Float32Array): void {
    const size = this.data.length
    let offset = 0
    while (offset < chunk.length) {
      const at = (this.written + offset) % size
      const n = Math.min(chunk.length - offset, size - at)
      this.data.set(chunk.subarray(offset, offset + n), at)
      offset += n
    }
    this.written += chunk.length
  }

  slice(from: number, to: number): Float32Array {
    const size = this.data.length
    from = Math.max(from, this.written - size, 0)
    to = Math.min(to, this.written)
    const out = new Float32Array(Math.max(0, to - from))
    for (let i = 0; i < out.length; ) {
      const at = (from + i) % size
      const n = Math.min(out.length - i, size - at)
      out.set(this.data.subarray(at, at + n), i)
      i += n
    }
    return out
  }
}

interface Capture {
  start: number // first sample of the command (with the wake phrase, if any)
  // answer: the answer window (no wake phrase, like push-to-talk)
  via: 'word' | 'key' | 'answer'
  answer?: number // the answer window's id
  opened?: number // answer window: when it opened (the wait counts from here)
  waitMs?: number // answer window: how long to wait for speech
  wakeAt: number // when the wake phrase was confirmed (or the key pressed)
  waiting: boolean // only the wake phrase so far: waiting for the command
  waitFrom: number
  lastPartial: number
  finishing: boolean
  // What the wake check already heard, up to sample `knownEnd`: if nothing
  // was said after that, it's the command (no second transcription).
  known?: { text: string; heard: string; end: number }
}

export function createVoiceEngine(deps: EngineDeps, options: EngineOptions = {}) {
  const o = { ...ENGINE_DEFAULTS, ...options }
  const samples = (ms: number) => Math.round((ms * o.sampleRate) / 1000)
  const ring = new AudioRing(samples(o.keepMs))

  let mode: EngineMode = 'off'
  let deaf = false // EVANI AI is talking: treat the microphone as silent
  let leftover = new Float32Array(0)
  let frames: Promise<void> = Promise.resolve()

  // The utterance being heard.
  let speaking = false
  let segStart = 0 // with the pre-roll
  let segHeard = 0 // when speech was detected
  let lastSpeech = 0
  let speechFrames = 0
  let segChecked = false

  let capture: Capture | null = null
  // Bumped whenever the mode or command changes, so late results are dropped.
  let generation = 0

  // Transcriptions run one at a time.
  let asrChain: Promise<unknown> = Promise.resolve()
  let asrRunning = 0
  function transcribe(audio: Float32Array): Promise<string> {
    asrRunning++
    const run = asrChain.then(() => deps.transcribe(audio))
    asrChain = run.catch(() => {})
    return run
      .catch((e) => {
        deps.emit({ type: 'error', message: `Transcription failed: ${(e as Error)?.message ?? e}` })
        return ''
      })
      .finally(() => asrRunning--)
  }

  // The second look runs in the same queue as transcriptions.
  function confirm(audio: Float32Array, text: string): Promise<boolean> {
    if (!deps.confirmWake) return Promise.resolve(true)
    asrRunning++
    const run = asrChain.then(() => deps.confirmWake!(audio, text))
    asrChain = run.catch(() => {})
    return run.catch(() => true).finally(() => asrRunning--)
  }

  // ---- Frames ----

  function push(chunk: Float32Array): void {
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

  async function onFrame(frame: Float32Array): Promise<void> {
    ring.push(frame)
    const t = ring.end
    const listening = mode !== 'off' || capture !== null
    if (!listening) {
      if (speaking) endUtterance(t)
      return
    }
    const p = deaf ? 0 : await deps.vad(frame)

    if (!speaking) {
      if (p >= o.startProb) {
        speaking = true
        segStart = Math.max(0, t - o.frameSize - samples(o.preRollMs))
        segHeard = t - o.frameSize
        lastSpeech = t
        speechFrames = 1
        segChecked = false
        if (capture?.waiting) capture.waiting = false // the command has started
        deps.emit({ type: 'speech', speaking: true })
      }
    } else {
      if (p >= o.endProb) {
        lastSpeech = t
        speechFrames++
      }
      const tooLong = !capture && t - segStart >= samples(o.maxUtteranceMs)
      if (t - lastSpeech >= samples(o.utteranceSilenceMs) || tooLong) endUtterance(t)
    }

    if (capture) onCaptureFrame(t)
    else if (mode === 'wake' && speaking && !segChecked && lastSpeech - segHeard >= samples(o.wakeCheckMs)) {
      segChecked = true
      checkWake(segStart, t, true)
    }
  }

  function endUtterance(t: number): void {
    speaking = false
    deps.emit({ type: 'speech', speaking: false })
    const start = segStart
    const end = Math.min(t, lastSpeech + samples(150))
    if (capture || speechFrames * o.frameSize < samples(o.minSpeechMs)) return
    if (mode === 'wake' && !segChecked) {
      segChecked = true
      checkWake(start, end, false)
    } else if (mode === 'reply') {
      const gen = generation
      transcribe(ring.slice(start, end)).then((text) => {
        if (gen === generation && mode === 'reply' && text.trim()) deps.emit({ type: 'reply', text: text.trim() })
      })
    }
  }

  // ---- The wake phrase ----

  function checkWake(start: number, end: number, ongoing: boolean): void {
    const gen = generation
    const audio = ring.slice(start, end)
    transcribe(audio).then(async (text) => {
      if (gen !== generation || mode !== 'wake' || capture) return
      let found = deps.findWake(text)
      if (found && !(await confirm(audio, text))) found = null
      if (gen !== generation || mode !== 'wake' || capture) return
      if (!found) {
        if (text.trim()) deps.emit({ type: 'heard', text: text.trim() })
        return
      }
      // Still the same utterance (checked early), or new speech since: the command goes on.
      const goingOn = (ongoing && speaking && segStart === start) || (speaking && segStart > start)
      const rest = deps.endOfCommand(found.rest)
      generation++
      const c: Capture = {
        start,
        via: 'word',
        wakeAt: ring.end,
        waiting: !rest.text && !goingOn,
        waitFrom: ring.end,
        lastPartial: ring.end,
        finishing: false,
        known: rest.text && !ongoing ? { text: rest.text, heard: found.rest, end } : undefined
      }
      capture = c
      deps.emit({ type: 'wake', via: 'word', rest: rest.text })
      if (rest.end === 'cancel') cancelCapture('word', found.rest)
      else if (rest.end === 'send' && rest.text && !goingOn) complete(c, rest.text, found.rest, 'word')
    })
  }

  // ---- The command ----

  function onCaptureFrame(t: number): void {
    const c = capture!
    if (c.finishing) return
    if (t - c.start >= samples(o.maxCommandMs)) return finish(c, 'limit')
    if (c.waiting) {
      if (t - c.waitFrom >= samples(o.commandWaitMs)) cancelCapture('timeout')
      return
    }
    const heardSomething = lastSpeech > c.start
    if (!heardSomething) {
      // Push-to-talk or the answer window, nothing said yet.
      if (c.via === 'answer') {
        if (t - c.opened! >= samples(c.waitMs!)) cancelCapture('timeout')
      } else if (t - c.start >= samples(o.commandWaitMs)) cancelCapture('timeout')
      return
    }
    if (!speaking && t - lastSpeech >= samples(o.commandSilenceMs)) {
      // Nothing said since the wake check heard the whole command: done.
      if (c.known && lastSpeech <= c.known.end) return complete(c, c.known.text, c.known.heard, 'silence')
      return finish(c, 'silence')
    }
    // Live transcript, about once a second while you're talking.
    if (asrRunning === 0 && t - c.lastPartial >= samples(o.partialEveryMs) && lastSpeech > c.lastPartial) {
      c.lastPartial = t
      partial(c, t)
    }
  }

  const commandText = (c: Capture, text: string) => (c.via === 'word' ? deps.stripWake(text, true) : text.trim())

  // "Hey Evani, ..." said in the answer window: a new command, as usual.
  function wakeInAnswer(c: Capture, text: string): void {
    if (c.via !== 'answer') return
    const found = deps.findWake(text)
    if (!found) return
    c.via = 'word'
    delete c.answer
    c.wakeAt = ring.end
    deps.emit({ type: 'wake', via: 'word', rest: deps.endOfCommand(found.rest).text })
  }

  function partial(c: Capture, t: number): void {
    transcribe(ring.slice(c.start, t)).then((text) => {
      if (capture !== c || c.finishing) return
      wakeInAnswer(c, text)
      if (c.via === 'answer') {
        // An answer: "cancel"/"never mind" drops it; otherwise it ends with the quiet.
        const heard = text.trim()
        deps.emit({ type: 'capture', text: heard })
        if (deps.endOfCommand(heard).end === 'cancel') cancelCapture('word', heard)
        return
      }
      const heard = commandText(c, text)
      const control = deps.endOfCommand(heard)
      deps.emit({ type: 'capture', text: control.end ? control.text : heard })
      if (control.end === 'cancel') cancelCapture('word', heard)
      else if (control.end === 'send' && control.text && !speaking) complete(c, control.text, heard, 'word')
    })
  }

  function finish(c: Capture, ended: 'silence' | 'key' | 'limit'): void {
    c.finishing = true
    deps.emit({ type: 'finishing' })
    const end = Math.min(ring.end, lastSpeech + samples(200))
    transcribe(ring.slice(c.start, end)).then((text) => {
      if (capture !== c) return
      wakeInAnswer(c, text)
      if (c.via === 'answer') return finishAnswer(c, text.trim(), ended)
      const heard = commandText(c, text)
      const control = deps.endOfCommand(heard)
      if (control.end === 'cancel') return cancelCapture('word', heard)
      if (!control.text) {
        // Only "Hey Evani" so far: keep waiting for the rest (5 s from the wake phrase).
        if (c.via === 'word' && ended === 'silence' && ring.end - c.wakeAt < samples(o.commandWaitMs)) {
          c.finishing = false
          c.waiting = !speaking
          c.waitFrom = c.wakeAt
          return
        }
        return cancelCapture(c.via === 'key' ? 'empty' : 'timeout', heard)
      }
      complete(c, control.text, heard, control.end === 'send' ? 'word' : ended)
    })
  }

  function complete(c: Capture, text: string, heard: string, ended: 'silence' | 'word' | 'key' | 'limit'): void {
    if (capture !== c) return
    capture = null
    mode = 'off' // whoever handles the command picks what to listen for next
    generation++
    deps.emit({ type: 'command', text, heard, ended })
  }

  function finishAnswer(c: Capture, heard: string, ended: 'silence' | 'key' | 'limit'): void {
    if (deps.endOfCommand(heard).end === 'cancel') return cancelCapture('word', heard)
    if (!heard) {
      // Only a noise (a cough, a click): keep waiting until the window's time is up.
      if (ended === 'silence' && ring.end - c.opened! < samples(c.waitMs!)) {
        c.finishing = false
        c.start = ring.end
        c.lastPartial = ring.end
        return
      }
      return cancelCapture('timeout')
    }
    capture = null
    mode = 'off' // whoever handles the answer picks what to listen for next
    generation++
    deps.emit({ type: 'answer', id: c.answer!, text: heard, ended })
  }

  function cancelCapture(why: CancelWhy, heard?: string): void {
    const c = capture
    capture = null
    // An answer window that ends unanswered leaves the mode as it was (the
    // wake phrase, usually); a command leaves it to whoever handles it.
    if (c?.via !== 'answer') mode = 'off'
    generation++
    deps.emit({ type: 'cancelled', why, ...(heard ? { heard } : {}), ...(c?.via === 'answer' ? { answer: c.answer } : {}) })
  }

  // The answer window: EVANI AI has just asked you something; listen for the
  // reply with no wake phrase (see the top of this file).
  function listenForAnswer(id: number, waitMs: number = o.answerWaitMs): boolean {
    if (capture) {
      deps.emit({ type: 'cancelled', why: 'preempted', answer: id })
      return false
    }
    generation++
    // From now on only: nothing from before (EVANI AI's own voice) is in it.
    capture = {
      start: ring.end,
      via: 'answer',
      answer: id,
      opened: ring.end,
      waitMs,
      wakeAt: ring.end,
      waiting: false,
      waitFrom: ring.end,
      lastPartial: ring.end,
      finishing: false
    }
    return true
  }

  // Close the answer window (id: only that one) without an answer.
  function stopAnswer(id?: number, why: CancelWhy = 'preempted'): void {
    if (capture?.via === 'answer' && (id === undefined || capture.answer === id)) cancelCapture(why)
  }

  const answering = () => capture?.via === 'answer'
  const answerHeard = () => !!capture && capture.via === 'answer' && lastSpeech > capture.start

  // Push-to-talk pressed again, or "Done" clicked: finish the command now.
  function finishCommand(): void {
    const c = capture
    if (!c || c.finishing) return
    if (lastSpeech > c.start) finish(c, 'key')
    else cancelCapture('empty')
  }

  return {
    push,
    // Wait until every frame pushed so far has been handled (for tests).
    idle: async () => {
      for (let i = 0; i < 3; i++) {
        await frames
        await asrChain
      }
    },
    setMode(next: EngineMode): void {
      if (next === mode) return
      mode = next
      generation++
      segChecked = speaking // an utterance already under way isn't checked halfway
    },
    getMode: () => mode,
    // Ignore the microphone while EVANI AI is speaking. If she talks again while
    // waiting for an answer nobody has started giving, that window closes.
    setDeaf(on: boolean): void {
      deaf = on
      if (on && answering() && !answerHeard()) stopAnswer(undefined, 'preempted')
    },
    capturing: () => capture !== null,
    listenForAnswer,
    stopAnswer,
    answering,
    // Push-to-talk: start a command now, or (pressed again) finish it. In the
    // answer window: finishes the answer you're giving, or (nothing said yet)
    // closes the window and starts a command of its own.
    toggleCommand(): void {
      if (answering() && !answerHeard()) stopAnswer(undefined, 'preempted')
      if (capture) return finishCommand()
      generation++
      capture = {
        start: Math.max(0, ring.end - samples(o.preRollMs)),
        via: 'key',
        wakeAt: ring.end,
        waiting: false,
        waitFrom: ring.end,
        lastPartial: ring.end,
        finishing: false
      }
      deps.emit({ type: 'wake', via: 'key', rest: '' })
    },
    finishCommand,
    cancel(): void {
      if (capture) cancelCapture('key')
    }
  }
}

export type VoiceEngine = ReturnType<typeof createVoiceEngine>
