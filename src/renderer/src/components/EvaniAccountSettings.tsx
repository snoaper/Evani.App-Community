// Settings > Evani account: one Evani account for Evani.App and the evani.app website.
// Who is signed in, Sign in and Sign out (which also offers to sign out the browser
// signed in together with this app; what the account gives you is on Your plan), "Open evani.app signed
// in" (a one-time link the main process opens straight in your browser; this window never
// sees it), and the server address, shown only in developer copies (shared/evaniAccount.ts).
// The sign-in itself never reaches this window (src/main/evaniPlatform.ts keeps it
// encrypted); answers are plain fields.

import { useEffect, useState } from 'react'
import type { EvaniStatus } from '../../../shared/evaniPlatform'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow, controlId } from './SettingRow'
import Dictate from './Dictate'
import { publicName } from '../../../../platform/protocol/publicName'
import '../github.css'

type Fail = { ok: false; error: string }
const failed = (r: unknown): r is Fail => !!r && typeof r === 'object' && (r as { ok?: unknown }).ok === false

// Which part to show: 'account' (who is signed in, Sign in, Open evani.app), 'signout'
// (Sign out, at the bottom of Accounts & plan) and 'dev' (the server address, under
// For developers; developer copies only). Leave out for all of them.
export type EvaniAccountPart = 'account' | 'signout' | 'dev'

