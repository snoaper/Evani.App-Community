// Which microphone to open, and what to say when it can't be. Pure (no runtime
// imports), so the voice controller, Settings › Voice and the Node tests
// (tests/micResolve.test.mjs) share it.
//
// The microphone picked in Settings is saved by id AND by name. Ids are not
// stable: they differ between the Electron app and the Rust app (WebView2) and
// change when browser permissions are reset. So a saved id may never match
// again. Order of trust:
//
//   1. the saved id, if a device still has it
//   2. the saved name (a device with the same name, any id): the choice is
//      kept, the id is refreshed
//   3. the system default microphone, with one small note
//
// An error is shown only when no microphone is available at all or when the
// computer refuses access, in plain words with how to fix it.

export interface MicDevice {
  deviceId: string
  label: string
}

export interface SavedMic {
  micId: string // '' = the system default
  micLabel?: string
}

export type MicHow =
  | 'default' // nothing was picked: the system default
  | 'exact' // the saved id is still there
  | 'label' // found again by its name (the id had changed)
  | 'fallback' // the picked microphone isn't there: the system default

export interface MicResolution {
  how: MicHow
  deviceId: string // '' = let the system choose
  label: string // the name of the device used ('' if not known)
  note?: string // shown once, only for 'fallback'
}

export const FALLBACK_NOTE = 'Using your default microphone — the one picked in Settings isn’t plugged in.'

// The microphone opened but nothing came from it, when its name isn't known (src/renderer/src/voice/controller.ts).
export const NO_SOUND_TEXT = 'The microphone opened but no sound came from it. Check it isn’t muted, or pick another in Settings › Voice.'

export const MIC_ERRORS = {
  denied:
    'Microphone access is blocked. Turn on Windows Settings › Privacy & security › Microphone › “Let desktop apps access your microphone”, then try again.',
  none: 'No microphone was found. Plug one in (or turn it on in Windows Settings › System › Sound › Input), then try again.',
  busy: 'The microphone is being used by another app. Close it there, then try again.'
} as const

export type MicErrorKind = 'denied' | 'none' | 'busy' | 'other'

export class MicError extends Error {
  kind: MicErrorKind
  constructor(kind: MicErrorKind, message: string) {
    super(message)
    this.name = 'MicError'
    this.kind = kind
  }
}

const VIRTUAL_IDS = new Set(['default', 'communications'])

