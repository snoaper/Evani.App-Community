// Evani.Live's sound mixer in the stream's ffmpeg, without Electron (liveStreamCore.ts builds it into
// the stream's command; liveStream.ts sends the changes while live; tests/liveMixer.test.mjs and
// scripts/live-mixer-check.mjs measure it). Design: docs/live-audio-mixer-zoom.md.
//
//   - each sound's own volume filter (volume@desk, volume@mic, volume@music): muted = 0;
//   - ducking: the microphone (after its volume and mute) keys a gate that makes a clean 0/1
//     "talking" signal; a sidechain compressor on the desktop sound, keyed by it, dips the desktop by
//     exactly the set amount, with the set attack and release. Off is an exact x1.0;
//   - every change while live is one line on ffmpeg's input (one line is taken every 0.1 s).

import { DEFAULT_MIXER, channelGain, cleanVolume, type DuckSettings, type LiveMixer } from '../shared/liveMixer'

export const DESK_VOLUME = 'volume@desk'
export const MIC_VOLUME = 'volume@mic'
export const MUSIC_VOLUME = 'volume@music'
export const TALK_GATE = 'sidechaingate@talk'
export const DUCK_COMP = 'sidechaincompress@duck'
export const MUSIC_DUCK_COMP = 'sidechaincompress@duckm' // the soundtrack's own dip (DuckSettings.music)

const AFMT = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo'
const f = (n: number, d = 6): string => String(Math.round(n * 10 ** d) / 10 ** d)

// ---- Ducking ----

// The compressor's threshold on the 0/1 "talking" signal: the dip is (level - threshold) x (1 - 1/ratio)
// with level 0 dB while talking, so ratio = 45 / (45 - amount) gives exactly `amount`.
export const DUCK_FLOOR_DB = -45
// The gate that turns the microphone into "talking or not": RMS over ~10 ms, so a click doesn't count.
export const TALK_ATTACK_MS = 10
export const TALK_RELEASE_MS = 50
// sidechaincompress's envelope: attack/release coefficient 1 / (ms x rate / 4000), i.e. a time constant
// of a quarter of the value it is given (measured: scripts/live-mixer-check.mjs).
const ENV_PER_MS = 4

export interface DuckParams {
  gate: number // the talking threshold, linear (0..1)
  threshold: number // the compressor's threshold, linear
  ratio: number
  attack: number // the compressor's attack value (ms)
  release: number // the compressor's release value (ms)
}

// What the gate and the compressor are set to. Off: threshold 1 and ratio 1 (the "talking" signal never
// goes above 1, so the gain stays exactly 1).
export function duckParams(d: DuckSettings): DuckParams {
  const gate = Math.pow(10, Math.min(-10, Math.max(-60, d.threshold)) / 20)
  if (!d.on) return { gate, threshold: 1, ratio: 1, attack: 20, release: 250 }
  const A = Math.min(40, Math.max(3, d.amount))
  const k = A / -DUCK_FLOOR_DB // 1 - 1/ratio
  const ratio = 1 / (1 - k)
  // attack: within 1 dB of the full dip. The envelope rises as 1 - e^(-t/tau) towards 0 dB; the dip is
  // within 1 dB once it is above floor + (A - 1)/k dB.
  const within = Math.pow(10, (DUCK_FLOOR_DB + (A - 1) / k) / 20)
  const attackTaus = -Math.log(1 - within)
  // release: back within 1 dB of full. The envelope falls as e^(-t/tau) (8.686 dB per tau) and the dip is
  // under 1 dB once it is below floor + 1/k dB. The gate's own release comes first.
  const releaseTaus = -(DUCK_FLOOR_DB + 1 / k) / 8.686
  const releaseMs = Math.max(20, d.release - TALK_RELEASE_MS)
  return {
    gate,
    threshold: Math.pow(10, DUCK_FLOOR_DB / 20),
    ratio,
    attack: Math.max(0.1, (ENV_PER_MS * Math.max(1, d.attack - TALK_ATTACK_MS)) / attackTaus),
    release: Math.max(1, (ENV_PER_MS * releaseMs) / releaseTaus)
  }
}

// The soundtrack's dip: the same settings, on when its own switch is.
export const musicDuckParams = (d: DuckSettings): DuckParams => duckParams({ ...d, on: d.music === true })

const gateFilter = (p: DuckParams) => `${TALK_GATE}=threshold=${f(p.gate)}:ratio=9000:range=0:knee=1:attack=${TALK_ATTACK_MS}:release=${TALK_RELEASE_MS}:detection=rms:link=maximum`
const compFilter = (p: DuckParams, name = DUCK_COMP) => `${name}=threshold=${f(p.threshold)}:ratio=${f(p.ratio)}:knee=1:attack=${f(p.attack, 3)}:release=${f(p.release, 3)}:detection=peak:link=maximum:makeup=1`

// ---- The audio graph ----

export interface MixerInputs {
  desktop: number | null // the input's index, or null when there is none
  mic: number | null
  music: number | null
}

