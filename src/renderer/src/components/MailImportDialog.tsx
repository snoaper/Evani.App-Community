// "Import old mail" for one account (MailArchiveSide.tsx opens it): where from
// (the mailbox online, or an Outlook data file on this computer), then the
// folders, Spam and Trash, and a date range; then the progress with pause,
// resume and stop. The import itself runs in the main process
// (src/main/mailImport.ts), so closing this keeps it going. A Cloudflare inbox
// can only take a file (Cloudflare keeps its online mail already).

import { useEffect, useMemo, useState } from 'react'
import { api, errorText } from '../util'
import type { MailAccountView } from '../../../shared/mail'
import { gmailLimitNote, progressLine, type ImportPlanView, type ImportProgress } from '../../../shared/mailArchive'

const DAY = 24 * 60 * 60 * 1000
const ACTIVE = new Set<ImportProgress['state']>(['planning', 'running', 'paused', 'waiting', 'error'])

// "2024-03-01" (from a date box) to local midnight, in ms.
const dayStart = (v: string): number | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : undefined
}

interface Props {
  projectId: string
  account: MailAccountView
  progress: ImportProgress | null
  onProgress: (p: ImportProgress) => void
  onClose: () => void
}

export default function MailImportDialog({ projectId, account, progress, onProgress, onClose }: Props) {
  const [view, setView] = useState<'plan' | 'progress'>(progress && ACTIVE.has(progress.state) ? 'progress' : 'plan')
  const [plan, setPlan] = useState<ImportPlanView | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [spamTrash, setSpamTrash] = useState(false)
  const [since, setSince] = useState('')
  const [until, setUntil] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const onlineOk = !account.cloudflare
  const [source, setSource] = useState<'online' | 'file'>(onlineOk ? 'online' : 'file')
  const [file, setFile] = useState('')
  const [reading, setReading] = useState(false)

  // From a file: read what's in it (its folders and counts).
  const readFile = async (f: string) => {
    const path = f.trim().replace(/^"(.*)"$/, '$1')
    if (!path) return
    setFile(path)
    setPlan(null)
    setError('')
    setReading(true)
    try {
      const p = await api.mailImportPlanFile(projectId, account.id, path)
      setPlan(p)
      setTicked(new Set(p.folders.filter((x) => x.on && !x.spamOrTrash && !x.heading).map((x) => x.path)))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setReading(false)
    }
  }

  const pickFile = async () => {
    setError('')
    try {
      const f = await api.mailImportPickFile(projectId, account.id)
      if (f) await readFile(f)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const switchSource = (s: 'online' | 'file') => {
    if (s === source) return
    setSource(s)
    setPlan(null)
    setError('')
  }

  useEffect(() => {
    if (view !== 'plan' || plan || source !== 'online') return
    let live = true
    setError('')
    api
      .mailImportPlan(projectId, account.id)
      .then((p) => {
        if (!live) return
        setPlan(p)
        setTicked(new Set(p.folders.filter((f) => f.on && !f.spamOrTrash && !f.heading).map((f) => f.path)))
      })
      .catch((e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [view, plan, source, projectId, account.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const regular = useMemo(() => (plan?.folders ?? []).filter((f) => !f.spamOrTrash && !f.heading), [plan])
  const allTicked = regular.length > 0 && regular.every((f) => ticked.has(f.path))
  const nothing = !regular.some((f) => ticked.has(f.path)) && !spamTrash
  const badRange = !!since && !!until && (dayStart(until) ?? 0) < (dayStart(since) ?? 0)

  const act = async (fn: () => Promise<ImportProgress | null>) => {
    setBusy(true)
    setError('')
    try {
      const p = await fn()
      if (p) onProgress(p)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const start = () =>
    act(async () => {
      const spam = (plan?.folders ?? []).filter((f) => f.spamOrTrash).map((f) => f.path)
      const folders = allTicked ? [] : [...regular.filter((f) => ticked.has(f.path)).map((f) => f.path), ...(spamTrash ? spam : [])]
      const s = dayStart(since)
      const u = dayStart(until)
      const p = await api.mailImportStart(projectId, account.id, {
        folders,
        includeSpamTrash: spamTrash,
        ...(s !== undefined ? { since: s } : {}),
        ...(u !== undefined ? { until: u + DAY } : {}),
        ...(source === 'file' ? { file } : {})
      })
      setView('progress')
      return p
    })

  const flip = (path: string) => {
    const next = new Set(ticked)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    setTicked(next)
  }

  const p = progress
  const pct = p && p.total ? Math.min(100, (p.done / p.total) * 100) : 0
  const ended = !!p && (p.state === 'done' || p.state === 'cancelled')

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div
        className="modal mail-modal mail-import"
        role="dialog"
        aria-modal="true"
        aria-label="Import old mail"
        data-test="mail-import-dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {view === 'plan' ? (
          <>
            <h2>Import old mail</h2>
            <p className="muted small">
              {source === 'online'
                ? `Copies the email in ${account.address} into a private archive on this computer, so you can read and search it here, even offline. Nothing changes in the mailbox itself.`
                : `Copies the email in an Outlook data file into ${account.address}’s private archive on this computer, with its folders, so you can read and search it here. The file itself isn’t changed.`}
            </p>
            {onlineOk && (
              <div className="row mail-import-source" role="radiogroup" aria-label="Where from" data-test="mail-import-source">
                <label className="checkbox">
                  <input type="radio" name="mail-import-source" checked={source === 'online'} onChange={() => switchSource('online')} data-test="mail-import-source-online" />
                  From the mailbox online
                </label>
                <label className="checkbox">
                  <input type="radio" name="mail-import-source" checked={source === 'file'} onChange={() => switchSource('file')} data-test="mail-import-source-file" />
                  From a file
                </label>
              </div>
            )}
            {source === 'file' && (
              <div className="mail-import-file" data-test="mail-import-file">
                <strong className="small">Outlook data file (.pst)</strong>
                <div className="row">
                  <input
                    type="text"
                    className="mail-import-file-path"
                    placeholder="Pick the .pst file Outlook exported"
                    value={file}
                    onChange={(e) => {
                      setFile(e.target.value)
                      if (plan) setPlan(null)
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && void readFile(file)}
                    spellCheck={false}
                    aria-label="Outlook data file"
                    data-test="mail-import-file-path"
                  />
                  <button onClick={() => void pickFile()} disabled={reading || busy} data-test="mail-import-file-pick">
                    Choose file…
                  </button>
                  {file.trim() && !plan && (
                    <button onClick={() => void readFile(file)} disabled={reading || busy} data-test="mail-import-file-read">
                      Open
                    </button>
                  )}
                </div>
                <p className="muted small">In Outlook: File, Open &amp; Export, Import/Export, Export to a file, Outlook Data File (.pst). Pick the mailbox at the top and tick “Include subfolders”.</p>
              </div>
            )}
            {error && <div className="error-line">{error}</div>}
            {!plan && !error && (source === 'online' || reading) && (
              <p className="muted small" data-test="mail-import-loading">
                {source === 'file' ? 'Reading the file’s folders…' : 'Looking at your folders…'}
              </p>
            )}
            {plan && (
              <>
                <p className="muted small mail-import-method">{plan.methodLine}</p>
                {plan.note && (
                  <div className="mail-provider-note small" data-test="mail-import-note">
                    {plan.note}
                  </div>
                )}
                <div className="row mail-import-folders-head">
                  <strong>Folders</strong>
                  <span className="spacer" />
                  <button className="text-button" onClick={() => setTicked(new Set(regular.map((f) => f.path)))}>
                    All
                  </button>
                  <button className="text-button" onClick={() => setTicked(new Set())}>
                    None
                  </button>
                </div>
                <div className="mail-import-folders" data-test="mail-import-folders">
                  {plan.folders.map((f) =>
                    f.heading ? (
                      <div key={f.path} className="mail-import-folder heading" style={{ paddingLeft: 8 + Math.min(f.depth, 5) * 16 }} title={f.path}>
                        <span className="mail-import-heading-icon" aria-hidden="true">
                          📁
                        </span>
                        <span className="ellipsis">{f.name}</span>
                      </div>
                    ) : (
                      <label
                        key={f.path}
                        className={`checkbox mail-import-folder${f.spamOrTrash ? ' follows' : ''}`}
                        style={{ paddingLeft: 8 + Math.min(f.depth, 5) * 16 }}
                        title={f.spamOrTrash ? 'Follows “Include Spam and Trash”' : f.path}
                      >
                        <input
                          type="checkbox"
                          checked={f.spamOrTrash ? spamTrash : ticked.has(f.path)}
                          disabled={f.spamOrTrash}
                          onChange={() => flip(f.path)}
                          data-test="mail-import-folder"
                        />
                        <span className="ellipsis">{f.name}</span>
                        {f.count !== undefined && <span className="muted small mail-import-count">{f.count.toLocaleString('en-GB')}</span>}
                      </label>
                    )
                  )}
                  {!plan.folders.length && <p className="muted small padded">No folders found.</p>}
                </div>
                <label className="checkbox">
                  <input type="checkbox" checked={spamTrash} onChange={(e) => setSpamTrash(e.target.checked)} data-test="mail-import-spam" />
                  Include Spam and Trash
                </label>
                <div className="row mail-import-dates">
                  <label>
                    From
                    <input type="date" value={since} max={until || undefined} onChange={(e) => setSince(e.target.value)} data-test="mail-import-since" />
                  </label>
                  <label>
                    Until
                    <input type="date" value={until} min={since || undefined} onChange={(e) => setUntil(e.target.value)} data-test="mail-import-until" />
                  </label>
                </div>
                <p className="muted small">
                  {since || until
                    ? badRange
                      ? 'The “Until” day is before the “From” day.'
                      : 'Only email from those days comes in.'
                    : 'Leave the days empty to bring in all of it.'}
                </p>
              </>
            )}
            <div className="row end">
              <button onClick={onClose} disabled={busy}>
                Cancel
              </button>
              {p && ACTIVE.has(p.state) && (
                <button onClick={() => setView('progress')} disabled={busy}>
                  See progress
                </button>
              )}
              <button className="primary" disabled={!plan || busy || nothing || badRange} onClick={() => void start()} data-test="mail-import-start">
                {busy ? 'Starting…' : 'Start import'}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2>{ended ? 'Import finished' : 'Importing old mail'}</h2>
            <p className="muted small">{account.address}</p>
            <div
              className={`mail-import-bar${p?.state === 'paused' || p?.state === 'waiting' ? ' resting' : ''}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
            >
              <span style={{ width: `${pct}%` }} />
            </div>
            <p className="mail-import-line" data-test="mail-import-line">
              <strong>{p ? progressLine(p) : 'Starting…'}</strong>
            </p>
            {p?.state === 'running' && p.folder && <p className="muted small ellipsis">Reading {p.folder}</p>}
            {p?.message && <div className="mail-provider-note small">{p.message}</div>}
            {p?.method === 'gmail' && !ended && <p className="muted small">{gmailLimitNote(p.bytesTotal)}</p>}
            {p && p.skipped > 0 && (
              <p className="muted small">
                {p.skipped.toLocaleString('en-GB')} {p.skipped === 1 ? 'email was' : 'emails were'} already here or couldn’t be read.
              </p>
            )}
            {error && <div className="error-line">{error}</div>}
            {!ended && <p className="muted small">It keeps going in the background when you close this, and carries on by itself after a restart.</p>}
            <div className="row end">
              {p && !ended && (
                <button className="text-button" disabled={busy} onClick={() => void act(() => api.mailImportCancel(projectId, account.id))} data-test="mail-import-cancel">
                  Stop import
                </button>
              )}
              {p && (p.state === 'running' || p.state === 'planning' || p.state === 'waiting') && (
                <button disabled={busy} onClick={() => void act(() => api.mailImportPause(projectId, account.id))} data-test="mail-import-pause">
                  Pause
                </button>
              )}
              {p && (p.state === 'paused' || p.state === 'error') && (
                <button disabled={busy} onClick={() => void act(() => api.mailImportResume(projectId, account.id))} data-test="mail-import-resume">
                  {p.state === 'error' ? 'Try again' : 'Resume'}
                </button>
              )}
              {ended && (
                <button
                  disabled={busy}
                  onClick={() => {
                    setPlan(null)
                    setView('plan')
                  }}
                >
                  Import more…
                </button>
              )}
              <button className="primary" onClick={onClose} data-test="mail-import-close">
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
