// Today's AI reading estimate in the AI Usage & Capacity window's own "All accounts" box (shared/cacheAware.ts):
// "All accounts today ≈ $15 (estimate, not taken from your Evani credits) · 99% from memory (cheap) · fresh reads ≈
// $1.80", its split by bundle (the Claude bundle with each account's part, the OpenAI accounts) and a short plain
// explainer. It stands apart from the Evani Cloud box: none of it is charged to Evani credits (the owner,
// 2026-11-14). Nothing until something has been sent today. Used by the dashboard (CapacityDashboard.tsx).

import { useEffect, useState } from 'react'
import { ALL_ACCOUNTS_EXPLAINER, ALL_ACCOUNTS_TITLE, allAccountsBundles, allAccountsLine, cacheReadoutTooltip, type CacheReadout } from '../../../shared/cacheAware'
import type { CapacityAccount } from '../../../shared/capacityView'
import { api } from '../util'

const REFRESH_MS = 2 * 60 * 1000

export function AllAccountsCostView({ readout, accounts }: { readout: CacheReadout | null; accounts: readonly Pick<CapacityAccount, 'id' | 'label' | 'provider'>[] }) {
  const line = readout && allAccountsLine(readout)
  if (!readout || !line) return null
  const bundles = allAccountsBundles(readout, accounts)
  return (
    <section className="cap-provider cap-allacc" data-test="cap-all-accounts" aria-label="All accounts: today's AI reading estimate">
      <div className="cap-provider-head static">
        <span className="cap-provider-icon p-allacc" aria-hidden="true">Σ</span>
        <span className="cap-provider-name">{ALL_ACCOUNTS_TITLE}</span>
        <span className="cap-provider-line muted ellipsis" title="AI reading cost today, at pay-as-you-go prices">AI reading cost today, at pay-as-you-go prices</span>
      </div>
      <div className="cap-allacc-body">
        <div className="cap-reading" data-test="cap-reading" title={cacheReadoutTooltip(readout)}>
          {line}
        </div>
        {bundles.length > 0 && (
          <ul className="cap-allacc-rows" data-test="cap-all-accounts-bundles" aria-label="By bundle">
            {bundles.map((b) => (
              <li key={b.key} className="cap-allacc-bundle" data-test="cap-cost-bundle">
                <div className="cap-allacc-row">
                  <span className="cap-allacc-name ellipsis" title={b.name}>{b.name}</span>
                  <span className={b.costText ? 'cap-allacc-cost' : 'cap-allacc-cost muted'} title={b.note}>
                    {b.costText ? `≈ ${b.costText}` : b.note}
                  </span>
                </div>
                {b.accounts.map((a) => (
                  <div key={a.id} className="cap-allacc-row cap-allacc-account muted" data-test="cap-cost-account">
                    <span className="cap-allacc-name ellipsis" title={a.label}>{a.label}</span>
                    <span className="cap-allacc-cost">≈ {a.costText}</span>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
        <p className="cap-allacc-explainer muted" data-test="cap-all-accounts-explainer">{ALL_ACCOUNTS_EXPLAINER}</p>
      </div>
    </section>
  )
}

export default function AllAccountsCost({ accounts }: { accounts: readonly Pick<CapacityAccount, 'id' | 'label' | 'provider'>[] }) {
  const [readout, setReadout] = useState<CacheReadout | null>(null)
  useEffect(() => {
    const load = () =>
      api
        .getCacheToday()
        .then(setReadout)
        .catch(() => {})
    load()
    const timer = setInterval(load, REFRESH_MS)
    window.addEventListener('focus', load)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', load)
    }
  }, [])
  return <AllAccountsCostView readout={readout} accounts={accounts} />
}
