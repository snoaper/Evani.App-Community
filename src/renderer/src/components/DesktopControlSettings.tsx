// Settings › Computer & browser › Windows apps: set up Cua Driver (a pinned,
// checked download into Evani.App's own folder), switch desktop control on or
// off, the apps you've always allowed (with Remove), the Stop hotkey and the
// action log. The work happens in src/main/desktopControl.ts.
// Part of Premium: without it this shows only the upgrade prompt (PremiumGate).

import { useEffect, useState } from 'react'
import type { DesktopView } from '../../../shared/desktopControl'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'
import PremiumGate, { usePremium } from './PremiumGate'
import '../settings.css'

export default function DesktopControlSettings() {
  const [view, setView] = useState<DesktopView | null>(null)
  const [error, setError] = useState('')
  const premium = usePremium()

  useEffect(() => {
    let live = true
    api
      .desktopStatus()
      .then((v) => live && setView(v))
      .catch((e) => live && setError(errorText(e)))
    const offStatus = api.onDesktopUpdate((s) => setView((v) => (v ? { ...v, ...s } : v)))
    const offSetup = api.onDesktopSetup((setup) => setView((v) => (v ? { ...v, setup } : v)))
    return () => {
      live = false
      offStatus()
      offSetup()
    }
  }, [])

  const run = async (fn: () => Promise<DesktopView>) => {
    setError('')
    try {
      setView(await fn())
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (!view) return <p className="muted small">{error || 'Loading…'}</p>
  if (!view.supported) return <p className="muted small">Desktop control works on Windows only.</p>
  if (premium && !premium.premium)
    return (
      <div className="set-group-body desktop-settings">
        <PremiumGate feature="desktop" view={premium} compact />
      </div>
    )

  const setup = view.setup
  const busy = setup.running
  const setupText = busy
    ? `${setup.text}${typeof setup.percent === 'number' ? ` (${Math.round(setup.percent)}%)` : ''}`
    : setup.stage === 'failed'
      ? setup.text
      : view.installed
        ? 'Ready. The helper is installed in Evani.App’s own folder.'
        : 'Not set up yet. One click downloads the helper (about 30 MB), checks it and installs it for Evani.App only.'

  return (
    <div className="set-group-body desktop-settings">
      <SettingRow
        id="desktopControlSetup"
        description={<span className={setup.stage === 'failed' && !busy ? 'desktop-failed' : undefined}>{setupText}</span>}
        more={
          <>
            Claude uses desktop apps in the background through Cua Driver (open source, MIT licence), so your mouse and keyboard stay yours. Evani.App
            downloads one fixed version from the official release, refuses it unless its fingerprint matches the published one and it’s signed by Cua
            AI, and keeps it in its own folder: nothing is added to Windows, and its usage reporting and update checks are off. the agent asks before it
            uses each app, and never touches password boxes, admin windows, terminals or Evani.App itself.
          </>
        }
        labelFor={false}
        applies={null}
      >
        <button type="button" className={view.installed ? undefined : 'primary'} disabled={busy} onClick={() => void run(() => api.desktopSetup())}>
          {busy ? 'Setting up…' : view.installed ? 'Check again' : 'Set up'}
        </button>
      </SettingRow>
      {busy && typeof setup.percent === 'number' && (
        <div className="desktop-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(setup.percent)}>
          <div style={{ width: `${Math.max(2, Math.min(100, setup.percent))}%` }} />
        </div>
      )}
      <SettingRow
        id="desktopControl"
        more={
          <>
            <p>
              Most apps: the agent asks first, then clicks and types in the background. Browsers and banking, trading or crypto apps: look only.
              Terminals, code editors, password managers, admin windows and Evani.App itself: never.
            </p>
            <p>
              Claude never types into a password box, never answers Windows’ administrator or security prompts, and only one chat can use the
              computer at a time. Each app is recognised by its publisher, product and program file, so a look-alike from someone else is asked
              about separately. This works on its own: it doesn’t need the Chrome switch. Each new chat picks it up.
            </p>
          </>
        }
      >
        <Toggle
          id="desktopControl"
          checked={view.enabled && view.installed}
          disabled={!view.installed || busy}
          title={view.installed ? undefined : 'Set up computer control first'}
          onChange={(on) => void run(() => api.desktopSetEnabled(on))}
        />
      </SettingRow>
      <SettingRow
        id="desktopControlRemember"
        description={
          view.rememberLocked
            ? 'Turned off for this PC by its administrator. The agent asks about each app again every time Evani.App starts.'
            : view.remember
              ? 'Approval cards offer Always, and those apps are listed below.'
              : 'Off: cards offer only This time, and the apps below aren’t used until you turn this back on.'
        }
      >
        <Toggle
          id="desktopControlRemember"
          checked={view.remember}
          disabled={view.rememberLocked}
          title={view.rememberLocked ? 'Set by this PC’s administrator' : undefined}
          onChange={(on) => void run(() => api.desktopSetRemember(on))}
        />
      </SettingRow>
      <SettingRow
        id="desktopControlApps"
        description={
          view.approvals.length
            ? view.remember
              ? 'The agent can use these without asking. Remove one to be asked again.'
              : 'Not used while Remember is off. Remove one to forget it.'
            : view.remember
              ? 'None yet. When the agent asks to use an app, pick Always to add it here.'
              : 'None saved.'
        }
        stack={view.approvals.length > 0}
        labelFor={false}
        applies={null}
      >
        {view.approvals.length > 0 ? (
          <ul className={`desktop-approvals${view.remember ? '' : ' unused'}`}>
            {view.approvals.map((a) => (
              <li key={a.key}>
                <span className="desktop-approval-name" title={`${a.label} · ${a.publisher} · ${a.exe}`}>
                  {a.label}
                  {a.publisher && a.publisher !== 'Unknown publisher' && <span className="muted small"> · {a.publisher}</span>}
                </span>
                {a.viewOnly && <span className="desktop-approval-tag">Look only</span>}
                <button type="button" onClick={() => void run(() => api.desktopRemoveApproval(a.key))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : undefined}
      </SettingRow>
      <SettingRow
        id="desktopControlStop"
        description={`Press ${view.hotkey} at any time, or Stop on the “The agent is using …” bar. Every step is logged.`}
        more="If you move the mouse or switch windows while an app is brought to the front for the agent, it pauses. The log is also shown in that chat’s Log in the Processes list."
        labelFor={false}
        applies={null}
      >
        <button type="button" onClick={() => void api.desktopOpenLogs().catch((e) => setError(errorText(e)))}>
          Open log folder
        </button>
      </SettingRow>
      {error && (
        <div className="error-line">{error}</div>
      )}
    </div>
  )
}
