// Live Studio's music player, the part that plays (src/shared/liveMusicPlayer.ts says what and why).
// One player for the whole window, kept outside React, so the music plays on through scene switches,
// other tabs and Live Studio being closed. Two decks (audio elements) take turns: as a track reaches its
// last few seconds the other deck starts the next one and the two blend (equal power), so there is no
// gap; after the last track the first plays again. Everything goes through one Web Audio mix:
//
//   deck A ─┐                ┌─ speakers gain (volume, or 0) ── this PC's speakers
//   deck B ─┴─ mix (as is) ──┤
//                            └─ tap (live-music-tap.js) ── the stream's music pipe, while viewers hear it that way
//
// The stream's copy goes as it is: the mixer's Music slider (the same volume) sets its level in the stream.

import { desktopCarries, fadeGains, fadeLength, fadeProgress, musicOutputs, toPcm16, type MusicOutputs, type MusicRoute, type MusicTrack } from '../../shared/liveMusicPlayer'
import type { LiveView } from '../../shared/liveStream'
import { musicSettingsOf } from '../../shared/liveMixer'
import { api } from './util'

export interface MusicSnapshot {
  pid: string | null
  tracks: MusicTrack[]
  playing: boolean
  index: number // the track playing (or stopped on), -1 none
  name: string | null
  time: number // seconds into it
  duration: number
  fading: boolean // two tracks blending now
  level: number // the music's loudness (0..1, before the volume), for the meter and the checks
  heard: number // what this PC's speakers get (after the volume and who hears it), for the checks
  out: MusicOutputs
  volume: number
  route: MusicRoute
  live: boolean
  error: string | null
  sent: number // blocks sent to the stream's pipe (the checks read it)
}

interface Deck {
  el: HTMLAudioElement
  gain: GainNode | null
  index: number
  url: string
}

const TICK_MS = 50

class MusicEngine {
  private ctx: AudioContext | null = null
  private mix: GainNode | null = null
  private speakers: GainNode | null = null
  private ear: AnalyserNode | null = null
  private earBuf = new Float32Array(2048)
  private graph: Promise<void> | null = null
  private decks: [Deck, Deck]
  private cur = 0
  private fading = false
  private failed = new Set<number>()
  private listeners = new Set<() => void>()
  private snap: MusicSnapshot
  private timer: ReturnType<typeof setInterval> | null = null
  private reported = ''
  private playlistKey = ''
  private off: (() => void)[] = []
  private lastEmit = 0
  private held: number | null = null // the volume slider while it is dragged (the saved one comes when let go)
  private desktop = false // the stream takes the computer's own sound (from the last view)

  constructor() {
    const deck = (): Deck => {
      const el = new Audio()
      el.crossOrigin = 'anonymous'
      el.preload = 'auto'
      return { el, gain: null, index: -1, url: '' }
    }
    this.decks = [deck(), deck()]
    this.decks.forEach((d, k) => {
      d.el.addEventListener('ended', () => this.onEnded(k))
      d.el.addEventListener('error', () => this.onError(k))
      d.el.addEventListener('timeupdate', () => this.tick())
    })
    this.snap = { pid: null, tracks: [], playing: false, index: -1, name: null, time: 0, duration: 0, fading: false, level: 0, heard: 0, out: musicOutputs({ route: 'both', live: false, desktopCarries: false }), volume: 0.5, route: 'both', live: false, error: null, sent: 0 }
  }

  // ---- for React (useSyncExternalStore) ----
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get = (): MusicSnapshot => this.snap
  private set(patch: Partial<MusicSnapshot>): void {
    this.snap = { ...this.snap, ...patch }
    this.listeners.forEach((fn) => fn())
    const st = { playing: this.snap.playing, track: this.snap.name }
    const key = `${this.snap.pid}|${st.playing}|${st.track}`
    if (this.snap.pid && key !== this.reported) {
      this.reported = key
      void api.liveMusicState?.(this.snap.pid, st)?.catch(() => undefined)
    }
  }

  // ---- the project and its settings ----

