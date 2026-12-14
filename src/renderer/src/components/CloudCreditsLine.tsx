// The usage panel's Evani Cloud credits line (UsageMeter.tsx): the balance of the Evani account this PC is signed in
// to, and Settings' own "Buy credits" window (CloudCreditPurchase.tsx: price, then Stripe, each only on a click).
// On the phone the same view runs through the PC (cloud.status, cloud.quote, cloud.checkout over Evani Remote);
// the phone never asks the cloud itself. Hidden without cloud access; no buy button on a view-only phone.

import { useEffect, useRef, useState } from 'react'
import { parseCloudStatus, type EvaniCloudStatus } from '../../../shared/evaniCloud'
import { cloudCreditsReadout } from '../../../shared/cloudCreditsReadout'
import { api } from '../util'
import { deviceMayAct } from '../onPhone'
import CloudCreditPurchase from './CloudCreditPurchase'

// What the line shows for one reading. Rendering it starts nothing: the Buy credits button only opens its window
// when pressed, and only that window's own buttons ask for a price or open the payment page.
export function CloudCreditsView({ status, mayBuy, onPaid, onBuyingChange }: { status: EvaniCloudStatus | null; mayBuy: boolean; onPaid?: () => void; onBuyingChange?: (open: boolean) => void }) {
  const view = cloudCreditsReadout(status, mayBuy)
  if (!view.show || !status) return null
  return (
    <div className="usage-cloud" data-test="usage-cloud-credits" title={view.title}>
      <div className="usage-top">
        <span className="ellipsis">Evani Cloud</span>
        <span className="usage-cloud-balance" data-test="usage-cloud-balance">{view.text}</span>
      </div>
      {view.canBuy && <CloudCreditPurchase commerce={status.commerce} models={status.models} creditDecimals={2} onPaid={onPaid} onOpenChange={onBuyingChange} />}
    </div>
  )
}

export default function CloudCreditsLine({ onBuyingChange }: { onBuyingChange?: (open: boolean) => void }) {
  // The account can change while the panel is closed. Never render a previous account's reading.
  const [status, setStatus] = useState<EvaniCloudStatus | null>(null)
  const buying = useRef(false), version = useRef(0)
  // While the Buy credits window is open the reading waits, so a refresh can't close it mid-purchase.
  const load = (force = false) => {
    if (typeof api.evaniCloudStatus !== 'function' || (buying.current && !force)) return
    const at = ++version.current
    api
      .evaniCloudStatus()
      .then((raw) => {
        if (at !== version.current) return
        setStatus(parseCloudStatus(raw))
      })
      .catch(() => {})
  }
  useEffect(() => {
    load()
    const focus = () => load()
    const changed = () => {
      setStatus(null)
      load(true)
    }
    const off = typeof api.onEvaniChanged === 'function' ? api.onEvaniChanged(changed) : undefined
    const stopUpdate = api.onEvaniCloudUpdate?.(({ status }) => {
      if (buying.current) return
      version.current++
      setStatus(parseCloudStatus(status))
    })
    window.addEventListener('focus', focus)
    return () => {
      version.current++
      off?.()
      stopUpdate?.()
      window.removeEventListener('focus', focus)
    }
  }, [])
  if (!status) return null
  return (
    <CloudCreditsView
      status={status}
      mayBuy={deviceMayAct()}
      onPaid={() => load(true)}
      onBuyingChange={(open) => {
        buying.current = open
        onBuyingChange?.(open)
      }}
    />
  )
}
