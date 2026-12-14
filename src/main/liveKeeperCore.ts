// Evani.Live Stream: keeping a live stream going (docs/concepts/evani-live-stream-experience.md,
// theme 1 step 6 and theme 3 step 4; answers Q-LIVE-02 with its option b, lengthened). Without
// Electron: liveStream.ts gives it the stream's encoder process to start and watch; the headless
// check (scripts/live-keeper-check.mjs) gives it a real ffmpeg sending to a receiver on this computer;
// tests/liveKeeper.test.mjs a pretend clock.
//
//   - the encoder stops because the video encoder failed (a driver restart, a card that can't
//     encode): the next step of the chain (the other card, Windows' encoder, the processor) starts
//     at once, the stream keeps going, and one plain sentence says what happened;
//   - the connection drops (or ffmpeg stops sending for 10 s): it tries again after 1, 2, 4, 8, 15,
//     30, 30 and 30 seconds (about 2 minutes), "Reconnecting… try 3 of 8", the viewers' link the
//     same; once it has sent steadily for 4 s it asks YouTube whether the broadcast is really still
//     live, and only then says "Back live";
//   - YouTube refused the stream key, YouTube ended the broadcast meanwhile, no encoder is left, or
//     2 minutes passed: it gives up with one sentence, and the stream ends as before.
//   - a planned restart (a new picture size or bitrate chosen while live): the encoder is stopped on
//     purpose, the caller rebuilds what it needs, then the encoder starts again at once on the same
//     stream key. It never counts as a reconnect try, and once it sends steadily YouTube is asked
//     whether the broadcast is still live (a short blink for viewers, about 1-3 s).

import type { EncodeStep } from './liveGpuCore'

export type ExitKind = 'encoder' | 'connection' | 'key' | 'other'

// What ffmpeg's last words say stopped it.
export function exitKind(stderr: string): ExitKind {
  const s = String(stderr ?? '')
  if (/Server returned 4\d\d|Unauthorized|Forbidden|Server error: Unauthorized|stream key/i.test(s)) return 'key'
  if (/No capable devices|No NVENC capable|InitializeEncoder failed|Cannot load nvcuda|nvEncodeAPI|OpenEncodeSessionEx|Error while opening encoder|Could not open encoder|Error creating a MFX session|MFX|AMF[^\n]*(fail|error)|Error (submitting|sending) (a )?(video )?frame(s)? to the encoder|Error while encoding|EncodePicture failed|device (removed|lost|hung)|DXGI_ERROR_DEVICE|h264_mf[^\n]*(fail|error)/i.test(s)) return 'encoder'
  if (/Connection refused|Cannot open connection|Connection timed out|Network is unreachable|Failed to resolve hostname|Broken pipe|End of file|Error number -10053|Error number -10054|Connection reset|I\/O error|Input\/output error|Failed to update header|Error writing trailer|RTMP_|rtmp/i.test(s)) return 'connection'
  return 'other'
}

// Why an encoder stopped, for the sentence.
export function encoderWhy(stderr: string): string {
  const s = String(stderr ?? '')
  if (/device (removed|lost|hung)|DXGI_ERROR_DEVICE|driver/i.test(s)) return 'its driver restarted'
  if (/No capable devices|No NVENC capable|Cannot load|Error creating a MFX session|InitializeEncoder|Error while opening encoder|Could not open encoder/i.test(s)) return 'it couldn’t start'
  return 'it stopped answering'
}

export const RETRY_WAITS_S: readonly number[] = [1, 2, 4, 8, 15, 30, 30, 30] // 8 tries, 2 minutes in all
export const STEADY_MS = 4000 // sending this long after a start counts as sending again
export const STALL_MS = 10_000 // no new picture sent for this long: the connection is treated as lost
export const WATCH_MS = 1000 // how often the stall watch looks
export const VERIFY_EVERY_MS = 5000
export const VERIFY_TRIES = 6 // then "sending again; YouTube hasn't confirmed yet"
export const SAID_KEEP_MS = 60_000 // how long a "Back live" or "Switched" sentence stays

export type KeeperMode = 'running' | 'reconnecting' | 'verifying' | 'offline'

export interface KeeperSwitch {
  at: number
  from: string // labels
  to: string
  why: string
}

