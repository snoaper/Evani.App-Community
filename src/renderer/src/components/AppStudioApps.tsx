// App Studio's "Apps in this project": apps that already live in the project
// (a web app, an HTML site, a mobile app's web part), attached so they can be
// reviewed before release (src/shared/appStudioApps.ts). Attaching only makes
// a note in Evani.App: the project's files aren't copied, moved or changed.
//
//   AppsSection  the attached apps (with where their review stands), and what
//                was found in the project but isn't attached yet: "Add this app
//                to App Studio" (suggested by itself when there's nothing yet)
//   AppSettings  how the preview starts, the page it opens, where it ships, the
//                live site and what to compare against

import { useEffect, useState } from 'react'
import type { Project } from '../../../shared/types'
import {
  BEFORE_LABELS,
  FRAMEWORK_LABELS,
  RELEASE_TARGETS,
  STATUS_LABELS,
  TARGET_LABELS,
  type AppCandidate,
  type AppEdit,
  type BeforeDefault,
  type ReleaseTarget,
  type StudioApp,
  type StudioAppView
} from '../../../shared/appStudioApps'
import { api, errorText } from '../util'
import '../appStudio.css'
import Dictate from './Dictate'

const where = (rel: string) => (rel ? `${rel}/` : 'the project folder')

export function previewWords(p: StudioApp['preview'] | AppCandidate['preview']): string {
  if (!p) return 'No way to start a preview was found'
  const page = p.path && p.path !== '/' ? `, page ${p.path}` : ''
  if (p.mode === 'static') return `Evani.App serves ${p.dir ? `${p.dir}/` : 'the folder'} as a website${page}`
  return `npm run ${p.script ?? 'dev'}${p.mode === 'vite' ? ' (Vite)' : ''}${p.port ? ` on port ${p.port}` : ''}${page}`
}

