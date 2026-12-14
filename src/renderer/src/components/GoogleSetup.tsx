// Google's row: first-time setup's AI and tools steps (FirstRun.tsx) and Settings › Accounts & plan
// (the same row, to repeat it). It finds Google's Antigravity CLI, offers to install it with Google's
// own installer (only on the person's Install click, after saying what it downloads), starts its own
// sign-in in the browser and shows the check's plain result: "Google ready", "Sign in needed",
// "Limit reached until …". The work is src/main/googleAgy.ts; the words src/shared/googleAgy.ts.

import { useEffect, useState } from 'react'
import { agyHeadline, agyUsageView, type AgyStatus } from '../../../shared/googleAgy'
import { GEMINI_CREDITS_ON_NOTE, GEMINI_CREDITS_UNREAD_NOTE, GEMINI_ONE_AT_A_TIME, GEMINI_UNATTENDED_WHY, type ProjectGemini } from '../../../shared/geminiWorker'
import { api, errorText } from '../util'
import { Toggle } from './SettingRow'
import '../accountGate.css'
import '../firstRun.css'

export function useGoogle(autoCheck = true): { s: AgyStatus | null; set: (s: AgyStatus) => void } {
  const [s, set] = useState<AgyStatus | null>(null)
  useEffect(() => {
    let alive = true
    const off = api.onGoogle((x) => alive && set(x))
    if (autoCheck) void api.googleStatus().then((x) => alive && set(x)).catch(() => {})
    return () => {
      alive = false
      off()
    }
  }, [autoCheck])
  return { s, set }
}

const busyPhase = (p?: string) => p === 'checking' || p === 'installing'

function Bar({ startedAt }: { startedAt?: number }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const secs = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0
  return (
    <span className="fr-toolbar" data-test="google-bar">
      <span className="fr-bar busy" role="progressbar" aria-busy="true" aria-label="Installing Google’s tool">
        <span />
      </span>
      {startedAt ? <span className="fr-time">{`${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`}</span> : null}
    </span>
  )
}

// The usage line under a ready row: "5-hour 42% · Weekly 20% · Google AI Pro".
export function googleUsageLine(s: AgyStatus | null): string {
  const u = s?.usage
  if (!u) return ''
  const parts = u.windows.slice(0, 3).map((w) => `${w.label} ${Math.round(w.percent)}% used`)
  if (u.plan) parts.push(u.plan)
  return parts.join(' · ')
}

