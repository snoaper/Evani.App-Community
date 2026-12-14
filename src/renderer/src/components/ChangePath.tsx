// "Change path…" from a project's right-click menu (src/shared/projectPath.ts): three ways to change
// where the project lives, each with its own folder picker.
//   Move it              copy, check the copy, then switch over (src/main/projectMoveCore.ts). Waits while
//                        work runs ("This project will move once its work finishes", listing it), with
//                        Cancel. The old folder is kept; "Remove old copy…" asks plainly before deleting.
//   Relink only          a folder the user already moved: checked to be the same project first; a
//                        mismatch (or nothing to compare with) needs "Yes, it's the same project".
//   Second linked folder an extra folder; helpers keep working in the main one. Unlink touches no files.
// Fits a 700 px half window and 2560 px (REPO-11): one column, long paths shortened with "…" and a tooltip.

import { useEffect, useRef, useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import { MODE_LABELS, moveProgress, removeConfirmToken, sizeWords, type PathChangeMode, type PathMoveStatus, type RelinkCheck } from '../../../shared/projectPath'
import { api, errorText } from '../util'
import '../changePath.css'

interface Props {
  project: Project
  onChange: (state: AppState) => void
  onClose: () => void
  initialMode?: PathChangeMode
}

type Picked = { picked: string; dest: string; problem: string | null; check?: RelinkCheck }

const MODES: PathChangeMode[] = ['move', 'relink', 'link']

function PathText({ path, testId }: { path: string; testId?: string }) {
  return (
    <span className="cp-path" title={path} data-test={testId}>
      {path}
    </span>
  )
}

export default function ChangePath({ project, onChange, onClose, initialMode = 'move' }: Props) {
  const [mode, setMode] = useState<PathChangeMode>(initialMode)
  const [typed, setTyped] = useState('')
  const [picked, setPicked] = useState<Picked | null>(null)
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<PathMoveStatus>({ projectId: project.id, phase: 'idle' })
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [note, setNote] = useState('')
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    const read = () =>
      api
        .pathMoveStatus(project.id)
        .then((s) => live.current && setStatus(s))
        .catch(() => {})
    read()
    const t = setInterval(read, 800)
    return () => {
      live.current = false
      clearInterval(t)
    }
  }, [project.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const switchMode = (m: PathChangeMode) => {
    setMode(m)
    setPicked(null)
    setTyped('')
    setSure(false)
    setError('')
    setNote('')
  }

  const describe = async (folder: string) => {
    if (!folder.trim()) return setPicked(null)
    setError('')
    try {
      const r = await api.pathDescribe(project.id, mode, folder.trim())
      setPicked(r)
      setSure(false)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const choose = async () => {
    setError('')
    try {
      const r = await api.pathPick(project.id, mode)
      if (!r) return
      setTyped(r.picked)
      setPicked(r)
      setSure(false)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const moving = ['checking', 'copying', 'verifying', 'switching'].includes(status.phase)
  const waiting = status.phase === 'waiting'
  const failed = status.phase === 'failed'
  const needsSure = mode === 'relink' && picked?.check && picked.check.verdict !== 'same'
  const canGo = !!picked && !picked.problem && !busy && !moving && !waiting && (!needsSure || sure)

  const go = () =>
    run(async () => {
      if (!picked) return
      if (mode === 'move') {
        setStatus(await api.pathMove(project.id, picked.dest))
      } else if (mode === 'relink') {
        onChange(await api.pathRelink(project.id, picked.dest, sure))
        setNote(`The project now uses ${picked.dest}. No files were changed.`)
        setPicked(null)
        setTyped('')
      } else {
        onChange(await api.pathLink(project.id, picked.dest))
        setNote(`${picked.dest} is linked. Helpers keep working in the main folder.`)
        setPicked(null)
        setTyped('')
      }
    })

  const goLabel = mode === 'move' ? 'Move it' : mode === 'relink' ? (needsSure ? 'Use this folder' : 'Relink') : 'Link this folder'
  const pct = Math.round(moveProgress(status) * 100)

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal change-path" data-test="change-path" role="dialog" aria-label={`Change path for ${project.name}`} onMouseDown={(e) => e.stopPropagation()}>
        <h2>Change path</h2>
        <p className="muted small cp-now">
          This project’s folder now:
          <PathText path={project.path} testId="change-path-now" />
        </p>

        {(moving || waiting || failed || status.phase === 'done') && (
          <div className={`cp-status cp-${status.phase}`} data-test="change-path-status" role="status">
            {waiting && (
              <>
                <strong>This project will move once its work finishes.</strong>
                {status.to && (
                  <span className="small">
                    To <PathText path={status.to} />
                  </span>
                )}
                {status.running && status.running.length > 0 ? (
                  <ul className="cp-running" data-test="change-path-running">
                    {status.running.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                ) : (
                  status.message && <span className="small muted">{status.message}</span>
                )}
                <span className="small muted">Nothing is stopped to make room for it. It moves by itself once nothing is running.</span>
              </>
            )}
            {moving && (
              <>
                <strong>{status.phase === 'checking' ? 'Getting ready…' : status.phase === 'copying' ? 'Copying the project…' : status.phase === 'verifying' ? 'Checking the copy…' : 'Switching over…'}</strong>
                {status.to && (
                  <span className="small">
                    To <PathText path={status.to} />
                  </span>
                )}
                <div className="cp-bar" aria-label={`${pct}% copied`}>
                  <div style={{ width: `${status.phase === 'copying' ? pct : status.phase === 'checking' ? 0 : 100}%` }} />
                </div>
                {status.phase === 'copying' && status.total ? (
                  <span className="small muted">
                    {status.copied ?? 0} of {status.total} files and folders · {sizeWords(status.bytesCopied ?? 0)} of {sizeWords(status.bytesTotal ?? 0)}
                  </span>
                ) : null}
                <span className="small muted">Your original folder isn’t changed. If anything goes wrong, the project stays where it is.</span>
              </>
            )}
            {failed && (
              <>
                <strong>The project couldn’t move, so it stayed where it was.</strong>
                <span className="small">{status.message}</span>
              </>
            )}
            {status.phase === 'done' && (
              <strong>
                Moved. The project now opens from
                <PathText path={project.path} />
              </strong>
            )}
            <div className="cp-row">
              {(waiting || (moving && status.phase !== 'switching')) && (
                <button type="button" data-test="change-path-cancel" disabled={busy} onClick={() => run(async () => setStatus(await api.pathCancel(project.id)))}>
                  Cancel move
                </button>
              )}
              {failed && (
                <>
                  <button type="button" className="primary" data-test="change-path-retry" disabled={busy} onClick={() => run(async () => setStatus(await api.pathRetry(project.id)))}>
                    Try again
                  </button>
                  <button type="button" disabled={busy} onClick={() => run(async () => setStatus(await api.pathCancel(project.id)))}>
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {project.oldCopy && !moving && (
          <div className="cp-old" data-test="change-path-old">
            <span className="small">
              The old folder is still kept at
              <PathText path={project.oldCopy.path} />
              Keep it until you’re sure everything works in the new place.
            </span>
            {!confirmRemove ? (
              <div className="cp-row">
                <button type="button" data-test="change-path-remove-old" onClick={() => setConfirmRemove(true)}>
                  Remove old copy…
                </button>
                <button type="button" className="link small" onClick={() => run(async () => onChange(await api.pathForgetOld(project.id)))} title="Keeps the old folder; only stops showing this here">
                  Keep it and hide this
                </button>
              </div>
            ) : (
              <div className="cp-confirm" data-test="change-path-remove-confirm" role="alertdialog" aria-label="Remove the old copy?">
                <strong>Delete the old copy for good?</strong>
                <span className="small">
                  This deletes this folder and everything in it:
                  <PathText path={project.oldCopy.path} />
                  It can’t be undone. The project in its new folder is not touched.
                </span>
                <div className="cp-row">
                  <button
                    type="button"
                    className="danger"
                    data-test="change-path-remove-yes"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        onChange(await api.pathRemoveOld(project.id, removeConfirmToken(project.oldCopy!.path)))
                        setConfirmRemove(false)
                      })
                    }
                  >
                    Yes, delete it
                  </button>
                  <button type="button" className="primary" onClick={() => setConfirmRemove(false)}>
                    No, keep it
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {!moving && !waiting && (
          <>
            <div className="cp-modes" role="radiogroup" aria-label="What to do">
              {MODES.map((m) => (
                <label key={m} className={`cp-mode${mode === m ? ' on' : ''}`} data-test={`change-path-mode-${m}`}>
                  <input type="radio" name="cp-mode" checked={mode === m} onChange={() => switchMode(m)} />
                  <span className="cp-mode-text">
                    <span className="cp-mode-title">{MODE_LABELS[m].title}</span>
                    <span className="cp-mode-detail">{MODE_LABELS[m].detail}</span>
                  </span>
                </label>
              ))}
            </div>

            <div className="cp-pick">
              <span className="small muted">{mode === 'move' ? 'Move it to' : mode === 'relink' ? 'Where the project is now' : 'Folder to link'}</span>
              <div className="cp-pick-row">
                <input
                  type="text"
                  data-test="change-path-folder"
                  value={typed}
                  placeholder={mode === 'move' ? 'An empty or new folder' : 'A folder'}
                  onChange={(e) => {
                    setTyped(e.target.value)
                    setPicked(null)
                  }}
                  onBlur={() => void describe(typed)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void describe(typed)
                  }}
                  spellCheck={false}
                />
                <button type="button" data-test="change-path-choose" onClick={() => void choose()}>
                  Choose…
                </button>
              </div>
              {picked && mode === 'move' && !picked.problem && (
                <span className="small" data-test="change-path-dest">
                  The project will be at <PathText path={picked.dest} />
                </span>
              )}
              {picked?.problem && (
                <div className="error-line" data-test="change-path-problem">
                  {picked.problem}
                </div>
              )}
              {picked?.check && !picked.problem && (
                <div className={`cp-check cp-${picked.check.verdict}`} data-test="change-path-check">
                  <strong>{picked.check.verdict === 'same' ? 'This looks like the same project.' : picked.check.verdict === 'mismatch' ? 'This may not be the same project.' : 'This can’t be checked.'}</strong>
                  {picked.check.lines.map((l) => (
                    <span key={l} className="small">
                      {l}
                    </span>
                  ))}
                  {needsSure && (
                    <label className="cp-sure">
                      <input type="checkbox" data-test="change-path-sure" checked={sure} onChange={(e) => setSure(e.target.checked)} />
                      <span>Yes, it’s the same project. Use this folder.</span>
                    </label>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {project.linkedPaths && project.linkedPaths.length > 0 && !moving && (
          <div className="cp-linked" data-test="change-path-linked">
            <span className="small muted">Also linked</span>
            <ul>
              {project.linkedPaths.map((l) => (
                <li key={l.path}>
                  <PathText path={l.path} />
                  <button type="button" className="small" title="Only the link goes; no files are touched" onClick={() => run(async () => onChange(await api.pathUnlink(project.id, l.path)))}>
                    Unlink
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {note && <div className="small cp-note">{note}</div>}
        {error && <div className="error-line">{error}</div>}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          {!moving && !waiting && (
            <button type="button" className="primary" data-test="change-path-go" disabled={!canGo} onClick={() => void go()}>
              {goLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
