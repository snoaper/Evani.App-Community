// "What's in this update": plain-language bullets of what Restart & update
// installs (src/main/updateSummary.ts). In the Restart & update dialog (the
// right-hand column), Settings › Updates, and, for the update that just
// happened, the "Updated to …" notice (UpdateBullets).

import { useEffect, useState } from 'react'
import type { UpdateSummary, UpdateSummaryView } from '../../../shared/updateSummary'
import { loadUpdateSummary } from '../../../shared/updateSummaryLoad'
import { api, errorText } from '../util'
import '../updateSummary.css'

// Loads the summary (shared/updateSummaryLoad.ts): the plain list straight away, the plain-words
// summary when it comes, each within a time limit, so it always ends in a list or an error with
// Retry. Keeps the "still being made" warning current while shown.
export function useUpdateSummary(enabled = true): { view: UpdateSummaryView | null; error: string; writing: boolean; retry: () => void } {
  const [view, setView] = useState<UpdateSummaryView | null>(null)
  const [error, setError] = useState('')
  const [writing, setWriting] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let live = true
    const stop = loadUpdateSummary(
      {
        quick: () => api.getUpdateSummaryQuick(),
        full: (opts) => api.getUpdateSummary(opts),
        errorText,
        onChange: (s) => {
          // Retry keeps the list it has until a new one comes.
          setView((v) => s.view ?? v)
          setError(s.error)
          setWriting(s.writing)
        }
      },
      { retry: attempt > 0 }
    )
    const timer = setInterval(() => {
      api
        .getUpdateSummaryWork()
        .then((w) => live && setView((v) => (v ? { ...v, ...w } : v)))
        .catch(() => {})
    }, 3000)
    return () => {
      live = false
      stop()
      clearInterval(timer)
    }
  }, [enabled, attempt])
  const retry = () => {
    setView((v) => (v ? { ...v, pending: true } : v))
    setError('')
    setWriting(true)
    setAttempt((n) => n + 1)
  }
  return { view, error, writing, retry }
}

export function UpdateBullets({ summary, finished = summary.finished ?? [] }: { summary: UpdateSummary; finished?: string[] }) {
  const several = [finished.length, summary.committed.length, summary.uncommitted.length].filter(Boolean).length > 1
  return (
    <>
      {finished.length > 0 && (
        <>
          <div className="update-unsaved-label update-finished-label" title="Work that is done in Evani.App's folder and goes in with this update">
            Finished and waiting to go in
          </div>
          <ul className="update-bullets update-finished" data-test="update-finished">
            {finished.map((b, i) => (
              <li key={i}>{b}</li>
            ))}
          </ul>
        </>
      )}
      {summary.committed.length > 0 && several && <div className="update-unsaved-label">Saved in git</div>}
      {summary.committed.length > 0 && (
        <ul className="update-bullets">
          {summary.committed.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}
      {summary.uncommitted.length > 0 && (
        <>
          <div className="update-unsaved-label" title="Changes in Evani.App's folder that no finished task above accounts for, and that aren't committed to git">
            {finished.length > 0 || summary.committed.length > 0 ? 'Other changes not saved in git yet' : 'Not saved in git yet'}
          </div>
          <ul className="update-bullets unsaved">
            {summary.uncommitted.map((b, i) => (
              <li key={i}>{b}</li>
            ))}
          </ul>
        </>
      )}
    </>
  )
}

interface Props {
  title?: boolean // show the "What's in this update" heading (default true)
  suggestWait?: string // what to do instead when work is still in progress
}

export default function UpdateSummaryPanel({ title = true, suggestWait }: Props) {
  const { view, error, writing, retry } = useUpdateSummary()
  return <UpdateSummaryBody view={view} error={error} writing={writing} retry={retry} title={title} suggestWait={suggestWait} />
}

// What the panel shows for where loading stands (split out so tests render each state).
export function UpdateSummaryBody({
  view,
  error,
  writing,
  retry,
  title = true,
  suggestWait
}: Props & { view: UpdateSummaryView | null; error: string; writing: boolean; retry: () => void }) {
  const s = view?.summary
  const stillWriting = writing && !!view?.pending
  return (
    <div className="update-summary" data-test="update-summary">
      {title && <h3>What's in this update</h3>}
      {view?.github && (
        <div className={`update-github ${view.github.tone}`} data-test="update-github" title="Both PCs stay on one version: Restart & update sends this version to your private GitHub copy before it restarts">
          {view.github.line}
        </div>
      )}
      {view?.warning && (
        <div className="update-warning">
          {view.warning}
          {suggestWait ? ` ${suggestWait}` : ''}
        </div>
      )}
      {!s && error ? (
        <div className="error-line update-retry" data-test="update-summary-error">
          <span>Couldn't read the changes: {error}</span>
          <button type="button" className="link-button small" data-test="update-summary-retry" onClick={retry}>
            Retry
          </button>
        </div>
      ) : !s ? (
        <div className="update-loading muted small">
          <span className="pause-spinner" />
          <span>Reading what's changed…</span>
        </div>
      ) : s.source === 'none' && !(view?.finished ?? s.finished)?.length ? (
        <p className="muted small">No new commits or unsaved changes since the running version (it may just be a rebuild).</p>
      ) : (
        <>
          <UpdateBullets summary={s} finished={view?.finished ?? s.finished ?? []} />
          {stillWriting ? (
            <p className="muted small" data-test="update-summary-writing" title="These are the commit titles for now; the list changes to plain words when they're ready">
              Putting these into plain words…
            </p>
          ) : (
            s.source === 'fallback' && (
              <p className="muted small update-fallback" title={s.error}>
                {s.committed.length ? "Couldn't summarise in plain words, so these are the commit titles." : "Couldn't describe these in plain words."}
                {s.error && (
                  <>
                    {' '}
                    <button type="button" className="link-button small" data-test="update-summary-retry" onClick={retry}>
                      Retry
                    </button>
                  </>
                )}
              </p>
            )
          )}
        </>
      )}
    </div>
  )
}
