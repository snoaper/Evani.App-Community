// App Studio's "Android emulator" device: the real app on two Android phones
// running on this computer, side by side in the review's frames.
//
//   Before  the latest release build of the app (an APK, or an AAB turned into
//           one), as people have it from the store
//   After   a debug build of your working copy, which (when the app's preview
//           settings say how) opens your working copy's own dev server, signed
//           in to the demo, so web changes show at once without a rebuild
//
// The phones are the SDK's emulator with no window on screen; what they show
// is streamed into the frame and your clicks, typing and scrolling go back
// (src/main/emulatorGrpc.ts, androidStreamProcess.ts). The main process starts
// and stops them (src/main/androidPhones.ts).
//
// Pure: the main process, the window and the tests share it.

export const ANDROID_DEVICE_ID = 'android-emulator'
export const ANDROID_DEVICE_LABEL = 'Android phone (emulator)'

// The phones' screen: 720 × 1600 pixels at 280 dpi, which apps see as a
// 411 × 914 phone (the size of a Pixel 8), drawn at half the pixels of a real one
// so two of them stay light.
export const PHONE_SCREEN = { width: 720, height: 1600, density: 280 } as const
export const PHONE_VIEWPORT = {
  width: Math.round((PHONE_SCREEN.width * 160) / PHONE_SCREEN.density),
  height: Math.round((PHONE_SCREEN.height * 160) / PHONE_SCREEN.density)
} as const

export const MAX_FPS = 30
export const HIDDEN_FPS = 0 // a hidden frame gets no pictures at all

export type PhoneSide = 'before' | 'after'

// ---- What a frame shows while its phone gets ready ----

export type PhoneStepId = 'phone' | 'build' | 'install' | 'signin' | 'open'

export interface PhoneStep {
  id: PhoneStepId
  label: string
  state: 'todo' | 'doing' | 'done' | 'skipped'
}

export type PhoneErrorKind =
  | 'no-sdk' // no Android SDK / emulator
  | 'no-hypervisor' // the computer can't run the emulator
  | 'no-image' // no system image to make a phone from
  | 'boot' // the phone didn't start
  | 'build' // the working copy didn't build
  | 'no-release' // no release build was found
  | 'install'
  | 'launch'
  | 'screen' // it didn't get to the chosen screen
  | 'busy' // the phones are in use by another project
  | 'elsewhere' // the phone is open in another Evani.App (another window, a test copy)
  | 'other'

export interface PhoneError {
  kind: PhoneErrorKind
  title: string // one plain sentence
  detail?: string // more, e.g. the build's last lines
}

export type PhonePhase = 'idle' | 'starting' | 'ready' | 'signin' | 'failed' | 'stopped'

export interface PhoneState {
  side: PhoneSide
  phase: PhonePhase
  steps: PhoneStep[]
  error?: PhoneError
  notice?: string // shown over the live phone (e.g. the released version needs a sign-in)
  label?: string // what it shows: "Released 1.0.65 (66)", "Your working copy (debug build)"
  screen?: string // the screen it's on (or getting to)
  streaming?: boolean // pictures are coming
  log?: string[] // the last lines of what it's doing (builds, installs)
}

export const STEP_LABELS = {
  phone: 'Starting the phone',
  phoneFirst: 'Setting up the phone (the first time takes a few minutes)',
  buildAfter: 'Building your latest version',
  installAfter: 'Installing your latest version',
  installBefore: 'Installing the released version',
  signin: 'Signing in to the demo',
  open: (screen: string) => `Opening ${screen}`
} as const

// The steps a side goes through, in order.
export function phoneSteps(side: PhoneSide, o: { screen: string; demo: boolean; build: boolean; firstBoot?: boolean }): PhoneStep[] {
  const steps: PhoneStep[] = [{ id: 'phone', label: o.firstBoot ? STEP_LABELS.phoneFirst : STEP_LABELS.phone, state: 'todo' }]
  if (side === 'after' && o.build) steps.push({ id: 'build', label: STEP_LABELS.buildAfter, state: 'todo' })
  steps.push({ id: 'install', label: side === 'after' ? STEP_LABELS.installAfter : STEP_LABELS.installBefore, state: 'todo' })
  if (side === 'after' && o.demo) steps.push({ id: 'signin', label: STEP_LABELS.signin, state: 'todo' })
  steps.push({ id: 'open', label: STEP_LABELS.open(o.screen), state: 'todo' })
  return steps
}