  // Live Studio shows a project: the player follows its view (playlist, volume, who hears it, live). While it
  // plays another project's music, that plays on until stopped.
  attach(pid: string, view?: LiveView): void {
    if (this.snap.pid !== pid) {
      if (this.snap.playing) return
      this.off.forEach((f) => f())
      this.off = []
      this.stopDecks()
      this.playlistKey = ''
      this.failed.clear()
      this.set({ pid, tracks: [], index: -1, name: null, time: 0, duration: 0, error: null })
      this.off.push(api.onLiveStreamUpdate((v) => v.projectId === this.snap.pid && this.follow(v)))
      this.off.push(api.onLiveMusicCmd?.((p, kind) => p === this.snap.pid && (kind === 'play' ? void this.play() : this.stop())) ?? (() => undefined))
    }
    if (view) this.follow(view)
  }

  follow(v: LiveView): void {
    const m = musicSettingsOf(v.settings)
    const live = v.phase === 'live' || v.phase === 'starting'
    this.desktop = desktopCarries(v.settings)
    const out = musicOutputs({ route: m.route, live, desktopCarries: this.desktop })
    const volume = this.held ?? m.volume
    if (volume !== this.snap.volume || m.route !== this.snap.route || live !== this.snap.live || JSON.stringify(out) !== JSON.stringify(this.snap.out)) {
      this.set({ volume, route: m.route, live, out })
      this.applyLevels()
    }
    const key = JSON.stringify(m.playlist)
    if (key !== this.playlistKey) {
      this.playlistKey = key
      void this.refreshTracks()
    }
  }

  // The playlist's files, as the window can open them (main's own addresses).
  async refreshTracks(): Promise<void> {
    const pid = this.snap.pid
    if (!pid) return
    const r = await api.liveMusic(pid, { kind: 'get' }).catch(() => null)
    if (!r || !r.ok || this.snap.pid !== pid) return
    this.setTracks(r.tracks)
  }

  setTracks(tracks: MusicTrack[]): void {
    const before = this.snap.tracks
    const playingPath = this.snap.index >= 0 ? before[this.snap.index]?.path : undefined
    this.failed.clear()
    if (!tracks.length) {
      this.stopDecks()
      this.decks.forEach((d) => this.unload(d))
      this.set({ tracks, playing: false, index: -1, name: null, time: 0, duration: 0, fading: false })
      return
    }
    // the track playing plays on in its new place; one taken off: the next one takes over
    let at = playingPath ? tracks.findIndex((t) => t.path === playingPath) : -1
    const d = this.decks[this.cur]
    if (at >= 0) {
      d.index = at
      d.url = tracks[at].url // the same file (its address carries its new place)
    } else {
      at = Math.min(Math.max(0, this.snap.index), tracks.length - 1)
      const was = this.snap.playing
      this.stopDecks()
      this.load(d, tracks, at)
      if (was) void d.el.play().catch(() => undefined)
    }
    this.set({ tracks, index: at, name: tracks[at].name, error: null })
    if (!this.fading) this.preloadNext()
  }

  // ---- the controls ----

  async play(): Promise<void> {
    const tracks = this.snap.tracks
    if (!tracks.length) return
    await this.ensureGraph()
    await this.ctx?.resume().catch(() => undefined)
    const d = this.decks[this.cur]
    if (d.index < 0 || !d.url) {
      const at = this.firstPlayable(Math.max(0, this.snap.index))
      if (at < 0) return this.set({ error: 'None of these files can be played.' })
      this.load(d, tracks, at)
      this.preloadNext()
    }
    this.gainTo(d, this.fading ? (d.gain?.gain.value ?? 1) : 1)
    try {
      await d.el.play()
      if (this.fading) await this.decks[1 - this.cur].el.play()
    } catch {
      return this.onError(this.cur)
    }
    this.set({ playing: true, index: d.index, name: tracks[d.index]?.name ?? null, error: null })
    this.startTimer()
  }

  // Stop: it pauses where it is (Play carries on from there).
  stop(): void {
    this.stopDecks()
    this.set({ playing: false })
  }

  // Reset: back to the start of the first track (it keeps playing if it was).
  async reset(): Promise<void> {
    const was = this.snap.playing
    this.stopDecks()
    this.fading = false
    this.failed.clear()
    const tracks = this.snap.tracks
    if (!tracks.length) return
    const d = this.decks[this.cur]
    this.load(d, tracks, 0)
    this.decks[1 - this.cur].el.pause()
    this.gainTo(this.decks[1 - this.cur], 0)
    this.gainTo(d, 1)
    this.preloadNext()
    this.set({ index: 0, name: tracks[0].name, time: 0, fading: false, playing: false })
    if (was) await this.play()
  }

