// Evani.Live Stream: which card draws and which card encodes (docs/concepts/evani-live-stream-experience.md,
// theme 3). Without Electron (tests/liveGpu.test.mjs, scripts/live-keeper-check.mjs):
//
//   - the encoder chain: the chosen card's encoder first (Automatic: the card that drives the shared
//     screen, so pictures needn't be copied between cards), then the other cards', then Windows' own
//     encoder, then the computer's processor; only encoders that worked at the tool check are in it.
//     While live, liveKeeperCore.ts walks down it when one stops working;
//   - Automatic names the card actually in use, and a card whose encoder stopped working is never
//     also called "best for this screen";
//   - the drawing card goes to the capture as ffmpeg's D3D11 device (DXGI's number, liveCardsCore.ts);
//     NVIDIA's encoder also gets its card number when there are two NVIDIA cards;
//   - the 3-second test: a test picture through the chosen encoder, nothing sent anywhere.

import { cardMemoryText } from '../shared/gpuPick'
import type { LiveEncodeTestView, LiveGpuPickRow, LiveGpuSettings, LiveGpuView } from '../shared/liveGpu'
import type { LiveCard } from './liveCardsCore'
import type { KeeperSwitch } from './liveKeeperCore'
import { ENCODER_LABEL, encoderArgs, type EncoderName } from './liveStreamCore'

export interface EncodeStep {
  id: string // 'card:<id>', 'enc:<encoder>' (a working encoder with no card listed), 'windows', 'cpu'
  encoder: EncoderName
  cardId?: string
  gpuIndex?: number // NVENC's -gpu, with two or more NVIDIA cards
  label: string // "RTX 4060 Ti (NVENC)", "Windows’ own encoder", "the computer’s processor (slower)"
}

export const ENCODER_WORD: Record<EncoderName, string> = { h264_nvenc: 'NVENC', h264_amf: 'AMF', h264_qsv: 'Quick Sync', h264_mf: 'Windows’ own encoder', libopenh264: 'the processor' }

export const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

