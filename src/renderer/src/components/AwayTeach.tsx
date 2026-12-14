// Teaching it, in "While you were away" (AwayReview.tsx): Right call / I'd have done it differently, then the
// offer to learn it (src/shared/awayLessons.ts). Moved here unchanged from AwayControls.tsx so the review window
// and the rest of the away controls share it without importing each other.

import { useEffect, useState } from 'react'
import type { AskRequest } from '../../../shared/askUser'
import { lessonOffer, teachOptions, type LessonContext, type LessonScope } from '../../../shared/awayLessons'
import { useAway } from '../awayStore'
import { useSafety } from '../safetyStore'
import { api, errorText } from '../util'
import Dictate from './Dictate'

// ---- Teaching it ----

// Which rows have "I'd have done it differently" open (kept outside the rows so
// the buttons and the form under them agree).
let openTeach = new Set<string>()
const teachListeners = new Set<() => void>()
export const setTeachOpen = (id: string, open: boolean) => {
  openTeach = new Set(openTeach)
  if (open) openTeach.add(id)
  else openTeach.delete(id)
  teachListeners.forEach((l) => l())
}
export function useTeachOpen(id: string): boolean {
  const [, tick] = useState(0)
  useEffect(() => {
    const l = () => tick((n) => n + 1)
    teachListeners.add(l)
    return () => void teachListeners.delete(l)
  }, [])
  return openTeach.has(id)
}

export function AwayTeachButtons({ r }: { r: AskRequest }) {
  const open = useTeachOpen(r.id)
  const [error, setError] = useState('')
  if (!r.auto || r.auto.feedback || open) return null
  const right = async () => {
    setError('')
    try {
      await api.awayFeedback(r.id, { verdict: 'right' })
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <>
      <button type="button" className="away-teach-button" data-test="away-right" title="It did what you would have done" onClick={() => void right()}>
        Right call
      </button>
      <button
        type="button"
        className="away-teach-button"
        data-test="away-different"
        title="Say what you would have done, so Evani.App can do that next time"
        onClick={() => setTeachOpen(r.id, true)}
      >
        I'd have done it differently
      </button>
      {error && <span className="error-line">{error}</span>}
    </>
  )
}

// "Leave it for me to decide" in the list of choices (it isn't one of the question's options).
const WAIT_CHOICE = -1

export function AwayTeach({ r, project }: { r: AskRequest; project: string }) {
  const away = useAway()
  const safety = useSafety()
  const open = useTeachOpen(r.id)
  const [pick, setPick] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [scope, setScope] = useState<LessonScope>('project')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const a = r.auto
  if (!a) return null
  const f = a.feedback
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(false)
  }
  const options = teachOptions(r)
  const save = () =>
    run(async () => {
      await api.awayFeedback(r.id, {
        verdict: 'different',
        ...(pick === WAIT_CHOICE ? { wait: true } : pick !== null ? { option: pick } : {}),
        ...(text.trim() && pick !== WAIT_CHOICE ? { text: text.trim() } : {})
      })
      setTeachOpen(r.id, false)
    })
  const errorLine = error ? <div className="error-line">{error}</div> : null
  const who = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'

  if (open) {
    return (
      <form
        className="away-teach"
        data-test="away-teach-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <div className="away-teach-title">What would you have done?</div>
        <div className="away-teach-options" role="radiogroup" aria-label="What would you have done?">
          {options.map((o, i) => (
            <label key={i} className={`away-teach-option${pick === i ? ' on' : ''}`}>
              <input type="radio" name={`teach-${r.id}`} checked={pick === i} onChange={() => setPick(i)} />
              <span>{o}</span>
            </label>
          ))}
          <label className={`away-teach-option${pick === WAIT_CHOICE ? ' on' : ''}`}>
            <input type="radio" name={`teach-${r.id}`} checked={pick === WAIT_CHOICE} onChange={() => setPick(WAIT_CHOICE)} />
            <span>Leave it for me to decide</span>
          </label>
        </div>
        {pick !== WAIT_CHOICE && (
          <Dictate projectId={r.projectId}>
            <textarea
              rows={2}
              value={text}
              placeholder={options.length ? "Or say what you'd have done, in your own words" : "Say what you'd have done, in your own words"}
              onChange={(e) => setText(e.target.value)}
            />
          </Dictate>
        )}
        <div className="row">
          <span className="muted small">This isn't sent to the {who}. To tell it now, use Recall &amp; apply new answer.</span>
          <span className="spacer" />
          <button type="button" disabled={busy} onClick={() => setTeachOpen(r.id, false)}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || (pick === null && !text.trim())}>
            Save
          </button>
        </div>
        {errorLine}
      </form>
    )
  }
  if (!f) return errorLine
  if (f.verdict === 'right') {
    return (
      <div className="away-teach-note muted small" data-test="away-right-note">
        You said this was the right call. I’ll keep deciding questions like this the same way.
      </div>
    )
  }
  const ctx: LessonContext = {
    level: away.level,
    safety: safety.level,
    guide: safety.projects[r.projectId] || safety.guide
  }
  const offer = lessonOffer(r, project, ctx)
  if (f.lesson === 'taught') {
    return (
      <div className="away-teach-note away-teach-learned small" data-test="away-learned">
        Learned
        {offer ? `: ${offer.line.replace(/^Next time I’m away, /, 'next time I’m away I’ll ')} in ${f.where ?? project}.` : '.'} You can remove it in
        Settings, under I’m away.
      </div>
    )
  }
  if (f.lesson === 'once' || !offer) {
    return (
      <div className="away-teach-note muted small" data-test="away-once">
        Noted, just this once. Nothing was learned.
      </div>
    )
  }
  if (offer.never) {
    return (
      <div className="away-teach-offer never small" data-test="away-never">
        {offer.never}
      </div>
    )
  }
  return (
    <div className="away-teach-offer" data-test="away-offer">
      <div>
        {offer.line} in{' '}
        {offer.scopes.length > 1 ? (
          <select value={scope} aria-label="Where" onChange={(e) => setScope(e.target.value as LessonScope)}>
            <option value="project">{project}</option>
            <option value="all">all projects</option>
          </select>
        ) : (
          <strong>{project}</strong>
        )}
        ?
      </div>
      {offer.warning && <div className="away-teach-warning small">{offer.warning}</div>}
      {offer.held && <div className="muted small">{offer.held}</div>}
      <div className="row">
        <span className="spacer" />
        <button type="button" disabled={busy} onClick={() => void run(() => api.awayTeach(r.id, null))}>
          Just this once
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void run(() => api.awayTeach(r.id, offer.scopes.length > 1 ? scope : 'project'))}
        >
          Yes
        </button>
      </div>
      {errorLine}
    </div>
  )
}
