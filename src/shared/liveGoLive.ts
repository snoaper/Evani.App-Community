// Evani.Live Stream's step-by-step setup and its one health word (docs/concepts/evani-live-stream-experience.md,
// theme 1; the clickable mock-up .evani/tmp/concept-evani-live/index.html, screen 1). What the window
// (LiveStreamPanel.tsx) and the main side (liveStream.ts) share:
//
//   - the four steps: What to share, Banner, Live numbers, Go live;
//   - the Get ready checklist: each line a tick, or one plain sentence and a Fix button, and Go live
//     only when every line that must be ready is;
//   - the health word while live: Excellent, Good, Poor, Source lost, Reconnecting, Offline. It always
//     names the worst thing wrong right now: the connection first, then a closed shared window
//     (amber, never green). The Be right back words appear once, on the card itself: never in the
//     sentence next to the word.
// Pure: no Electron, no React (tests/liveGoLive.test.mjs).

import type { LiveLatency, LiveView } from './liveStream'
import { isCameraSourceId } from './phoneCam'
import { POOR_AT } from './liveBitrate'

export type LiveStep = 'share' | 'banner' | 'numbers' | 'golive'
export const LIVE_STEPS: readonly { id: LiveStep; label: string }[] = [
  { id: 'share', label: 'What to share' },
  { id: 'banner', label: 'Banner' },
  { id: 'numbers', label: 'Live numbers' },
  { id: 'golive', label: 'Go live' }
]
export const isLiveStep = (s: unknown): s is LiveStep => LIVE_STEPS.some((x) => x.id === s)

// ---- Get ready ----

export type ReadyState = 'ok' | 'bad' | 'run' | 'info'
export type ReadyFix = 'share' | 'camera' | 'download' | 'checkTool' | 'youtube' | 'signIn' | 'details' | 'wholeScreen'

// The screen "Use whole screen instead" switches to: the main one (else the first).
export const wholeScreenId = (v: Pick<LiveView, 'sources'>): string | null => (v.sources.find((s) => s.kind === 'screen' && s.primary) ?? v.sources.find((s) => s.kind === 'screen'))?.id ?? null
export interface ReadyCheck {
  id: 'share' | 'camera' | 'mic' | 'youtube' | 'tool' | 'quality'
  name: string
  state: ReadyState // info: says something, never holds Go live back
  words: string
  fix?: { label: string; action: ReadyFix }
}

const KBPS = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 })

