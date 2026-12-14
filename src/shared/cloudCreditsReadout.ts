// The usage panel's Evani Cloud credits line (UsageMeter.tsx > CloudCreditsLine.tsx), on the PC and on the phone.
// It reads the same status as Settings' wallet (EvaniCloudStatus from the PC's signed-in account; the phone gets it
// through the PC's cloud.status, never from the cloud itself). Nothing shows without cloud access, and the buy
// button only appears when purchases are open and this device may act (a view-only phone may not).
import type { EvaniCloudStatus } from './evaniCloud'

export interface CloudCreditsReadout {
  show: boolean
  text: string
  title: string
  canBuy: boolean
}

const HIDDEN: CloudCreditsReadout = { show: false, text: '', title: '', canBuy: false }

export function creditAmountText(credits: number): string {
  return credits.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function cloudCreditsReadout(status: EvaniCloudStatus | null | undefined, deviceMayBuy: boolean): CloudCreditsReadout {
  if (!status || status.service?.state !== 'ready') return HIDDEN
  const wallet = status.wallet
  const known = wallet?.state === 'available' && typeof wallet.availableCredits === 'number' && Number.isFinite(wallet.availableCredits)
  const reserved = known && typeof wallet.reservedCredits === 'number' && wallet.reservedCredits > 0 ? wallet.reservedCredits : 0
  const text = known ? `${creditAmountText(wallet.availableCredits as number)} credits` : 'Balance unavailable'
  const title = known
    ? `Evani Cloud credits: ${creditAmountText(wallet.availableCredits as number)}${reserved ? ` (${creditAmountText(reserved)} reserved for running work)` : ''}`
    : 'Evani Cloud credits: the balance could not be read just now.'
  const canBuy = deviceMayBuy && status.commerce?.state === 'ready' && status.commerce.purchaseEnabled === true
  return { show: true, text, title, canBuy }
}
