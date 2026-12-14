import { useRef, useState } from 'react'
import { api, errorText } from '../util'

export const REVIEW_RETRY_HINT = 'QQloop was off for this task. Retry the blocked step to check the work and any required manual review.'

// Use the same guarded repair as Nudge on a stopped thread. The main process rechecks the
// thread, its holds and the current gate before sending anything. Never tick a step here.
export default function ReviewStepRetry({ projectId, runId, step }: { projectId: string; runId: string; step: number }) {
  const sent = useRef(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const retry = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setResult(null)
    try {
      const answer = await api.nudgeThread(projectId, runId, 'nudge')
      sent.current = answer.ok
      setResult(answer)
    } catch (e) {
      sent.current = false
      setResult({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {!result?.ok && (
        <button type="button" className="text-button thread-action primary" data-test="retry-review-step"
          disabled={busy} onClick={() => void retry()}>
          {busy ? 'Retrying…' : `Retry step ${step}`}
        </button>
      )}
      {result && <span role="status" data-test="review-step-result">{result.text}</span>}
    </>
  )
}
