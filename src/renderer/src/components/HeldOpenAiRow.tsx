// A helper start parked for your OK to run on ChatGPT (src/shared/openAiHeldStart.ts), as a row in the Threads tab's
// Waiting section: its task, the OpenAI model, and a picker of your signed-in ChatGPT accounts plus "Keep it on Claude".
// Your pick answers the same card the chat shows (the same option its button sends), so either one settles both.
// Nothing is picked for you and nothing retries: the row only leaves when you (or the card) answer.

import { useState } from 'react'
import { answerAsk } from '../askStore'
import { heldOpenAiLine, heldPickAnswer, KEEP_ON_CLAUDE, type HeldOpenAiStart } from '../../../shared/openAiHeldStart'

export function HeldOpenAiRow({ held, ago }: { held: HeldOpenAiStart; ago: string }) {
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const answer = heldPickAnswer(held, pick)
  const keep = pick === KEEP_ON_CLAUDE
  const go = async () => {
    if (!answer || busy) return
    setBusy(true)
    setError(null)
    try {
      await answerAsk(held.askId, answer)
    } catch (e) {
      setError(`Couldn't send your choice: ${e instanceof Error ? e.message : String(e)}`)
      setBusy(false)
    }
  }
  const line = heldOpenAiLine(held)
  return (
    <div className="thread waiting held-openai" data-test="held-openai-row" title={`${held.task}\n${line}`}>
      <div className="thread-main">
        <div className="thread-title">
          <span className="thread-title-text" title={held.task}>{held.task}</span>
        </div>
        <div className="thread-sub" title={line}>
          {line}
        </div>
        {error && <div className="thread-status error-line" role="alert">{error}</div>}
      </div>
      <div className="thread-chips held-openai-pick">
        <select
          aria-label="Where this helper runs"
          title="Pick the ChatGPT account it starts on, or keep it on Claude"
          value={pick}
          disabled={busy}
          onChange={(e) => setPick(e.target.value)}
          data-test="held-openai-select"
        >
          <option value="" disabled>
            Pick an account…
          </option>
          {held.accounts.map((a) => (
            <option key={a.option} value={a.label}>
              {a.label}
            </option>
          ))}
          <option value={KEEP_ON_CLAUDE}>{KEEP_ON_CLAUDE}</option>
        </select>
        <button
          className={keep ? undefined : 'primary'}
          disabled={!answer || busy}
          title={!answer ? 'Pick an account first' : keep ? 'It stays in your Claude bundle' : `It starts once on ${pick}`}
          onClick={() => void go()}
          data-test="held-openai-go"
        >
          {busy ? 'Sending…' : keep ? 'Keep on Claude' : 'Start'}
        </button>
        <span className="thread-time">{ago}</span>
      </div>
    </div>
  )
}
