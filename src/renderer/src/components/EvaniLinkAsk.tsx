// The website's "Open in Evani.App" (an evani://account/signin link): before anything
// happens, Evani.App asks. Over everything, the account gate included, because it can be
// how you sign in. Only the account's handle and the card's state reach this window
// (src/main/evaniAccountLinkCore.ts); the one-time code stays in the main process.
//
//   - ask: "Sign in to Evani.App as @handle?" Sign in, or Not now.
//   - already: Evani.App is already signed in as that account.
//   - other: signed in as another account; says how to switch (never signs in over it).
//   - working / failed: signing in, or why it didn't.

import { useEffect, useRef, useState } from 'react'
import type { EvaniLinkAsk as Ask } from '../../../shared/evaniPlatform'
import { publicName } from '../../../../platform/protocol/publicName'
import { SIGN_IN_LINK_SUGGEST } from '../../../shared/cardSuggest'
import { api } from '../util'
import '../accountGate.css'
import '../ask.css' // the "Recommended" mark

type Fail = { ok: false; error: string }
const failed = (r: unknown): r is Fail => !!r && typeof r === 'object' && (r as { ok?: unknown }).ok === false

export default function EvaniLinkAsk() {
  const [ask, setAsk] = useState<Ask | null>(null)
  const [error, setError] = useState('')
  const first = useRef<HTMLButtonElement>(null)

  const load = () =>
    void api.evaniLinkView().then((r) => {
      if (!failed(r)) setAsk(r.ask)
    })

  useEffect(() => {
    load()
    return api.onEvaniChanged(load)
  }, [])

  useEffect(() => {
    if (ask && ask.state !== 'working') first.current?.focus()
  }, [ask?.id, ask?.state])

  const answer = async (yes: boolean) => {
    if (!ask) return
    setError('')
    const r = await api.evaniLinkAnswer(ask.id, yes)
    if (failed(r)) setError(r.error)
    else setAsk(r.ask)
  }

  const openAccount = async () => {
    await answer(false)
    window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'evani-account' } }))
  }

  if (!ask) return null
  const who = publicName(ask.handle)
  const close = (
    <button ref={first} className="ag-btn" onClick={() => void answer(false)} data-test="link-close">
      Close
    </button>
  )

  return (
    <div className="account-gate evani-link-ask" role="dialog" aria-modal="true" aria-labelledby="ela-title" data-test="evani-link-ask" data-state={ask.state}>
      <div className="ag-card">
        {ask.state === 'ask' && (
          <>
            <h1 id="ela-title" className="ag-title">
              Sign in to Evani.App as {who}?
            </h1>
            <p className="ag-lead">evani.app asked to sign Evani.App in to this account. Say yes only if you just clicked “Open in Evani.App”.</p>
            <div className="ag-actions">
              <button ref={first} className="ag-btn primary" onClick={() => void answer(true)} data-test="link-yes">
                Sign in as {who}
              </button>
              {/* The suggested choice (src/shared/cardSuggest.ts SIGN_IN_LINK_SUGGEST): only you know you clicked it. */}
              <button className={SIGN_IN_LINK_SUGGEST.pick === 'no' ? 'ag-btn recommended' : 'ag-btn'} onClick={() => void answer(false)} data-test="link-no">
                Not now
                {SIGN_IN_LINK_SUGGEST.pick === 'no' && <span className="rec-badge">Recommended</span>}
              </button>
            </div>
            <p className="rec-why">
              <strong>Recommended:</strong> {SIGN_IN_LINK_SUGGEST.why}
            </p>
          </>
        )}
        {ask.state === 'working' && (
          <>
            <h1 id="ela-title" className="ag-title">
              Signing in as {who}…
            </h1>
            <div className="ag-waiting" aria-live="polite">
              <span className="ag-spinner" aria-hidden="true" />
              <span>One moment.</span>
              <span />
            </div>
          </>
        )}
        {ask.state === 'already' && (
          <>
            <h1 id="ela-title" className="ag-title">
              You’re already signed in
            </h1>
            <p className="ag-lead">Evani.App is signed in as {who}, the same account as on evani.app.</p>
            <div className="ag-actions">{close}</div>
          </>
        )}
        {ask.state === 'other' && (
          <>
            <h1 id="ela-title" className="ag-title">
              Evani.App uses another account
            </h1>
            <p className="ag-lead">
              Evani.App is signed in as {ask.signedInAs ? publicName(ask.signedInAs) : 'another account'}, so it didn’t switch to {who}. To use {who} here, sign out in
              Settings › Evani account, then click “Open in Evani.App” on evani.app again.
            </p>
            <div className="ag-actions">
              <button ref={first} className="ag-btn primary" onClick={() => void openAccount()} data-test="link-settings">
                Open Evani account
              </button>
              <button className="ag-btn" onClick={() => void answer(false)}>
                Close
              </button>
            </div>
          </>
        )}
        {ask.state === 'failed' && (
          <>
            <h1 id="ela-title" className="ag-title">
              That sign-in didn’t work
            </h1>
            <p className="ag-lead">{ask.error || 'Something went wrong.'} Try “Open in Evani.App” on evani.app again, or sign in from Settings › Evani account.</p>
            <div className="ag-actions">{close}</div>
          </>
        )}
        {error && (
          <p className="ag-note bad" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
