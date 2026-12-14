// EVANI AI's sounds: a short chime (Web Audio, no files). Her spoken replies are
// in tts.ts.

let audio: AudioContext | null = null

function tone(ctx: AudioContext, freq: number, start: number, length: number, volume = 0.12): void {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.value = freq
  gain.gain.setValueAtTime(0, start)
  gain.gain.linearRampToValueAtTime(volume, start + 0.015)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length)
  osc.connect(gain).connect(ctx.destination)
  osc.start(start)
  osc.stop(start + length + 0.02)
}

export function chime(kind: 'wake' | 'done' | 'cancel'): void {
  try {
    audio ??= new AudioContext()
    const t = audio.currentTime + 0.01
    if (kind === 'wake') {
      tone(audio, 660, t, 0.12)
      tone(audio, 990, t + 0.09, 0.16)
    } else if (kind === 'done') {
      tone(audio, 880, t, 0.1, 0.08)
      tone(audio, 1320, t + 0.07, 0.14, 0.08)
    } else {
      tone(audio, 520, t, 0.12, 0.08)
      tone(audio, 390, t + 0.1, 0.18, 0.08)
    }
  } catch {
    // No audio output: nothing to play.
  }
}