export default function GoogleRow({ place }: { place: 'ai' | 'tools' | 'settings' }) {
  const { s, set } = useGoogle(true)
  const [confirm, setConfirm] = useState(false)
  const [note, setNote] = useState('')
  const phase = s?.phase ?? 'checking'
  const busy = busyPhase(phase)
  const act = (p: Promise<AgyStatus | unknown>) =>
    void p
      .then((x) => {
        if (x && typeof x === 'object' && 'phase' in (x as AgyStatus)) set(x as AgyStatus)
      })
      .catch((e) => setNote(errorText(e)))
  const install = () => {
    setConfirm(false)
    setNote('')
    act(api.googleInstall().then((x) => (x.phase === 'signed-out' ? api.googleSignIn() : x)))
  }
  const signIn = () => {
    setNote('')
    act(api.googleSignIn())
  }
  const check = () => {
    setNote('')
    act(api.googleCheck())
  }
  const window_ = () =>
    void api.googleSignInWindow().then((r) => setNote(r.ok ? 'Sign in with Google in the window that opened (choose Google sign-in), close it, then press Check again.' : r.error || 'That didn’t open.'))
  const connect = () => {
    if (phase === 'missing') setConfirm(true)
    else if (phase === 'signed-out') signIn()
    else check()
  }

  const ok = phase === 'ready'
  const lead =
    phase === 'ready'
      ? `Google ready${s?.version ? `, version ${s.version}` : ''}${s?.models?.length ? ` · ${s.models.length} Gemini model${s.models.length === 1 ? '' : 's'}` : ''}`
      : phase === 'missing'
        ? 'Use your own Google account (free, AI Plus, Pro or Ultra) with Gemini, for helpers you pick.'
        : phase === 'installing' || phase === 'signing-in'
          ? s?.line || agyHeadline(s)
          : agyHeadline(s)
  const usage = (phase === 'ready' || phase === 'limit') && googleUsageLine(s)
  const title = place === 'tools' ? 'Antigravity CLI (Google)' : place === 'ai' ? 'Continue with Google' : 'Google (Gemini)'
  return (
    <div className={`fr-provider gg-row is-${ok ? 'ready' : phase}`} data-test="google-row" data-state={phase} data-place={place}>
      <div className="fr-logo fr-logo-google" aria-hidden="true">
        G
      </div>
      <div className="fr-provider-text">
        <b>{title}</b>
        <span className="ag-small" data-test="google-headline">
          {lead}
        </span>
        {usage && (
          <span className="ag-small gg-usage" data-test="google-usage" title={usage}>
            {usage}
          </span>
        )}
        {phase === 'installing' && <Bar startedAt={s?.startedAt} />}
        {confirm && phase === 'missing' && (
          <span className="gg-confirm" role="group" aria-label="Install Google’s tool" data-test="google-confirm">
            <span className="ag-small">
              Install Google’s Antigravity CLI? This runs Google’s own installer from antigravity.google, in your own user folder (it may add agy to your PATH); Google’s terms apply. It’s free; nothing is bought.
            </span>
            <span className="gg-actions">
              <button className="ag-btn small primary" onClick={install} data-test="google-install">
                Install
              </button>
              <button className="ag-btn small" onClick={() => setConfirm(false)} data-test="google-install-no">
                Not now
              </button>
            </span>
          </span>
        )}
        {phase === 'signing-in' && (
          <span className="gg-actions">
            {s?.loginUrl && (
              <button className="text-button" onClick={() => void api.googleOpenLoginPage()} data-test="google-open-page">
                Open Google’s sign-in page
              </button>
            )}
            <button className="text-button" onClick={window_} data-test="google-window">
              Sign in in Google’s own window instead
            </button>
          </span>
        )}
        {phase === 'signed-out' && s?.error && !note && <span className="fr-error" role="alert">{s.error}</span>}
        {phase === 'signed-out' && (
          <button className="text-button gg-left" onClick={window_} data-test="google-window">
            Sign in in Google’s own window instead
          </button>
        )}
        {(phase === 'failed' || (phase === 'limit' && s?.error)) && s?.error && (
          <span className="fr-error" role="alert" data-test="google-error">
            {s.error}
          </span>
        )}
        {note && (
          <span className="ag-small gg-note" role="status" data-test="google-note">
            {note}
          </span>
        )}
        {place === 'ai' && phase !== 'ready' && phase !== 'missing' && !confirm && (
          <span className="ag-small gg-aside">Google works beside Claude or ChatGPT: the chat still needs one of them.</span>
        )}
      </div>
      <div className="fr-provider-act">
        {ok ? (
          place === 'settings' ? (
            <button className="ag-btn small" onClick={check} data-test="google-check">
              Check again
            </button>
          ) : (
            <span className="fr-tick" aria-label="Google ready">
              ✓
            </span>
          )
        ) : phase === 'signing-in' ? (
          <button className="ag-btn small" onClick={() => void api.googleCancelSignIn()} data-test="google-cancel">
            Cancel
          </button>
        ) : busy ? (
          <span className="ag-spinner" aria-hidden="true" />
        ) : confirm ? null : (
          <button className="ag-btn small primary" onClick={connect} data-test="google-connect">
            {phase === 'missing' ? (place === 'settings' ? 'Set up' : 'Connect') : phase === 'signed-out' ? 'Sign in' : phase === 'failed' ? 'Try again' : 'Check again'}
          </button>
        )}
      </div>
    </div>
  )
}

// Settings › Accounts & plan › Google (Gemini): the same row, to repeat setup any time, and this project's
// own switch for Gemini helpers (only the person turns it on; src/shared/geminiWorker.ts, SAFE-53).
export function GoogleSettings({ project }: { project?: { id: string; name: string; geminiWorkers?: ProjectGemini } | null }) {
  return (
    <div className="fr-providers gg-settings" data-test="google-settings">
      <GoogleRow place="settings" />
      {project && <GeminiSwitch project={project} />}
      <p className="muted small gg-foot">
        Gemini helpers use your own Google sign-in, one at a time, only when you pick Gemini for a helper. Evani.App never sees or keeps your Google password or sign-in, and never buys credits.
      </p>
    </div>
  )
}

