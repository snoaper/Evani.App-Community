// Whether an agent must ask the user before it gets a test device (the device's
// "Permission" setting: Always ask, Ask the first time, Never ask). Pure: no
// Electron; the desk (deviceDeskCore.ts) asks through the Allow-card pipeline.
// Tests: tests/deviceAsk.test.mjs.

import type { DevicePermission } from '../shared/devices'

export type AccessDecision = 'ask' | 'grant'

export interface AccessInput {
  mode: DevicePermission
  approved: boolean // this project already had an Allow for this device ("Ask the first time")
  inLine: boolean // the project holds it or already waits for it: it was asked about then
}

export function decideDeviceAccess(i: AccessInput): AccessDecision {
  if (i.inLine) return 'grant' // no second card for the same turn; queueing is unchanged
  if (i.mode === 'never') return 'grant'
  if (i.mode === 'always') return 'ask'
  return i.approved ? 'grant' : 'ask'
}

// After an Allow: "Ask the first time" remembers the project (per device); the other modes keep nothing.
export function approvedAfterAllow(mode: DevicePermission, approved: string[], projectId: string): string[] {
  return mode === 'first' && !approved.includes(projectId) ? [...approved, projectId] : approved
}

export const askQuestion = (projectName: string, deviceName: string, plan: string): string => `Let Evani.App › ${projectName} use your ${deviceName} to ${plan.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase()).replace(/[.!\s]+$/, '')}?`

export const declinedText = (deviceName: string): string =>
  `The user declined to let your project use ${deviceName}. Don't use it. If you still need a device, tell the user what for and let them decide; don't keep asking.`