export default function EvaniAccountSettings({ parts }: { parts?: EvaniAccountPart[] } = {}) {
  const has = (p: EvaniAccountPart) => !parts || parts.includes(p)
  const [status, setStatus] = useState<EvaniStatus | null>(null)
  const [server, setServer] = useState('')
  const [busy, setBusy] = useState('')
  const [askOut, setAskOut] = useState(false) // "Also sign out your browser?"
  const [note, setNote] = useState<{ text: string; bad?: boolean; at: 'account' | 'web' | 'server' } | null>(null)

  const show = (s: unknown) => {
    if (failed(s)) setNote({ text: s.error, bad: true, at: 'account' })
    else if (s && typeof s === 'object' && 'signedIn' in s) {
      setStatus(s as EvaniStatus)
      setServer((s as EvaniStatus).serverUrl)
    }
  }

  // Signed in or out somewhere else (the account gate, the website, the Website tab): say so here too.
  useEffect(() => api.onEvaniChanged(() => void api.evaniStatus().then(show)), [])
  useEffect(() => {
    void api.evaniStatus().then(show)
  }, [])

  const run = async (what: string, at: 'account' | 'web' | 'server', fn: () => Promise<void>) => {
    setBusy(what)
    setNote(null)
    try {
      await fn()
    } catch (e) {
      setNote({ text: errorText(e), bad: true, at })
    } finally {
      setBusy('')
    }
  }

  const signIn = (createAccount = false) =>
    run('signin', 'account', async () => {
      const s = await api.evaniSignIn(createAccount ? { createAccount: true } : undefined)
      show(s)
    })

  const signOut = (browsers: boolean) =>
    run('signout', 'account', async () => {
      setAskOut(false)
      const s = await api.evaniSignOut({ browsers })
      show(s)
      if (failed(s)) return
      const n = typeof s.browsers === 'number' ? s.browsers : 0
      const text = !s.revoked
        ? 'Signed out on this computer. The Evani server couldn’t be reached, so your browser may still be signed in.'
        : browsers
          ? n > 0
            ? `Signed out here and in your browser${n > 1 ? 's' : ''}.`
            : 'Signed out. No browser was signed in together with Evani.App.'
          : 'Signed out of Evani.App. Your browser stays signed in.'
      setNote({ text, at: 'account' })
    })

  const openWebsite = (where: 'home' | 'account') =>
    run(`web:${where}`, 'web', async () => {
      const r = await api.evaniOpenWebsite(where)
      if (failed(r)) setNote({ text: r.error, bad: true, at: 'web' })
      else setNote({ text: 'Opened in your browser, signed in.', at: 'web' })
    })

  const saveServer = () =>
    run('server', 'server', async () => {
      const s = await api.evaniSetServer(server.trim())
      show(s)
      if (!failed(s)) setNote({ text: 'Server address saved.', at: 'server' })
    })

  const signedIn = !!status?.signedIn
  // The display name only when it adds something: "@mira (Mira Lee)", never "@mira (mira)".
  const extra = status?.signedIn && status.displayName && status.displayName.trim().toLowerCase() !== String(status.handle ?? '').toLowerCase() ? ` (${status.displayName})` : ''
  const who = status?.signedIn ? `${publicName(status.handle)}${extra}` : ''
  const line = !status
    ? 'Checking…'
    : status.signedIn
      ? `Signed in as ${who}.`
      : status.server === 'unreachable'
        ? 'Not signed in. The Evani server can’t be reached right now.'
        : 'Not signed in.'

  const notice = (at: 'account' | 'web' | 'server') =>
    note && note.at === at && (
      <div className={note.bad ? 'gh-hint bad' : 'gh-ok small'} role="status">
        {note.text}
      </div>
    )

  return (
    <div data-evani-account-settings>
      {has('account') && (
      <SettingGroup title="Evani account">
        <SettingRow id="evaniAccount" stack labelFor={false}>
          <div className="gh-settings">
            <span className="gh-account" data-evani-account-line>
              <b>{line}</b>
            </span>
            <p className="muted small" data-test="evani-provider-signin-distinction">Your Evani account connects your profile, credits and library. Claude and ChatGPT use separate sign-ins, under AI accounts above. Reconnect an expired AI account there; you can stay signed in to Evani.</p>
            {status && !status.encryption && <div className="gh-hint bad">This computer can’t encrypt the sign-in, so Evani.App can’t keep one.</div>}
            {!signedIn && (
              <div className="gh-actions">
                {busy === 'signin' ? (
                  <>
                    <span className="muted small">Finish signing in in your browser…</span>
                    <button type="button" onClick={() => void api.evaniCancelSignIn()}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="primary" disabled={!!busy || !status} onClick={() => void signIn()}>
                      Sign in
                    </button>
                    <button type="button" disabled={!!busy || !status} onClick={() => void signIn(true)}>
                      Create an account
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="gh-hint">
              {signedIn
                ? 'The Website tab and the library are signed in with you. Sign out is at the bottom of this page.'
                : 'Signing in opens evani.app in your browser. If you’re already signed in there, it takes one click.'}
            </div>
            {notice('account')}
          </div>
        </SettingRow>
        <SettingRow id="evaniOpenWebsite" stack labelFor={false}>
          <div className="gh-settings">
            <div className="gh-actions">
              <button type="button" disabled={!signedIn || !!busy} onClick={() => void openWebsite('home')}>
                {busy === 'web:home' ? 'Opening…' : 'Open evani.app'}
              </button>
              <button type="button" disabled={!signedIn || !!busy} onClick={() => void openWebsite('account')}>
                {busy === 'web:account' ? 'Opening…' : 'Your account page'}
              </button>
            </div>
            {!signedIn && <div className="gh-hint">Sign in first.</div>}
            {notice('web')}
          </div>
        </SettingRow>
      </SettingGroup>
      )}

      {has('signout') && signedIn && (
        <SettingGroup title="Careful" danger hint="Signing out also signs out the Website tab, the library and Premium on this computer.">
          <SettingRow id="evaniSignOut" label="Sign out of Evani" description={`Signed in as ${who}.`} stack labelFor={false}>
            <div className="gh-settings">
              {askOut ? (
                <div className="gh-warn" role="group" aria-label="Sign out" data-evani-signout-ask>
                  <b>Also sign out your browser?</b>
                  <span className="small">
                    Evani.App, its Website tab and evani.app in your browser use one account. Signing out of both keeps them the same, which is best on a shared computer.
                  </span>
                  <div className="gh-actions">
                    <button type="button" className="primary" disabled={!!busy} onClick={() => void signOut(true)}>
                      Sign out of both (recommended)
                    </button>
                    <button type="button" disabled={!!busy} onClick={() => void signOut(false)}>
                      Only Evani.App
                    </button>
                    <button type="button" className="text-button" disabled={!!busy} onClick={() => setAskOut(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="gh-actions">
                  <button type="button" className="danger" disabled={!!busy} onClick={() => setAskOut(true)}>
                    {busy === 'signout' ? 'Signing out…' : 'Sign out'}
                  </button>
                </div>
              )}
              {notice('account')}
            </div>
          </SettingRow>
        </SettingGroup>
      )}

      {has('dev') && status?.devFields && (
        <SettingGroup title="Evani server">
          <SettingRow id="evaniServer" label="Evani server address" description="Developer copies only: which Evani server this copy talks to." stack labelFor={false}>
            <div className="gh-settings" data-evani-server-field>
              <form
                className="gh-row"
                onSubmit={(e) => {
                  e.preventDefault()
                  void saveServer()
                }}
              >
                <Dictate>
                  <input
                    id={controlId('evaniServer')}
                    aria-label="Evani server address"
                    value={server}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="https://platform-api.evani.app"
                    onChange={(e) => setServer(e.target.value)}
                  />
                </Dictate>
                <button type="submit" disabled={!!busy || !status || server.trim() === status.serverUrl}>
                  Save address
                </button>
              </form>
              <div className="gh-hint">
                Server: {status.serverUrl}
                {status.server === 'ok' ? ' (reachable)' : status.server === 'unreachable' ? ' (not reachable)' : ''}
              </div>
              {notice('server')}
            </div>
          </SettingRow>
        </SettingGroup>
      )}
    </div>
  )
}