function Suggestion({ project, c, onAdded, onDismissed }: { project: Project; c: AppCandidate; onAdded: (app: StudioApp) => void; onDismissed: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const add = async () => {
    setBusy(true)
    setError('')
    try {
      onAdded(await api.studioAttachApp(project.id, c.rel))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="studio-suggestion">
      <div className="row">
        <strong>{c.name}</strong>
        <span className="muted small">
          {FRAMEWORK_LABELS[c.framework]} in {where(c.rel)}
        </span>
      </div>
      <ul className="small studio-reasons">
        {c.reasons.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
        <li>Preview: {previewWords(c.preview)}</li>
        <li>Ships to: {c.targets.map((t) => TARGET_LABELS[t]).join(' and ') || 'not known yet'}</li>
        {c.liveUrls[0] && (
          <li>
            Live version: {c.liveUrls[0].url} <span className="muted">(from {c.liveUrls[0].from})</span>
          </li>
        )}
      </ul>
      {error && <div className="error-line">{error}</div>}
      <div className="row end">
        <button onClick={onDismissed} disabled={busy} title="Don’t suggest this one again (it can still be added later)">
          Not now
        </button>
        <button className="primary" onClick={add} disabled={busy || !c.preview} title="Evani.App keeps a note of it; nothing in the project changes">
          {busy ? 'Adding…' : 'Add this app to App Studio'}
        </button>
      </div>
    </div>
  )
}

export function AppsSection({ project, visible, onOpen }: { project: Project; visible: boolean; onOpen: (appId: string) => void }) {
  const [apps, setApps] = useState<StudioAppView[] | null>(null)
  const [found, setFound] = useState<AppCandidate[]>([])
  const [showAll, setShowAll] = useState(false)
  const [manual, setManual] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = async (all = showAll) => {
    try {
      const [a, s] = await Promise.all([api.studioApps(project.id), api.studioSuggestApps(project.id, all)])
      setApps(a)
      setFound(s)
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }

  useEffect(() => {
    if (visible) void load()
  }, [visible, project.id])

  useEffect(() => api.onStudioAppsChanged((id) => id === project.id && void load()), [project.id, showAll])

  if (!apps) return error ? <div className="error-line">{error}</div> : null
  const suggestions = apps.length && !showAll ? [] : found

  return (
    <div className="studio-apps">
      <div className="row">
        <h3 className="studio-title">Apps in this project</h3>
        <span className="spacer" />
        <button
          className="text-button"
          onClick={() => {
            setShowAll(!showAll)
            void load(!showAll)
          }}
        >
          {showAll ? 'Hide other apps' : apps.length ? 'Add another app…' : 'Show all apps found…'}
        </button>
      </div>
      <p className="muted small">
        Review an app before it goes live: its live version and your changes side by side on a phone or tablet, what changed, then approve it and publish
        the web version or build the Android app.
      </p>
      {error && <div className="error-line">{error}</div>}

      {apps.length > 0 && (
        <div className="studio-cards">
          {apps.map((a) => (
            <button key={a.id} className="studio-card" onClick={() => onOpen(a.id)} title={`${where(a.rel)}\n${previewWords(a.preview)}`}>
              <span className="studio-card-name">{a.name}</span>
              <span className={`pill studio-status-pill ${a.state.status}`}>
                {a.review && a.review.requestedBy === 'orchestrator' && a.state.status === 'pending' ? 'Ready to review' : STATUS_LABELS[a.state.status]}
              </span>
              <span className="muted small">
                {FRAMEWORK_LABELS[a.framework]} · ships to {a.targets.map((t) => TARGET_LABELS[t]).join(' and ')}
                {a.missing ? ' · folder missing' : ''}
              </span>
              {a.state.changedSince && a.state.status === 'pending' && <span className="muted small">Changed since your last decision</span>}
            </button>
          ))}
        </div>
      )}

      {suggestions.length > 0 && (
        <>
          <p className="small studio-found">{apps.length ? 'Other apps found in this project:' : 'Found in this project:'}</p>
          {suggestions.map((c) => (
            <Suggestion
              key={c.rel || '.'}
              project={project}
              c={c}
              onAdded={(app) => {
                void load()
                onOpen(app.id)
              }}
              onDismissed={() => {
                void api.studioDismissApp(project.id, c.rel).then(() => load())
              }}
            />
          ))}
        </>
      )}
      {!apps.length && !found.length && (
        <p className="muted small">
          No existing app was found in this project (a web app with a dev script, an HTML site, or a Capacitor/Cordova app).{' '}
          {manual === null && (
            <button className="text-button" onClick={() => setManual('')}>
              Point to its folder…
            </button>
          )}
        </p>
      )}
      {(showAll || (!apps.length && !found.length)) && manual !== null && (
        <div className="row studio-manual">
          <Dictate>
            <input value={manual} placeholder="Folder inside the project, e.g. web or apps/site" onChange={(e) => setManual(e.target.value)} />
          </Dictate>
          <button
            className="primary"
            onClick={async () => {
              try {
                const app = await api.studioAttachApp(project.id, manual.trim())
                setManual(null)
                await load()
                onOpen(app.id)
              } catch (e) {
                setError(errorText(e))
              }
            }}
          >
            Add
          </button>
          <button onClick={() => setManual(null)}>Cancel</button>
        </div>
      )}
      {showAll && manual === null && (
        <button className="text-button small" onClick={() => setManual('')}>
          The app isn’t listed? Point to its folder…
        </button>
      )}
    </div>
  )
}

// ---- One app's settings ----

export function AppSettings({ project, app, onSaved, onRemoved }: { project: Project; app: StudioApp; onSaved: (app: StudioApp) => void; onRemoved: () => void }) {
  const [name, setName] = useState(app.name)
  const [page, setPage] = useState(app.preview.path ?? '/')
  const [mode, setMode] = useState(app.preview.mode)
  const [script, setScript] = useState(app.preview.script ?? '')
  const [dir, setDir] = useState(app.preview.dir ?? '')
  const [port, setPort] = useState(app.preview.port ? String(app.preview.port) : '')
  const [targets, setTargets] = useState<ReleaseTarget[]>(app.targets)
  const [liveUrl, setLiveUrl] = useState(app.live.url ?? '')
  const [liveRef, setLiveRef] = useState(app.live.ref ?? '')
  const [beforeDefault, setBeforeDefault] = useState<BeforeDefault>(app.beforeDefault)
  const [deployScript, setDeployScript] = useState(app.deployScript ?? '')
  const [androidScript, setAndroidScript] = useState(app.androidScript ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)

  const save = async () => {
    setBusy(true)
    setError('')
    setInfo('')
    try {
      const edit: AppEdit = {
        name,
        preview: { mode, script, dir, port: port.trim() ? Number(port) : (0 as unknown as number), path: page },
        targets,
        liveUrl: liveUrl.trim() || null,
        liveRef: liveRef.trim() || null,
        beforeDefault,
        deployScript: deployScript.trim() || null,
        androidScript: androidScript.trim() || null
      }
      onSaved(await api.studioUpdateApp(project.id, app.id, edit))
      setInfo('Saved. The next preview uses these settings.')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="studio-settings">
      <p className="muted small">
        These are Evani.App’s notes about the app (kept in Evani.App, not in the project). Folder: <code>{where(app.rel)}</code>
      </p>
      <label>
        <span className="small muted">Name</span>
        <Dictate>
          <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Dictate>
      </label>
      <label>
        <span className="small muted">How the preview starts</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as StudioApp['preview']['mode'])}>
          <option value="vite">Its own Vite (npm script with plain “vite”)</option>
          <option value="script">An npm script</option>
          <option value="static">Evani.App serves the folder (plain HTML)</option>
        </select>
      </label>
      {mode !== 'static' ? (
        <label>
          <span className="small muted">npm script</span>
          <Dictate>
            <input value={script} placeholder="dev" onChange={(e) => setScript(e.target.value)} />
          </Dictate>
        </label>
      ) : (
        <label>
          <span className="small muted">Folder to serve (inside the app’s folder; empty for the folder itself)</span>
          <Dictate>
            <input value={dir} placeholder="" onChange={(e) => setDir(e.target.value)} />
          </Dictate>
        </label>
      )}
      <div className="row">
        <label className="grow">
          <span className="small muted">Page to open</span>
          <Dictate>
            <input value={page} placeholder="/" onChange={(e) => setPage(e.target.value)} />
          </Dictate>
        </label>
        <label>
          <span className="small muted">Fixed port (only if it needs one)</span>
          <Dictate>
            <input value={port} placeholder="any" inputMode="numeric" onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))} />
          </Dictate>
        </label>
      </div>
      <div>
        <span className="small muted">Ships to</span>
        <div className="row">
          {RELEASE_TARGETS.map((t) => (
            <label key={t} className="checkbox small">
              <input type="checkbox" checked={targets.includes(t)} onChange={(e) => setTargets(e.target.checked ? [...targets, t] : targets.filter((x) => x !== t))} />
              {t === 'web' ? 'Web (an HTML app or site)' : 'Android (APK / Play bundle)'}
            </label>
          ))}
        </div>
      </div>
      <label>
        <span className="small muted">Live site address</span>
        <Dictate>
          <input value={liveUrl} placeholder="https://…" onChange={(e) => setLiveUrl(e.target.value)} />
        </Dictate>
      </label>
      <label>
        <span className="small muted">Commit or tag the live version was built from (optional: “What changed” counts from it)</span>
        <Dictate>
          <input value={liveRef} placeholder="e.g. v1.4 or a commit" onChange={(e) => setLiveRef(e.target.value)} />
        </Dictate>
      </label>
      <label>
        <span className="small muted">Compare against (by default)</span>
        <select value={beforeDefault} onChange={(e) => setBeforeDefault(e.target.value as BeforeDefault)}>
          {(Object.keys(BEFORE_LABELS) as BeforeDefault[]).map((k) => (
            <option key={k} value={k}>
              {BEFORE_LABELS[k]}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span className="small muted">Publish command (npm script for the web version)</span>
        <Dictate>
          <input value={deployScript} placeholder="e.g. deploy" onChange={(e) => setDeployScript(e.target.value)} />
        </Dictate>
      </label>
      {targets.includes('android') && (
        <label>
          <span className="small muted">Android build (npm script; empty: a test APK with Capacitor)</span>
          <Dictate>
            <input value={androidScript} placeholder="e.g. android:release" onChange={(e) => setAndroidScript(e.target.value)} />
          </Dictate>
        </label>
      )}
      {error && <div className="error-line">{error}</div>}
      {info && <div className="info-line">{info}</div>}
      <div className="row">
        {confirmRemove ? (
          <>
            <span className="small">Take {app.name} out of App Studio? (Its files aren’t touched.)</span>
            <button
              onClick={async () => {
                try {
                  await api.studioRemoveApp(project.id, app.id)
                  onRemoved()
                } catch (e) {
                  setError(errorText(e))
                }
              }}
            >
              Yes, take it out
            </button>
            <button onClick={() => setConfirmRemove(false)}>Cancel</button>
          </>
        ) : (
          <button className="text-button" onClick={() => setConfirmRemove(true)}>
            Take it out of App Studio…
          </button>
        )}
        <span className="spacer" />
        <button className="primary" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  )
}
