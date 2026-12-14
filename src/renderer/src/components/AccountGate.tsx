// The account gate: Evani.App is only usable while this computer is signed in to an
// Evani account. While it isn't, this one full-window screen covers the app (below the
// window's top bar, so the window can still be moved and closed), with Sign in and
// Create account. Both use the existing sign-in in your browser (src/main/
// evaniPlatformCore.ts signIn): the page opens there and the sign-in comes back here.
//
// The gate never closes or stops anything: the app stays mounted behind it (inert,
// App.tsx), so running work carries on and nothing is lost. It is role="dialog", so
// the native views (Browser tab, phones) hide behind it (viewSlot.ts).
// Only a headless test copy can be without it (src/main/evaniPlatform.ts).

import { useEffect, useRef, useState } from 'react'
import { gateNote, gateShows, signInNote } from '../../../shared/accountGate'
import { refreshGate, useAccountGate } from '../accountGateStore'
import { useFirstRun } from '../firstRunStore'
import { accountGateDeferred } from '../../../shared/firstRun'
import { api, errorText } from '../util'
import EvaniWordmark from './EvaniWordmark'
import '../accountGate.css'

type Mode = 'signin' | 'create'

export default function AccountGate() {
  const known = useAccountGate()
  // First-time setup (FirstRun.tsx) does its own update and sign-in steps first.
  const setup = useFirstRun()
  const deferred = setup !== null && accountGateDeferred(setup.state)
  const [busy, setBusy] = useState<Mode | null>(null)
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const first = useRef<HTMLButtonElement>(null)
  const shows = gateShows(known) && !deferred
  const gate = known.kind === 'known' ? known.gate : null
  // A sign-in already waiting in the browser (this window was reloaded meanwhile).
  const waiting = busy !== null || !!gate?.signingIn
  const canEncrypt = gate ? gate.encryption : true

  // The first button has the keyboard, so Enter signs in.
  useEffect(() => {
    if (shows && !waiting) first.current?.focus()
  }, [shows, waiting, known.kind])

  // A sign-in started before a reload: look again now and then, until it ends.
  useEffect(() => {
    if (!gate?.signingIn || busy) return
    const t = setInterval(() => void refreshGate(), 2000)
    return () => clearInterval(t)
  }, [gate?.signingIn, busy])

  if (!shows) return null
  // The saved sign-in is being read (instant): just the cover, so the app never flashes.
  if (known.kind === 'loading' || setup === null) return <div className="account-gate" role="dialog" aria-modal="true" aria-label="Evani account" data-test="account-gate" data-state="loading" />

  const start = async (mode: Mode) => {
    setBusy(mode)
    setNote(null)
    try {
      const r = await api.evaniSignIn({ createAccount: mode === 'create' })
      if (r.ok === false) setNote(signInNote(r.error))
    } catch (e) {
      setNote(signInNote(errorText(e)))
    } finally {
      setBusy(null)
      await refreshGate()
    }
  }
  const cancel = () => void api.evaniCancelSignIn().finally(() => void refreshGate())

  const shown = note ?? gateNote(known)
  const state = waiting ? 'signing-in' : shown?.bad ? 'error' : 'signed-out'
  return (
    <div className="account-gate" role="dialog" aria-modal="true" aria-labelledby="ag-title" data-test="account-gate" data-state={state}>
      <div className="ag-card">
        <EvaniWordmark className="ag-mark" />
        <h1 id="ag-title" className="ag-title">
          Sign in to use Evani.App
        </h1>
        <p className="ag-lead">Evani.App works with your Evani account. Sign in, or make a free account, in your browser.</p>

        {waiting ? (
          <div className="ag-waiting" aria-live="polite" data-test="gate-waiting">
            <span className="ag-spinner" aria-hidden="true" />
            <div>
              <b>Finish in your browser…</b>
              <span className="ag-small">
                {busy === 'create' ? 'Make your account on the Evani page that opened.' : 'Sign in on the Evani page that opened.'} When it says you’re connected,
                Evani.App opens.
              </span>
            </div>
            <button className="ag-btn" onClick={cancel} data-test="gate-cancel">
              Cancel
            </button>
          </div>
        ) : (
          <div className="ag-actions">
            <button ref={first} className="ag-btn primary" disabled={!canEncrypt} onClick={() => void start('signin')} data-test="gate-signin">
              Sign in
            </button>
            <button className="ag-btn" disabled={!canEncrypt} onClick={() => void start('create')} data-test="gate-create">
              Create account
            </button>
          </div>
        )}

        {shown && !waiting && (
          <p className={`ag-note${shown.bad ? ' bad' : ''}`} role={shown.bad ? 'alert' : 'status'} data-test="gate-note">
            {shown.text}
          </p>
        )}
        <p className="ag-foot">Your projects and anything already running are kept while you sign in.</p>
      </div>
    </div>
  )
}
