// Cameras on a Mac for the Evani.live tab (LiveDevices.tsx shows LiveMacCameras.tsx; main side:
// src/main/liveStream.ts "live:macCamera"; the app window's camera permission: src/main/voice.ts).
//
// On Windows the tab finds cameras through ffmpeg (src/main/phoneCam.ts, DirectShow). That never
// runs on a Mac, so there the tab asks macOS for camera access, then lists the cameras the app's own
// window can see (the Mac's camera, an iPhone through Continuity Camera, a USB webcam), in this order:
//   1. ask macOS for the access state (systemPreferences.getMediaAccessStatus);
//   2. undecided: an "Allow camera" button asks (systemPreferences.askForMediaAccess);
//   3. granted: open a camera once and stop it, so the list carries names, then list them;
//   4. list again when a camera is plugged in or out (devicechange), when the window comes back to
//      the front, and on "Refresh cameras" (an iPhone can join minutes later);
//   5. blocked: plain words and a button that opens System Settings' Camera page.
// The Mac package needs NSCameraUsageDescription, NSCameraUseContinuityCameraDeviceType and the
// com.apple.security.device.camera entitlement (package.json build.mac, resources/build/
// entitlements.mac.plist, scripts/release/afterPack.cjs for the helper apps).

export type MacCameraAccess = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'

// The answer to "live:macCamera": mac false on every other computer (the tab then works as before).
export type MacCameraState = { mac: boolean; access: MacCameraAccess }

export const MAC_CAMERA_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'

// The words the panel shows (the blocked one is quoted in the report for the owner to confirm).
export const MAC_CAMERA_WORDS = {
  ask: 'Evani.live needs your permission to use the camera.',
  blocked: 'Camera blocked. Turn on Evani.App in System Settings › Privacy & Security › Camera, then come back here.',
  restricted: 'Camera access is turned off by a setting on this Mac (such as Screen Time or a work profile), so Evani.App can’t use it.',
  none: 'No camera found. Plug one in, or bring your iPhone close (same Apple ID, Wi‑Fi and Bluetooth on), then press Refresh cameras.',
  streaming: 'Pick a camera to see its picture here. Streaming from a Mac isn’t available yet.'
} as const

export function cleanMacAccess(raw: unknown): MacCameraAccess {
  return raw === 'not-determined' || raw === 'granted' || raw === 'denied' || raw === 'restricted' ? raw : 'unknown'
}

export type MacCam = { id: string; label: string }

// The video cameras in an enumerateDevices answer. Before access is granted the browser hides the
// names (and on some systems the ids): those entries are skipped, so the list only ever shows
// cameras it can actually open. Duplicates (the same id twice) are dropped.
export function macCamerasOf(devices: ReadonlyArray<{ kind: string; deviceId: string; label: string }>): MacCam[] {
  const out: MacCam[] = []
  const seen = new Set<string>()
  for (const d of devices) {
    if (d.kind !== 'videoinput' || !d.deviceId || d.deviceId === 'default' || seen.has(d.deviceId)) continue
    seen.add(d.deviceId)
    out.push({ id: d.deviceId, label: d.label.trim().slice(0, 120) || `Camera ${out.length + 1}` })
  }
  return out.slice(0, 20)
}

// Do the listed cameras still need a first opening to show their names?
export const macNeedsNames = (devices: ReadonlyArray<{ kind: string; deviceId: string; label: string }>): boolean =>
  devices.some((d) => d.kind === 'videoinput' && !d.label)

// The minimum of navigator.mediaDevices the list needs (a stand-in in tests).
export type MediaDevicesLike = {
  enumerateDevices(): Promise<ReadonlyArray<{ kind: string; deviceId: string; label: string }>>
  getUserMedia(c: { video: true }): Promise<{ getTracks(): ReadonlyArray<{ stop(): void }> }>
}

// Steps 3 and 4: the cameras with their names. Call it once access is granted, and again on
// devicechange, window focus and "Refresh cameras". If the names are still hidden, one camera is
// opened and stopped straight away (that is what makes the browser show names and ids).
export async function listMacCameras(md: MediaDevicesLike): Promise<MacCam[]> {
  let devices = await md.enumerateDevices()
  if (macNeedsNames(devices) || !macCamerasOf(devices).length) {
    const s = await md.getUserMedia({ video: true }).catch(() => null)
    s?.getTracks().forEach((t) => t.stop())
    devices = await md.enumerateDevices()
  }
  return macCamerasOf(devices)
}

// The camera to show: the one picked before while it is plugged in; if it went away (an iPhone
// out of range), the first one listed, so a picked camera never silently turns into "no camera".
// Nothing picked yet: none (opening a camera turns its light on, so only on the owner's pick).
export function pickMacCamera(list: ReadonlyArray<MacCam>, saved: string | null): string | null {
  if (!saved) return null
  if (list.some((c) => c.id === saved)) return saved
  return list[0]?.id ?? null
}

// May Evani.App's own page in its own window use these capture kinds? The microphone everywhere;
// the camera ("video") only on a Mac, where the Evani.live tab shows cameras itself (on Windows the
// camera goes through ffmpeg, and the window keeps refusing it as before).
export function appMediaAllowed(platform: string, types: ReadonlyArray<string>): boolean {
  if (!types.length) return false
  return types.every((t) => t === 'audio' || (platform === 'darwin' && t === 'video'))
}
