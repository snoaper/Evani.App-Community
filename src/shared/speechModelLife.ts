// When the speech model (Whisper and the voice detector, in the window's speech worker) is
// loaded and let go. As the owner asked (1 Nov 2026), dictation is ready all the time while
// Evani.App is open. So:
//
//   - it is warmed up in the background a few seconds after the window has appeared
//     (SPEECH_WARMUP_DELAY_MS), never before, so the window and a test start are never held up;
//   - once loaded it stays loaded for the whole app session: never unloaded when idle, after a
//     dictation, or when voice control ("Hey Evani") is turned off (about 350 MB, accepted);
//   - it is loaded again only for another model (Settings › Voice) or after it failed;
//   - test starts (--smoke-test, VIBEDECK_HEADLESS, Restart & update's test start) skip the
//     warm-up: main/voice.ts answers voice:keepReady with warm: false there;
//   - a warm-up that fails leaves the old on-demand load in place: the next mic press loads it,
//     and the mic button says the background load didn't finish (warmState 'failed').
//
// Electron-free and DOM-free, so the rule is tested directly (tests/speechModelLife.test.mjs);
// src/renderer/src/voice/controller.ts gives it the worker.

// After the window reports ready: long enough for the first screen to settle.
export const SPEECH_WARMUP_DELAY_MS = 4000

export type WarmState = 'idle' | 'warming' | 'ready' | 'failed' | 'skipped'

export interface WarmUpPlanInput {
  testStart: boolean // a smoke test or headless test copy (main/voice.ts voice:keepReady)
  modelReady: boolean // the model's files are on this computer (else: the first download comes first)
}

export type WarmUpPlan = { warm: true } | { warm: false; why: 'test-start' | 'not-downloaded' }

export function speechWarmUpPlan(o: WarmUpPlanInput): WarmUpPlan {
  if (o.testStart) return { warm: false, why: 'test-start' }
  if (!o.modelReady) return { warm: false, why: 'not-downloaded' }
  return { warm: true }
}

// What the controller lends the rule: its worker.
export interface SpeechPort<M> {
  loadedModel(): M | null // the model loaded or loading (null: none)
  failed(): boolean // the last load failed (or the worker stopped)
  inUse(): boolean // a dictation is under way: never pulled from under it
  boot(model: M, prompt: string): Promise<void> // load, or join the load under way
  unload(): void
}

export interface SpeechModelLife<M> {
  // Loaded and ready for `model`: joins a load under way, reloads only for another model or after
  // a failure (never while a dictation uses it).
  ensure(model: M, prompt: string): Promise<void>
  // The background warm-up. Never throws: a failure is recorded (warmState 'failed') and the next
  // ensure() loads on demand, as before.
  warmUp(model: M, prompt?: string): Promise<WarmState>
  skip(): void // the warm-up was skipped (a test start, or no model yet)
  // A dictation ended, EVANI AI went idle or voice control was turned off: the model is kept.
  released(): void
  warmState(): WarmState
  warmError(): string
  subscribe(listener: () => void): () => void
}

export function createSpeechModelLife<M>(port: SpeechPort<M>): SpeechModelLife<M> {
  let warm: WarmState = 'idle'
  let error = ''
  const listeners = new Set<() => void>()
  const setWarm = (w: WarmState, e = '') => {
    if (w === warm && e === error) return
    warm = w
    error = e
    listeners.forEach((l) => l())
  }

  const ensure = (model: M, prompt: string): Promise<void> => {
    const current = port.loadedModel()
    if (current !== null && (current !== model || port.failed()) && !port.inUse()) port.unload()
    const p = port.boot(model, prompt)
    // An on-demand load after a failed warm-up that works: the mic is ready after all.
    p.then(
      () => {
        if (warm === 'failed') setWarm('ready')
      },
      () => {}
    )
    return p
  }

  return {
    ensure,
    async warmUp(model, prompt = '') {
      setWarm('warming')
      try {
        await ensure(model, prompt)
        setWarm('ready')
      } catch (e) {
        setWarm('failed', (e as Error)?.message || String(e))
      }
      return warm
    },
    skip() {
      if (warm === 'idle') setWarm('skipped')
    },
    released() {
      // Kept for the whole app session (see the top of this file): nothing to do.
    },
    warmState: () => warm,
    warmError: () => error,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
