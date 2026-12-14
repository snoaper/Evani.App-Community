// Test devices in the window: the added phones and tablets with their planners,
// and what's plugged in but not added yet (from src/main/devices.ts). Kept
// outside React like the process manager's store. Updates are pushed by the
// main process; adb is only re-read while the sidebar's Devices section is open.

import { useSyncExternalStore } from 'react'
import { EMPTY_DEVICES_VIEW, type DevicePermission, type DevicesView, type QuestUsb } from '../../shared/devices'
import { api } from './util'

let view: DevicesView = EMPTY_DEVICES_VIEW
const listeners = new Set<() => void>()

function set(next: DevicesView): DevicesView {
  view = next
  listeners.forEach((l) => l())
  return next
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.onDevices(set)

void api.devicesList().then(set, () => {})

import.meta.hot?.accept(() => location.reload())

export function useDevices(): DevicesView {
  return useSyncExternalStore(subscribe, () => view)
}

// Re-read what's plugged in (adb devices -l).
export function refreshDevices(): Promise<DevicesView | void> {
  return api.devicesRefresh().then(set, () => {})
}

export const addDevice = (serial: string, name: string) => api.devicesAdd(serial, name).then(set)
export const releaseDevice = (serial: string) => api.devicesRelease(serial).then(set)
export const removeDeviceRequest = (serial: string, projectId: string) => api.devicesRemoveRequest(serial, projectId).then(set)
export const setDevicePermission = (serial: string, mode: DevicePermission) => api.devicesSetPermission(serial, mode).then(set)
export const resetDeviceApprovals = (serial: string) => api.devicesResetApprovals(serial).then(set)
export const setDevicePin = (serial: string, pin: string) => api.devicesSetPin(serial, pin).then(set)
export const clearDevicePin = (serial: string) => api.devicesClearPin(serial).then(set)
// The Meta Quest guide's "Try again": re-reads what's plugged in and says whether Windows sees a headset.
export const checkQuest = (): Promise<QuestUsb> =>
  api.devicesQuestCheck().then((r) => {
    set(r.view)
    return r.usb
  })
