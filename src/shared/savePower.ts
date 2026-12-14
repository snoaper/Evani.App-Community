// "Save power" (Settings › Computer & browser › Speed) and Evani.Live's "Save power while I'm live" (the owner, 22 Nov
// 2026: "Add a save power setting, and also and option in the Evani live that activates this when live on stream").
// Both off by default: nothing looks different until he switches one on.
//
// While it is on, the window (src/renderer/src/savePower.ts):
//   - holds every looping animation still (the mascot's breath and blink, the project pets and robots, the pulsing
//     dots and spinners; anything that repeats for ever). One-off animations (a card sliding in) still play, so
//     nothing is left half drawn.
//   - redraws a chat reply being typed SAVE_POWER_REDRAW_MS apart instead of every frame (chatStore.ts emitSoon).
// The main process works out whether it is on (src/main/savePower.ts) and tells every window when that changes:
// Save power itself, or the Live option while a stream is on air (liveStream.ts liveStreamOnAir), back off after it.

export interface SavePowerSettings {
  savePower?: boolean
  liveSavePower?: boolean
}

/** A reply being typed is redrawn this far apart while Save power is on (otherwise once a frame). */
export const SAVE_POWER_REDRAW_MS = 250

export function savePowerActive(settings: SavePowerSettings | null | undefined, onAir: boolean): boolean {
  return settings?.savePower === true || (settings?.liveSavePower === true && onAir)
}

/** Why it is on, for the window's words: by its own switch, or only while live. */
export function savePowerReason(settings: SavePowerSettings | null | undefined, onAir: boolean): 'setting' | 'live' | null {
  if (settings?.savePower === true) return 'setting'
  if (settings?.liveSavePower === true && onAir) return 'live'
  return null
}