// Mark one step as being done (the ones before it done, unless skipped).
export function stepTo(steps: PhoneStep[], id: PhoneStepId, state: PhoneStep['state'] = 'doing', label?: string): PhoneStep[] {
  const at = steps.findIndex((s) => s.id === id)
  if (at < 0) return steps
  return steps.map((s, i) => (i < at ? (s.state === 'skipped' ? s : { ...s, state: 'done' }) : i === at ? { ...s, state, ...(label ? { label } : {}) } : s))
}

export const allDone = (steps: PhoneStep[]): PhoneStep[] => steps.map((s) => (s.state === 'skipped' ? s : { ...s, state: 'done' }))

// ---- Pictures and input ----

// The picture size to ask the phone for: the frame's size on screen in real
// pixels, never bigger than the phone's own screen, keeping its shape.
export function frameRequestSize(o: { cssWidth: number; cssHeight: number; pixelRatio: number }, screen: { width: number; height: number } = PHONE_SCREEN): { width: number; height: number } {
  const want = Math.max(1, o.cssWidth * Math.max(0.5, Math.min(4, o.pixelRatio || 1)))
  const k = Math.min(1, want / screen.width)
  // Round to an even width (some scalers prefer it), then keep the aspect.
  const width = Math.max(2, Math.round((screen.width * k) / 2) * 2)
  return { width, height: Math.round((width * screen.height) / screen.width) }
}

// Where a point in the frame (CSS pixels, relative to its top left) lands on
// the phone's screen (its own pixels); null when it's outside.
export function pointerToDevice(
  p: { x: number; y: number },
  box: { width: number; height: number },
  screen: { width: number; height: number } = PHONE_SCREEN,
  clamp = false
): { x: number; y: number } | null {
  if (!(box.width > 0 && box.height > 0)) return null
  let fx = p.x / box.width
  let fy = p.y / box.height
  if (!clamp && (fx < 0 || fy < 0 || fx > 1 || fy > 1)) return null
  fx = Math.min(1, Math.max(0, fx))
  fy = Math.min(1, Math.max(0, fy))
  return { x: Math.min(screen.width - 1, Math.round(fx * screen.width)), y: Math.min(screen.height - 1, Math.round(fy * screen.height)) }
}

// The input a frame sends to its phone (through the phones' process).
export type PhoneInput =
  | { type: 'touch'; x: number; y: number; down: boolean; id?: number } // phone pixels; down false lifts the finger
  | { type: 'key'; key: string } // a W3C key name, "Enter", "a"
  | { type: 'text'; text: string } // pasted text
  | { type: 'wheel'; x: number; y: number; dy: number; dx: number } // phone pixels to scroll, at a point (phone pixels)
  | { type: 'back' }
  | { type: 'home' }

const NAMED_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  ' '
])

// A key pressed over the frame, as the phone gets it (null: not for the phone,
// e.g. Ctrl+C, which stays Evani.App's).
export function keyForPhone(e: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): PhoneInput | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null
  const key = e.key
  if (!key || key === 'Unidentified' || key === 'Dead') return null
  if (key === 'Escape') return { type: 'back' } // Esc is the phone's Back button
  if (NAMED_KEYS.has(key)) return { type: 'key', key }
  if ([...key].length === 1) return { type: 'key', key }
  return null
}

// A wheel turn over the frame, as phone pixels to scroll (positive: further
// down the page). The phones' process turns it into a slow finger drag, which
// every app scrolls with (a mouse wheel isn't something phone apps expect).
export function wheelToPhone(delta: number, deltaMode: number, boxSize: number, screenSize: number): number {
  const css = deltaMode === 1 ? delta * 40 : deltaMode === 2 ? delta * boxSize : delta
  if (!(boxSize > 0)) return 0
  return Math.round((css * screenSize) / boxSize)
}

// ---- What the window gets from the phones' process ----

export type StreamToWindow =
  | { type: 'frame'; side: PhoneSide; width: number; height: number; seq: number; pixels: Uint8Array }
  | { type: 'stream'; side: PhoneSide; on: boolean; error?: string }

export type WindowToStream =
  | { type: 'view'; side: PhoneSide; width: number; height: number; visible: boolean }
  | { type: 'drawn'; side: PhoneSide; seq: number }
  | { type: 'input'; side: PhoneSide; input: PhoneInput }

