// The X tab: the project's own X account, on the X website, in a page of its
// own (src/main/xWeb.ts draws it over the placeholder below; each project has
// its own page, cookies and login). Beside it: the account and how Evani.App
// signs in (by hand on the page, or with a login saved for this project), the
// posting mode, Claude's drafts waiting for you (Approve / Edit / Reject: the
// only way Evani.App posts anything; Show draft puts one in X's post box for you
// to post yourself), scheduled posts, and everything Evani.App did with the account.
// Drafts (next to Home, Notifications, Profile) shows the Drafts list
// (XDrafts.tsx) in place of the page.

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { LOGIN_LABEL, SHOW_DRAFT_TEXT, X_AUTOMATION_NOTE, seenOnCard, waitingDrafts, type XWebActivity, type XWebView } from '../../../shared/xweb'
import { api, errorText } from '../util'
import { clearShowDraft, goXPage, loadXWeb, openPostInX, setXDraftsOpen, setXWebView, useShowDraft, useXDraftsOpen, useXPageNote, useXWeb } from '../xWebStore'
import { useViewSlot } from '../viewSlot'
import { openSchedules } from '../scheduleStore'
import { openShareToX } from '../shareStore'
import XPostReview from './XPostReview'
import XDrafts, { cardOf } from './XDrafts'
import '../browser.css'
import '../xweb.css'
import Dictate from './Dictate'

const ROUTINE_PROMPT =
  "Read this project's X feed and mentions with the X tools (x_read_feed, x_read_mentions). Then draft one post for today about the " +
  "project's recent progress with x_draft_post, and replies to any mentions worth answering with x_draft_reply. Every post waits for " +
  'my approval. Keep it short and in my usual voice.'

