// Settings › Premium (src/main/entitlement.ts): the plan ("Premium (monthly) until …", "Free
// trial until …", or "Premium: lifetime, on your Evani account …"), the plans to buy (a
// Stripe-hosted page in the browser, PremiumBuy), Manage subscription (Stripe's Customer
// Portal), the owner override (only on the PC Evani.App is built on) and the test switch
// (only in test copies, while payments aren't switched on).

import { useEffect, useState } from 'react'
import { MANAGE_LABEL, PREMIUM_INCLUDES, premiumStatusLine, type PremiumView } from '../../../shared/entitlement'
import { EVANI_ACCOUNT_GIVES } from '../../../shared/evaniAccount'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow, Toggle } from './SettingRow'
import { PremiumBuy, usePremium } from './PremiumGate'
import '../premium.css'

// Which part to show: 'plan' (Your plan, with what an Evani account gives you) and 'dev'
// (the owner override and the test switch, under For developers). Leave out for both.
export type PremiumPart = 'plan' | 'dev'

export default function PremiumSettings({ parts }: { parts?: PremiumPart[] } = {}) {
  const has = (p: PremiumPart) => !parts || parts.includes(p)
  const view = usePremium()
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  // The "page opened" note is for just after Manage: it goes once the plan shown changes.
  const shown = view ? `${premiumStatusLine(view)}|${view.canManage}` : ''
  useEffect(() => setNote(''), [shown])

  const act = async (fn: () => Promise<PremiumView | unknown>) => {
    setError('')
    setNote('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (!view) return has('plan') ? <p className="muted small">Loading…</p> : null

  const manage = () =>
    act(async () => {
      const r = await api.premiumManage()
      if (r.opened) setNote('Your subscription page opened in your browser. Changes show here by themselves.')
    })

  // Already Premium on the account: nothing to buy, only to manage; on the free trial with no
  // subscription, the plans stay, to keep Premium after it.
  const canBuy = view.source !== 'account' || (view.trial === true && !view.canManage)
  return (
    <div className="premium-settings" data-premium="settings">
      {has('plan') && (
      <SettingGroup title="Your plan" settingId="premiumPlan">
        <SettingRow id="premiumPlan" description={PREMIUM_INCLUDES} stack />
        <div className="premium-status small" data-premium="status">
          <span className={`premium-dot${view.premium ? ' on' : ''}`} />
          <span>{premiumStatusLine(view)}</span>
        </div>
        {canBuy && (
          <div className="premium-status small">
            <PremiumBuy view={view} />
          </div>
        )}
        <div className="premium-status small">
          {view.canManage && (
            <button type="button" onClick={() => void manage()} data-premium="manage">
              {MANAGE_LABEL}
            </button>
          )}
          <button type="button" onClick={() => void act(() => api.premiumRefresh())} title="Ask evani.app for your Evani account’s Premium">
            Check again
          </button>
        </div>
        {note && <p className="premium-note small" style={{ padding: '0 0 8px' }}>{note}</p>}
        <div className="set-sub small" data-evani-account-gives>
          <span className="muted">Every Evani account also gives you:</span>
          <ul className="gh-files">
            {EVANI_ACCOUNT_GIVES.map((g) => (
              <li key={g.title}>
                <b>{g.title}</b>: {g.text}
              </li>
            ))}
          </ul>
        </div>
      </SettingGroup>
      )}
      {has('dev') && (view.ownerPC || view.testSwitch) && (
        <SettingGroup title="Premium on this PC">
          {view.ownerPC && (
            <SettingRow id="premiumOwner" description="On for the PC Evani.App is built on, so your own Evani.Mail, Remote and desktop control keep working.">
              <Toggle id="premiumOwner" checked={view.developerOverride} onChange={(on) => void act(() => api.premiumSetDeveloperOverride(on))} />
            </SettingRow>
          )}
          {view.testSwitch && (
            <SettingRow id="premiumPlaceholder" description="A test copy only, while payments aren’t switched on: this turns Premium on so you can try it.">
              <Toggle id="premiumPlaceholder" checked={view.placeholder} onChange={(on) => void act(() => api.premiumSetPlaceholder(on))} />
            </SettingRow>
          )}
        </SettingGroup>
      )}
      {error && <p className="remote-error small">{error}</p>}
    </div>
  )
}
