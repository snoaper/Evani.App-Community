// App Studio's Ship panel: turn a design into an Android build ("ship it").
//
//   Where is this app?  its release stage (prototype / internal testing / released),
//                       kept in the design's studio.json; it decides the build:
//                       prototype  a test APK (a signed APK once it has a key)
//                       internal   a signed Play bundle, then offer the internal-testing upload
//                       released   a signed Play bundle, then offer a production upload (as a draft)
//   Build               always asks first (the plan, step by step); the log streams in;
//                       done: the file, its size, Open folder; failed: what went wrong in
//                       plain words, and "Ask the agent to fix it" (the orchestrator)
//   Upload              only for Play bundles, only when Google Play is set up, and only
//                       after a second, explicit confirmation here. Never by itself.
//   Signing key         made only when you click; kept in Evani.App's app data (password
//                       encrypted), never in the project
//   This computer       what Android builds need, what's missing and how to get it

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import {
  STAGE_LABELS,
  STUDIO_STAGES,
  artifactLabel,
  type BuildState,
  type PlayTrack,
  type ShipPlan,
  type StudioDesign,
  type StudioSigning,
  type StudioStage,
  type ToolchainStatus
} from '../../../shared/appStudio'
import { api, errorText } from '../util'

export interface ShipControls {
  // EVANI AI: start the build she asked about (`build`: the kind the user said yes to), or show the plan.
  ship: (build?: string) => Promise<string>
  // EVANI AI: show the upload confirmation (it still needs a click).
  askUpload: (track?: PlayTrack) => Promise<string>
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const secs = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`)

export default function AppStudioShip(props: {
  project: Project
  design: StudioDesign
  visible: boolean
  onDesign: (d: StudioDesign) => void
  controls: React.MutableRefObject<ShipControls | null>
}) {
  const { project, design, visible, onDesign } = props
  const [plan, setPlan] = useState<ShipPlan | null>(null)
  const [tools, setTools] = useState<ToolchainStatus | null>(null)
  const [signing, setSigning] = useState<StudioSigning | null>(null)
  const [play, setPlay] = useState<{ configured: boolean; email?: string } | null>(null)
  const [build, setBuild] = useState<BuildState | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  const [upload, setUpload] = useState<{ ticket: string; summary: string; email: string } | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState('')
  const logEl = useRef<HTMLPreElement | null>(null)

  const refresh = async (tool = false) => {
    try {
      const [p, s, pl, b] = await Promise.all([
        api.studioPlan(project.id, design.id),
        api.studioSigning(project.id, design.id),
        api.studioPlay(),
        api.studioBuild(project.id, design.id)
      ])
      setPlan(p)
      setSigning(s)
      setPlay(pl)
      if (b.state) setBuild(b.state)
      if (b.log.length) setLog(b.log)
      if (tool || !tools) setTools(await api.studioToolchain(tool))
    } catch (e) {
      setError(errorText(e))
    }
  }

  useEffect(() => {
    if (visible) void refresh()
  }, [visible, design.id, design.stage])

  useEffect(() => {
    const offBuild = api.onStudioBuild((id, designId, state) => {
      if (id !== project.id || designId !== design.id) return
      setBuild(state)
      if (state.phase !== 'running') void refresh()
    })
    const offLog = api.onStudioBuildLog((id, designId, lines) => {
      if (id !== project.id || designId !== design.id) return
      setLog((l) => [...l, ...lines].slice(-1500))
    })
    return () => {
      offBuild()
      offLog()
    }
  }, [design.id])

  useEffect(() => {
    const el = logEl.current
    if (el) el.scrollTop = el.scrollHeight
  }, [log])

  const running = build?.phase === 'running'
  const missing = tools?.checks.filter((c) => !c.ok && !c.optional) ?? []

  // Returns why it couldn't start, or null.
  const start = async (kind: string): Promise<string | null> => {
    setConfirming(false)
    setError('')
    setLog([])
    try {
      setBuild(await api.studioShip(project.id, design.id, kind))
      return null
    } catch (e) {
      setError(errorText(e))
      return errorText(e)
    }
  }

  const askUpload = async (track?: PlayTrack) => {
    setError('')
    const t = track ?? plan?.track ?? 'internal'
    const r = await api.studioPrepareUpload(project.id, design.id, t)
    setUpload({ ticket: r.ticket, summary: r.summary, email: r.email })
    return r.summary
  }

  props.controls.current = {
    ship: async (kind) => {
      const p = await api.studioPlan(project.id, design.id)
      setPlan(p)
      if (p.blockers.length) {
        setConfirming(false)
        throw new Error(p.blockers.join(' '))
      }
      if (kind && kind === p.kind) {
        const why = await start(kind)
        if (why) throw new Error(why)
        return `Building ${artifactLabel(p.kind)}. I’ll show the file when it’s done.`
      }
      setConfirming(true)
      return 'Check the plan in the Ship panel and click Build.'
    },
    askUpload: async (track) => {
      const summary = await askUpload(track)
      return `${summary} Click Upload to Google Play to confirm.`
    }
  }

  const askFix = async () => {
    if (!build?.failure) return
    const text =
      `The App Studio build of "${design.name}" (the design in ${design.rel}) failed while it was trying to: ${build.failure.step}.\n` +
      `${build.failure.summary}\n\nThe end of the build log:\n\`\`\`\n${log.slice(-80).join('\n')}\n\`\`\`\n` +
      `Please find the cause and fix it (in ${design.rel}, or tell me what to install on this computer if that's the problem). ` +
      `Don't run the release build or upload anything; I'll ship again from App Studio.`
    try {
      await api.engineerPrompt(project.id, text, [], 'queue', 'composer')
      setNote('Sent to the orchestrator: see the chat.')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const withBusy = (label: string, fn: () => Promise<void>) => async () => {
    setBusy(label)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="studio-ship">
      {error && <div className="error-line">{error}</div>}
      {note && <div className="info-line">{note}</div>}

      <div className="section-title">Where is this app?</div>
      <div className="studio-stages">
        {STUDIO_STAGES.map((s) => (
          <label key={s} className={design.stage === s ? 'studio-stage-option selected' : 'studio-stage-option'}>
            <input
              type="radio"
              name={`stage-${design.id}`}
              checked={design.stage === s}
              disabled={running}
              onChange={async () => {
                try {
                  onDesign(await api.studioSetStage(project.id, design.id, s as StudioStage))
                } catch (e) {
                  setError(errorText(e))
                }
              }}
            />
            <span>
              <strong>{STAGE_LABELS[s].title}</strong>
              <span className="muted small"> {STAGE_LABELS[s].detail}</span>
            </span>
          </label>
        ))}
      </div>

      {plan && (
        <>
          <div className="section-title">Ship it</div>
          <div className="studio-plan">
            <div>{plan.summary}.</div>
            {plan.blockers.map((b) => (
              <div key={b} className="error-line">
                {b}
              </div>
            ))}
            {plan.playNote && <div className="muted small">{plan.playNote}</div>}
            {missing.length > 0 && <div className="error-line">This computer is missing {missing.map((c) => c.label).join(', ')} (see “This computer” below).</div>}
            {!confirming && !running && (
              <div className="row end">
                <button className="primary" disabled={!!plan.blockers.length || missing.length > 0 || !tools} onClick={() => setConfirming(true)}>
                  Ship it…
                </button>
              </div>
            )}
            {confirming && (
              <div className="studio-confirm">
                <div>{plan.question}</div>
                <ol className="small">
                  {plan.steps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
                <div className="row end">
                  <button onClick={() => setConfirming(false)}>Cancel</button>
                  <button className="primary" onClick={() => start(plan.kind)}>
                    Build
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {build && (
        <div className={`studio-build ${build.phase}`}>
          {build.phase === 'running' && (
            <div className="row">
              <span className="studio-spinner" />
              <span className="ellipsis">
                Step {build.stepIndex + 1}: {build.step}…
              </span>
              <span className="spacer" />
              <button onClick={() => api.studioCancelBuild(project.id, design.id).catch(() => {})}>Stop</button>
            </div>
          )}
          {build.phase === 'done' && build.artifact && (
            <>
              <div className="info-line">
                Built {artifactLabel(build.artifact.kind)} in {secs((build.endedAt ?? Date.now()) - build.startedAt)}: {build.artifact.path} ({mb(build.artifact.size)})
              </div>
              <div className="row end">
                <button onClick={() => api.studioShowArtifact(project.id, design.id).catch((e) => setError(errorText(e)))}>Open folder</button>
                {build.artifact.kind === 'release-aab' && build.plan.offerUpload && (
                  <button className="primary" disabled={!play?.configured || !!upload || build.upload?.phase === 'running'} onClick={withBusy('upload', () => askUpload(build.plan.track).then(() => {}))}>
                    Upload to Google Play…
                  </button>
                )}
              </div>
              {build.artifact.kind === 'release-aab' && build.plan.offerUpload && !play?.configured && (
                <div className="muted small">Google Play uploads aren’t set up (see Google Play below), so upload this file in Play Console yourself.</div>
              )}
            </>
          )}
          {build.phase === 'failed' && build.failure && (
            <>
              <div className="error-line">
                {build.failure.summary}
                {build.failure.detail && <pre className="studio-failure">{build.failure.detail}</pre>}
              </div>
              <div className="row end">
                <button onClick={askFix}>Ask the agent to fix it</button>
                <button onClick={() => setConfirming(true)}>Try again…</button>
              </div>
            </>
          )}
          {build.phase === 'cancelled' && <div className="muted small">The build was stopped.</div>}
          {build.upload && (
            <div className={build.upload.phase === 'failed' ? 'error-line' : 'info-line'}>
              {build.upload.phase === 'running' ? `Uploading: ${build.upload.message}…` : build.upload.message}
            </div>
          )}
          {log.length > 0 && (
            <details className="studio-log" open={running}>
              <summary className="small muted">Build log ({log.length} lines)</summary>
              <pre ref={logEl}>{log.join('\n')}</pre>
            </details>
          )}
        </div>
      )}

      {upload && (
        <div className="studio-confirm upload">
          <strong>Upload to Google Play?</strong>
          <div>{upload.summary}</div>
          <div className="muted small">It goes through the service account {upload.email}. This can’t be taken back from Evani.App.</div>
          <div className="row end">
            <button onClick={() => setUpload(null)}>Cancel</button>
            <button
              className="primary"
              onClick={async () => {
                const ticket = upload.ticket
                setUpload(null)
                try {
                  setBuild(await api.studioUpload(ticket))
                } catch (e) {
                  setError(errorText(e))
                }
              }}
            >
              Upload to Google Play
            </button>
          </div>
        </div>
      )}

      <div className="section-title">Signing key</div>
      {signing?.exists ? (
        <div className="small">
          Made {signing.createdAt ? new Date(signing.createdAt).toLocaleDateString() : ''} (alias “{signing.alias}”). It’s kept in Evani.App’s app data with its
          password encrypted, never in the project. Back it up: Google Play needs the same key for every update (or a key reset through Play App Signing).
          <div className="row">
            <button onClick={() => api.studioShowKey(project.id, design.id).catch((e) => setError(errorText(e)))}>Show key file</button>
            <button onClick={withBusy('password', async () => setPassword(password ? '' : await api.studioRevealKeyPassword(project.id, design.id)))}>
              {password ? 'Hide password' : 'Show password'}
            </button>
            {password && <code className="studio-secret">{password}</code>}
          </div>
        </div>
      ) : (
        <div className="small">
          <span className="muted">
            Google Play builds (and signed APKs) need a signing key. Evani.App can make one for {design.name}: it stays in Evani.App’s app data with an encrypted
            password and is never committed.
          </span>
          {signing && !signing.canEncrypt && <div className="error-line">This computer can’t encrypt the password, so Evani.App won’t make a key here.</div>}
          <div className="row end">
            <button disabled={!!busy || !signing?.canEncrypt} onClick={withBusy('key', async () => {
              setSigning(await api.studioCreateKey(project.id, design.id))
              setPlan(await api.studioPlan(project.id, design.id))
            })}>
              {busy === 'key' ? 'Making the key…' : 'Create signing key'}
            </button>
          </div>
        </div>
      )}

      <div className="section-title">Google Play</div>
      {play?.configured ? (
        <div className="small">
          Uploads go through the service account {play.email}.{' '}
          <button className="text-button" onClick={withBusy('play', async () => setPlay(await api.studioRemovePlay()))}>
            Remove
          </button>
        </div>
      ) : (
        <div className="small">
          <span className="muted">Not set up. Uploading from Evani.App needs a one-time setup (until then, upload the bundle in Play Console):</span>
          <ol className="muted">
            <li>In Play Console, create the app and upload its first bundle by hand (Google requires that once).</li>
            <li>In Google Cloud, turn on the “Google Play Android Developer API” and make a service account with a JSON key.</li>
            <li>In Play Console › Users and permissions, invite that service account’s email with permission to release.</li>
            <li>Choose its JSON key file here. Evani.App keeps it encrypted in its app data.</li>
          </ol>
          <div className="row end">
            <button onClick={withBusy('play', async () => setPlay(await api.studioSetPlay()))}>Choose key file…</button>
          </div>
        </div>
      )}

      <div className="section-title">
        This computer
        <button className="text-button" onClick={() => void refresh(true)}>
          Check again
        </button>
      </div>
      {!tools ? (
        <p className="muted small">Checking…</p>
      ) : (
        <ul className="studio-checks">
          {tools.checks.map((c) => (
            <li key={c.id} className={c.ok ? 'ok' : c.optional ? 'optional' : 'missing'}>
              <span className="studio-check-mark">{c.ok ? '✓' : c.optional ? '–' : '✗'}</span>
              <span>
                {c.label}
                {c.found && <span className="muted"> · {c.found}</span>}
                {!c.ok && c.fix && <div className="studio-fix">{c.fix}</div>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
