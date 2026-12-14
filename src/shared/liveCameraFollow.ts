// Which camera the stream shows: one camera for every scene (src/main/liveStream.ts).
//
// Each scene keeps its own camera spot (on or off, where it sits, how big), but which camera fills it
// is one choice: Computer Setup › Camera, for every project on this computer. A camera picked for this
// stream in the Live Studio (its Camera arrow, a camera hotkey, the Layout panel) goes into every scene
// of that project until the stream ends, when Computer Setup's comes back.
//
// Why (2026-12-08): Computer Setup said "HP Display Camera", but each scene still carried the camera it
// was made with (a phone's lens, the phone's Windows Virtual Camera). Going live on the "Screen only"
// scene sent the phone's virtual camera, which gave no picture at all, and switching scenes switched
// cameras behind the owner's back. Computer Setup's choice only reached the scene on show, and only in
// the save that changed it.
//
// Pure, shared with the renderer (tests/liveCameraFollow.test.mjs).

import type { LiveScene } from './liveLayout'

// Every scene's camera spot set to this camera; the spot's on/off, place and size stay per scene.
// Returns the same array when nothing changes.
export function scenesWithCamera(scenes: readonly LiveScene[], cameraId: string | null): { scenes: LiveScene[]; changed: boolean } {
  if (!cameraId) return { scenes: scenes as LiveScene[], changed: false }
  let changed = false
  const out = scenes.map((sc) => {
    if (sc.layout.camera.sourceId === cameraId) return sc
    changed = true
    return { ...sc, layout: { ...sc.layout, camera: { ...sc.layout.camera, sourceId: cameraId } } }
  })
  return { scenes: changed ? out : (scenes as LiveScene[]), changed }
}

// The camera a project's scenes follow: this stream's own pick, else Computer Setup's. null: neither
// is set (each scene keeps what it has).
export function followedCamera(o: { streamPick: string | null | undefined; computer: string | null | undefined }): string | null {
  return o.streamPick || o.computer || null
}

// Computer Setup's settings and what happens to a running stream when each one changes. Shown to the
// owner under Computer Setup and checked by tests, so the words and the wiring never drift apart.
//   live: changes the stream on air at once (no restart)
//   blink: changes the stream on air with a one or two second restart of the picture to the same broadcast
//   next: kept, and used from the next stream
export type LiveApply = 'live' | 'blink' | 'next'
export const COMPUTER_SETTING_APPLY: Readonly<Record<string, { name: string; apply: LiveApply }>> = {
  cameraId: { name: 'Camera', apply: 'live' },
  micId: { name: 'Microphone', apply: 'live' },
  desktopAudio: { name: 'Desktop audio', apply: 'live' },
  hiddenCameras: { name: 'Hidden cameras', apply: 'live' },
  cam: { name: 'Phone camera settings', apply: 'live' },
  bitrateKbps: { name: 'Bitrate', apply: 'blink' },
  gpu: { name: 'Drawing and encoder cards', apply: 'next' },
  strip: { name: 'Dynamic screen', apply: 'next' },
  screenSize: { name: 'Screen size', apply: 'next' }
  // (linkProcess: only kept for when Evani.Link can take over the encoding; it changes nothing yet)
}

const listWords = (names: readonly string[]): string => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

// The one line Computer Setup shows while live: which settings change the stream on air and which wait.
export function liveApplyWords(): string {
  const of = (a: LiveApply) => Object.values(COMPUTER_SETTING_APPLY).filter((x) => x.apply === a).map((x) => x.name)
  const lower = (names: string[]) => names.map((n, i) => (i === 0 ? n : n.toLowerCase()))
  return `While you’re live: ${listWords(lower(of('live')))} change the stream at once; the ${of('blink').map((n) => n.toLowerCase()).join(', ')} with a blink of a second or two; ${listWords(of('next').map((n) => n.toLowerCase()))} from the next stream.`
}

// The plain line Computer Setup shows while live: which of the changed settings wait for the next stream.
export function nextStreamWords(changed: readonly string[]): string {
  const names = changed.map((k) => COMPUTER_SETTING_APPLY[k]).filter((x) => x && x.apply === 'next').map((x) => x.name)
  if (!names.length) return ''
  return `${listWords(names)} ${names.length === 1 ? 'applies' : 'apply'} from the next stream.`
}
