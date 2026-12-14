// GitHub tab: sign in to GitHub (a short code you approve on github.com, or a
// pasted token), publish this project as a new repository (Private by
// default), and, once it's there, see the link and upload the latest saved
// changes. Everything that reaches GitHub happens in the main process
// (src/main/github.ts); this tab never sees the token. Pull requests, issues
// and cloning are out of scope: the Git tab does the rest of git.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Project } from '../../../shared/types'
import {
  isValidRepoName,
  sanitizeRepoName,
  signInState,
  syncText,
  type GitHubError,
  type GitHubProjectView,
  type GitHubStatus,
  type PublishCheck,
  type PublishProgress,
  type PushResult,
  type SecretFinding,
  type TrackPreview
} from '../../../shared/github'
import { api, errorText } from '../util'
import GitHubMark from './GitHubMark'
import Dictate from './Dictate'
import '../github.css'

const openGitTab = (projectId: string) => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'git' } }))
const openSettings = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'github' } }))
// A remote with a password in it is shown without it.
const hideCredentials = (url: string) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1•••@')

// A problem in plain words, with what GitHub or git said folded under Details.
function ErrorBox({ error, onSuggestion, children }: { error: GitHubError; onSuggestion?: (name: string) => void; children?: ReactNode }) {
  return (
    <div className="gh-error" role="alert" data-kind={error.kind}>
      <p>{error.message}</p>
      {error.suggestion && onSuggestion && (
        <button className="primary" onClick={() => onSuggestion(error.suggestion!)}>
          Use “{error.suggestion}”
        </button>
      )}
      {children}
      {error.detail && (
        <details>
          <summary>Details</summary>
          <pre>{error.detail}</pre>
        </details>
      )}
    </div>
  )
}

function Findings({ findings }: { findings: SecretFinding[] }) {
  return (
    <ul className="gh-findings">
      {findings.map((f) => (
        <li key={f.path}>
          <code>{f.path}</code>
          {f.line ? <span className="muted"> line {f.line}</span> : null}
          <span className="gh-finding-why">: {f.reason}</span>
        </li>
      ))}
    </ul>
  )
}

function Steps({ progress }: { progress: PublishProgress }) {
  return (
    <ol className="gh-steps" aria-label="Publishing steps">
      {progress.steps.map((s) => (
        <li key={s.id} className={`gh-step ${s.state}`}>
          <span className="gh-step-icon" aria-hidden>
            {s.state === 'done' ? '✓' : s.state === 'failed' ? '✕' : s.state === 'running' ? '' : '○'}
          </span>
          <span className="gh-step-label">{s.label}</span>
          {s.note && <span className="gh-step-note">{s.note}</span>}
        </li>
      ))}
    </ol>
  )
}

// ---- Signing in ----

