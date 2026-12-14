// Settings → X: connect a project's X account for Share to X. You supply your
// X developer app's OAuth 2.0 Client ID (and Client Secret for a confidential
// app); each project connects its own account, approved in an Evani.App window
// signed in with the project's X tab (never your browser), and Evani.App keeps
// its tokens encrypted in its data folder. Also shown inside the Share panel
// until the project is connected.

import { useEffect, useState } from 'react'
import type { XFoundCredentials, XStatus } from '../../../shared/xshare'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'
import '../xshare.css'
import Dictate from './Dictate'

// The X app's settings and the given project's connection (each project has its own).
export function useXStatus(projectId?: string): [XStatus | null, (s: XStatus) => void] {
  const [status, setStatus] = useState<XStatus | null>(null)
  useEffect(() => {
    let live = true
    const load = () =>
      api
        .xStatus(projectId)
        .then((s) => live && setStatus(s))
        .catch(() => {})
    load()
    // Something changed (this project's connection, another's, or the app's settings): ask again for ours.
    const off = api.onXStatus((s) => (s.projectId === projectId ? live && setStatus(s) : void load()))
    return () => {
      live = false
      off()
    }
  }, [projectId])
  return [status, setStatus]
}

// Which parts to show (left out: all). Settings shows the account and drafting
// switch under Phone, mail & sharing, and the X app setup under For developers.
export type XPart = 'account' | 'setup'

