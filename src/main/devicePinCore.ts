// Unlock PINs for the test devices (the sidebar's Devices section: right-click a
// device › Set PIN…), and unlocking a device's lock screen with one when an agent
// asks (unlock_device, deviceDeskCore.ts).
//
//   The PINs        one file in Evani.App's data folder, <userData>/device-pins.bin,
//                   encrypted whole with Electron safeStorage (Windows DPAPI), per
//                   device serial. Never in the install folder, a project, the relay
//                   or the phone app; the file is a private item agents can't read
//                   (dataGuardCore.ts PRIVATE_ITEMS).
//   The masks       each PIN, and the command line that would type it, is added to the
//                   app-wide masks (secretRedact.ts), so it's scrubbed if it ever shows
//                   up in a chat, transcript, card or log. A short PIN on its own isn't
//                   masked everywhere (every "1234" in every text would go); its typed
//                   form is, and a PIN of 8+ characters is masked wherever it appears.
//   Unlocking       wake the screen, dismiss the keyguard, swipe up to the PIN pad, type
//                   the PIN and press Enter, then read the lock state again; nothing at all when
//                   it's already awake and unlocked, never a pattern, and the PIN typed at most
//                   once per call (deviceDeskCore.ts adds the cool-down and the limit). The PIN goes
//                   to adb on its standard input, never in a command line, so no process
//                   list, process tracker or command log can see it.
//
// No Electron here: tests drive it with a stand-in for safeStorage and a fake adb
// (tests/devicePin.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { devicePinProblem } from '../shared/devices'
import { patternsFor, type SecretPattern } from './secretRedact'

export const PIN_FILE = 'device-pins.bin'
export const pinFile = (userData: string): string => path.join(userData, PIN_FILE)

// ---- The saved PINs ----

export interface PinStoreDeps {
  file: string
  canEncrypt: () => boolean
  encrypt: (text: string) => Buffer
  decrypt: (data: Buffer) => string
  // The PINs now (to refresh the masks): called after loading and after every change.
  onChange?: (pins: string[]) => void
}

export interface PinStore {
  has(serial: string): boolean
  get(serial: string): string | null
  set(serial: string, pin: string): void
  clear(serial: string): void
  serials(): string[]
}

export const NO_ENCRYPTION = 'This computer can’t encrypt secrets for Evani.App, so it won’t store a PIN.'

export function createPinStore(d: PinStoreDeps): PinStore {
  let pins: Record<string, string> | null = null

  function load(): Record<string, string> {
    if (pins) return pins
    const found: Record<string, string> = {}
    if (fs.existsSync(d.file)) {
      // Not yet (safeStorage isn't ready): nothing is remembered, so the next look reads it again.
      if (!d.canEncrypt()) return {}
      try {
        const raw = JSON.parse(d.decrypt(fs.readFileSync(d.file)))
        for (const [serial, pin] of Object.entries(raw?.pins ?? {})) if (serial && typeof pin === 'string' && !devicePinProblem(pin)) found[serial] = pin
      } catch {
        // Unreadable (another Windows user's key, a damaged file): treated as no PINs saved.
      }
    }
    pins = found
    d.onChange?.(Object.values(found))
    return found
  }

  function save(next: Record<string, string>): void {
    if (!d.canEncrypt()) throw new Error(NO_ENCRYPTION)
    fs.mkdirSync(path.dirname(d.file), { recursive: true })
    const tmp = `${d.file}.tmp`
    fs.writeFileSync(tmp, d.encrypt(JSON.stringify({ version: 1, pins: next })))
    fs.renameSync(tmp, d.file)
    pins = next
    d.onChange?.(Object.values(next))
  }

  return {
    has: (serial) => Object.prototype.hasOwnProperty.call(load(), String(serial ?? '')),
    get: (serial) => load()[String(serial ?? '')] ?? null,
    set(serial, pin) {
      const s = String(serial ?? '')
      if (!s) throw new Error('That device isn’t added to Evani.App.')
      const problem = devicePinProblem(pin)
      if (problem) throw new Error(problem)
      if (!d.canEncrypt()) throw new Error(NO_ENCRYPTION)
      save({ ...load(), [s]: pin })
    },
    clear(serial) {
      const s = String(serial ?? '')
      const now = load()
      if (!(s in now)) return
      const next = { ...now }
      delete next[s]
      save(next)
    },
    serials: () => Object.keys(load())
  }
}

