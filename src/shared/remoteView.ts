// What Settings › Evani Remote shows (src/main/remote.ts sends it on 'remote:update';
// src/renderer/src/components/RemoteSettings.tsx draws it). Plain data.

import type { RemoteScope } from './remoteProtocol'

export interface RemoteDeviceView {
  id: string
  name: string
  scope: RemoteScope
  pairedAt: number
  lastSeen?: number
  online: boolean
}

export interface RemotePendingView {
  id: string
  name: string // what the phone suggested
  code: string // the check code the phone shows too
  at: number
}

// Evani's relay (relay/, src/main/remoteRelayCore.ts RelayView): the way in, Premium only.
export interface RemoteRelayView {
  status: 'connected' | 'connecting' | 'offline' | 'not-premium' | 'off'
  url: string // the relay's address
  id: string // this PC's relay ID (its rendezvous id; empty without Premium)
  why?: string // offline: why, in plain words
}

export interface RemoteView {
  entitled: boolean // Evani Remote is part of this account (shared/remoteEntitlement.ts)
  enabled: boolean // the Settings switch
  listening: boolean // phones can reach this PC (through the relay; a hidden test copy: its own server)
  relay?: RemoteRelayView
  // Only while the relay is set up and its phone page is older than this PC's (shared/relayPage.ts).
  // `stale`: older than this PC's; `newer`: newer than this PC's (it catches up with the next Evani.App update).
  // `pages`: the "Update phone screens" button's state (shared/phonePages.ts).
  relayPage?: { stale: boolean; newer: boolean; pcBuild: string; relayBuild: string; notice: boolean; askProjectId?: string; pages?: import('./phonePages').PagesState }
  address?: string // where phones open the page, e.g. https://relay.evani.app/
  android?: { url: string; versionName: string } // where a phone downloads the Android app (android/remote/): the relay's copy
  problem?: string // why it isn't listening, in plain words
  offer: { url: string; exp: number } | null // the live QR code
  offerState: 'none' | 'live' | 'expired' | 'locked' | 'used'
  offerWaiting?: boolean // a code was asked for and waits a few seconds for the relay to come in (remoteRelayCore.ts offerWay)
  pending: RemotePendingView[]
  devices: RemoteDeviceView[]
}

export const SCOPE_LABEL: Record<RemoteScope, string> = { view: 'View only', send: 'Full access (read and control)' }

// "Last seen" in plain words.
export function seenLabel(at: number | undefined, now: number, online: boolean): string {
  if (online) return 'Connected now'
  if (!at) return 'Not connected yet'
  const mins = Math.floor((now - at) / 60_000)
  if (mins < 1) return 'Last seen just now'
  if (mins < 60) return `Last seen ${mins} min ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `Last seen ${hours} h ago`
  const days = Math.floor(hours / 24)
  return `Last seen ${days} day${days === 1 ? '' : 's'} ago`
}