function GeminiSwitch({ project }: { project: { id: string; name: string; geminiWorkers?: ProjectGemini } }) {
  const { s } = useGoogle(true)
  const [on, setOn] = useState(project.geminiWorkers?.on === true)
  const [model, setModel] = useState(project.geminiWorkers?.model ?? '')
  const [error, setError] = useState('')
  useEffect(() => {
    setOn(project.geminiWorkers?.on === true)
    setModel(project.geminiWorkers?.model ?? '')
  }, [project.id, project.geminiWorkers?.on, project.geminiWorkers?.model])
  const ready = s?.phase === 'ready' || s?.phase === 'limit'
  const save = (nextOn: boolean, nextModel: string) => {
    setError('')
    void api
      .googleSetProjectGemini(project.id, nextOn, nextModel || undefined)
      .then((r) => {
        if (!r.ok) {
          setError(r.error || 'That didn’t save.')
          return
        }
        setOn(nextOn)
        setModel(nextModel)
      })
      .catch((e) => setError(errorText(e)))
  }
  return (
    <div className="gg-switch" data-test="gemini-switch" data-on={on ? 'yes' : 'no'}>
      <label className="gg-switch-row">
        <span className="gg-switch-text">
          <b className="ellipsis" title={`Helpers in ${project.name} use Gemini`}>
            Helpers in this project use Gemini
          </b>
          <span className="ag-small">
            {ready ? `New helpers in “${project.name}” run on your Google account instead of Claude or ChatGPT. ${GEMINI_ONE_AT_A_TIME} Each step one asks about waits for your own Allow.` : 'Set up Google above first.'}
          </span>
        </span>
        <Toggle id="geminiWorkers" checked={on} disabled={!on && !ready} onChange={(v) => save(v, model)} />
      </label>
      {on && (
        <div className="gg-model-row">
          <span className="ag-small">Gemini model</span>
          <select className="gg-model" aria-label="Gemini model" value={model} onChange={(e) => save(true, e.target.value)} data-test="gemini-model">
            <option value="">Google’s default</option>
            {(s?.models ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name && m.name !== m.id ? `${m.id} · ${m.name}` : m.id}
              </option>
            ))}
          </select>
        </div>
      )}
      {on && ready && s?.usage?.extraCredits !== 'off' && (
        <span className="fr-error" data-test="gemini-credits">
          {s?.usage?.extraCredits === 'on' ? GEMINI_CREDITS_ON_NOTE : GEMINI_CREDITS_UNREAD_NOTE}
        </span>
      )}
      <span className="ag-small gg-why" data-test="gemini-unattended-why">
        {GEMINI_UNATTENDED_WHY}
      </span>
      {error && (
        <span className="fr-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}

// AI Usage & Capacity: Google's own limits, read from `agy usage --json` (the 5-hour and weekly windows).
export function GoogleUsage({ now }: { now: number }) {
  const { s } = useGoogle(true)
  const v = agyUsageView(s, now)
  if (!v.show) return null
  const level = (pc: number) => (pc >= 100 ? 'exhausted' : pc >= 90 ? 'critical' : pc >= 75 ? 'warning' : 'normal')
  const resets = (iso: string) => {
    const t = Date.parse(iso)
    if (!Number.isFinite(t)) return ''
    const d = new Date(t)
    const same = new Date(now).toDateString() === d.toDateString()
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    return `Resets ${same ? hm : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`}`
  }
  return (
    <section className="cap-provider cap-google" data-test="cap-google">
      <div className="cap-provider-head static">
        <span className="cap-provider-icon p-google" aria-hidden="true">
          G
        </span>
        <span className="cap-provider-name">Google (Gemini)</span>
        <span className="cap-provider-line muted ellipsis" title={[v.headline, v.plan].filter(Boolean).join(' · ')}>
          {[v.headline, v.plan].filter(Boolean).join(' · ')}
        </span>
      </div>
      <div className="cap-cloud-body">
        {v.limits.map((l) => {
          const pc = Math.max(0, Math.min(100, l.percent))
          const label = l.model ? `${l.label} · ${l.model}` : l.label
          const used = `${Math.round(l.percent)}% used`
          return (
            <div key={label} className={`cap-limit lvl-${level(l.percent)}`} data-test="google-limit" title={`${label}: ${used}${l.resetsAt ? `
${resets(l.resetsAt)}` : ''}`}>
              <span className="cap-limit-label ellipsis">{label}</span>
              <span className="cap-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pc)} aria-valuetext={used}>
                <span className="cap-fill" style={{ width: `${Math.max(pc > 0 ? 2 : 0, pc)}%` }} />
              </span>
              <span className="cap-limit-used">{used}</span>
              <span className="cap-limit-reset">{l.resetsAt ? resets(l.resetsAt) : ''}</span>
            </div>
          )
        })}
        {v.note && <p className="muted small">{v.note}</p>}
        <p className="muted small">Google’s limits refresh on their own; Evani.App never buys more.</p>
      </div>
    </section>
  )
}
