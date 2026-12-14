import { liveProtection, onLiveProtection } from './liveProtectCore'

const MAX_WAITING = 8

interface Request {
  start(): void
}

// Measure at full speed when off-air. A recording that crosses go-live is unusable as a benchmark, so cancel it
// and wait for its private browser to shut down before starting any other measurement.
export function createPreviewMeasureQueue() {
  const pending = new Set<Request>()
  let running: AbortController | undefined
  let unsubscribe: (() => void) | undefined

  function advance(): void {
    if (running) return
    if (!pending.size) {
      unsubscribe?.()
      unsubscribe = undefined
      return
    }
    if (!liveProtection().on) pending.values().next().value?.start()
  }

  return function schedule<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (pending.size >= MAX_WAITING) return Promise.reject(Error('The preview measurement queue is full. Try again after the waiting measurements finish.'))
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (pending.delete(request)) {
          signal?.removeEventListener('abort', cancel)
          reject(signal?.reason)
          advance()
        }
      }
      const request: Request = {
        start() {
          pending.delete(request)
          signal?.removeEventListener('abort', cancel)
          const own = new AbortController()
          running = own
          const combined = signal ? AbortSignal.any([own.signal, signal]) : own.signal
          void Promise.resolve().then(() => {
            combined.throwIfAborted()
            return run(combined)
          }).then(resolve, reject).finally(() => {
            running = undefined
            advance()
          })
        }
      }
      pending.add(request)
      signal?.addEventListener('abort', cancel, { once: true })
      unsubscribe ??= onLiveProtection(({ on }) => {
        if (on) running?.abort(Error('Preview measurement stopped when the livestream started. Run it again after the stream ends.'))
        else advance()
      })
      advance()
    })
  }
}