// Checks a message from the window (the phones' process doesn't trust shapes).
export function cleanWindowMessage(raw: unknown): WindowToStream | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const side = m.side === 'before' || m.side === 'after' ? m.side : null
  if (!side) return null
  const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null)
  if (m.type === 'view') {
    const width = num(m.width, 2, 4096)
    const height = num(m.height, 2, 8192)
    if (width === null || height === null) return null
    return { type: 'view', side, width: Math.round(width), height: Math.round(height), visible: m.visible === true }
  }
  if (m.type === 'drawn') {
    const seq = num(m.seq, 0, Number.MAX_SAFE_INTEGER)
    return seq === null ? null : { type: 'drawn', side, seq }
  }
  if (m.type === 'input' && m.input && typeof m.input === 'object') {
    const i = m.input as Record<string, unknown>
    if (i.type === 'touch') {
      const x = num(i.x, 0, 8192)
      const y = num(i.y, 0, 8192)
      const id = num(i.id ?? 0, 0, 9)
      if (x === null || y === null || id === null) return null
      return { type: 'input', side, input: { type: 'touch', x, y, down: i.down === true, id } }
    }
    if (i.type === 'key' && typeof i.key === 'string' && i.key.length <= 20) return { type: 'input', side, input: { type: 'key', key: i.key } }
    if (i.type === 'text' && typeof i.text === 'string' && i.text.length <= 2000) return { type: 'input', side, input: { type: 'text', text: i.text } }
    if (i.type === 'wheel') {
      const x = num(i.x, 0, 8192)
      const y = num(i.y, 0, 8192)
      const dy = num(i.dy, -100_000, 100_000)
      const dx = num(i.dx ?? 0, -100_000, 100_000)
      if (x === null || y === null || dy === null || dx === null) return null
      return { type: 'input', side, input: { type: 'wheel', x, y, dy, dx } }
    }
    if (i.type === 'back' || i.type === 'home') return { type: 'input', side, input: { type: i.type } }
  }
  return null
}

// ---- Plain words ----

export function phoneErrorText(kind: PhoneErrorKind, o: { app?: string; detail?: string; screen?: string; looked?: string[] } = {}): PhoneError {
  const app = o.app || 'the app'
  switch (kind) {
    case 'no-sdk':
      return {
        kind,
        title: 'The Android tools aren’t on this computer, so App Studio can’t start a phone.',
        detail: 'Install Android Studio (developer.android.com/studio) and open it once so it downloads the Android SDK and the emulator, then try again.'
      }
    case 'no-hypervisor':
      return {
        kind,
        title: 'This computer can’t run the Android emulator yet.',
        detail:
          'Turn on “Windows Hypervisor Platform” in Windows Features (search for “Turn Windows features on or off”), restart the computer, then try again.' +
          (o.detail ? `\n\n${o.detail}` : '')
      }
    case 'no-image':
      return {
        kind,
        title: 'There’s no Android system image to make a phone from.',
        detail: 'In Android Studio, open Tools › SDK Manager › SDK Platforms, tick “Show Package Details” and install an “Intel x86_64” or “Google APIs Intel x86_64” system image (Android 14 is a good choice), then try again.'
      }
    case 'boot':
      return { kind, title: 'The phone didn’t finish starting.', ...(o.detail ? { detail: o.detail } : {}) }
    case 'build':
      return { kind, title: `Your latest version of ${app} didn’t build.`, ...(o.detail ? { detail: o.detail } : {}) }
    case 'no-release':
      return {
        kind,
        title: `No released build of ${app} was found on this computer, so there’s nothing to show as “Before”.`,
        detail: `App Studio looks for the newest release APK or app bundle${o.looked?.length ? ` in:\n${o.looked.map((l) => `• ${l}`).join('\n')}` : '.'}${o.detail ? `\n\n${o.detail}` : ''}`
      }
    case 'install':
      return { kind, title: `${app} couldn’t be installed on the phone.`, ...(o.detail ? { detail: o.detail } : {}) }
    case 'launch':
      return { kind, title: `${app} didn’t open on the phone.`, ...(o.detail ? { detail: o.detail } : {}) }
    case 'screen':
      return { kind, title: o.detail || `It didn’t get to ${o.screen ?? 'the screen'}.` }
    case 'busy':
      return { kind, title: 'The phones are showing another project’s app.', detail: 'Close that review (or switch it to a web frame), then try again.' }
    case 'elsewhere':
      return { kind, title: 'This phone is open in another Evani.App.', detail: 'Close its review there (or switch it to a web frame), then try again.' }
    default:
      return { kind: 'other', title: o.detail || 'Something went wrong while getting the phone ready.' }
  }
}

export const SIGN_IN_NOTICE = 'The released version needs a sign-in. Sign in here once and this phone remembers it.'