  // The volume slider while dragged: heard at once on this PC (the stream's level follows when it is let
  // go and saved). null: back to the saved volume.
  holdVolume(v: number | null): void {
    this.held = v
    if (v === null) return
    this.set({ volume: v })
    this.applyLevels()
  }

  setRoute(route: MusicRoute): void {
    const out = musicOutputs({ route, live: this.snap.live, desktopCarries: this.desktop })
    this.set({ route, out })
    this.applyLevels()
  }

  // ---- inside ----

  private async ensureGraph(): Promise<void> {
    if (this.graph) return this.graph
    this.graph = (async () => {
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' })
      this.ctx = ctx
      const mix = ctx.createGain()
      const speakers = ctx.createGain()
      speakers.gain.value = 0
      mix.connect(speakers).connect(ctx.destination)
      const ear = ctx.createAnalyser()
      ear.fftSize = 2048
      speakers.connect(ear)
      this.ear = ear
      this.mix = mix
      this.speakers = speakers
      for (const d of this.decks) {
        const g = ctx.createGain()
        g.gain.value = 0
        ctx.createMediaElementSource(d.el).connect(g).connect(mix)
        d.gain = g
      }
      // the tap: on the audio thread where it can be, else on the window's own (still every block, mostly)
      const sink = ctx.createGain()
      sink.gain.value = 0
      sink.connect(ctx.destination)
      try {
        await ctx.audioWorklet.addModule(new URL('live-music-tap.js', document.baseURI).href)
        const tap = new AudioWorkletNode(ctx, 'evani-music-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' })
        tap.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; rms: number }>) => this.onBlock(e.data.pcm, e.data.rms)
        mix.connect(tap).connect(sink)
      } catch {
        const sp = ctx.createScriptProcessor(4096, 2, 2)
        sp.onaudioprocess = (e) => {
          const l = e.inputBuffer.getChannelData(0)
          const r = e.inputBuffer.getChannelData(1)
          const pcm = new Float32Array(l.length * 2)
          let sq = 0
          for (let i = 0; i < l.length; i++) {
            pcm[i * 2] = l[i]
            pcm[i * 2 + 1] = r[i]
            sq += l[i] * l[i] + r[i] * r[i]
          }
          this.onBlock(pcm, Math.sqrt(sq / pcm.length))
        }
        mix.connect(sp).connect(sink)
      }
      this.applyLevels()
    })()
    return this.graph
  }

  private onBlock(pcm: Float32Array, rms: number): void {
    this.tick() // the audio thread's own clock: the crossfade keeps time even while the window is hidden
    const pid = this.snap.pid
    let sent = this.snap.sent
    if (pid && this.snap.playing && this.snap.out.pipe) {
      api.liveMusicPcm?.(pid, toPcm16(pcm).buffer as ArrayBuffer)
      sent++
    }
    const now = performance.now()
    if (now - this.lastEmit > 150 || sent !== this.snap.sent) {
      this.lastEmit = now
      const d = this.decks[this.cur]
      let heard = 0
      if (this.ear) {
        this.ear.getFloatTimeDomainData(this.earBuf)
        let sq = 0
        for (const v of this.earBuf) sq += v * v
        heard = Math.sqrt(sq / this.earBuf.length)
      }
      this.set({ level: this.snap.playing ? rms : 0, heard, sent, time: d.el.currentTime || 0, duration: Number.isFinite(d.el.duration) ? d.el.duration : 0 })
    }
  }

  private applyLevels(): void {
    const s = this.speakers
    if (!s || !this.ctx) return
    const want = this.snap.out.speakers ? this.snap.volume : 0
    s.gain.setTargetAtTime(want, this.ctx.currentTime, 0.02)
  }

  private gainTo(d: Deck, v: number): void {
    if (!d.gain || !this.ctx) return
    d.gain.gain.cancelScheduledValues(this.ctx.currentTime)
    d.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.015)
  }

  private load(d: Deck, tracks: MusicTrack[], index: number): void {
    d.index = index
    d.url = tracks[index].url
    d.el.src = d.url
    d.el.load()
  }

  private unload(d: Deck): void {
    d.index = -1
    d.url = ''
    d.el.removeAttribute('src')
    d.el.load()
  }

  private stopDecks(): void {
    this.decks.forEach((d) => d.el.pause())
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private startTimer(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(() => this.tick(), TICK_MS)
  }

  private firstPlayable(from: number): number {
    const t = this.snap.tracks
    for (let k = 0; k < t.length; k++) {
      const j = (from + k) % t.length
      if (!this.failed.has(j) && !t[j].missing) return j
    }
    return -1
  }

  private nextPlayable(i: number): number {
    const t = this.snap.tracks
    for (let k = 1; k <= t.length; k++) {
      const j = (i + k) % t.length
      if (!this.failed.has(j) && !t[j].missing) return j
    }
    return -1
  }

  // The other deck holds the next track, ready to start (a single track: itself again).
  private preloadNext(): void {
    const d = this.decks[this.cur]
    const o = this.decks[1 - this.cur]
    const n = this.nextPlayable(d.index)
    if (n < 0) return
    o.el.pause()
    this.gainTo(o, 0)
    if (o.index === n && o.url === this.snap.tracks[n].url) o.el.currentTime = 0
    else this.load(o, this.snap.tracks, n)
  }

  // Called often (the audio thread's blocks, a timer, the decks' own updates): runs the crossfade.
  private tick(): void {
    if (!this.snap.playing) return
    const a = this.decks[this.cur]
    const b = this.decks[1 - this.cur]
    const dur = a.el.duration
    const p = a.el.ended ? 1 : fadeProgress(a.el.currentTime, dur)
    if (p === null) return
    if (!this.fading) {
      if (b.index < 0) this.preloadNext()
      if (b.index < 0) return
      this.fading = true
      b.el.currentTime = 0
      this.gainTo(b, 0)
      void b.el.play().catch(() => this.onError(1 - this.cur))
      this.set({ fading: true })
    }
    const g = fadeGains(p)
    this.gainTo(a, g.out)
    this.gainTo(b, g.in)
    if (p >= 1) this.swap()
  }

  // The incoming track is now the one playing.
  private swap(): void {
    const a = this.decks[this.cur]
    a.el.pause()
    this.gainTo(a, 0)
    this.cur = 1 - this.cur
    this.fading = false
    const d = this.decks[this.cur]
    this.gainTo(d, 1)
    this.set({ index: d.index, name: this.snap.tracks[d.index]?.name ?? null, fading: false })
    this.preloadNext()
  }

  private onEnded(k: number): void {
    if (k !== this.cur || !this.snap.playing) return
    // a track too short (or of unknown length) to blend: the next one at once
    if (!this.fading) {
      const b = this.decks[1 - this.cur]
      if (b.index < 0) this.preloadNext()
      if (b.index < 0) return this.stop()
      b.el.currentTime = 0
      this.gainTo(b, 1)
      void b.el.play().catch(() => this.onError(1 - this.cur))
    }
    this.swap()
  }

  private onError(k: number): void {
    const d = this.decks[k]
    if (d.index < 0 || !d.url) return
    this.failed.add(d.index)
    const name = this.snap.tracks[d.index]?.name ?? 'A track'
    if (this.failed.size >= this.snap.tracks.length) {
      this.stopDecks()
      this.fading = false
      return this.set({ playing: false, error: 'None of these files can be played.' })
    }
    if (k === this.cur) {
      // the one playing failed: the next playable one takes over now
      const n = this.nextPlayable(d.index)
      this.fading = false
      this.load(d, this.snap.tracks, n)
      this.gainTo(d, 1)
      if (this.snap.playing) void d.el.play().catch(() => this.onError(k))
      this.set({ index: n, name: this.snap.tracks[n].name, error: `${name} couldn’t be played and was skipped.` })
      this.preloadNext()
    } else {
      this.unload(d)
      this.set({ error: `${name} couldn’t be played and is skipped.` })
      this.preloadNext()
    }
  }
}

export const musicEngine = new MusicEngine()
// for the checks (scripts/live-music-player-shots.mjs): the player as the window has it
;(globalThis as { __evaniMusic?: MusicEngine }).__evaniMusic = musicEngine