// ---- Typing it ----

// For the device's shell: one single-quoted word.
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

// The line the device's shell runs to type the PIN (sent on adb's standard input only).
export const typePinLine = (pin: string): string => `input text ${shellQuote(pin)}`

// What masks a PIN: its typed forms always, and the PIN itself when it's long enough to mask
// everywhere without hiding ordinary numbers.
export function pinPatterns(pin: string): SecretPattern[] {
  if (typeof pin !== 'string' || !pin) return []
  const mask = 'input text ••••'
  const typed = [typePinLine(pin), `input text ${pin}`, `input text "${pin}"`]
  const out: SecretPattern[] = []
  for (const t of typed) for (const p of patternsFor(t)) out.push({ value: p.value, mask })
  return [...out, ...patternsFor(pin)]
}

// ---- The lock state ----

export type LockState = 'locked' | 'unlocked' | 'unknown'

// One look at the device (read only): is the screen on, and is the keyguard showing.
export const LOCK_STATE_COMMAND =
  "dumpsys power | grep -E 'mWakefulness=|Display Power: state='; " +
  "dumpsys window | grep -E 'mShowingLockscreen|mDreamingLockscreen|isStatusBarKeyguard|KeyguardShowing|mCurrentFocus='; " +
  "dumpsys window | grep -A6 'KeyguardServiceDelegate' | grep -E '^ *showing='; " +
  "dumpsys activity activities | grep -E 'KeyguardShowing'"

// What kind of lock the device has (read only): "CredentialType: PIN" (Android 11 and later),
// a number before that, or the older "Quality:".
export const LOCK_TYPE_COMMAND = "dumpsys lock_settings | grep -iE 'CredentialType|Quality:'"

export type LockType = 'pin' | 'password' | 'pattern' | 'none' | 'unknown'

export function parseLockType(text: string): LockType {
  const t = String(text ?? '')
  const c = /^\s*CredentialType:\s*(-?\w+)/im.exec(t)
  if (c) {
    const v = c[1].toLowerCase()
    if (v === 'pattern' || v === '1') return 'pattern'
    if (v === 'pin' || v === '3') return 'pin'
    if (v === 'password' || v === '2' || v === '4') return 'password'
    if (v === 'none' || v === '-1') return 'none'
  }
  const q = /^\s*Quality:\s*(\d+)/im.exec(t)
  if (q) {
    const n = Number(q[1])
    if (n === 0x10000) return 'pattern'
    if (n === 0x20000 || n === 0x30000) return 'pin'
    if (n >= 0x40000) return 'password'
  }
  return 'unknown'
}

// mWakefulness as a word ("Awake", "Asleep", "Dreaming", "Dozing") or, on some builds, a number
// (0 asleep, 1 awake, 2 dreaming, 3 dozing). Only "awake" has the screen on for an app.
function awakeFrom(text: string): boolean | null {
  for (const m of text.matchAll(/mWakefulness=(\w+)/g)) {
    const v = m[1].toLowerCase()
    if (/^\d+$/.test(v)) continue // the number repeats the word; used only when there's no word
    return v === 'awake'
  }
  const n = /mWakefulness=(\d+)/.exec(text)
  if (n) return n[1] === '1'
  const display = /Display Power: state=(\w+)/.exec(text)
  if (display) return display[1].toUpperCase() === 'ON'
  return null
}

export interface DeviceLockInfo {
  awake: boolean | null // null: not said
  lock: LockState
  // What has the screen's focus (the window's name); null when not said or nothing has it.
  focus: string | null
}

// The lock screen's own windows (the keyguard, its PIN pad, the notification shade it lives in).
export const isLockWindow = (focus: string): boolean => /keyguard|bouncer|notificationshade|statusbar|lockscreen|com\.android\.systemui/i.test(focus)