// "Default - Microphone (USB Audio) (046d:0825)" -> "microphone (usb audio)"
export function normaliseMicLabel(label: string): string {
  return (label || '')
    .replace(/^(default|communications)\s*[-–—:]\s*/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// A microphone's name as people know it, for notices: "Default - Microphone (USB Audio) (046d:0825)" ->
// "Microphone (USB Audio)". '' when it has none.
export function micDisplayName(label: string): string {
  return (label || '')
    .replace(/^(default|communications)\s*[-–—:]\s*/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const quoted = (label: string) => `“${micDisplayName(label)}”`

// The picked microphone isn't there and the default is used: which one was picked and which one is used, when
// their names are known (FALLBACK_NOTE otherwise).
export function fallbackNote(pickedLabel: string, usedLabel = ''): string {
  const picked = micDisplayName(pickedLabel)
  const used = micDisplayName(usedLabel)
  if (!picked) return used ? `Using your default microphone, ${quoted(used)} — the one picked in Settings isn’t plugged in.` : FALLBACK_NOTE
  return `${quoted(picked)}, picked in Settings › Voice, isn’t plugged in, so your default microphone${used ? ` (${quoted(used)})` : ''} is used.`
}

// The picked microphone opened but sent no sound, and the default did (src/renderer/src/voice/controller.ts).
export function silentFallbackNote(triedLabel: string, usedLabel = ''): string {
  const tried = micDisplayName(triedLabel)
  const used = micDisplayName(usedLabel)
  const usedPart = used ? `your default microphone (${quoted(used)})` : 'your default microphone'
  return tried ? `No sound came from ${quoted(tried)}, so ${usedPart} is used this time.` : `No sound came from the picked microphone, so ${usedPart} is used this time.`
}

// A recording microphone as Windows lists it (src/main/micWindowsCore.ts): its own mute and level.
export interface WindowsMic {
  name: string // "Microphone (USB PnP Audio Device)"
  muted: boolean
  level: number | null // 0..1, null when unreadable
  isDefault: boolean // Windows' default recording device
}

// The Windows entry for the microphone the page opened, by name; the default one for a page's "Default" device or
// an unnamed stream. null when it can't be told.
export function findWindowsMic(list: WindowsMic[] | null | undefined, label: string): WindowsMic | null {
  if (!Array.isArray(list) || !list.length) return null
  const raw = (label || '').trim()
  const name = normaliseMicLabel(raw)
  if (name) {
    const same = list.find((m) => normaliseMicLabel(m.name) === name)
    if (same) return same
  }
  if (!name || /^(default|communications)\s*[-–—:]/i.test(raw)) return list.find((m) => m.isDefault) ?? null
  return null
}

// The words when the microphone opened but no sound came from it: its name, and Windows' own mute or zero level
// when that can be read.
export function noSoundMessage(label: string, windows: WindowsMic | null): string {
  const name = micDisplayName(label) || micDisplayName(windows?.name ?? '')
  const who = name ? quoted(name) : 'The microphone'
  if (windows?.muted) return `${who} is muted in Windows. Unmute it in Windows Settings › System › Sound › Input, then try again.`
  if (windows && windows.level === 0)
    return `${who} is turned all the way down in Windows. Turn it up in Windows Settings › System › Sound › Input, then try again.`
  if (!name) return NO_SOUND_TEXT
  return `No sound came from ${who}. Check it isn’t muted, or pick another in Settings › Voice.`
}

// Decide which device to ask for. `devices` are the audio inputs as the page
// lists them (labels are empty until the microphone has been allowed once).
export function resolveMic(saved: SavedMic, devices: MicDevice[]): MicResolution {
  const id = saved.micId || ''
  const name = normaliseMicLabel(saved.micLabel || '')
  if (!id && !name) return { how: 'default', deviceId: '', label: '' }

  const byId = id ? devices.find((d) => d.deviceId === id) : undefined
  if (byId) return { how: 'exact', deviceId: byId.deviceId, label: byId.label }

  if (name.length >= 3) {
    const real = devices.filter((d) => d.deviceId && !VIRTUAL_IDS.has(d.deviceId) && d.label)
    const same = real.find((d) => normaliseMicLabel(d.label) === name)
    // A name that grew or lost a suffix ("Microphone (Realtek Audio)" vs "Microphone (Realtek(R) Audio)")
    const near = same ?? real.find((d) => {
      const n = normaliseMicLabel(d.label)
      return n.length >= 6 && (n.startsWith(name) || name.startsWith(n))
    })
    if (near) return { how: 'label', deviceId: near.deviceId, label: near.label }
  }

  return { how: 'fallback', deviceId: '', label: '', note: FALLBACK_NOTE }
}

// The plain words for a getUserMedia failure (by the error's name).
export function micErrorFor(name: string, message = ''): MicError {
  if (name === 'NotAllowedError' || name === 'SecurityError') return new MicError('denied', MIC_ERRORS.denied)
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new MicError('none', MIC_ERRORS.none)
  if (name === 'NotReadableError' || name === 'AbortError') return new MicError('busy', MIC_ERRORS.busy)
  return new MicError('other', `Couldn’t open the microphone${message ? `: ${message}` : '.'}`)
}

export interface MicDeps<S> {
  enumerate(): Promise<MicDevice[]>
  open(constraint: { deviceId?: string }): Promise<S> // getUserMedia, audio only
  labelOf?(stream: S): string // the opened device's name (its track's label), for the notes
}

export interface MicOpened<S> {
  stream: S
  resolution: MicResolution // what was actually used
  remember?: { micId: string; micLabel: string } // save this choice (id refreshed or name added)
}

const nameOf = (e: unknown) => (e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : '')
const messageOf = (e: unknown) => (e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e ?? ''))

// Open the microphone, following the order of trust above. Throws a MicError
// only when none is available at all, access is refused, or it is busy.
export async function openMicWithFallback<S>(deps: MicDeps<S>, saved: SavedMic): Promise<MicOpened<S>> {
  const list = () => deps.enumerate().catch(() => [] as MicDevice[])
  let resolution = resolveMic(saved, await list())

  const tryOpen = async (deviceId: string): Promise<S> => {
    try {
      return await deps.open(deviceId ? { deviceId } : {})
    } catch (e) {
      throw micErrorFor(nameOf(e), messageOf(e))
    }
  }

  let stream: S
  if (resolution.deviceId) {
    try {
      stream = await tryOpen(resolution.deviceId)
    } catch (e) {
      // The device listed but won't open as asked: use the default rather than fail.
      if (!(e instanceof MicError) || (e.kind !== 'none' && e.kind !== 'other')) throw e
      resolution = { how: 'fallback', deviceId: '', label: '', note: FALLBACK_NOTE }
      stream = await tryOpen('')
    }
  } else {
    stream = await tryOpen('')
    // Names only show once the microphone has been allowed: now that it is,
    // look again for the picked one by name.
    if (resolution.how === 'fallback') {
      const again = resolveMic(saved, await list())
      if (again.how === 'label' || again.how === 'exact') {
        try {
          const better = await tryOpen(again.deviceId)
          // Release the default stream we opened only to unlock the names.
          const tracks = (stream as { getTracks?: () => { stop(): void }[] }).getTracks?.()
          tracks?.forEach((t) => t.stop())
          stream = better
          resolution = again
        } catch {
          /* keep the default */
        }
      }
    }
  }

  // The note names the picked microphone and the one used instead, once the opened one's name is known.
  if (resolution.how === 'fallback') resolution = { ...resolution, label: deps.labelOf?.(stream) ?? '', note: fallbackNote(saved.micLabel ?? '', deps.labelOf?.(stream) ?? '') }

  let remember: MicOpened<S>['remember']
  if (resolution.how === 'label' || (resolution.how === 'exact' && resolution.label && resolution.label !== saved.micLabel)) {
    remember = { micId: resolution.deviceId, micLabel: resolution.label }
  }
  return { stream, resolution, remember }
}