const when = (t: number) => {
  const d = new Date(t)
  const today = new Date()
  return d.toDateString() === today.toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export default function XPanel({ project, visible }: { project: Project; visible: boolean }) {
  const pid = project.id
  const v = useXWeb(pid)
  const slot = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(true)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [busy, setBusy] = useState(false)
  const draftsView = useXDraftsOpen(pid)
  const pageNote = useXPageNote(pid)

  useEffect(() => loadXWeb(pid), [pid])
  // The first look at the tab opens the page (X's home: the feed, or its sign-in page).
  useEffect(() => {
    if (visible && v && !v.status.opened) void run(() => api.xwebOpen(pid))
  }, [visible, pid, !!v, v?.status.opened])

  // The panel beside the page when there's room, else below it (so X isn't squeezed into a sliver).
  useEffect(() => {
    const el = body.current
    if (!el) return
    const observer = new ResizeObserver(() => setWide(el.clientWidth >= 860))
    observer.observe(el)
    return () => observer.disconnect()
  }, [!!v])

  useViewSlot(slot, visible && !!v?.status.opened && !draftsView, pid, (rect) => void api.xwebBounds(pid, rect).catch(() => {}))

  const run = async (fn: () => Promise<XWebView | void>, done?: string) => {
    setBusy(true)
    setError('')
    setInfo('')
    try {
      const next = await fn()
      if (next) setXWebView(pid, next)
      if (done) setInfo(done)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (!v) return <p className="muted padded">Loading…</p>
  const s = v.status
  const pending = v.posts.filter((p) => p.state === 'pending')
  const draftCount = waitingDrafts(v.posts)
  const goPage = (action: 'home' | 'notifications' | 'profile') => {
    setXDraftsOpen(pid, false)
    void goXPage(pid, action)
  }
  const scheduled = v.posts.filter((p) => p.state === 'scheduled' || p.state === 'posting')
  const failed = v.posts.filter((p) => p.state === 'failed').slice(0, 3)
  const path = (() => {
    try {
      const u = new URL(s.pageUrl ?? '')
      return `${u.host}${u.pathname}`
    } catch {
      return ''
    }
  })()

  return (
    <div className="browser-panel x-panel">
      <div className="browser-toolbar">
        <button className="icon-button" disabled={!s.canGoBack} onClick={() => void goXPage(pid, 'back')} title="Back">
          ←
        </button>
        <button className="icon-button" disabled={!s.canGoForward} onClick={() => void goXPage(pid, 'forward')} title="Forward">
          →
        </button>
        <button className="icon-button" disabled={!s.opened} onClick={() => void goXPage(pid, s.loading ? 'stop' : 'reload')} title={s.loading ? 'Stop' : 'Reload'}>
          {s.loading ? '✕' : '⟳'}
        </button>
        <button className="text-button" disabled={!s.opened} onClick={() => goPage('home')} title="Your home feed">
          Home
        </button>
        <button className="text-button" disabled={!s.opened} onClick={() => goPage('notifications')} title="Notifications and mentions">
          Notifications
        </button>
        <button className="text-button" disabled={!s.opened || !s.handle} onClick={() => goPage('profile')} title="Your profile">
          Profile
        </button>
        <button
          className={draftsView ? 'text-button x-drafts-button active' : 'text-button x-drafts-button'}
          onClick={() => setXDraftsOpen(pid, !draftsView)}
          title={draftsView ? 'Back to the X page' : `The agent’s drafts for this account${draftCount ? ` (${draftCount} waiting)` : ''}`}
        >
          Drafts{draftCount > 0 && <span className="tab-count">{draftCount}</span>}
        </button>
        <button
          className="text-button"
          data-test="x-new-post"
          onClick={() => openShareToX({ projectId: pid })}
          title="Write a post, with clips, GIFs or screenshots; you confirm before anything is posted"
        >
          New post
        </button>
        <span className="x-path muted small ellipsis" title={s.pageTitle}>
          {path}
        </span>
        <span className={`x-login ${s.login}`} title={s.loginNote ?? LOGIN_LABEL[s.login]}>
          <span className="x-dot" />
          {s.login === 'signed-in' && s.handle ? `@${s.handle}` : LOGIN_LABEL[s.login]}
        </span>
      </div>
      <div className={s.loading ? 'browser-loading on' : 'browser-loading'} />
      {s.busy && (
        <div className="banner x-busy">
          {s.busy} <span className="muted small">Evani.App is using the page; please don’t type in it until this finishes.</span>
        </div>
      )}
      {error && (
        <div className="error-line row">
          <span>{error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      {info && <div className="info-line">{info}</div>}
      {pageNote && <div className="info-line x-page-note">{pageNote}</div>}
      {s.showing && !draftsView && <ShownBanner projectId={pid} postId={s.showing.postId} paths={v.posts.find((p) => p.id === s.showing!.postId)?.media ?? []} />}

      <div className={`browser-body ${wide ? 'side' : 'below'}`} ref={body}>
        <div className={draftsView ? 'browser-slot x-drafts-slot' : 'browser-slot'} ref={slot}>
          {draftsView ? (
            <XDrafts projectId={pid} view={v} />
          ) : s.opened ? (
            <p className="muted small browser-slot-note">The page is hidden while something is open on top of it.</p>
          ) : (
            <div className="start-screen browser-start">
              <h2>𝕏</h2>
              <p className="muted">This project’s own X account. Sign in on the page; the agent can read the feed and draft posts, and nothing is posted unless you approve it.</p>
              <div className="row wrap">
                <button className="primary" disabled={busy} onClick={() => run(() => api.xwebOpen(pid))}>
                  Open X
                </button>
              </div>
            </div>
          )}
        </div>

        <aside className="x-side">
          <Account project={project} view={v} busy={busy} run={run} />

          <section className="x-section">
            <h4>Posting</h4>
            <label className="x-radio">
              <input type="radio" name={`xmode-${pid}`} checked={s.runMode === 'approve'} onChange={() => run(() => api.xwebSetMode(pid, 'approve'))} />
              <span>
                <strong>Approve each post</strong>
                <span className="muted small"> The agent’s drafts wait in Drafts; you confirm each post.</span>
              </span>
            </label>
            <label className="x-radio">
              <input type="radio" name={`xmode-${pid}`} checked={s.runMode === 'drafts'} onChange={() => run(() => api.xwebSetMode(pid, 'drafts'))} />
              <span>
                <strong>Drafts only</strong>
                <span className="muted small"> The agent’s drafts wait here, quietly; you post them yourself.</span>
              </span>
            </label>
            <p className="muted small x-note">{X_AUTOMATION_NOTE}</p>
          </section>

          {pending.length > 0 && (
            <section className="x-section">
              <h4>
                Waiting for you <span className="tab-count">{pending.length}</span>
              </h4>
              {pending.map((p) => (
                <XPostReview key={p.id} projectId={pid} card={cardOf(p, s.handle)} mode="pending" />
              ))}
            </section>
          )}

          {draftCount > 0 && !draftsView && (
            <section className="x-section">
              <h4>
                Drafts <span className="tab-count">{draftCount}</span>
              </h4>
              <p className="muted small">The agent’s drafts wait in the Drafts list for you to review and post.</p>
              <button onClick={() => setXDraftsOpen(pid, true)}>Open Drafts</button>
            </section>
          )}

          {scheduled.length > 0 && (
            <section className="x-section">
              <h4>Approved, on their way</h4>
              {scheduled.map((p) => (
                <div key={p.id} className="x-item">
                  <div className="x-item-text">{p.text}</div>
                  <div className="row muted small">
                    <span>
                      {p.state === 'posting'
                        ? s.held && s.showing && s.showing.postId !== p.id
                          ? 'Waits until you’ve posted or closed the draft in X’s post box…'
                          : 'Posting now…'
                        : `At ${p.at ? new Date(p.at).toLocaleString() : '…'}`}
                    </span>
                    <span className="spacer" />
                    <button className="text-button" onClick={() => run(() => api.xwebCancel(pid, p.id))}>
                      {p.state === 'posting' ? 'Stop' : 'Cancel'}
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {failed.length > 0 && (
            <section className="x-section">
              <h4>Not posted</h4>
              {failed.map((p) => (
                <div key={p.id} className="x-item">
                  <div className="x-item-text">{p.text}</div>
                  <div className="error-line">{p.error}</div>
                  <div className="row end">
                    <button className="text-button" onClick={() => run(() => api.xwebDecide(pid, p.id, 'reject'))}>
                      Dismiss
                    </button>
                    <button
                      onClick={() =>
                        confirm('Check the X tab first: it may already have gone out. Post it again?') &&
                        run(() => api.xwebDecide(pid, p.id, 'approve', undefined, seenOnCard(cardOf(p, s.handle))))
                      }
                      title="Check the X tab first: it may or may not have gone out"
                    >
                      Try again
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          <section className="x-section">
            <h4>Routine</h4>
            <p className="muted small">A daily prompt (Schedules) that has the agent read the feed and draft today’s post for you to approve.</p>
            <div className="row">
              <button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.saveSchedule({
                      name: `Daily X post (${project.name})`,
                      projectId: pid,
                      prompt: ROUTINE_PROMPT,
                      trigger: { kind: 'daily', time: '09:00' },
                      delivery: 'idle',
                      missed: 'skip',
                      enabled: true,
                      notify: { start: false, finish: false }
                    })
                  }, 'Added a daily routine at 09:00. Change or remove it in Schedules.')
                }
              >
                Add a daily post routine
              </button>
              <button className="text-button" onClick={() => openSchedules(pid)}>
                Schedules
              </button>
            </div>
          </section>

          <Activity projectId={pid} activity={v.activity} />
        </aside>
      </div>
    </div>
  )
}

// A draft is in X's post box (Open in X / Show draft): say so above the page, with any media to add by hand.
function ShownBanner({ projectId, postId, paths }: { projectId: string; postId: string; paths: string[] }) {
  const shown = useShowDraft(postId)
  const result = shown && !shown.busy && shown.result.ok ? shown.result : null
  return (
    <div className="info-line x-shown-banner">
      <div className="row">
        <span>{SHOW_DRAFT_TEXT.shown}</span>
        <span className="spacer" />
        {result && (
          <button className="icon-button small" title="Dismiss" onClick={() => clearShowDraft(postId)}>
            ×
          </button>
        )}
      </div>
      {result?.note && <div className="small">{result.note}</div>}
      {result?.mediaMissing?.map((name) => (
        <div key={name} className="small">
          Add this file yourself in X: <strong>{name}</strong>{' '}
          <button className="text-button" onClick={() => void api.xwebShowMedia(projectId, postId, Math.max(0, paths.findIndex((p) => (p.split(/[\\/]/).pop() ?? p) === name)))}>
            Show in folder
          </button>
        </div>
      ))}
    </div>
  )
}

function Account({ project, view, busy, run }: { project: Project; view: XWebView; busy: boolean; run: (fn: () => Promise<XWebView | void>, done?: string) => Promise<void> }) {
  const pid = project.id
  const s = view.status
  const [form, setForm] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const save = async () => {
    await run(async () => {
      const next = await api.xwebSaveLogin(pid, username, password)
      setForm(false)
      setUsername('')
      setPassword('')
      return next
    }, 'Saved (encrypted on this computer). Evani.App uses it only to sign this project’s X page in.')
  }

  return (
    <section className="x-section">
      <h4>Account</h4>
      <div className={`x-login big ${s.login}`}>
        <span className="x-dot" />
        <span>
          {s.login === 'signed-in' ? `Signed in${s.handle ? ` as @${s.handle}` : ''}` : LOGIN_LABEL[s.login]}
          {s.login !== 'signed-in' && s.handle && <span className="muted small"> (last: @{s.handle})</span>}
        </span>
      </div>
      {s.loginNote && <div className="muted small">{s.loginNote}</div>}
      {s.login === 'needs-you' && <div className="muted small">Finish it on the page; the agent waits until you have.</div>}

      <div className="row wrap x-account-actions">
        {s.login !== 'signed-in' && s.savedLogin && (
          <button className="primary" disabled={busy || !!s.busy} onClick={() => run(() => api.xwebSignIn(pid))}>
            Sign in with saved login
          </button>
        )}
        {s.opened && s.login === 'signed-in' && (
          <button disabled={busy || !!s.busy} title="Sign this project’s X page out (the saved login stays)" onClick={() => run(() => api.xwebSignOut(pid))}>
            Sign out
          </button>
        )}
        <button
          disabled={busy || !!s.busy}
          title="Use a different X account for this project"
          onClick={() =>
            confirm(
              `Switch ${project.name}'s X account?\n\nThis signs its X page out, clears its cookies and cache, removes the saved login and drops the agent's open drafts. Other projects aren't affected.`
            ) && run(() => api.xwebSwitchAccount(pid), 'Cleared. Open X to sign in with the other account.')
          }
        >
          Switch account…
        </button>
      </div>

      {s.savedLogin ? (
        <div className="row muted small">
          <span>A login is saved for this project (encrypted on this computer).</span>
          <span className="spacer" />
          <button className="text-button" disabled={busy} onClick={() => confirm('Remove the saved X login for this project?') && run(() => api.xwebForgetLogin(pid))}>
            Remove
          </button>
        </div>
      ) : form ? (
        <form
          className="x-login-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (username.trim() && password) void save()
          }}
        >
          <label>
            Username, email or phone
            <Dictate>
              <input value={username} autoComplete="off" spellCheck={false} onChange={(e) => setUsername(e.target.value)} />
            </Dictate>
          </label>
          <label>
            Password
            <Dictate>
              <input type="password" value={password} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} />
            </Dictate>
          </label>
          <p className="muted small">
            Evani.App types it into X’s own login page, in this project only, when the session has expired. It never goes to the agent. Codes and
            security checks always come to you. It’s encrypted for your Windows account, so other programs you run could still read it.
          </p>
          <div className="row end">
            <button type="button" onClick={() => (setForm(false), setPassword(''))}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy || !username.trim() || !password || !s.encryption}>
              Save login
            </button>
          </div>
          {!s.encryption && <div className="error-line">This computer can’t encrypt a saved login, so Evani.App won’t store one. Sign in on the page instead.</div>}
        </form>
      ) : (
        <button className="text-button x-left" onClick={() => setForm(true)}>
          Save a login so Evani.App can sign in…
        </button>
      )}
    </section>
  )
}

const ACTIVITY_ICON: Partial<Record<XWebActivity['kind'], string>> = {
  posted: '✓',
  approved: '👍',
  rejected: '✕',
  failed: '!',
  drafted: '✎',
  read: '👁',
  'signed-in': '→',
  'needs-you': '?',
  'sign-in-failed': '!',
  'signed-out': '←',
  switched: '⇄',
  shown: '↗'
}

function Activity({ projectId, activity }: { projectId: string; activity: XWebActivity[] }) {
  const [all, setAll] = useState(false)
  const list = all ? activity : activity.slice(0, 12)
  return (
    <section className="x-section">
      <h4>Activity</h4>
      {!activity.length && <p className="muted small">Nothing yet. Everything Evani.App and the agent do with this account is listed here.</p>}
      <ul className="x-activity">
        {list.map((a) => (
          <li key={a.id} className={`x-act ${a.kind}`}>
            <span className="x-act-icon">{ACTIVITY_ICON[a.kind] ?? '·'}</span>
            <span className="x-act-text">
              {a.text}{' '}
              {a.url && (
                <button className="text-button link small" title={a.url} onClick={() => void openPostInX(projectId, a.url!)}>
                  View
                </button>
              )}
            </span>
            <span className="muted small x-act-time">{when(a.at)}</span>
          </li>
        ))}
      </ul>
      {activity.length > 12 && (
        <button className="text-button small" onClick={() => setAll(!all)}>
          {all ? 'Show less' : `Show all ${activity.length}`}
        </button>
      )}
    </section>
  )
}

