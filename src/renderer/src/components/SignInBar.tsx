// Sign-in expired, made impossible to miss (shared/signInAlert.ts):
//  - SignInBar: the bar across the top of the app, one line per account whose sign-in is gone. It has
//    no close button: it stays until that account is signed in again, then goes by itself. The account
//    lists are pushed from main when they change (accountStore.ts, providerStore.ts), so nothing here
//    polls or reads anything per render.
//  - SignInCard: the same warning at the top of that account's card (Settings › Accounts) and of its
//    usage panel in the sidebar, with its own button.
// "Sign back in" starts the existing Reconnect flow: Claude's sign-in (accounts:login) or ChatGPT's for an
// OpenAI sign-in, each in that account's own window (main/accountSignInCore.ts), never the normal browser. An API key that is no longer accepted opens Settings › Accounts.

import { useState } from 'react'
import { useAccountLogin, useAccounts } from '../accountStore'
import { useProviderAccounts, useProviderLogin } from '../providerStore'
import { signInActionLabel, signInAlertText, signInAlerts, signInWords, type SignInAlert, type SignInKind } from '../../../shared/signInAlert'
import { api, errorText } from '../util'
import '../signIn.css'

export function openAccountsSettings(): void {
  window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'accounts', setting: 'accounts' } }))
}

export function startSignIn(a: Pick<SignInAlert, 'id' | 'provider' | 'action'>): Promise<unknown> {
  if (a.action === 'key') {
    openAccountsSettings()
    return Promise.resolve()
  }
  return a.provider === 'claude' ? api.signInAccount(a.id) : api.signInChatGPT(undefined, a.id)
}

// The sign-in run for this account, if one is going: its plain message ("Sign in … in its own window").
function useLogin(a: Pick<SignInAlert, 'id' | 'provider'>) {
  const claude = useAccountLogin(a.provider === 'claude' ? a.id : null)
  const openai = useProviderLogin(a.provider === 'openai' ? a.id : null)
  const login = claude ?? openai
  const active = login?.phase === 'starting' || login?.phase === 'waiting'
  return { login, active }
}

function ActionButton({ alert, small, onError }: { alert: SignInAlert; small?: boolean; onError: (text: string) => void }) {
  const { active } = useLogin(alert)
  const busy = alert.signingIn || active
  return (
    <button
      type="button"
      className={small ? 'primary small' : 'primary'}
      data-test="signin-action"
      disabled={busy}
      title={alert.action === 'key' ? 'Opens Settings › Accounts to give this account a new key' : `Opens the sign-in for ${alert.label} in its own window, so your other accounts aren’t touched; its conversations stay as they are`}
      onClick={() => {
        onError('')
        startSignIn(alert).catch((e) => onError(errorText(e)))
      }}
    >
      {signInActionLabel({ action: alert.action, signingIn: busy })}
    </button>
  )
}

function BarRow({ alert }: { alert: SignInAlert }) {
  const [error, setError] = useState('')
  const { login, active } = useLogin(alert)
  const note = error || (login && (active || login.phase === 'failed') ? login.message : '')
  return (
    <div className="signin-bar-row" data-test="signin-bar-row" data-account={alert.id} data-provider={alert.provider}>
      <span className="signin-bar-icon" aria-hidden="true">
        ⚠
      </span>
      <span className="signin-bar-text">{signInAlertText(alert)}</span>
      {note && <span className="signin-bar-note" title={note}>{note}</span>}
      <span className="spacer" />
      {active && (
        <button type="button" className="text-button" data-test="show-signin-window" onClick={() => void api.openAccountWeb(alert.id).catch(() => {})} title={`Brings ${alert.label}’s own sign-in window to the front`}>
          Show sign-in window
        </button>
      )}
      <ActionButton alert={alert} onError={setError} />
    </div>
  )
}

export default function SignInBar() {
  const claude = useAccounts()
  const openai = useProviderAccounts()
  const alerts = signInAlerts(claude, openai)
  if (!alerts.length) return null
  return (
    <div className="signin-bar" role="alert" data-test="signin-bar">
      {alerts.map((a) => (
        <BarRow key={`${a.provider}:${a.id}`} alert={a} />
      ))}
    </div>
  )
}

// The warning at the top of an expired account's card or usage panel.
export function SignInCard({ alert, compact }: { alert: SignInAlert; compact?: boolean }) {
  const [error, setError] = useState('')
  return (
    <div className={`signin-card${compact ? ' compact' : ''}`} role="alert" data-test="signin-card" data-account={alert.id}>
      <strong>⚠ {headline(alert.kind)}</strong>
      <span className="spacer" />
      <ActionButton alert={alert} small onError={setError} />
      {!compact && <span className="signin-card-note">Work skips this account until {alert.action === 'key' ? 'it has a new key' : 'you sign back in'}. The figures below are the last ones read before that.</span>}
      {error && <span className="signin-card-note">{error}</span>}
    </div>
  )
}

const headline = (kind: SignInKind) => {
  const w = signInWords(kind)
  return `${w.charAt(0).toUpperCase()}${w.slice(1)}`
}
