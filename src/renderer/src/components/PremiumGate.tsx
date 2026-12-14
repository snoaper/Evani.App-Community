// Premium (src/shared/entitlement.ts): the upgrade prompt shown in place of a feature that is
// part of Premium (the Mail tab, Settings › Evani Remote, Settings › Computer & browser ›
// Desktop apps), PremiumBuy (the plans, also in Settings › Premium), and usePremium(), the one
// answer every gated screen reads.
//
// Premium goes on the Evani account: choosing a plan asks evani.app for a Stripe-hosted
// payment page for the signed-in account and opens it in the browser (main: premium:upgrade);
// nothing is paid or typed here. Signed out, it asks to sign in first. Until payments are
// switched on it says "Premium is coming soon" (and a test copy offers the test switch).

import { useEffect, useState } from 'react'
import {
  CHECKOUT_OPENED_LINE,
  COMING_SOON_LINE,
  FREE_VIEW,
  KEEP_LINE,
  OR_PLAN_LINE,
  PLAN_LABELS,
  PREMIUM_DETAIL,
  PREMIUM_INCLUDES,
  PREMIUM_LINES,
  PREMIUM_PERKS,
  PRICE_LINE,
  SIGN_IN_LINE,
  TRIAL_BUTTON,
  TRIAL_ONCE_LINE,
  TRIAL_STARTED_LINE,
  UPGRADE_LABEL,
  type PaidPlan,
  type PremiumFeature,
  type PremiumView
} from '../../../shared/entitlement'
import { api, errorText } from '../util'
import '../premium.css'

// The current answer, kept up to date (premium:changed). null while loading.
export function usePremium(): PremiumView | null {
  const [view, setView] = useState<PremiumView | null>(null)
  useEffect(() => {
    let alive = true
    void api
      .premiumState()
      .then((v) => alive && setView(v))
      .catch(() => alive && setView({ ...FREE_VIEW }))
    const off = api.onPremiumChanged((v) => setView(v))
    return () => {
      alive = false
      off()
    }
  }, [])
  return view
}

// Choosing a plan (or "Upgrade" while payments aren't on yet), signing in first when needed.
export function PremiumBuy({ view }: { view: PremiumView | null }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [needsSignIn, setNeedsSignIn] = useState(false)
  const ready = !!view?.checkoutReady
  // The free trial is offered once, to a signed-out or free account that hasn't had one.
  const offerTrial = ready && !!view?.trialAvailable && !view?.premium
  const onFreeTrial = !!view?.premium && view?.source === 'account' && !!view?.trial && !view?.canManage

  const buy = async (plan?: PaidPlan) => {
    setNote('')
    setNeedsSignIn(false)
    setBusy(true)
    try {
      const r = await api.premiumUpgrade(plan as PaidPlan)
      if (r.needsSignIn) setNeedsSignIn(true)
      else if (r.comingSoon) setNote(COMING_SOON_LINE)
      else if (r.opened) setNote(CHECKOUT_OPENED_LINE)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const signIn = async () => {
    setNote('')
    setBusy(true)
    try {
      const r = await api.evaniSignIn()
      if (r && typeof r === 'object' && 'ok' in r && r.ok === false) setNote(r.error)
      else setNeedsSignIn(false)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // The 7-day free trial with no subscription (once per account): Premium straight away.
  const startTrial = async () => {
    setNote('')
    setNeedsSignIn(false)
    setBusy(true)
    try {
      const r = await api.premiumStartTrial()
      if (r.needsSignIn) setNeedsSignIn(true)
      else if (r.comingSoon) setNote(COMING_SOON_LINE)
      else if (r.started) setNote(TRIAL_STARTED_LINE)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const testSwitch = async () => {
    setNote('')
    try {
      await api.premiumSetPlaceholder(true)
    } catch (e) {
      setNote(errorText(e))
    }
  }

  return (
    <div className="premium-buy" data-premium="buy">
      {ready && offerTrial && (
        <div className="premium-trial" data-premium="trial">
          <button type="button" className="primary" disabled={busy} onClick={() => void startTrial()} data-premium="start-trial">
            {TRIAL_BUTTON}
          </button>
          <ul className="premium-perks small" data-premium="perks">
            {PREMIUM_PERKS.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          <p className="premium-once small" data-premium="once">
            {TRIAL_ONCE_LINE}
          </p>
        </div>
      )}
      {ready ? (
        <>
          <p className="premium-price small" data-premium="price">
            {offerTrial ? OR_PLAN_LINE : onFreeTrial ? KEEP_LINE : PRICE_LINE}
          </p>
          <div className="premium-actions">
            <button type="button" className={offerTrial || onFreeTrial ? '' : 'primary'} disabled={busy} onClick={() => void buy('monthly')} data-premium="plan-monthly">
              {PLAN_LABELS.monthly}
            </button>
            <button type="button" disabled={busy} onClick={() => void buy('yearly')} data-premium="plan-yearly">
              {PLAN_LABELS.yearly}
            </button>
          </div>
        </>
      ) : (
        <div className="premium-actions">
          <button type="button" className="primary" disabled={busy || !view} onClick={() => void buy()} data-premium="upgrade">
            {UPGRADE_LABEL}
          </button>
        </div>
      )}
      {needsSignIn && (
        <div className="premium-signin small" data-premium="sign-in">
          <span>{SIGN_IN_LINE}</span>{' '}
          <button type="button" className="premium-link" disabled={busy} onClick={() => void signIn()}>
            Sign in
          </button>
        </div>
      )}
      {view && !ready && (
        <div className="premium-soon small" data-premium="coming-soon">
          <span>{COMING_SOON_LINE}</span>
          {view.testSwitch && !view.premium && (
            <>
              {' '}
              <button type="button" className="premium-link" onClick={() => void testSwitch()} data-premium="placeholder">
                Turn Premium on for testing
              </button>
            </>
          )}
        </div>
      )}
      {note && !(!ready && note === COMING_SOON_LINE) && <p className="premium-note small">{note}</p>}
    </div>
  )
}

export default function PremiumGate({ feature, view, compact }: { feature: PremiumFeature; view: PremiumView | null; compact?: boolean }) {
  return (
    <div className={`premium-gate${compact ? ' compact' : ''}`} data-premium-gate={feature}>
      <div className="premium-badge">Premium</div>
      <h3 className="premium-line">{PREMIUM_LINES[feature]}</h3>
      <p className="premium-detail">{PREMIUM_DETAIL[feature]}</p>
      <p className="premium-includes muted small">{PREMIUM_INCLUDES}</p>
      <PremiumBuy view={view} />
    </div>
  )
}
