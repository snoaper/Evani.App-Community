// Live Stream's sound, without Electron (liveStream.ts uses it; tests/liveSound.test.mjs).
//
//   - soundPlan: what a stream opens for "Desktop sound" and "Microphone". This PC's sound goes
//     through the helper (liveHelperCore.ts) as two pipes that always exist while live: a pipe
//     that is switched off carries silence and keeps its device closed, so ticking a box while
//     live switches it on in the running stream. A phone's microphone (over USB) is its own pipe
//     and can only change when the stream starts again.
//   - liveSoundChanges: what a settings change does to a running stream.
//   - soundWarnings: the lines the Live tab shows when a sound that is on isn't being heard
//     (a microphone that failed to open, is muted, or isn't there), never a silent failure.

import type { AudioState } from './liveHelperCore'

export interface SoundSettings {
  desktopAudio: boolean
  mic: boolean
  micId: string | null // null: Windows' default microphone; "phone:<serial>": a phone's
}

export type MicPlan = { kind: 'pc'; on: boolean; device: string } | { kind: 'phone'; id: string }
export interface SoundPlan {
  desktop: { on: boolean } // what the computer plays (loopback); off = silence
  mic: MicPlan
}

export function soundPlan(s: SoundSettings, isPhone: (id: string) => boolean): SoundPlan {
  const id = s.micId ?? ''
  const phone = id !== '' && isPhone(id)
  return {
    desktop: { on: s.desktopAudio === true },
    mic: s.mic && phone ? { kind: 'phone', id } : { kind: 'pc', on: s.mic === true, device: phone ? '' : id }
  }
}

export interface SoundOp {
  sound: 'desktop' | 'mic'
  on: boolean
  device: string
}

// The changes to send to the running stream's helper, and whether something can only change when
// the stream starts again (a phone's microphone in or out).
export function liveSoundChanges(now: SoundPlan, next: SoundSettings, isPhone: (id: string) => boolean): { ops: SoundOp[]; plan: SoundPlan; later: boolean } {
  const want = soundPlan(next, isPhone)
  const ops: SoundOp[] = []
  const desktop = want.desktop.on !== now.desktop.on ? want.desktop : now.desktop
  if (desktop !== now.desktop) ops.push({ sound: 'desktop', on: desktop.on, device: '' })
  let mic = now.mic
  let later = false
  if (now.mic.kind === 'phone' || want.mic.kind === 'phone') {
    later = now.mic.kind !== want.mic.kind || (now.mic.kind === 'phone' && want.mic.kind === 'phone' && now.mic.id !== want.mic.id)
    // a phone picked while this PC's microphone is in the stream: the PC's microphone goes quiet
    // until the stream starts again (never the wrong microphone on air)
    if (now.mic.kind === 'pc' && want.mic.kind === 'phone' && now.mic.on) {
      mic = { kind: 'pc', on: false, device: now.mic.device }
      ops.push({ sound: 'mic', on: false, device: now.mic.device })
    }
  } else if (now.mic.kind === 'pc' && want.mic.kind === 'pc' && (want.mic.on !== now.mic.on || want.mic.device !== now.mic.device)) {
    mic = want.mic
    ops.push({ sound: 'mic', on: want.mic.on, device: want.mic.device })
  }
  return { ops, plan: { desktop, mic }, later }
}

// What the Live tab says about a change applied while live.
export function soundChangeWords(ops: SoundOp[], later: boolean): string {
  const words: string[] = []
  for (const o of ops) {
    if (o.sound === 'desktop') words.push(o.on ? 'Desktop sound is on in the stream now.' : 'Desktop sound is off in the stream now.')
    else words.push(o.on ? 'The microphone change is live now.' : 'The microphone is off in the stream now.')
  }
  if (later) words.push('A phone’s microphone joins or leaves the stream when you next go live.')
  return words.join(' ')
}

// ---- Watching the sound while live ----

export const SOUND_FAILED_MS = 3000 // a sound that failed for this long gets a warning
export const MIC_SILENT_MS = 60_000 // a microphone sending pure silence for this long
const SILENT_PEAK = 0.00005 // below any real microphone's hiss

export interface SoundWatch {
  failedSince: Record<string, number> // pipe → when it was first seen failing
  silentSince: Record<string, number> // pipe → when its silence began
}
export const newSoundWatch = (): SoundWatch => ({ failedSince: {}, silentSince: {} })

const short = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// The warnings for the sounds that are on, from the helper's latest state (one look every ~2 s).
export function soundWarnings(states: AudioState[], now: number, watch: SoundWatch): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const a of states) {
    seen.add(a.pipe)
    const mic = a.kind === 'mic'
    if (!a.on || a.state === 'off' || a.ended) {
      delete watch.failedSince[a.pipe]
      delete watch.silentSince[a.pipe]
      continue
    }
    if (a.state === 'failed') {
      const since = (watch.failedSince[a.pipe] ??= now)
      delete watch.silentSince[a.pipe]
      if (now - since >= SOUND_FAILED_MS) {
        const why = a.error ? `: ${short(a.error)}` : ''
        out.push(mic ? `The microphone isn’t being picked up${why}. Check it’s plugged in, or pick another microphone.` : `The computer’s sound isn’t being picked up${why}.`)
      }
      continue
    }
    delete watch.failedSince[a.pipe]
    if (!mic || a.state !== 'capturing') continue
    if (a.muted) out.push('Your microphone is muted in Windows, so the stream can’t hear you.')
    else if (a.fallback) out.push('Your chosen microphone isn’t connected, so the stream is using this PC’s default microphone.')
    if (a.peak < SILENT_PEAK) {
      const since = (watch.silentSince[a.pipe] ??= now)
      if (!a.muted && now - since >= MIC_SILENT_MS) out.push('The microphone has sent only silence for a minute. Is it muted or turned all the way down?')
    } else delete watch.silentSince[a.pipe]
  }
  for (const k of Object.keys(watch.failedSince)) if (!seen.has(k)) delete watch.failedSince[k]
  for (const k of Object.keys(watch.silentSince)) if (!seen.has(k)) delete watch.silentSince[k]
  return out
}