export function readyChecks(v: LiveView): ReadyCheck[] {
  const out: ReadyCheck[] = []
  const src = v.sourceId ? v.sources.find((s) => s.id === v.sourceId) : undefined
  const cam = v.scene?.layout.camera
  const camOn = !!cam?.on && !!cam.sourceId
  const camTitle = (id: string) => v.camera?.choices.find((c) => c.id === id)?.title ?? v.scene?.cameras.find((c) => c.id === id)?.title ?? null
  if (v.sourceId && isCameraSourceId(v.sourceId)) out.push({ id: 'share', name: 'What to share', state: camTitle(v.sourceId) ? 'ok' : 'bad', words: camTitle(v.sourceId) ?? 'The camera you picked isn’t plugged in.', ...(camTitle(v.sourceId) ? {} : { fix: { label: 'Pick something', action: 'share' as const } }) })
  else if (v.sourceId && (src || v.sourceId === 'test:bars' || !v.sources.length)) out.push({ id: 'share', name: 'What to share', state: 'ok', words: src ? src.title : v.sourceId === 'test:bars' ? 'The test picture (colour bars)' : 'Picked' })
  // A picked window that is gone (closed, or from before a restart: windows get new numbers) never
  // leaves Go live dead-ended: one click shares the whole screen instead and goes on to Go live.
  else if (v.sourceId)
    out.push({
      id: 'share',
      name: 'What to share',
      state: 'bad',
      words: 'The window you picked has closed (a window picked before a restart doesn’t come back).',
      fix: wholeScreenId(v) ? { label: 'Use whole screen instead', action: 'wholeScreen' } : { label: 'Pick something', action: 'share' }
    })
  else if (camOn) out.push({ id: 'share', name: 'What to share', state: 'ok', words: 'Your camera, filling the picture' })
  else out.push({ id: 'share', name: 'What to share', state: 'bad', words: 'Nothing picked yet.', fix: { label: 'Pick something', action: 'share' } })
  if (camOn) {
    const c = v.scene?.cameras.find((x) => x.id === cam!.sourceId)
    out.push(c ? { id: 'camera', name: 'Camera', state: 'ok', words: c.title } : { id: 'camera', name: 'Camera', state: 'bad', words: 'The camera isn’t plugged in.', fix: { label: 'Check the camera', action: 'camera' } })
  }
  const warn = (v.soundWarnings ?? []).find((w) => /microphone/i.test(w))
  if (!v.settings.mic) out.push({ id: 'mic', name: 'Microphone', state: 'info', words: 'Off: viewers won’t hear you.' })
  else if (warn) out.push({ id: 'mic', name: 'Microphone', state: 'bad', words: warn, fix: { label: 'Pick another', action: 'details' } })
  else {
    const m = v.settings.micId ? v.mics.find((x) => x.id === v.settings.micId) : (v.mics.find((x) => /\(default\)/.test(x.name)) ?? v.mics[0])
    out.push({ id: 'mic', name: 'Microphone', state: 'ok', words: m ? m.name : 'The default microphone' })
  }
  const y = v.youtube
  // Google refused the saved sign-in (ran out or withdrawn): it still looks signed in, so say so plainly.
  if (y.signedIn && y.expired) out.push(y.busy ? { id: 'youtube', name: 'YouTube', state: 'run', words: 'Signing in…' } : { id: 'youtube', name: 'YouTube', state: 'bad', words: 'The sign-in has run out.', fix: { label: 'Sign in again', action: 'signIn' } })
  else if (y.signedIn) out.push({ id: 'youtube', name: 'YouTube', state: 'ok', words: y.channel ? `Signed in as ${y.channel}` : 'Signed in' })
  else if (y.busy) out.push({ id: 'youtube', name: 'YouTube', state: 'run', words: 'Signing in…' })
  else if (y.hasClient) out.push({ id: 'youtube', name: 'YouTube', state: 'bad', words: 'Not signed in yet.', fix: { label: 'Sign in', action: 'signIn' } })
  else out.push({ id: 'youtube', name: 'YouTube', state: 'bad', words: 'Not set up yet: sign in with Google once.', fix: { label: 'Set up', action: 'youtube' } })
  const t = v.tool
  if (t.state === 'ready') out.push({ id: 'tool', name: 'Streaming tool', state: 'ok', words: 'Ready' })
  else if (t.state === 'downloading') out.push({ id: 'tool', name: 'Streaming tool', state: 'run', words: `Downloading… ${Math.round((t.progress ?? 0) * 100)}%` })
  else if (t.state === 'checking') out.push({ id: 'tool', name: 'Streaming tool', state: 'run', words: 'Checking…' })
  else if (t.state === 'missing') out.push({ id: 'tool', name: 'Streaming tool', state: 'bad', words: 'Not downloaded yet.', fix: { label: 'Download (about 90 MB)', action: 'download' } })
  else out.push({ id: 'tool', name: 'Streaming tool', state: 'bad', words: t.note || 'It didn’t pass its check.', fix: { label: 'Check again', action: 'checkTool' } })
  const s = v.settings
  out.push({ id: 'quality', name: 'Quality', state: 'info', words: `${s.height}p, ${s.fps} pictures a second, ${KBPS.format(s.kbps)} kbps. Change the size in the Dynamic screen streaming row.` })
  return out
}

// Go live is pressed only when every line that must be ready is.
export const readyToGo = (checks: readonly ReadyCheck[]): boolean => checks.every((c) => c.state === 'ok' || c.state === 'info')

// ---- Source lost: what the viewers see and what the owner can do ----

export interface LiveLostView {
  what: 'window' | 'screen' | 'camera' | 'network' // network: another PC's screen through Evani.Link
  headline: string // "The window you were sharing closed."
  shows: 'card' | 'last' // viewers see the Be right back card, or the last picture greyed out
  canLast: boolean // a last picture is kept to show instead
  since: number
}

export function lostHeadline(what: LiveLostView['what']): string {
  if (what === 'camera') return 'The camera you were sharing stopped.'
  if (what === 'network') return 'The other PC stopped sending. Source lost, reconnecting…'
  if (what === 'screen') return 'The screen you were sharing went away.'
  return 'The window you were sharing closed.'
}

// The line under it: what viewers see right now (the card's own words are on the card).
export const lostShows = (l: Pick<LiveLostView, 'shows'>): string => (l.shows === 'last' ? 'Viewers see the last picture, greyed out, so it doesn’t look broken.' : 'Viewers see the card in the preview instead, so it doesn’t look broken.')

// ---- The health word ----

export type HealthWord = 'Excellent' | 'Good' | 'Poor' | 'Source lost' | 'Reconnecting' | 'Offline'
export type HealthTone = 'good' | 'ok' | 'warn' | 'bad'