function SignIn({ status, onStatus }: { status: GitHubStatus; onStatus: (s: GitHubStatus) => void }) {
  const [tokenMode, setTokenMode] = useState(false)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  const run = async (fn: () => Promise<GitHubStatus>) => {
    setBusy(true)
    setError('')
    try {
      onStatus(await fn())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const d = status.device
  if (d) {
    return (
      <div className="gh-card gh-device" data-gh="device">
        <p>
          On GitHub, enter this code to let Evani.App publish your projects. Evani.App is waiting for you to approve it.
        </p>
        <div className="gh-code" aria-label="Your sign-in code">
          {d.userCode}
        </div>
        <div className="gh-actions">
          <button
            onClick={() =>
              navigator.clipboard.writeText(d.userCode).then(
                () => setCopied(true),
                () => setCopied(false)
              )
            }
          >
            {copied ? 'Copied' : 'Copy code'}
          </button>
          <button className="primary" onClick={() => void api.githubOpen(d.verificationUri)}>
            Open GitHub
          </button>
          <button className="text-button" disabled={busy} onClick={() => run(() => api.githubCancelSignIn())}>
            Cancel
          </button>
        </div>
        <p className="muted small">
          <span className="gh-spinner" aria-hidden /> Waiting for approval. The code works for{' '}
          {Math.max(1, Math.round((d.expiresAt - Date.now()) / 60000))} more minutes.
        </p>
      </div>
    )
  }

  if (tokenMode) {
    return (
      <div className="gh-card" data-gh="token">
        <p>
          Paste a GitHub personal access token. A fine-grained one is safest: give it access to <b>All repositories</b>, with{' '}
          <b>Administration</b> and <b>Contents</b> set to <b>Read and write</b>.
        </p>
        <form
          className="gh-row"
          onSubmit={(e) => {
            e.preventDefault()
            void run(() => api.githubUseToken(token)).then(() => setToken(''))
          }}
        >
          <Dictate>
            <input type="password" autoComplete="off" spellCheck={false} placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} aria-label="GitHub token" />
          </Dictate>
          <button type="submit" className="primary" disabled={busy || !token.trim()}>
            Sign in
          </button>
        </form>
        <p className="muted small">It’s kept encrypted on this computer only. Agents can’t read it.</p>
        {error && <ErrorBox error={{ kind: 'unknown', message: error }} />}
        <button className="text-button" onClick={() => setTokenMode(false)}>
          ‹ Sign in with a code instead
        </button>
      </div>
    )
  }

  return (
    <div className="gh-card" data-gh="signed-out">
      <p>Sign in to GitHub to publish this project there. You approve Evani.App on GitHub’s own website; your password never passes through Evani.App.</p>
      {!status.clientId ? (
        <p className="gh-note">
          Signing in with a code needs Evani.App’s GitHub app ID first.{' '}
          <button className="text-button gh-link" onClick={openSettings}>
            Add it in Settings → GitHub
          </button>
        </p>
      ) : null}
      <div className="gh-actions">
        <button className="primary" disabled={busy || !status.clientId} onClick={() => run(() => api.githubSignIn())}>
          Sign in to GitHub
        </button>
        <button className="text-button" onClick={() => setTokenMode(true)}>
          Use a token instead
        </button>
      </div>
      {(error || status.error) && <ErrorBox error={{ kind: 'unknown', message: error || status.error! }} />}
    </div>
  )
}

// ---- "Start tracking this project with Git" ----

function StartTracking({ project, onDone }: { project: Project; onDone: () => void }) {
  const [preview, setPreview] = useState<TrackPreview | null>(null)
  const [include, setInclude] = useState<Set<string>>(new Set()) // secret-looking files ticked back in
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const look = async () => {
    setBusy(true)
    setError('')
    try {
      setPreview(await api.githubTrackPreview(project.id))
      setInclude(new Set())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const confirm = async () => {
    if (!preview) return
    setBusy(true)
    setError('')
    try {
      await api.githubTrack(
        project.id,
        preview.findings.filter((f) => !include.has(f.path)).map((f) => f.path)
      )
      onDone()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const leftOut = new Set((preview?.findings ?? []).map((f) => f.path).filter((p) => !include.has(p)))
  const kept = preview ? preview.total - leftOut.size : 0

  return (
    <div className="gh-card" data-gh="track">
      <h3>This project isn’t tracked with Git yet</h3>
      <p>Git keeps saved versions of your project, and it’s what GitHub stores. Evani.App can start it for you and save a first version.</p>
      {!preview ? (
        <div className="gh-actions">
          <button className="primary" disabled={busy} onClick={look}>
            Start tracking this project with Git
          </button>
          <button className="text-button gh-link" onClick={() => openGitTab(project.id)}>
            Or use the Git tab
          </button>
        </div>
      ) : (
        <>
          <p>
            The first saved version will hold <b>{kept}</b> {kept === 1 ? 'file' : 'files'}
            {preview.total > preview.files.length ? ` (the first ${preview.files.length} are listed)` : ''}.
          </p>
          <ul className="gh-files">
            {preview.files.filter((f) => !leftOut.has(f)).map((f) => (
              <li key={f}>
                <code>{f}</code>
              </li>
            ))}
          </ul>
          {preview.findings.length > 0 && (
            <div className="gh-warn">
              <p>These look like they hold passwords or keys, so they’re left out and added to .gitignore. Tick one to include it anyway.</p>
              <ul className="gh-findings">
                {preview.findings.map((f) => (
                  <li key={f.path}>
                    <label>
                      <input
                        type="checkbox"
                        checked={include.has(f.path)}
                        onChange={(e) => {
                          const next = new Set(include)
                          if (e.target.checked) next.add(f.path)
                          else next.delete(f.path)
                          setInclude(next)
                        }}
                      />{' '}
                      <code>{f.path}</code> <span className="gh-finding-why">: {f.reason}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="gh-actions">
            <button className="primary" disabled={busy} onClick={confirm}>
              Save the first version
            </button>
            <button className="text-button" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {error && <ErrorBox error={{ kind: 'unknown', message: error }} />}
    </div>
  )
}

// ---- Publishing ----

function PublishForm({
  project,
  view,
  check,
  progress,
  onPublished,
  onRecheck,
  onProgress
}: {
  project: Project
  view: GitHubProjectView
  check: PublishCheck
  progress: PublishProgress | null
  onPublished: () => void
  onRecheck: () => void
  onProgress: (p: PublishProgress | null) => void
}) {
  const [owner, setOwner] = useState(check.owners[0]?.login ?? '')
  const [name, setName] = useState(view.suggestedName)
  const [description, setDescription] = useState('')
  const [isPrivate, setPrivate] = useState(true)
  const [remoteChoice, setRemoteChoice] = useState<'replace' | 'add' | ''>('')
  const [secretsOk, setSecretsOk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<GitHubError | null>(null)

  useEffect(() => {
    if (!check.owners.some((o) => o.login === owner)) setOwner(check.owners[0]?.login ?? '')
  }, [check.owners])

  const otherOrigin = view.origin && !view.origin.github ? view.origin : null
  const running = !!progress && !progress.finished
  const findings = check.findings
  const removable = findings.filter((f) => !f.inHistory).map((f) => f.path)
  const nameOk = isValidRepoName(name.trim())
  const ready = !!owner && nameOk && (!otherOrigin || !!remoteChoice) && (!findings.length || secretsOk) && !busy && !running

  const publish = async () => {
    setBusy(true)
    setError(null)
    onProgress(null)
    try {
      const ownerKind = check.owners.find((o) => o.login === owner)?.kind ?? 'user'
      const p = await api.githubPublish(project.id, {
        owner,
        ownerKind,
        name: name.trim(),
        description: description.trim(),
        private: isPrivate,
        ...(remoteChoice ? { remoteChoice } : {}),
        secretsConfirmed: secretsOk
      })
      onProgress(p)
      if (p.ok) onPublished()
    } catch (e) {
      setError({ kind: 'unknown', message: errorText(e) })
    } finally {
      setBusy(false)
    }
  }

  const stopTracking = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.githubStopTracking(project.id, removable)
      setSecretsOk(false)
      onRecheck()
    } catch (e) {
      setError({ kind: 'unknown', message: errorText(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="gh-card" data-gh="form">
      <h3>Publish this project on GitHub</h3>
      <p className="muted">
        {check.fileCount} {check.fileCount === 1 ? 'file' : 'files'} on the branch <b>{check.branch ?? view.branch}</b> will be uploaded.
        {view.uncommitted > 0 && (
          <>
            {' '}
            {view.uncommitted} changed {view.uncommitted === 1 ? 'file isn’t' : 'files aren’t'} saved in Git yet, so {view.uncommitted === 1 ? 'it' : 'they'} won’t
            be uploaded.{' '}
            <button className="text-button gh-link" onClick={() => openGitTab(project.id)}>
              Save in the Git tab
            </button>
          </>
        )}
      </p>
      {view.subfolder && view.root && (
        <p className="gh-warn small" data-gh="subfolder">
          This project is a folder inside a bigger Git repository (<code>{view.root}</code>). Publishing uploads that whole repository, not only
          this folder.
        </p>
      )}

      <div className="gh-field">
        <label htmlFor="gh-owner">Owner</label>
        <select id="gh-owner" value={owner} disabled={running} onChange={(e) => setOwner(e.target.value)}>
          {check.owners.map((o) => (
            <option key={o.login} value={o.login}>
              {o.login}
              {o.kind === 'org' ? ' (organisation)' : ' (you)'}
            </option>
          ))}
        </select>
      </div>
      <div className="gh-field">
        <label htmlFor="gh-name">Repository name</label>
        <Dictate>
          <input
            id="gh-name"
            value={name}
            disabled={running}
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => name.trim() && !nameOk && setName(sanitizeRepoName(name))}
          />
        </Dictate>
        {!nameOk && name.trim() !== '' && <span className="gh-hint bad">Only letters, numbers, dots, dashes and underscores. Try “{sanitizeRepoName(name)}”.</span>}
      </div>
      <div className="gh-field">
        <label htmlFor="gh-desc">Description (optional)</label>
        <Dictate>
          <input id="gh-desc" value={description} maxLength={350} disabled={running} onChange={(e) => setDescription(e.target.value)} />
        </Dictate>
      </div>
      <fieldset className="gh-field gh-choice" disabled={running}>
        <legend>Who can see it</legend>
        <label>
          <input type="radio" name="gh-vis" checked={isPrivate} onChange={() => setPrivate(true)} /> <b>Private</b>
          <span className="muted"> only you, and people you invite</span>
        </label>
        <label>
          <input type="radio" name="gh-vis" checked={!isPrivate} onChange={() => setPrivate(false)} /> <b>Public</b>
          <span className="muted"> anyone on the internet</span>
        </label>
      </fieldset>

      {otherOrigin && (
        <fieldset className="gh-field gh-choice gh-warn" disabled={running} data-gh="remote-choice">
          <legend>This project is already linked to another online copy</legend>
          <p className="small">
            <code>{hideCredentials(otherOrigin.url)}</code>. Choose what to do with it; nothing changes until you publish.
          </p>
          <label>
            <input type="radio" name="gh-remote" checked={remoteChoice === 'add'} onChange={() => setRemoteChoice('add')} /> Keep it, and add GitHub as a
            second link
          </label>
          <label>
            <input type="radio" name="gh-remote" checked={remoteChoice === 'replace'} onChange={() => setRemoteChoice('replace')} /> Replace it with
            GitHub
          </label>
        </fieldset>
      )}

      {findings.length > 0 && (
        <div className="gh-warn" data-gh="findings">
          <p>
            <b>Check these before uploading.</b> They look like they hold passwords, keys or files too big for GitHub:
          </p>
          <Findings findings={findings} />
          {findings.some((f) => f.inHistory) && (
            <p className="small">Files from an earlier saved version stay in the upload even if you stop tracking them now.</p>
          )}
          <div className="gh-actions">
            {removable.length > 0 && (
              <button disabled={busy || running} onClick={stopTracking}>
                Stop tracking {removable.length === 1 ? 'this file' : 'these files'}
              </button>
            )}
            <label className="gh-confirm">
              <input type="checkbox" checked={secretsOk} disabled={running} onChange={(e) => setSecretsOk(e.target.checked)} /> I’ve checked them; upload anyway
            </label>
          </div>
        </div>
      )}

      <div className="gh-actions">
        <button className="primary" disabled={!ready} onClick={publish} data-gh="publish">
          {`Create ${isPrivate ? 'private' : 'public'} repository and upload`}
        </button>
      </div>

      {progress && <Steps progress={progress} />}
      {progress?.error && (
        <ErrorBox
          error={progress.error}
          onSuggestion={(n) => {
            setName(n)
            onProgress(null)
          }}
        />
      )}
      {error && <ErrorBox error={error} />}
    </div>
  )
}

// ---- Already on GitHub ----

function Linked({ project, view, signedIn, expired, onReload }: { project: Project; view: GitHubProjectView; signedIn: boolean; expired: boolean; onReload: () => void }) {
  const l = view.linked!
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PushResult | null>(null)

  const push = async (confirmed: boolean) => {
    setBusy(true)
    setResult(null)
    try {
      const r = await api.githubPush(project.id, confirmed)
      setResult(r)
      if (r.ok) onReload()
    } catch (e) {
      setResult({ ok: false, error: { kind: 'unknown', message: errorText(e) } })
    } finally {
      setBusy(false)
    }
  }
  const refresh = async () => {
    setBusy(true)
    setResult(null)
    try {
      const r = await api.githubRefresh(project.id)
      if (!r.ok) setResult(r)
      onReload()
    } catch (e) {
      setResult({ ok: false, error: { kind: 'unknown', message: errorText(e) } })
    } finally {
      setBusy(false)
    }
  }

  // One message for an expired sign-in, however many places noticed it.
  // (A failed upload that GitHub turned down for the sign-in marks it expired in the main process.)
  const authProblem = expired || l.lookupKind === 'auth'
  const shownError = result && !result.ok && result.error && result.error.kind !== 'auth' ? result.error : null

  return (
    <div className="gh-card" data-gh="linked">
      <div className="gh-repo">
        <GitHubMark size={18} />
        <button className="text-button gh-repo-name" title="Open on GitHub" onClick={() => void api.githubOpen(l.webUrl)}>
          {l.ref.owner}/{l.ref.repo}
        </button>
        {l.visibility && <span className={`gh-badge ${l.visibility}`}>{l.visibility === 'private' ? 'Private' : l.visibility === 'public' ? 'Public' : 'Internal'}</span>}
      </div>
      {l.description && <p className="muted">{l.description}</p>}
      <dl className="gh-facts">
        <dt>Branch</dt>
        <dd>{l.branch}</dd>
        <dt>Status</dt>
        <dd className={l.ahead ? 'ahead' : ''}>{syncText(l)}</dd>
        {l.remote !== 'origin' && (
          <>
            <dt>Link name</dt>
            <dd>{l.remote}</dd>
          </>
        )}
      </dl>
      {authProblem ? (
        <p className="gh-note" data-gh="expired-note">
          GitHub no longer accepts your sign-in, so nothing can be uploaded. Click Sign in again at the top of this tab.
        </p>
      ) : (
        l.lookupError && <p className="muted small">{l.lookupError}</p>
      )}
      {view.uncommitted > 0 && (
        <p className="muted small">
          {view.uncommitted} changed {view.uncommitted === 1 ? 'file isn’t' : 'files aren’t'} saved in Git yet; only saved versions are uploaded.{' '}
          <button className="text-button gh-link" onClick={() => openGitTab(project.id)}>
            Save in the Git tab
          </button>
        </p>
      )}
      <div className="gh-actions">
        <button className="primary" disabled={busy || !signedIn} onClick={() => push(false)} data-gh="push">
          Upload my latest changes
        </button>
        <button disabled={busy || !signedIn} onClick={refresh}>
          Check GitHub again
        </button>
        <button className="text-button gh-link" onClick={() => void api.githubOpen(l.webUrl)}>
          Open on GitHub
        </button>
      </div>
      {busy && (
        <p className="muted small">
          <span className="gh-spinner" aria-hidden /> Talking to GitHub…
        </p>
      )}
      {result?.ok && <p className="gh-ok">{result.message ?? 'Uploaded. GitHub has your latest saved changes.'}</p>}
      {shownError && (
        <ErrorBox error={shownError}>
          {result?.findings?.length ? (
            <>
              <Findings findings={result!.findings} />
              <div className="gh-actions">
                <button disabled={busy} onClick={() => push(true)}>
                  I’ve checked them; upload anyway
                </button>
              </div>
            </>
          ) : null}
        </ErrorBox>
      )}
    </div>
  )
}

// ---- The tab ----

export default function GitHubPanel({ project, visible }: { project: Project; visible: boolean }) {
  const [status, setStatus] = useState<GitHubStatus | null>(null)
  const [view, setView] = useState<GitHubProjectView | null>(null)
  const [check, setCheck] = useState<PublishCheck | null>(null)
  const [progress, setProgress] = useState<PublishProgress | null>(null)
  const [loadError, setLoadError] = useState('')
  const [signingOut, setSigningOut] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    setLoadError('')
    try {
      const [s, v] = await Promise.all([api.githubStatus(), api.githubProject(project.id)])
      if (mine !== seq.current) return
      setStatus(s)
      setView(v)
      if (v.git && v.repo && v.commits && !v.linked) {
        const c = await api.githubPrepare(project.id)
        if (mine === seq.current) setCheck(c)
      } else setCheck(null)
    } catch (e) {
      if (mine === seq.current) setLoadError(errorText(e))
    }
  }, [project.id])

  useEffect(() => {
    if (visible) void load()
  }, [visible, load])

  // Sign-in changes (approved on GitHub, signed out in Settings) reload the tab.
  const account = `${status?.account?.login ?? ''}${status?.expired ? ' (expired)' : ''}`
  useEffect(() => {
    const off = api.onGitHub((s: GitHubStatus) => {
      setStatus(s)
    })
    return off
  }, [])
  const firstAccount = useRef(true)
  useEffect(() => {
    if (firstAccount.current) {
      firstAccount.current = false
      return
    }
    void load()
  }, [account])

  useEffect(() => {
    return api.onGitHubProgress((e: { projectId: string; progress: PublishProgress }) => {
      if (e.projectId === project.id) setProgress(e.progress)
    })
  }, [project.id])

  const state = signInState(status)
  const signedIn = state === 'signed-in'
  const [renewing, setRenewing] = useState(false)
  const [renewError, setRenewError] = useState('')
  // "Sign in again": the usual code sign-in; a pasted token (or no app ID) gets the sign-in card instead.
  const renewInPlace = state === 'expired' && !!status?.clientId && status?.via !== 'token'
  const signInAgain = async () => {
    setRenewing(true)
    setRenewError('')
    try {
      setStatus(await api.githubSignIn())
    } catch (e) {
      setRenewError(errorText(e))
    } finally {
      setRenewing(false)
    }
  }

  let body: ReactNode = null
  if (loadError) body = <ErrorBox error={{ kind: 'unknown', message: loadError }} />
  else if (!view || !status) body = <p className="muted">Looking at this project…</p>
  else if (!view.git)
    body = (
      <ErrorBox
        error={{
          kind: 'no-git',
          message: "Git isn't installed on this computer, so the project can't be uploaded. Install Git for Windows, then come back to this tab."
        }}
      />
    )
  else if (view.linked) body = <Linked project={project} view={view} signedIn={signedIn} expired={state === 'expired'} onReload={load} />
  else if (!view.repo || !view.commits) body = <StartTracking project={project} onDone={load} />
  else if (!check) body = <p className="muted">Checking what would be uploaded…</p>
  else if (!check.ok && check.error)
    body = (
      <div className="gh-card" data-gh="cant-publish">
        <h3>Publish this project on GitHub</h3>
        <ErrorBox error={check.error} />
      </div>
    )
  else
    body = (
      <PublishForm
        project={project}
        view={view}
        check={check}
        progress={progress}
        onPublished={load}
        onRecheck={load}
        onProgress={setProgress}
      />
    )

  return (
    <div className="gh-panel" data-gh-panel>
      <header className="gh-head">
        <GitHubMark size={20} />
        <h2>GitHub</h2>
        <span className="spacer" />
        {state === 'expired' && (
          <span className="gh-account gh-expired" data-gh="expired">
            Sign-in expired
            {renewInPlace && (
              <button className="primary" disabled={renewing || !!status?.device} onClick={signInAgain} data-gh="sign-in-again">
                Sign in again
              </button>
            )}
          </span>
        )}
        {signedIn && (
          <span className="gh-account">
            Signed in as <b>{status!.account!.login}</b>
            <button
              className="text-button"
              disabled={signingOut}
              onClick={async () => {
                setSigningOut(true)
                try {
                  setStatus(await api.githubSignOut())
                } finally {
                  setSigningOut(false)
                }
              }}
            >
              Sign out
            </button>
          </span>
        )}
      </header>
      {status?.testMode && <p className="gh-test muted small">Test copy: talking to a stand-in GitHub on this computer.</p>}
      {renewError && <ErrorBox error={{ kind: 'unknown', message: renewError }} />}
      {status && (state === 'signed-out' || (state === 'expired' && (!renewInPlace || !!status.device || !!status.error))) && (
        <SignIn status={status} onStatus={setStatus} />
      )}
      {progress?.ok && progress.repo && view?.linked && (
        <div className="gh-card gh-published" data-gh="published">
          <p className="gh-ok">
            Published to {progress.repo.url.replace(/^https:\/\//, '')} ({progress.repo.private ? 'private' : 'public'}).
          </p>
          <Steps progress={progress} />
          <button className="text-button" onClick={() => setProgress(null)}>
            Hide
          </button>
        </div>
      )}
      {body}
    </div>
  )
}
