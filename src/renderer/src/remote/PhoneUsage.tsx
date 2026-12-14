// The phone's AI usage row (Evani Remote's Projects pane; UsageMeter.tsx mounts it on the phone only). The owner,
// 2026-11-21: "first have it just saying AI usage, and the colours, and then have it pop out to the card that you've
// already got." So the side panel holds one compact, non-scrolling row: the words "AI usage", a small chip per account
// coloured by that account's state, and the "1/4 available" count. A tap anywhere on the row opens the full AI Usage &
// Capacity sheet, the PC window's own body (Capacity.tsx CapacityDashboardBody), without Buy credits or the website
// buttons (no billing or sign-in actions from the phone).
//
// It draws the PC's own capacity view (capacityStore.ts useCapacityView, shared/capacityView.ts) from the readings the
// PC's AI Usage & Capacity window reads, sent over the sealed link: the same figures, nothing counted or fetched here.
// The chip colours come from shared/phoneUsage.ts phoneUsageChips, which calls the same statusTone the sheet's cards use,
// so the row and the sheet never disagree. The phone keeps the last answers (remote/remoteApi.ts lastKnown), so an
// offline PC shows the last known colours, marked "PC offline".

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { refreshCapacity, useCapacityView } from '../capacityStore'
import { CapacityDashboardBody } from '../components/Capacity'
import AllAccountsCost from '../components/CacheLine'
import { phoneUsageChips, phoneUsageFreshness } from '../../../shared/phoneUsage'
import { availableText } from '../../../shared/capacityView'

type LinkApi = { phoneLinkOnline?: () => boolean; onPhoneLink?: (cb: () => void) => () => void }
const linkApi = (): LinkApi => (window.api ?? {}) as unknown as LinkApi
const subscribeLink = (cb: () => void) => linkApi().onPhoneLink?.(cb) ?? (() => {})
const linkOnline = () => linkApi().phoneLinkOnline?.() ?? true

function Details({ onClose, online, freshLine }: { onClose: () => void; online: boolean; freshLine: string }) {
  const { view, now } = useCapacityView()
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    // The page behind stays put while the sheet scrolls.
    const before = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = before
    }
  }, [onClose])
  const refresh = () => {
    setRefreshing(true)
    void refreshCapacity(true).finally(() => setRefreshing(false))
  }
  return (
    <div className="pu-sheet" role="dialog" aria-modal="true" aria-label="AI Usage & Capacity" data-test="phone-usage-details">
      <div className="pu-sheet-body capacity-panel">
        {!online && (
          <p className="pu-sheet-offline" role="status" data-test="phone-usage-offline">
            {freshLine}
          </p>
        )}
        <CapacityDashboardBody view={view} now={now} onClose={onClose} onRefresh={online ? refresh : undefined} refreshing={refreshing} costs={<AllAccountsCost accounts={view.accounts} />} />
      </div>
    </div>
  )
}

const FLAGS: Record<string, string> = { offline: 'PC offline', stale: 'Last known', none: 'Not read yet', reading: 'Reading…' }

export default function PhoneUsage() {
  const { view, readings, now } = useCapacityView()
  const [details, setDetails] = useState(false)
  const online = useSyncExternalStore(subscribeLink, linkOnline, linkOnline)
  const fresh = phoneUsageFreshness({ updatedAt: view.updatedAt, now, online, loaded: readings.loadedAt > 0, hasAccounts: view.accounts.length > 0 })
  const { chips, extra } = phoneUsageChips(view)
  const open = useCallback(() => setDetails(true), [])
  const close = useCallback(() => setDetails(false), [])
  const count = view.counts.total ? availableText(view.counts) : ''
  const flag = FLAGS[fresh.state] ?? ''
  const spoken = view.accounts.map((a) => `${a.label}: ${a.statusText}`).join(', ')
  return (
    <div className="usage collapsed capacity-panel pu-row" data-test="phone-usage" data-state={fresh.state}>
      <div className="cap-panel-head">
        <button
          type="button"
          className="usage-toggle cap-toggle pu-row-btn"
          data-test="phone-usage-open"
          aria-haspopup="dialog"
          aria-label={`AI usage. ${[count, fresh.line].filter(Boolean).join('. ')}${spoken ? `. ${spoken}` : ''}. Press to open AI Usage & Capacity`}
          title={`${fresh.line}\nTap to open AI Usage & Capacity`}
          onClick={open}
        >
          <span className="usage-toggle-label">AI usage</span>
          <span className="usage-folded cap-folded">
            {chips.map((c) => (
              <span key={c.id} className={`cap-chip tone-${c.tone}${c.inUse ? ' in-use' : ''}`} data-test="phone-usage-chip" data-account={c.id} data-tone={c.tone} title={c.title}>
                {c.short}
              </span>
            ))}
            {extra > 0 && <span className="cap-chip tone-muted">+{extra}</span>}
            {count && <span className="cap-folded-count" data-test="cap-folded-count">{count}</span>}
            {flag && <span className={`pu-flag ${fresh.state}`} data-test="phone-usage-fresh">{flag}</span>}
          </span>
        </button>
      </div>
      {details && createPortal(<Details onClose={close} online={online} freshLine={fresh.line} />, document.body)}
    </div>
  )
}