export interface HealthInput {
  phase: LiveView['phase']
  keeper: { mode: 'running' | 'reconnecting' | 'verifying' | 'offline'; tryN: number; of: number; waitS: number } | null
  lost: Pick<LiveLostView, 'shows'> | null
  dropPct: number | null // pictures dropped over the last ~10 s, in %
  sendRatio: number | null // the bitrate sent against the target, last ~10 s
  youtube: string | null // YouTube's own word: good, ok, bad, noData
  latency: LiveLatency
  said: string | null // a recent "Back live…" (shown in front of the sentence for a minute)
  restarting?: string | null // a planned restart for a new size or bitrate is under way ("Changing to 720p30…")
  // The stream goes out slower than real time (liveBitrate.ts fallingBehind): its share of real time
  // and the sentence that says so and what bitrate fits. Named before "your internet is struggling".
  behind?: { realtime: number; say: string } | null
}

export interface LiveHealthView {
  word: HealthWord
  tone: HealthTone
  say: string
  details: string // the numbers, for the curious
  notice: string | null // a recent switch ("…stopped encoding. Switched to …; the stream kept going.")
}

const SEE: Record<LiveLatency, string> = { ultraLow: 'about 3 to 5 seconds', low: 'about 8 to 10 seconds', normal: 'about 15 to 30 seconds' }

export const HEALTH_TONE: Record<HealthWord, HealthTone> = { Excellent: 'good', Good: 'ok', Poor: 'warn', 'Source lost': 'warn', Reconnecting: 'warn', Offline: 'bad' }

// The one word and its sentence. The connection comes first, then the internet, then what's shared.
export function healthOf(i: HealthInput): { word: HealthWord; tone: HealthTone; say: string } {
  const out = (word: HealthWord, say: string) => ({ word, tone: HEALTH_TONE[word], say })
  if (i.phase !== 'live' || i.keeper?.mode === 'offline') return out('Offline', 'Not sending.')
  const k = i.keeper
  if (i.restarting) return out('Reconnecting', `${i.restarting} Viewers see a blink of a second or two; their link stays the same.`)
  if (k?.mode === 'reconnecting') return out('Reconnecting', `Connection lost. Trying again${k.waitS ? ` in ${k.waitS} s` : ''} (try ${k.tryN} of ${k.of}). Your viewers’ link stays the same.`)
  if (k?.mode === 'verifying') return out('Reconnecting', 'Connected again. Checking with YouTube that viewers can see you…')
  const pre = i.said ? `${i.said} ` : ''
  const b = i.behind ?? null
  const lostToo = i.lost ? ` The shared window is also closed: viewers see ${i.lost.shows === 'last' ? 'the last picture' : 'the card in the preview'}.` : ''
  if (b && (b.realtime < POOR_AT || i.youtube === 'bad')) return out('Poor', `${pre}${b.say}${lostToo}`)
  const poor = (i.dropPct !== null && i.dropPct > 2) || i.youtube === 'bad' || (i.sendRatio !== null && i.sendRatio < 0.6)
  if (poor) return out('Poor', `${pre}Your internet is struggling: some pictures aren’t getting through.${i.lost ? ` The shared window is also closed: viewers see ${i.lost.shows === 'last' ? 'the last picture' : 'the card in the preview'}.` : ''}`)
  if (i.lost) return out('Source lost', `${pre}${i.lost.shows === 'last' ? 'Still live. Pick something to share when you’re ready.' : 'Still live. Nothing is being shared right now.'}`)
  if (b) return out('Good', `${pre}${b.say}`)
  const good = (i.dropPct !== null && i.dropPct > 0.5) || i.youtube === 'ok' || (i.sendRatio !== null && i.sendRatio < 0.9)
  if (good) return out('Good', `${pre}A few small hiccups, nothing viewers will notice.`)
  return out('Excellent', `${pre}Everything’s smooth. Viewers see you ${SEE[i.latency]} later.`)
}

// The preview while live: the LIVE tag and the banner stay while the stream is still live (a Be
// right back card replaces only the shared picture); no LIVE tag while reconnecting or offline.
export function stageMarks(v: { phase: LiveView['phase']; health?: Pick<LiveHealthView, 'word'> | null; lost?: Pick<LiveLostView, 'shows'> | null }): { liveTag: boolean; brb: boolean; greyed: boolean } {
  const live = v.phase === 'live' && !!v.health && v.health.word !== 'Reconnecting' && v.health.word !== 'Offline'
  return { liveTag: live, brb: v.phase === 'live' && v.lost?.shows === 'card', greyed: v.phase === 'live' && v.lost?.shows === 'last' }
}