// "NVIDIA GeForce RTX 4060 Ti" -> "RTX 4060 Ti"; "Intel(R) UHD Graphics 770" -> "UHD Graphics 770".
export function shortCardName(name: string): string {
  const n = String(name ?? '')
    .replace(/\((R|TM)\)/gi, '')
    .replace(/^\s*NVIDIA\s+(GeForce\s+)?/i, '')
    .replace(/^\s*Intel\s+/i, '')
    .replace(/^\s*AMD\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return n || String(name ?? '').trim() || 'graphics card'
}

export function cardEncoder(c: Pick<LiveCard, 'vendor'>): EncoderName | null {
  if (c.vendor === 'nvidia') return 'h264_nvenc'
  if (c.vendor === 'amd') return 'h264_amf'
  if (c.vendor === 'intel') return 'h264_qsv'
  return null
}

// The card that drives the shared screen (or the screen the shared window is on).
export function shareCardOf(cards: readonly LiveCard[], monitor: string | null): LiveCard | null {
  return (monitor ? cards.find((c) => c.monitors.includes(monitor)) : undefined) ?? cards.find((c) => c.monitors.length > 0) ?? cards[0] ?? null
}

function cardStep(c: LiveCard, cards: readonly LiveCard[], working: readonly EncoderName[]): EncodeStep | null {
  const enc = cardEncoder(c)
  if (!enc || !working.includes(enc)) return null
  const nvidias = cards.filter((x) => x.vendor === 'nvidia').length
  return { id: `card:${c.id}`, encoder: enc, cardId: c.id, ...(enc === 'h264_nvenc' && nvidias > 1 && c.cudaIndex !== undefined ? { gpuIndex: c.cudaIndex } : {}), label: `${shortCardName(c.name)} (${ENCODER_WORD[enc]})` }
}

const WINDOWS_STEP: EncodeStep = { id: 'windows', encoder: 'h264_mf', label: 'Windows’ own encoder' }
const CPU_STEP: EncodeStep = { id: 'cpu', encoder: 'libopenh264', label: 'the computer’s processor (slower)' }

// Every encoder the stream may use, in the order it tries them.
export function encodeChain(o: { choice: LiveGpuSettings['encode']; cards: readonly LiveCard[]; share: LiveCard | null; working: readonly EncoderName[] }): EncodeStep[] {
  const ordered = o.share ? [o.share, ...o.cards.filter((c) => c !== o.share)] : [...o.cards]
  const cardSteps = ordered.map((c) => cardStep(c, o.cards, o.working)).filter((s): s is EncodeStep => !!s)
  // A hardware encoder that works with no matching card listed (the card list couldn't be read).
  const covered = new Set(cardSteps.map((s) => s.encoder))
  const loose = (['h264_nvenc', 'h264_amf', 'h264_qsv'] as const)
    .filter((e) => o.working.includes(e) && !covered.has(e) && !o.cards.some((c) => cardEncoder(c) === e))
    .map((e): EncodeStep => ({ id: `enc:${e}`, encoder: e, label: `the ${ENCODER_LABEL[e]} card (${ENCODER_WORD[e]})` }))
  const all = [...cardSteps, ...loose, ...(o.working.includes('h264_mf') ? [WINDOWS_STEP] : []), ...(o.working.includes('libopenh264') ? [CPU_STEP] : [])]
  const want = o.choice === 'auto' ? null : o.choice === 'windows' || o.choice === 'cpu' ? o.choice : `card:${o.choice.slice(5)}`
  const first = want ? all.find((s) => s.id === want) : undefined
  return first ? [first, ...all.filter((s) => s !== first)] : all
}

export function drawCardOf(choice: LiveGpuSettings['draw'], cards: readonly LiveCard[], share: LiveCard | null): LiveCard | null {
  if (choice === 'auto') return share
  return cards.find((c) => c.id === choice.slice(5)) ?? share
}

// The capture's D3D11 device on the drawing card. DXGI's first card is ffmpeg's default anyway.
export function drawDeviceArgs(card: LiveCard | null): string[] {
  return card && card.dxgiIndex > 0 ? ['-init_hw_device', `d3d11va=draw:${card.dxgiIndex}`, '-filter_hw_device', 'draw'] : []
}

// What the encoder step adds after encoderArgs (NVIDIA's card number).
export const encoderStepArgs = (step: Pick<EncodeStep, 'gpuIndex'>): string[] => (step.gpuIndex !== undefined ? ['-gpu', String(step.gpuIndex)] : [])

const clock = (at: number) => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function switchWords(s: KeeperSwitch): string {
  return `${cap(s.from)} stopped encoding (${s.why}). Switched to ${s.to}; the stream kept going.`
}

export interface GpuViewInput {
  settings: LiveGpuSettings
  cards: readonly LiveCard[]
  share: LiveCard | null
  shareScreen: string | null // "Screen 1"
  screenNames: Record<string, string> // monitor handle -> "Screen 1"
  working: readonly EncoderName[]
  failed: readonly string[] // chain step ids that stopped working this stream
  current: EncodeStep | null // the encoder in use while live
  switches: readonly KeeperSwitch[]
  test: LiveEncodeTestView | null
  toolReady: boolean
}

export function gpuViewOf(o: GpuViewInput): LiveGpuView {
  const chain = encodeChain({ choice: o.settings.encode, cards: o.cards, share: o.share, working: o.working })
  const now = o.current ?? chain.find((s) => !o.failed.includes(s.id)) ?? null
  const drawCard = drawCardOf(o.settings.draw, o.cards, o.share)
  const stepOf = (c: LiveCard) => chain.find((s) => s.cardId === c.id) ?? null
  const failedCard = (c: LiveCard) => {
    const s = stepOf(c)
    return !!s && o.failed.includes(s.id)
  }
  const screensOf = (c: LiveCard) => c.monitors.map((m) => o.screenNames[m]).filter((x): x is string => !!x)
  const cards = o.cards.map((c) => {
    const s = stepOf(c)
    const roles: ('Drawing' | 'Encoding')[] = []
    if (drawCard === c) roles.push('Drawing')
    if (now?.cardId === c.id && !failedCard(c)) roles.push('Encoding')
    return { id: c.id, name: c.name, memory: cardMemoryText(c.memoryMb), screens: screensOf(c), shares: c === o.share, roles, failed: failedCard(c), encoder: s ? ENCODER_WORD[s.encoder] : null }
  })
  const shareShort = o.share ? shortCardName(o.share.name) : null
  const drawRows: LiveGpuPickRow[] = [
    { value: 'auto', title: 'Automatic', recommended: true, best: false, failed: false, sub: drawCard ? `Using the ${shortCardName(drawCard.name)} now: it drives ${o.shareScreen ?? 'the screen you share'}` : 'Uses the card that drives the screen you share' },
    ...o.cards.map((c) => {
      const scr = screensOf(c)
      return { value: `card:${c.id}`, title: c.name, best: c === o.share, failed: false, sub: scr.length ? `Drives ${scr.join(' and ')}` : 'Drives no screen' }
    })
  ]
  const encRows: LiveGpuPickRow[] = [
    {
      value: 'auto',
      title: 'Automatic',
      recommended: true,
      best: false,
      failed: false,
      sub: now ? `Using ${now.label} now${o.failed.length ? ' (the first choice stopped working)' : ''}` : 'No video encoder has worked here yet'
    },
    ...o.cards.map((c) => {
      const s = stepOf(c)
      const failed = failedCard(c)
      // "best for this screen" only on a card whose encoder works and hasn't stopped working
      return { value: `card:${c.id}`, title: c.name, failed, best: !!s && !failed && c === o.share, disabled: !s, sub: s ? `${ENCODER_WORD[s.encoder]} video encoder${failed ? ' · stopped working' : ''}` : 'Can’t encode video on this computer' }
    }),
    ...(o.working.includes('h264_mf') ? [{ value: 'windows', title: 'Windows’ own encoder', best: false, failed: o.failed.includes('windows'), sub: o.failed.includes('windows') ? 'Stopped working' : 'Works with any card; a little slower' }] : []),
    ...(o.working.includes('libopenh264') ? [{ value: 'cpu', title: 'The computer’s processor', best: false, failed: o.failed.includes('cpu'), sub: o.failed.includes('cpu') ? 'Stopped working' : 'The slowest; keeps the graphics cards free' }] : [])
  ]
  const last = o.switches[o.switches.length - 1] ?? null
  const parts = [`Drawing: ${drawCard ? shortCardName(drawCard.name) : 'Windows decides'}`, `Encoding: ${now ? cap(now.label) : 'not checked yet'}`]
  if (o.switches.length) parts.push(`switched ${o.switches.length === 1 ? 'once' : `${o.switches.length} times`} at ${clock(last!.at)}`)
  if (o.shareScreen) parts.push(`sharing ${o.shareScreen}`)
  if (drawCard && o.share && drawCard !== o.share) parts.push('pictures copied between cards (a little slower)')
  return {
    cards,
    sharing: o.shareScreen,
    draw: { choice: o.settings.draw, rows: drawRows },
    encode: { choice: o.settings.encode, rows: encRows },
    chain: chain.map((s) => ({ id: s.id, label: cap(s.label), state: o.failed.includes(s.id) ? 'failed' : s.id === now?.id ? 'now' : 'next' })),
    details: parts.join(' · '),
    switched: last ? switchWords(last) : null,
    test: o.test,
    note: !o.toolReady ? 'The streaming tool isn’t ready yet, so the encoders haven’t been checked.' : !o.cards.length ? (shareShort ? null : 'No graphics card was found: Windows’ own encoder or the processor makes the video.') : null
  }
}

// ---- The 3-second test: a test picture through the chosen encoder, thrown away ----

export const TEST_SECONDS = 3

export function encodeTestArgs(step: EncodeStep, o: { width: number; height: number; fps: number; kbps: number; seconds?: number }): string[] {
  const s = o.seconds ?? TEST_SECONDS
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats',
    '-f', 'lavfi', '-i', `testsrc2=size=${o.width}x${o.height}:rate=${o.fps}`,
    '-t', String(s),
    ...encoderArgs(step.encoder, { fps: o.fps, kbps: o.kbps, keyframeS: 2 }),
    ...encoderStepArgs(step),
    '-f', 'null', '-'
  ]
}

// The test's answer in plain words: how fast it could encode, against what the stream needs.
export function encodeTestResult(step: Pick<EncodeStep, 'label'>, r: { code: number; speed: number; frames: number }, fps: number): LiveEncodeTestView {
  if (r.code !== 0 || r.frames <= 0) return { state: 'failed', words: `${cap(step.label)} can’t encode video here. Pick another, or keep Automatic.` }
  const speed = Number.isFinite(r.speed) && r.speed > 0 ? r.speed : 0
  const can = Math.round(speed * fps)
  if (speed >= 1.2) return { state: 'smooth', words: `Smooth: ${cap(step.label)} can make about ${can} pictures a second, ${speed >= 10 ? Math.round(speed) : speed.toFixed(1)} times what your stream needs.` }
  return { state: 'slow', words: `It works, but only just: about ${can} pictures a second for a ${fps}-picture stream. 30 pictures a second or 720p is safer with this choice.` }
}
