// Settings › Evani Plus › Promo code: type or paste a code and Redeem. The window only sends the
// text and shows the answer; the main process checks the code and decides Premium
// (src/main/entitlement.ts premium:applyPromo, src/shared/promoIpc.ts). Plus turns on at once
// through premium:changed, with no restart.

import { useState, type FormEvent } from 'react'
import { promoStatusLine, type PromoOutcome } from '../../../shared/promoIpc'
import { api, errorText } from '../util'
import { usePremium } from './PremiumGate'
import { controlId, SettingGroup, SettingRow } from './SettingRow'
import '../premium.css'

const GOOD: PromoOutcome[] = ['accepted', 'already-active']

export default function PromoCodeSettings() {
  const view = usePremium()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ outcome: PromoOutcome | 'error'; message: string } | null>(null)
  const status = promoStatusLine(view)

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    setBusy(true)
    setResult(null)
    try {
      const r = await api.premiumApplyPromo(code)
      setResult({ outcome: r.outcome, message: r.message })
      if (r.outcome === 'accepted') setCode('')
    } catch (err) {
      setResult({ outcome: 'error', message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingGroup title="Promo code" settingId="promoCode">
      <SettingRow id="promoCode" stack>
        <form className="promo-form" onSubmit={(e) => void submit(e)} data-promo="form">
          <input
            id={controlId('promoCode')}
            className="promo-input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="EVANI-XXXXX-XXXXX-…"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="characters"
            maxLength={400}
            aria-label="Promo code"
            data-promo="input"
          />
          <button type="submit" disabled={busy || !code.trim()} data-promo="submit">
            {busy ? 'Checking…' : 'Redeem'}
          </button>
        </form>
      </SettingRow>
      {result && (
        <p
          className={`promo-result small ${GOOD.includes(result.outcome as PromoOutcome) ? 'good' : 'bad'}`}
          role="status"
          data-promo="result"
          data-outcome={result.outcome}
        >
          {result.message}
        </p>
      )}
      {status && (
        <div className="premium-status small" data-promo="status" data-active={status.on ? 'yes' : 'no'}>
          <span className={`premium-dot${status.on ? ' on' : ''}`} />
          <span className="promo-status-text">{status.text}</span>
        </div>
      )}
    </SettingGroup>
  )
}