export default function XSettingsPanel({ compact = false, projectId, projectName, parts }: { compact?: boolean; projectId?: string; projectName?: string; parts?: XPart[] }) {
  const show = (p: XPart) => !parts || parts.includes(p)
  const [status, setStatus] = useXStatus(projectId)
  const [clientId, setClientId] = useState<string | null>(null) // null: not edited
  const [secret, setSecret] = useState('')
  const [port, setPort] = useState<string | null>(null)
  const [found, setFound] = useState<XFoundCredentials[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [showSetup, setShowSetup] = useState(false)

  if (!status) return <p className="muted">Loading…</p>
  const connected = !!status.account
  const setupOpen = !show('account') || (show('setup') && (showSetup || (!connected && !compact) || (!status.clientId && compact)))

  const run = async (fn: () => Promise<XStatus | void>) => {
    setBusy(true)
    setError('')
    try {
      const next = await fn()
      if (next) setStatus(next)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const saveApp = () =>
    run(async () => {
      const changes: Parameters<typeof api.xSetConfig>[0] = {}
      if (clientId !== null) changes.clientId = clientId
      if (secret.trim()) changes.clientSecret = secret
      if (port !== null) changes.port = Number(port)
      const next = await api.xSetConfig(changes, projectId)
      setClientId(null)
      setSecret('')
      setPort(null)
      return next
    })

  const search = () =>
    run(async () => {
      setFound(await api.xFindCredentials())
    })

  const dirty = clientId !== null || !!secret.trim() || port !== null

  return (
    <div className="xs-settings">
      {!compact && show('account') && (
        <p className="muted small">
          Each project has its own X account in its <strong>X tab</strong>: signed in on the X website, with the agent’s posts going out only once
          you approve them. The connection below is the optional X API route that Share to X uses, handy for video and other media-heavy posts. It’s per
          project too, and you approve Evani.App in an Evani.App window signed in with the project’s X tab, never your browser.
        </p>
      )}
      {!show('account') ? null : connected ? (
        <div className="xs-account">
          <span className="xs-logo">𝕏</span>
          <div className="xs-account-text">
            <strong>@{status.account!.username}</strong> <span className="muted">{status.account!.name}</span>
            <div className="muted small">
              {status.account!.subscription && status.account!.subscription !== 'None' ? `X ${status.account!.subscription}` : 'Standard account'}
              {' · '}
              {status.account!.longVideo ? 'longer videos allowed' : 'videos: keep to 140 s to be safe'}
            </div>
          </div>
          <span className="spacer" />
          <button disabled={busy || !projectId} onClick={() => run(() => api.xRefreshAccount(projectId!))} title="Read the account from X again">
            Check
          </button>
          <button disabled={busy} onClick={() => confirm(`Disconnect @${status.account!.username} from Evani.App?`) && run(() => api.xDisconnect(projectId!))}>
            Disconnect
          </button>
        </div>
      ) : !projectId ? (
        <div className="muted small">Pick a project first: each project connects its own X account.</div>
      ) : status.connecting ? (
        <div className="banner">
          Waiting for you to approve Evani.App in the “Connect X to Evani.App” window…
          <span className="spacer" />
          <button onClick={() => run(() => api.xCancelConnect(projectId))}>Cancel</button>
        </div>
      ) : (
        <div className="row">
          <button className="primary" disabled={busy || !status.clientId || !status.encryption} onClick={() => run(() => api.xConnect(projectId))}>
            Connect X account{projectName ? ` for ${projectName}` : ''}
          </button>
          <span className="muted small">
            {!status.clientId
              ? show('setup')
                ? 'Add your X app’s Client ID below first.'
                : 'Add your X app’s details first, under For developers › X developer app.'
              : 'Opens X in an Evani.App window, signed in as this project’s X account (or sign in there), to approve Evani.App.'}
          </span>
        </div>
      )}

      {!status.encryption && (
        <div className="error-line">This computer can’t encrypt secrets for Evani.App (Electron safeStorage), so it won’t store an X login.</div>
      )}
      {status.lastError && !error && <div className="error-line">{status.lastError}</div>}
      {error && <div className="error-line">{error}</div>}

      {connected && show('account') && show('setup') && (
        <button className="text-button xs-left" onClick={() => setShowSetup(!showSetup)}>
          {showSetup ? '▾' : '▸'} X app settings
        </button>
      )}

      {setupOpen && (
        <div className="xs-setup">
          <p className="muted small">
            One-time setup in the X developer portal (developer.x.com → your Project → your App → User authentication settings):
          </p>
          <ol className="muted small xs-steps">
            <li>
              App permissions: <b>Read and write</b>. Type of App: <b>Native App</b> (no secret needed), or Web App / Automated App (then
              also paste the Client Secret below).
            </li>
            <li>
              Callback URI / Redirect URL: <code>{status.redirectUri}</code>{' '}
              <button className="text-button" onClick={() => navigator.clipboard.writeText(status.redirectUri)}>
                Copy
              </button>
            </li>
            <li>Website URL: anything, e.g. your X profile. Save, then copy the OAuth 2.0 Client ID (and Secret) from “Keys and tokens”.</li>
          </ol>
          <label>
            OAuth 2.0 Client ID
            <Dictate>
              <input
                value={clientId ?? status.clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="From Keys and tokens → OAuth 2.0 Client ID and Client Secret"
                spellCheck={false}
              />
            </Dictate>
          </label>
          {status.clientIdSource && clientId === null && status.clientId && <div className="muted small">From {status.clientIdSource}</div>}
          <label>
            Client Secret (only for Web App / Automated App)
            <Dictate>
              <input
                type="password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={status.hasSecret ? 'Saved (encrypted). Type to replace.' : 'Leave empty for a Native App'}
                autoComplete="off"
              />
            </Dictate>
          </label>
          <div className="row">
            <label className="xs-port">
              Callback port
              <Dictate>
                <input value={port ?? String(status.port)} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
              </Dictate>
            </label>
            <span className="spacer" />
            {status.hasSecret && (
              <button disabled={busy} onClick={() => run(() => api.xSetConfig({ clientSecret: null }, projectId))}>
                Remove secret
              </button>
            )}
            <button className="primary" disabled={busy || !dirty} onClick={saveApp}>
              Save
            </button>
          </div>
          <p className="muted small">
            Changing the port changes the callback URL; update it in your X app too. Scopes requested: {status.scopes.join(', ')}.
          </p>

          <div className="row">
            <button disabled={busy} onClick={search}>
              Find credentials on this computer
            </button>
            <span className="muted small">Looks for X_CLIENT_ID / TWITTER_CLIENT_ID in environment variables and .env files in your projects (read only).</span>
          </div>
          {found && found.length === 0 && <div className="muted small">None found.</div>}
          {found?.map((f) => (
            <div key={f.id} className="xs-found row">
              <span className="ellipsis" title={f.source}>
                {f.clientIdKey} <code>{f.clientIdHint}</code>
                {f.secretKey ? ` + ${f.secretKey}` : ''} <span className="muted">in {f.source}</span>
              </span>
              <span className="spacer" />
              <button disabled={busy} onClick={() => run(() => api.xUseCredentials(f.id, projectId))}>
                Use
              </button>
            </div>
          ))}
        </div>
      )}

      {!compact && show('account') && (
        <>
          <div className="set-group-body">
            <SettingRow
              id="xDrafts"
              more="One switch for everything the agent uses to draft: the Share to X tools and the X tab’s draft and reply tools. Off, the agent can’t make drafts at all (reading your X page is separate). The agent can only draft: nothing is posted until you click Post and confirm. New chats start without the drafting tools."
            >
              <Toggle id="xDrafts" checked={status.mcpEnabled} onChange={(on) => run(() => api.xSetConfig({ mcpEnabled: on }, projectId))} />
            </SettingRow>
          </div>
          <p className="muted small">
            {status.ffmpeg
              ? 'ffmpeg found: Share to X can check videos and convert, trim or compress them for X.'
              : 'ffmpeg not found on PATH: Share to X can’t fully check videos or fix them. Install it (winget install Gyan.FFmpeg) and restart Evani.App.'}
          </p>
        </>
      )}
    </div>
  )
}
