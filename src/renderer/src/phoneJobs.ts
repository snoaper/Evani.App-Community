// Stage 5 S7 for the shared views (src/shared/jobPhone.ts): whether this window is the phone page drawing the PC's own
// record (switch jobs.phone on), which buttons it hides, and since when what it shows is no longer live. On the PC
// (Electron's window.api has none of these) everything reads off: the PC's views draw exactly as before.

import { useSyncExternalStore } from 'react'
import { phoneHides, type PhoneMode, type PhoneScope } from '../../shared/jobPhone'
import type { JobAction } from '../../shared/jobCore'
import { onPhone } from './onPhone'

interface PhoneHooks {
  phoneJobsMode?: () => PhoneMode
  onPhoneJobsMode?: (cb: () => void) => () => void
  phoneStaleSince?: () => number | null
  onPhoneStale?: (cb: () => void) => () => void
  phoneMayAct?: () => boolean
}
const hooks = (): PhoneHooks => (onPhone() ? (window.api as unknown as PhoneHooks) : {})
const subMode = (cb: () => void): (() => void) => hooks().onPhoneJobsMode?.(cb) ?? (() => {})
const subStale = (cb: () => void): (() => void) => hooks().onPhoneStale?.(cb) ?? (() => {})

export const phoneJobsMode = (): PhoneMode => hooks().phoneJobsMode?.() ?? 'off'
export function usePhoneJobsMode(): PhoneMode {
  return useSyncExternalStore(subMode, phoneJobsMode)
}
// The phone page draws the PC's own words (and its timeline, card decisions and actions).
export const usePcRecord = (): boolean => usePhoneJobsMode() === 'on'

export const phoneStaleSince = (): number | null => hooks().phoneStaleSince?.() ?? null
// The link is down and the phone shows the PC's record: since when what it shows dates (switch on only).
export function usePhoneStale(): number | null {
  const since = useSyncExternalStore(subStale, phoneStaleSince)
  return usePhoneJobsMode() === 'on' ? since : null
}

const scope = (): PhoneScope => (hooks().phoneMayAct?.() ? 'send' : 'view')
// A button the phone hides with the switch on: an action the one device table keeps on the PC (jobCore.ts JOB_ACTIONS).
export function useHidesOnPhone(): (action: JobAction) => boolean {
  const mode = usePhoneJobsMode()
  return (action) => onPhone() && phoneHides(action, scope(), mode)
}
