// Evani Remote's Clean Up pane (src/shared/phoneCleanup.ts, docs/remote.md "Clean Up on the phone"): Start runs the PC's
// own Disk Clean Up on the PC this phone is paired with, right away (the owner's card, 2026-11-21: "Phone only: it starts
// right away"), and each run then lists what it removed, each item's path and size, and the total freed. The last 10 runs,
// newest first. Start sends nothing but the call: the PC's own rules decide what goes. Nothing here picks or deletes a file.

import { useCallback, useEffect, useRef, useState } from 'react'
import { CLEANUP_WORDS, cleanupSize, cleanupSummary, parseCleanupView, type CleanupRun, type CleanupView } from '../../../shared/phoneCleanup'
import { errorText } from '../util'
import { client } from './remoteApi'

const when = (at: number): string => {
  try {
    return new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  } catch {
    return new Date(at).toISOString()
  }
}
const STATE_LABEL: Record<CleanupRun['state'], string> = { running: 'Running', done: 'Done', failed: 'Didn’t finish' }

function RunCard({ run, open }: { run: CleanupRun; open: boolean }) {
  return (
    <li className="cleanup-run" data-cleanup-run={run.id} data-state={run.state}>
      <div className="cleanup-run-head">
        <span className="cleanup-run-when">{when(run.startedAt)}</span>
        <span className={`cleanup-chip ${run.state}`}>{STATE_LABEL[run.state]}</span>
      </div>
      <p className="cleanup-run-line" data-cleanup="summary">
        {cleanupSummary(run)}
      </p>
      {run.count > 0 && (
        <details className="cleanup-files" open={open}>
          <summary>
            Deleted files ({run.count}) · {cleanupSize(run.freed)} freed
          </summary>
          <ul className="cleanup-file-list">
            {run.items.map((it, i) => (
              <li key={`${i}:${it.path}`} className="cleanup-file" data-cleanup="file">
                <span className="cleanup-file-path" title={it.path}>
                  {it.path}
                </span>
                <span className="cleanup-file-size">{cleanupSize(it.bytes)}</span>
              </li>
            ))}
          </ul>
          {run.more > 0 && <p className="cleanup-more muted small">And {run.more} more: the full list is in Recently removed on your PC.</p>}
          <p className="cleanup-total" data-cleanup="total">
            Total freed: <strong>{cleanupSize(run.freed)}</strong>
          </p>
        </details>
      )}
    </li>
  )
}

export default function CleanupPane({ visible, connected, scope: scopeNow }: { visible: boolean; connected: boolean; scope: 'view' | 'send' | null }) {
  // (The scope is only known while connected: offline, the last one it had, so Start stays in view, greyed out.)
  const [scope, setScope] = useState(scopeNow)
  useEffect(() => {
    if (scopeNow) setScope(scopeNow)
  }, [scopeNow])
  const [view, setView] = useState<CleanupView | null>(null)
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const asked = useRef(0)

  const take = useCallback((v: unknown): boolean => {
    const got = parseCleanupView(v)
    if (got) setView(got)
    return !!got
  }, [])

  const load = useCallback(() => {
    const n = ++asked.current
    client
      .call('cleanup.status')
      .then((r) => {
        if (n !== asked.current) return
        if (take(r)) setError('')
      })
      .catch((e) => n === asked.current && setError(errorText(e)))
  }, [take])

  useEffect(() => {
    if (visible && connected) load()
  }, [visible, connected, load])
  // A run started or ended on the PC (this phone's, or another paired phone's).
  useEffect(
    () =>
      client.on('cleanup:update', (v: unknown) => {
        asked.current++
        if (take(v)) setError('')
      }),
    [take]
  )

  const busy = !!view?.busy
  const canStart = scope === 'send' && connected && !busy && !starting
  const start = async () => {
    if (!canStart) return
    setStarting(true)
    setError('')
    try {
      asked.current++
      take(await client.call('cleanup.start'))
    } catch (e) {
      setError(errorText(e))
      load()
    } finally {
      setStarting(false)
    }
  }

  const runs = view?.runs ?? []
  return (
    <div className="cleanup-pane" data-pane-body="cleanup">
      <header className="cleanup-head">
        <div className="cleanup-heading">
          <h2>Clean Up</h2>
          <p className="muted small">Disk Clean Up on this PC</p>
        </div>
        {scope === 'send' && (
          <button type="button" className="cleanup-start" data-remote="cleanup-start" onClick={() => void start()} disabled={!canStart}>
            {starting ? 'Starting…' : busy ? 'Running…' : 'Start'}
          </button>
        )}
      </header>
      {!connected && (
        <p className="cleanup-note remote-error" data-cleanup="offline" role="status">
          {CLEANUP_WORDS.offline}
        </p>
      )}
      {connected && busy && (
        <p className="cleanup-note cleanup-running" data-cleanup="running" role="status">
          A clean-up is running on your PC. This list updates by itself when it ends.
        </p>
      )}
      {error && (
        <p className="cleanup-note remote-error" data-cleanup="error" role="alert">
          {error}
        </p>
      )}
      {!view && connected && !error && <p className="cleanup-note muted">Loading…</p>}
      {view && runs.length === 0 && <p className="cleanup-note muted" data-cleanup="empty">No clean-ups from this phone yet. Tap Start to run one on your PC.</p>}
      {runs.length > 0 && (
        <ol className="cleanup-runs">
          {runs.map((r, i) => (
            <RunCard key={r.id} run={r} open={i === 0} />
          ))}
        </ol>
      )}
      <p className="cleanup-foot muted small" data-cleanup="foot">
        {scope === 'send'
          ? 'Start removes only what your PC’s Disk clean-up rules let go, on this PC only. To pick files yourself, use Disk clean-up on your PC.'
          : 'View only. To start a clean-up from this phone, pair it again for full access: scan the QR code in Evani.App under Settings › Evani Remote.'}
      </p>
    </div>
  )
}
