// The speech model's background warm-up (src/shared/speechModelLife.ts): a few seconds after the
// window has appeared, so dictation starts at once; it then stays loaded for the whole session.
// Skipped in a test start, and until the model's first download has finished (then it warms up).
// The worker runs off the page's thread (voice.worker.ts); nothing here waits on it. From then on the
// microphone stands by while the window is in front (voice/controller.ts enableMicStandby).

import { useEffect, useRef } from 'react'
import { SPEECH_WARMUP_DELAY_MS, speechWarmUpPlan } from '../../../shared/speechModelLife'
import type { VoiceModelId } from '../../../shared/voice'
import { api } from '../util'
import * as listen from './controller'

// For checks: <html data-speech-warm="…"> (warming / ready / failed / skipped-…), timings in the console.
const mark = (s: string) => {
  document.documentElement.dataset.speechWarm = s
}

export function useSpeechWarmUp(windowShown: boolean, model: VoiceModelId | null): void {
  const awaitingDownload = useRef<VoiceModelId | null>(null)

  useEffect(() => {
    if (!windowShown || !model) return
    let cancelled = false
    const shownAt = performance.now()
    const run = async () => {
      // A test start, or an unknown answer: skipped (the safe side; dictation loads on a press).
      const keep = await api.voiceKeepReady().catch(() => ({ testStart: true }))
      const models = await api.voiceModels().catch(() => null)
      if (cancelled) return
      const plan = speechWarmUpPlan({ testStart: keep.testStart, modelReady: !!models?.[model]?.ready })
      if (!plan.warm) {
        listen.skipWarmUp()
        awaitingDownload.current = plan.why === 'not-downloaded' ? model : null
        return mark(`skipped-${plan.why}`)
      }
      awaitingDownload.current = null
      mark('warming')
      // The microphone stands by while the window is in front (src/shared/micStart.ts), so a
      // press is live at once; never in a test start, never before the model is there.
      listen.enableMicStandby()
      const startedAt = performance.now()
      const result = await listen.warmUp(model)
      if (cancelled) return
      mark(result)
      const end = performance.now()
      console.info(
        `[voice] speech model warm-up ${result}: started ${Math.round(startedAt - shownAt)} ms after the window appeared, ready ${Math.round(end - shownAt)} ms after (${Math.round(end - startedAt)} ms to load)`
      )
    }
    const timer = setTimeout(() => void run(), SPEECH_WARMUP_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [windowShown, model])

  // The first download finished while the app is open: warm up then.
  useEffect(
    () =>
      api.onVoiceModelStatus((s) => {
        if (!s.ready || s.model !== awaitingDownload.current) return
        awaitingDownload.current = null
        mark('warming')
        listen.enableMicStandby()
        void listen.warmUp(s.model).then(mark)
      }),
    []
  )
}