// The filter chains for the mixer's sounds. Labels: the desktop's, the mic's and the music's own final
// label (given), plus the internal ones (dk_pre, mic_sc, talk_*). Returns the chains, in no special order.
export function mixerChains(m: LiveMixer, at: MixerInputs, labels: { desktop: string; mic: string; music: string }): string[] {
  const out: string[] = []
  // the microphone keys a dip on the desktop sound and on the soundtrack (each with its own switch,
  // set while live; off is an exact x1.0): a key is built for each that is there
  const duck = at.desktop !== null && at.mic !== null
  const duckMusic = at.music !== null && at.mic !== null
  if (at.desktop !== null) {
    const pre = `[${at.desktop}:a]${AFMT},${DESK_VOLUME}=volume=${f(channelGain(m.desktop), 4)}`
    if (duck) {
      out.push(`${pre}[dk_pre]`)
      out.push(`[dk_pre][talk_key]${compFilter(duckParams(m.duck))}[${labels.desktop}]`)
    } else out.push(`${pre}[${labels.desktop}]`)
  }
  if (at.mic !== null) {
    const pre = `[${at.mic}:a]${AFMT},${MIC_VOLUME}=volume=${f(channelGain(m.mic), 4)}`
    if (duck || duckMusic) {
      out.push(`${pre},asplit=2[${labels.mic}][mic_sc]`)
      // the gate reads pure digital silence (a muted mic) as open: a 1e-5 floor keeps it shut
      out.push(`[mic_sc]dcshift=shift=0.00001[talk_sc]`)
      out.push(`aevalsrc=exprs=1|1:s=48000:c=stereo,aformat=sample_fmts=fltp:channel_layouts=stereo[talk_one]`)
      const key = duck && duckMusic ? 'talk_all' : duck ? 'talk_key' : 'talk_km'
      out.push(`[talk_one][talk_sc]${gateFilter(duckParams(m.duck))}[${key}]`)
      if (duck && duckMusic) out.push(`[talk_all]asplit=2[talk_key][talk_km]`)
    } else out.push(`${pre}[${labels.mic}]`)
  }
  if (at.music !== null) {
    const pre = `[${at.music}:a]${AFMT},${MUSIC_VOLUME}=volume=${f(cleanVolume(m.music.volume), 4)}`
    if (duckMusic) {
      out.push(`${pre}[mu_pre]`)
      out.push(`[mu_pre][talk_km]${compFilter(musicDuckParams(m.duck), MUSIC_DUCK_COMP)}[${labels.music}]`)
    } else out.push(`${pre}[${labels.music}]`)
  }
  return out
}

// ---- Changes while live ----

export interface MixerPresent {
  desktop: boolean
  mic: boolean
  music: boolean
}

const cmd = (target: string, option: string, value: string) => `c${target} -1 ${option} ${value}\n`

// The lines for ffmpeg's input that take the running stream from `prev` to `next`. Only what changed,
// and only for the filters the stream has.
export function mixerCommands(prev: LiveMixer, next: LiveMixer, has: MixerPresent): string {
  const lines: string[] = []
  const vol = (target: string, a: number, b: number) => {
    if (a !== b) lines.push(cmd(target, 'volume', f(b, 4)))
  }
  if (has.desktop) vol(DESK_VOLUME, channelGain(prev.desktop), channelGain(next.desktop))
  if (has.mic) vol(MIC_VOLUME, channelGain(prev.mic), channelGain(next.mic))
  if (has.music) vol(MUSIC_VOLUME, cleanVolume(prev.music.volume), cleanVolume(next.music.volume))
  // turning on: the times and the ratio first, the threshold last (it is what starts the dip);
  // turning off: the threshold first (it ends the dip at once)
  const compLines = (name: string, a: DuckParams, b: DuckParams) => {
    const comp: string[] = []
    if (a.ratio !== b.ratio) comp.push(cmd(name, 'ratio', f(b.ratio)))
    if (a.attack !== b.attack) comp.push(cmd(name, 'attack', f(b.attack, 3)))
    if (a.release !== b.release) comp.push(cmd(name, 'release', f(b.release, 3)))
    const th = a.threshold !== b.threshold ? [cmd(name, 'threshold', f(b.threshold))] : []
    lines.push(...(b.threshold < a.threshold ? [...comp, ...th] : [...th, ...comp]))
  }
  const gateA = duckParams(prev.duck).gate
  const gateB = duckParams(next.duck).gate
  if (has.mic && (has.desktop || has.music) && gateA !== gateB) lines.push(cmd(TALK_GATE, 'threshold', f(gateB)))
  if (has.desktop && has.mic) compLines(DUCK_COMP, duckParams(prev.duck), duckParams(next.duck))
  if (has.music && has.mic) compLines(MUSIC_DUCK_COMP, musicDuckParams(prev.duck), musicDuckParams(next.duck))
  return lines.join('')
}

// The mixer the stream starts with: the saved one, or the defaults.
export const mixerOf = (m: LiveMixer | null | undefined): LiveMixer => m ?? DEFAULT_MIXER

// ---- The intro video goes over everything ----
//
// While the intro plays it is the only sound on the stream (owner 2026-11-19: "if the intro video is
// playing it supersedes everything else"): the desktop sound and the microphone are muted and the
// soundtrack is silent. The saved mixer is never changed, so the levels come straight back when it ends.
export function introHush(m: LiveMixer): LiveMixer {
  return { ...m, desktop: { ...m.desktop, muted: true }, mic: { ...m.mic, muted: true }, music: { ...m.music, volume: 0 } }
}

// The mixer the stream should have now: hushed while the intro plays, else the saved one.
export const mixerNow = (m: LiveMixer, introPlaying: boolean): LiveMixer => (introPlaying ? introHush(m) : m)
