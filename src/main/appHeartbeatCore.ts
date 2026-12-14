// The "app is live" heartbeat, Electron-free (wired in evaniPlatform.ts; the switch and its
// wording in src/shared/appHeartbeat.ts; the server in platform/server/src/presence.ts).
//
// - The install id is 24 random bytes (32 base64url characters) this copy makes once and keeps
//   in its own data folder. It says nothing about the person or the PC.
// - A beat goes out every 5 minutes, and straight after signing in, only while signed in and
//   the switch is on. Nothing is queued while offline; a failed beat is simply skipped.
// - The id is never logged.
// - The install check-in (startCheckIn) is the same loop on a slower clock: once soon after the
//   app opens (or straight after signing in), then about every 6 hours, with the platform and app
//   version, for the owner's installs roster (platform/server/src/installs.ts).

import { randomBytes } from 'node:crypto'
import { CHECK_IN_EVERY_MS, CHECK_IN_FIRST_MS, HEARTBEAT_EVERY_MS } from '../shared/appHeartbeat'

export const INSTALL_ID = /^[A-Za-z0-9_-]{32,64}$/

export interface InstallIdFiles {
  read(): string | null
  write(text: string): void
}

export const newInstallId = (random: (n: number) => Buffer = randomBytes): string => random(24).toString('base64url')

// The saved id, or a new one saved now. A damaged file is replaced.
export function installId(files: InstallIdFiles, random?: (n: number) => Buffer): string {
  try {
    const saved = JSON.parse(files.read() ?? 'null')
    if (saved && typeof saved.id === 'string' && INSTALL_ID.test(saved.id)) return saved.id
  } catch {}
  const id = newInstallId(random)
  try {
    files.write(JSON.stringify({ id }))
  } catch {}
  return id
}

export interface HeartbeatDeps {
  send(installId: string): Promise<void>
  signedIn(): boolean
  enabled(): boolean
  id(): string
  every?: number
  firstAfter?: number
  setTimer?: (fn: () => void, ms: number) => { unref?(): void }
  setRepeat?: (fn: () => void, ms: number) => { unref?(): void }
}

export function startHeartbeat(d: HeartbeatDeps): { beat(): Promise<boolean>; onSignedInChange(signedIn: boolean): void } {
  let busy = false
  const beat = async (): Promise<boolean> => {
    if (busy || !d.enabled() || !d.signedIn()) return false
    busy = true
    try {
      await d.send(d.id())
      return true
    } catch {
      return false
    } finally {
      busy = false
    }
  }
  const later = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const repeat = d.setRepeat ?? ((fn, ms) => setInterval(fn, ms))
  later(() => void beat(), d.firstAfter ?? 30_000).unref?.()
  repeat(() => void beat(), d.every ?? HEARTBEAT_EVERY_MS).unref?.()
  return {
    beat,
    onSignedInChange: (signedIn) => {
      if (signedIn) void beat()
    }
  }
}

// What a check-in says about this copy: exactly the four fields the server takes.
export interface CheckIn { installId: string; platform: string; arch: string; version: string }
const PLATFORMS = new Set(['win32', 'darwin', 'linux'])
const ARCHES = new Set(['x64', 'arm64', 'ia32'])
export function checkInBody(installId: string, platform: string, arch: string, version: string): CheckIn | null {
  if (!INSTALL_ID.test(installId) || !PLATFORMS.has(platform) || !ARCHES.has(arch)) return null
  if (typeof version !== 'string' || version.length > 60 || !/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?$/.test(version)) return null
  return { installId, platform, arch, version }
}

// The install check-in for the installs roster: the heartbeat's loop with its own timings. A
// successful check-in calls checkedIn() (the app keeps the address the Windows uninstaller's note
// goes to, rust-shell/scripts/uninstall-note.mjs).
export interface CheckInDeps extends Omit<HeartbeatDeps, 'send' | 'every' | 'firstAfter'> {
  send(installId: string): Promise<void>
  checkedIn?(): void
  every?: number
  firstAfter?: number
}
export function startCheckIn(d: CheckInDeps): ReturnType<typeof startHeartbeat> {
  return startHeartbeat({
    ...d,
    send: async (id) => {
      await d.send(id)
      try {
        d.checkedIn?.()
      } catch {}
    },
    every: d.every ?? CHECK_IN_EVERY_MS,
    firstAfter: d.firstAfter ?? CHECK_IN_FIRST_MS
  })
}