export interface KeeperState {
  mode: KeeperMode
  current: EncodeStep | null
  failed: string[] // chain step ids that stopped working this stream
  tryN: number // the reconnect try under way (1..8), 0 when not reconnecting
  of: number
  waitS: number // the wait before the try under way
  awaySince: number | null // when the connection was lost
  said: { words: string; at: number; kind: 'back' | 'switched' | 'unconfirmed' } | null
  switches: KeeperSwitch[]
  ended: string | null // the sentence it gave up with
  restarting: string | null // a planned restart is under way: its plain words ("Changing to 720p30…")
}

export interface KeeperDeps {
  chain: readonly EncodeStep[]
  start(step: EncodeStep): void // start the encoder process with this step (its exit comes back as exited())
  kill(): void // stop the running encoder process (a stall): its exit comes back as exited()
  verify(): Promise<'live' | 'ended' | 'waiting'> // YouTube: is the broadcast live and the stream active?
  giveUp(words: string): void // the stream ends with these words
  changed(): void
  now(): number
  later(ms: number, fn: () => void): () => void // a timer; the function cancels it
}

export function createKeeper(d: KeeperDeps) {
  const st: KeeperState = { mode: 'running', current: d.chain[0] ?? null, failed: [], tryN: 0, of: RETRY_WAITS_S.length, waitS: 0, awaySince: null, said: null, switches: [], ended: null, restarting: null }
  let doneWords: string | null = null // what to say once the planned restart is confirmed
  let firstFrameAt: number | null = null
  let lastFrame = -1
  let lastAdvance = 0
  let steady = false
  let procOn = false // an encoder process is running (started, not yet exited)
  let pending: (() => void) | null = null
  let watch: (() => void) | null = null
  let disposed = false

  const cancel = () => {
    pending?.()
    pending = null
  }
  const say = (words: string, kind: NonNullable<KeeperState['said']>['kind']) => (st.said = { words, at: d.now(), kind })
  const end = (words: string) => {
    if (st.ended) return
    st.mode = 'offline'
    st.ended = words
    cancel()
    watch?.()
    watch = null
    d.changed()
    d.giveUp(words)
  }
  // A planned restart is under way: the encoder's exit is expected and nothing is started until finishRestart().
  let planned = false
  const launch = () => {
    if (disposed || st.ended || !st.current) return
    firstFrameAt = null
    lastFrame = -1
    lastAdvance = d.now()
    steady = false
    procOn = true
    d.start(st.current)
  }
  const watchdog = () => {
    const due = d.now() + WATCH_MS
    watch = d.later(WATCH_MS, () => {
      watch = null
      if (disposed || st.ended) return
      // The watch itself ran late: Evani.App's main process was busy (the frozen stream, 2026-11-22: 11-25 s
      // stalls, and each time a working encoder was stopped as "no picture for 10 s", because this tick runs
      // before the encoder's progress that waited meanwhile is read). Time this side couldn't look doesn't count.
      const late = d.now() - due
      // Never past now: progress read just before this late tick is already counted.
      if (late > WATCH_MS) lastAdvance = Math.min(d.now(), lastAdvance + late)
      // ffmpeg can hang on a dead connection instead of exiting: no picture sent for 10 s ends it.
      if (procOn && !planned && d.now() - lastAdvance > STALL_MS) {
        lastAdvance = d.now() // once per stall
        d.kill()
      }
      watchdog()
    })
  }

  async function confirm(): Promise<void> {
    for (let i = 0; i < VERIFY_TRIES && !disposed && !st.ended && st.mode === 'verifying'; i++) {
      let r: 'live' | 'ended' | 'waiting' = 'waiting'
      try {
        r = await d.verify()
      } catch {
        r = 'waiting'
      }
      if (disposed || st.ended || st.mode !== 'verifying') return
      if (r === 'ended') return end('Offline: YouTube ended the broadcast while the connection was away. Go live again when you’re ready.')
      if (r === 'live') {
        const away = st.awaySince !== null ? Math.max(1, Math.round((d.now() - st.awaySince) / 1000)) : 0
        st.mode = 'running'
        st.tryN = 0
        st.awaySince = null
        if (doneWords) say(doneWords, 'back')
        else say(`Back live. YouTube confirms viewers can see you.${away ? ` You were away for ${away} second${away === 1 ? '' : 's'}.` : ''}`, 'back')
        doneWords = null
        d.changed()
        return
      }
      await new Promise<void>((res) => {
        pending = d.later(VERIFY_EVERY_MS, () => {
          pending = null
          res()
        })
      })
    }
    if (!disposed && !st.ended && st.mode === 'verifying') {
      st.mode = 'running'
      st.tryN = 0
      st.awaySince = null
      say('Sending again. YouTube hasn’t confirmed yet that viewers can see you; it can take a minute.', 'unconfirmed')
      d.changed()
    }
  }

  function reconnect(): void {
    st.restarting = null // a planned restart that failed to start is an ordinary lost connection now
    doneWords = null
    if (st.mode === 'running' || st.mode === 'verifying') {
      if (st.awaySince === null) st.awaySince = d.now()
    }
    if (st.tryN >= RETRY_WAITS_S.length) return end('Offline: the internet didn’t come back in 2 minutes. Go live again when it’s back.')
    st.mode = 'reconnecting'
    st.waitS = RETRY_WAITS_S[st.tryN]
    st.tryN += 1
    d.changed()
    cancel()
    pending = d.later(st.waitS * 1000, () => {
      pending = null
      launch()
    })
  }

  return {
    state: (): KeeperState => st,
    begin(): void {
      if (!st.current) return end('No video encoder works on this computer.')
      launch()
      watchdog()
    },
    // The encoder's progress: its picture count. Steady sending after a (re)start counts as back.
    progress(frame: number): void {
      if (disposed || st.ended) return
      const now = d.now()
      if (frame > lastFrame) {
        if (lastFrame >= 0 || frame > 0) lastAdvance = now
        lastFrame = frame
        if (frame > 0 && firstFrameAt === null) firstFrameAt = now
      }
      if (!steady && firstFrameAt !== null && now - firstFrameAt >= STEADY_MS) {
        steady = true
        if (st.mode === 'reconnecting' || (st.restarting && st.mode === 'running' && doneWords !== null)) {
          st.mode = 'verifying'
          st.restarting = null
          d.changed()
          void confirm()
        }
      }
    },
    // A planned restart, step 1: stop the encoder on purpose and start nothing until finishRestart().
    // `words` is what the tab says while it happens; `done` after YouTube confirms the broadcast.
    // Not a reconnect: it never uses a try (the same stream key, the same retry budget as before).
    beginRestart(words: string, done: string): void {
      if (disposed || st.ended) return
      planned = true
      st.restarting = words
      doneWords = done
      // Still confirming a reconnect with YouTube: that check stops here and the restart's own check (once the
      // new encoder sends steadily) takes over; left 'verifying', it would never start and the tab would keep
      // saying "Changing to…".
      if (st.mode === 'verifying') st.mode = 'running'
      cancel()
      d.changed()
      if (procOn) d.kill()
    },
    // Step 2: the encoder starts again (with whatever the caller changed meanwhile), a keyframe at once.
    finishRestart(): void {
      if (!planned) return
      planned = false
      if (disposed || st.ended) return
      cancel()
      d.changed()
      launch()
    },
    // The planned restart is over without starting (the stream is ending): nothing left to wait for.
    abortRestart(): void {
      planned = false
      st.restarting = null
      doneWords = null
    },
    restartingNow: (): boolean => planned,
    // The encoder process ended by itself: why, from its last words.
    exited(stderr: string): void {
      procOn = false
      if (disposed || st.ended) return
      if (planned) return // on purpose: finishRestart() starts it again
      const kind = exitKind(stderr)
      if (kind === 'key') return end('YouTube didn’t accept the stream key. Sign in again and go live again.')
      // A video encoder that failed: the next step of the chain, at once. Anything else (the
      // connection, or no clear reason) is tried again on the same encoder.
      if (kind === 'encoder') {
        const from = st.current
        if (from) st.failed.push(from.id)
        const next = d.chain.find((s) => !st.failed.includes(s.id)) ?? null
        if (!from || !next) return end('Offline: no video encoder works right now. Restart the computer, or pick another card under Details, then go live again.')
        st.current = next
        const why = encoderWhy(stderr)
        st.switches.push({ at: d.now(), from: from.label, to: next.label, why })
        say(`${from.label.charAt(0).toUpperCase()}${from.label.slice(1)} stopped encoding (${why}). Switched to ${next.label}; the stream kept going.`, 'switched')
        d.changed()
        cancel()
        launch()
        return
      }
      reconnect()
    },
    // The stream ended (Stop, or the app quits): no more timers or starts.
    dispose(): void {
      disposed = true
      cancel()
      watch?.()
      watch = null
    }
  }
}

export type Keeper = ReturnType<typeof createKeeper>