// Android's own words across versions: "mShowingLockscreen=true" and "mDreamingLockscreen=true"
// (the window policy, Android 9 and before), "isStatusBarKeyguard=true", the KeyguardServiceDelegate's
// "showing=true" and the KeyguardController's "mKeyguardShowing=true" (Android 10 and later).
export function parseLockInfo(text: string): DeviceLockInfo {
  const t = String(text ?? '')
  const awake = awakeFrom(t)
  const f = /mCurrentFocus=(?:Window\{\S+\s+\S+\s+([^}\s]+)[^}]*\}|(\S+))/.exec(t)
  const named = f ? (f[1] ?? f[2] ?? '') : ''
  const focus = named && named !== 'null' ? named : null
  // The keyguard's own flags; a bare "showing=" only at the start of a line (LOCK_STATE_COMMAND takes
  // it from the KeyguardServiceDelegate's section alone), never another window's.
  // Android 14 and later also say "isKeyguardShowing=true" and, per display, "KeyguardShowing=true".
  const flags = [...t.matchAll(/\b(mShowingLockscreen|mDreamingLockscreen|isStatusBarKeyguard|mKeyguardShowing|isKeyguardShowing|KeyguardShowing)=(true|false)\b|^\s*(showing)=(true|false)\b/gm)]
  if (!flags.length) return { awake, lock: 'unknown', focus }
  return { awake, lock: flags.some((m) => (m[2] ?? m[4]) === 'true') ? 'locked' : 'unlocked', focus }
}

// "Physical size: 1080x2400" (an "Override size" wins).
export function parseScreenSize(text: string): { width: number; height: number } | null {
  const t = String(text ?? '')
  const m = /Override size:\s*(\d+)x(\d+)/.exec(t) ?? /Physical size:\s*(\d+)x(\d+)/.exec(t)
  if (!m) return null
  const width = Number(m[1])
  const height = Number(m[2])
  return width > 0 && height > 0 ? { width, height } : null
}

// ---- The unlock ----

// adb for one device: `adb -s <serial> <args...>`, with `stdin` written to its standard input.
// Never pass the PIN in `args`.
export type AdbRunner = (args: string[], stdin?: string) => Promise<string>

export interface UnlockOutcome {
  ok: boolean
  text: string
  // The PIN was typed and the device still shows its lock screen (counts as a wrong try).
  wrongPin?: boolean
  // A lock this can't open (a pattern; a lock that needs a PIN when none is saved): nothing was typed.
  unsupported?: boolean
  noPin?: boolean
  // Input events were sent (wake, swipe, typing): false when it was already awake and unlocked.
  acted?: boolean
}

