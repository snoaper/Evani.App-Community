// The Motion mix's background worker (audioMix.ts starts one per mix): finishMix off the window's
// thread, so composing and mixing a long motion's sound never freezes the app. It says it runs
// first; the samples then come in and go back as transferred buffers (no copies).

import { finishMix, type MixInput } from './mixCore'

self.onmessage = (e: MessageEvent<{ input: MixInput; problems: string[] }>) => {
  try {
    const out = finishMix(e.data.input, e.data.problems)
    ;(self as unknown as Worker).postMessage({ ok: true, out }, [...new Set([out.left.buffer, out.right.buffer, out.peaks.buffer])] as ArrayBuffer[])
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

// Running: the window may hand the samples over now.
;(self as unknown as Worker).postMessage({ ready: true })
