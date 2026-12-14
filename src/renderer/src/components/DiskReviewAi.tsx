// Disk clean-up's "Review with AI" panel (src/shared/diskReviewAi.ts has the rules): beside the list, for the Keep, Not
// Evani’s or Needs your OK group. The AI says what the items are, why each is kept and which could go; those are only
// marked in the list (`onMarks`). It deletes nothing and ticks nothing: the owner's own tick, confirm and the delete-time
// look do any deleting, and what has no tick box still has none.

import { useEffect, useRef, useState } from 'react'
import { api } from '../util'
import { REVIEW_GROUP_LABEL, suggestedKeys, type ReviewAnswer, type ReviewGroup } from '../../../shared/diskReviewAi'

export interface ReviewProject {
  id: string
  name: string
}

export default function DiskReviewAi(p: { group: ReviewGroup; projects: readonly ReviewProject[]; nameOf: (key: string) => string; onMarks: (marks: Map<string, string>) => void; onClose: () => void }) {
  const [projectId, setProjectId] = useState('')
  const [answer, setAnswer] = useState<ReviewAnswer | null>(null)
  const [loading, setLoading] = useState(false)
  const asked = useRef(0)
  const ask = (again: boolean) => {
    const n = ++asked.current
    setLoading(true)
    setAnswer(null)
    p.onMarks(new Map())
    api
      .diskReviewAi({ group: p.group, ...(projectId ? { projectId } : {}) }, again)
      .then((a) => {
        if (n !== asked.current) return
        setAnswer(a)
        p.onMarks(suggestedKeys(a))
      })
      .catch(() => n === asked.current && setAnswer({ ok: false, error: 'The AI could not answer just now. Try again in a moment.' }))
      .finally(() => n === asked.current && setLoading(false))
  }
  useEffect(() => {
    ask(false)
  }, [p.group, projectId])
  const label = REVIEW_GROUP_LABEL[p.group]
  const ok = answer?.ok ? answer : null
  const goes = ok ? ok.lines.filter((l) => l.canGo) : []
  const stays = ok ? ok.lines.filter((l) => !l.canGo) : []
  return (
    <section className="disk-side-card disk-ai" data-testid="disk-review-ai" aria-label={`Review with AI: ${label}`} aria-busy={loading || undefined}>
      <div className="disk-ai-head">
        <h3>Review with AI: {label}</h3>
        <button type="button" className="link" onClick={p.onClose} data-testid="disk-ai-close">
          Close
        </button>
      </div>
      {p.projects.length > 1 && (
        <label className="disk-ai-scope">
          <span>Projects</span>
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={loading} aria-label="Which projects to review">
            <option value="">All with items here</option>
            {p.projects.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {loading ? (
        <p className="muted disk-ai-wait" role="status" data-testid="disk-ai-loading">
          Asking the AI… It sees only names, sizes and ages, never what is inside.
        </p>
      ) : answer && !answer.ok ? (
        <div className="disk-ai-error" role="alert" data-testid="disk-ai-error">
          <p>{answer.error}</p>
          <button type="button" onClick={() => ask(true)} data-testid="disk-ai-retry">
            Try again
          </button>
        </div>
      ) : ok ? (
        <div className="disk-ai-answer" data-testid="disk-ai-answer">
          <p>{ok.summary}</p>
          {ok.total > ok.looked && <p className="muted">It looked at the {ok.looked} biggest of {ok.total} items.</p>}
          {goes.length > 0 && (
            <>
              <h4>Could go, if you want</h4>
              <ul className="disk-ai-lines" data-testid="disk-ai-could-go">
                {goes.map((l) => (
                  <li key={l.key}>
                    <span className="disk-ai-name" title={p.nameOf(l.key)}>
                      {p.nameOf(l.key)}
                    </span>
                    <span className="muted">{l.goReason}</span>
                  </li>
                ))}
              </ul>
              <p className="muted disk-ai-note">These are marked in the list. Nothing is ticked or deleted: tick the ones you agree with yourself.</p>
            </>
          )}
          {!goes.length && <p className="muted">It suggests keeping everything here.</p>}
          {stays.length > 0 && (
            <details className="disk-ai-more">
              <summary>Why the rest is kept ({stays.length})</summary>
              <ul className="disk-ai-lines">
                {stays.map((l) => (
                  <li key={l.key}>
                    <span className="disk-ai-name" title={p.nameOf(l.key)}>
                      {p.nameOf(l.key)}
                    </span>
                    <span className="muted">{[l.what, l.why].filter(Boolean).join(': ')}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <button type="button" className="link" onClick={() => ask(true)} data-testid="disk-ai-again">
            Ask again
          </button>
        </div>
      ) : null}
    </section>
  )
}