export interface UnlockDeps {
  serial: string
  deviceName: string
  // null: no PIN saved. Only a lock that needs none (a swipe) is opened; nothing is ever typed.
  pin: string | null
  adb: AdbRunner
  wait?: (ms: number) => Promise<void>
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Read the lock state (read only: no input events).
export async function readLockState(adb: AdbRunner, serial: string): Promise<DeviceLockInfo> {
  return parseLockInfo(await adb(['-s', serial, 'shell', LOCK_STATE_COMMAND]))
}

export async function readLockType(adb: AdbRunner, serial: string): Promise<LockType> {
  try {
    return parseLockType(await adb(['-s', serial, 'shell', LOCK_TYPE_COMMAND]))
  } catch {
    return 'unknown'
  }
}

// Turn the screen on (no typing, no swipe): for a screen that's off with no lock screen showing.
export async function wakeScreen(adb: AdbRunner, serial: string): Promise<void> {
  await adb(['-s', serial, 'shell', 'input keyevent KEYCODE_WAKEUP'])
}

// Put the screen to sleep so the device locks again by its own settings (release_device).
export async function sleepScreen(adb: AdbRunner, serial: string): Promise<void> {
  await adb(['-s', serial, 'shell', 'input keyevent KEYCODE_SLEEP'])
}

export const unsupportedLockText = (deviceName: string): string =>
  `${deviceName} uses a pattern lock. This lock type isn’t supported: Evani.App can only type a PIN or password, so it typed nothing. Ask the user to unlock it, or to switch its lock to a PIN.`

export async function unlockWithPin(d: UnlockDeps): Promise<UnlockOutcome> {
  const wait = d.wait ?? pause
  const shell = (cmd: string) => d.adb(['-s', d.serial, 'shell', cmd])
  const look = (): Promise<DeviceLockInfo> => readLockState(d.adb, d.serial)
  // Never a word of adb's own errors back: plain words only (they never hold the PIN, but keep it plain).
  const failed = (what: string, acted = true): UnlockOutcome => ({ ok: false, acted, text: `Couldn’t unlock ${d.deviceName}: ${what}` })
  const unreadable = failed('Evani.App couldn’t read whether its lock screen is showing, so it didn’t type the PIN. Ask the user to unlock it.')
  try {
    // Already awake and unlocked: nothing is sent to it at all.
    const first = await look()
    if (first.awake !== false && first.lock === 'unlocked') return { ok: true, acted: false, text: `Unlocked: ${d.deviceName} was already unlocked.` }
    await shell('input keyevent KEYCODE_WAKEUP')
    await wait(400)
    const before = await look()
    if (before.awake === false) return failed('its screen didn’t turn on. Check it’s plugged in and awake.')
    if (before.lock === 'unlocked') return { ok: true, acted: true, text: `Unlocked: ${d.deviceName}’s screen was off; it’s on and unlocked now.` }
    // Typing into something that isn't the lock screen would put the PIN in an app: only on a lock screen it can see.
    if (before.lock === 'unknown') return unreadable
    // A pattern can't be typed: stop before swiping or typing anything. A PIN or password can.
    const type = await readLockType(d.adb, d.serial)
    if (type === 'pattern') return { ok: false, acted: true, unsupported: true, text: unsupportedLockText(d.deviceName) }
    if (d.pin === null && type !== 'none')
      return { ok: false, acted: true, noPin: true, text: `${d.deviceName} is locked and has no saved PIN, so Evani.App didn’t try to unlock it.` }
    // To the PIN pad: dismiss the keyguard, then swipe up (either is enough on most devices).
    await shell('wm dismiss-keyguard').catch(() => '')
    await wait(500)
    const size = parseScreenSize(await shell('wm size').catch(() => ''))
    if (size) {
      const x = Math.round(size.width / 2)
      await shell(`input swipe ${x} ${Math.round(size.height * 0.85)} ${x} ${Math.round(size.height * 0.25)} 250`).catch(() => '')
    }
    await wait(700)
    // A swipe-only lock is open now: never type the PIN into whatever app is showing.
    const mid = await look()
    if (mid.lock === 'unlocked') return { ok: true, acted: true, text: `Unlocked: ${d.deviceName} is unlocked (it needed no PIN).` }
    if (mid.lock === 'unknown') return unreadable
    if (d.pin === null) return { ok: false, acted: true, noPin: true, text: `${d.deviceName} is still locked and has no saved PIN, so Evani.App typed nothing.` }
    // The flags say locked but an app has the focus: never type into it.
    if (mid.focus && !isLockWindow(mid.focus))
      return failed(`an app (${mid.focus.split('/')[0]}) is showing instead of its lock screen, so Evani.App didn’t type the PIN. Ask the user to check it.`)
    // The PIN, on standard input only, then Enter. Exactly once: never typed again in this call.
    await d.adb(['-s', d.serial, 'shell', '-T', 'sh'], `${typePinLine(d.pin)}\ninput keyevent KEYCODE_ENTER\nexit\n`)
    await wait(1500)
    const after = await look()
    if (after.lock === 'unlocked') return { ok: true, acted: true, text: `Unlocked: ${d.deviceName} is unlocked.` }
    if (after.lock === 'locked') return { ok: false, acted: true, wrongPin: true, text: stillLockedText(d.deviceName) }
    return { ok: false, acted: true, text: `The PIN was typed on ${d.deviceName}, but Evani.App couldn’t read whether it’s unlocked now. Check its screen (a screenshot) before going on.` }
  } catch (e) {
    const missing = (e as any)?.code === 'ENOENT'
    return failed(missing ? 'adb (Android platform tools) isn’t installed on this computer.' : 'adb couldn’t reach it. Check it’s plugged in, with USB debugging allowed.')
  }
}

export const stillLockedText = (deviceName: string): string =>
  `Still locked: ${deviceName} is still locked after Evani.App typed its saved PIN once, so check the PIN. Evani.App won’t try again (a phone can lock itself or wipe after too many wrong tries). Ask the user to check the saved PIN (right-click the device in the sidebar’s Devices section › Change PIN…), or to unlock it themselves. It may also want a pattern, fingerprint or face instead.`

// Text that might carry the PIN, with it taken out (a last guard on every reply).
export function withoutPin(text: string, pin: string | null): string {
  if (!pin) return text
  return String(text).split(pin).join('••••')
}
