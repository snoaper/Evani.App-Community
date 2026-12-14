// Evani.Live › Sound and zoom (docs/live-audio-mixer-zoom.md): only what viewers hear and see, never
// Windows' own volume or the owner's own screen.
//   - Microphone and Desktop sound: a volume (0-200 %) and a mute each, in the stream's mix;
//   - Ducking: desktop sound dips while the microphone hears talking (off by default), with its
//     threshold, dip, attack and release;
//   - Music: Live Studio's music player (LiveMusicPlayer.tsx) as its own channel: the track, Play or
//     Stop, and its volume (the player's own slider, the same setting, so the two always agree);
//   - Zoom on the mouse: the shortcut (a tap of Ctrl by default) and how far (x2-x6), while live.
// Sliders send their value when let go (or on a key), so a drag is one change in the stream.
import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { api } from '../util'
import type { LiveResult, LiveSettings, LiveView } from '../../../shared/liveStream'
import { DEFAULT_MIXER, DUCK_LIMITS, ZOOM_KEYS, ZOOM_KEY_WORDS, ZOOM_MAX, ZOOM_MIN, type LiveMixer, type ZoomKey } from '../../../shared/liveMixer'
import { ROUTE_WORDS, routeLine, trackName } from '../../../shared/liveMusicPlayer'
import { musicEngine } from '../liveMusicEngine'

type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void
type MixerPatch = { [K in keyof LiveMixer]?: Partial<LiveMixer[K]> }

const pct = (v: number) => Math.round(v * 100)

// A slider that shows its value while dragged and sends it once let go.
function Slider(p: { label: string; value: number; min: number; max: number; step: number; show: (v: number) => string; onCommit: (v: number) => void; disabled?: boolean; test: string; title?: string }): React.JSX.Element {
  const [v, setV] = useState<number | null>(null)
  const shown = v ?? p.value
  const commit = () => {
    if (v === null) return
    if (v !== p.value) p.onCommit(v)
    setV(null)
  }
  return (
    <label className="live-mix-slider small" title={p.title}>
      <span className="live-mix-label">{p.label}</span>
      <input
        type="range"
        min={p.min}
        max={p.max}
        step={p.step}
        value={shown}
        disabled={p.disabled}
        aria-label={p.label}
        onChange={(e) => setV(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
        data-test={p.test}
      />
      <span className="live-mix-value">{p.show(shown)}</span>
    </label>
  )
}

function Channel(p: { name: string; ch: LiveMixer['mic']; off?: string | null; onVolume: (v: number) => void; onMute: (m: boolean) => void; test: string }): React.JSX.Element {
  return (
    <div className="live-mix-row" data-test={p.test}>
      <strong className="live-mix-name">{p.name}</strong>
      <button className={`btn small live-mix-mute${p.ch.muted ? ' on' : ''}`} aria-pressed={p.ch.muted} onClick={() => p.onMute(!p.ch.muted)} data-test={`${p.test}-mute`} title={p.ch.muted ? 'Viewers don’t hear it. Click to unmute.' : 'Mute it in the stream only'}>
        {p.ch.muted ? 'Muted' : 'Mute'}
      </button>
      <Slider label="Volume" value={pct(p.ch.volume)} min={0} max={200} step={5} show={(v) => `${v}%`} onCommit={(v) => p.onVolume(v / 100)} disabled={p.ch.muted} test={`${p.test}-volume`} title="Its volume in the stream only (100% is as it is)" />
      {p.off && <span className="muted small live-mix-note">{p.off}</span>}
    </div>
  )
}

export function LiveSoundMixer(p: { view: LiveView; pid: string; act: Act }): React.JSX.Element {
  const { view, pid, act } = p
  const mixer: LiveMixer = view.settings.mixer ?? DEFAULT_MIXER
  const [duckOpen, setDuckOpen] = useState(false)
  const set = (key: string, patch: MixerPatch) => act(key, () => api.liveSetSettings(pid, { mixer: patch } as unknown as Partial<LiveSettings>))
  const live = view.phase === 'live' || view.phase === 'starting'
  // the music player (one for the window): what it plays now, for this project
  const player = useSyncExternalStore(musicEngine.subscribe, musicEngine.get)
  useEffect(() => musicEngine.attach(pid, view), [pid, view])
  const mine = player.pid === pid
  const playing = mine && player.playing
  const tracks = mixer.music.playlist
  const track = mine && player.name ? player.name : tracks.length ? trackName(tracks[0]) : null

  const duck = mixer.duck
  const zoom = mixer.zoom
  const zoomNow = view.zoom
  return (
    <section className="live-section live-mixer" aria-label="Sound and zoom" data-test="live-mixer">
      <div className="live-section-head">
        <h3>Sound and zoom</h3>
        <span className="muted small">Only what viewers hear and see.</span>
      </div>

      <Channel name="Microphone" ch={mixer.mic} off={view.settings.mic ? null : 'The microphone is off.'} onVolume={(v) => set('mix:mic', { mic: { volume: v } })} onMute={(m) => set('mix:mic', { mic: { muted: m } })} test="live-mix-mic" />
      <Channel name="Desktop sound" ch={mixer.desktop} off={view.settings.desktopAudio ? null : 'Desktop sound is off.'} onVolume={(v) => set('mix:desk', { desktop: { volume: v } })} onMute={(m) => set('mix:desk', { desktop: { muted: m } })} test="live-mix-desktop" />

      <div className="live-mix-block" data-test="live-mix-duck">
        <div className="live-mix-line">
          <label className="row small live-mix-check">
            <input type="checkbox" checked={duck.on} onChange={(e) => set('mix:duck', { duck: { on: e.target.checked } })} data-test="live-mix-duck-on" />
            <strong>Ducking</strong>
            <span className="muted">lower desktop sound while I talk</span>
          </label>
          <button className="text-button small" onClick={() => setDuckOpen(!duckOpen)} aria-expanded={duckOpen} data-test="live-mix-duck-more">
            {duckOpen ? 'Hide settings' : 'Settings'}
          </button>
        </div>
        {duckOpen && (
          <div className="live-mix-grid">
            <Slider label="Talking above" value={duck.threshold} min={DUCK_LIMITS.threshold[0]} max={DUCK_LIMITS.threshold[1]} step={1} show={(v) => `${v} dB`} onCommit={(v) => set('mix:duck', { duck: { threshold: v } })} test="live-mix-duck-threshold" title="How loud the microphone must be to count as talking" />
            <Slider label="Lower by" value={duck.amount} min={DUCK_LIMITS.amount[0]} max={DUCK_LIMITS.amount[1]} step={1} show={(v) => `${v} dB`} onCommit={(v) => set('mix:duck', { duck: { amount: v } })} test="live-mix-duck-amount" title="How far desktop sound goes down while you talk" />
            <Slider label="Dips in" value={duck.attack} min={DUCK_LIMITS.attack[0]} max={DUCK_LIMITS.attack[1]} step={10} show={(v) => `${v} ms`} onCommit={(v) => set('mix:duck', { duck: { attack: v } })} test="live-mix-duck-attack" title="How fast it goes down when you start talking" />
            <Slider label="Back after" value={duck.release} min={DUCK_LIMITS.release[0]} max={DUCK_LIMITS.release[1]} step={50} show={(v) => `${v} ms`} onCommit={(v) => set('mix:duck', { duck: { release: v } })} test="live-mix-duck-release" title="How soon it is back to full once you stop talking" />
          </div>
        )}
      </div>

      <div className="live-mix-block" data-test="live-mix-music">
        <div className="live-mix-line">
          <strong className="live-mix-name">Music</strong>
          <span className="muted small live-mix-folder" title={track ?? ''}>
            <span className="live-mix-folder-name" data-test="live-mix-music-track">{track ?? 'No music picked: pick it under the scenes in Live Studio'}</span>
            {tracks.length > 1 && <span className="live-mix-folder-count">{` · ${tracks.length} tracks`}</span>}
          </span>
          {tracks.length > 0 &&
            (playing ? (
              <button className="btn small" onClick={() => musicEngine.stop()} data-test="live-mix-music-pause">
                Stop
              </button>
            ) : (
              <button className="btn small primary" onClick={() => (musicEngine.attach(pid, view), void musicEngine.play())} data-test="live-mix-music-play">
                Play
              </button>
            ))}
          <Slider label="Volume" value={pct(mixer.music.volume)} min={0} max={200} step={5} show={(v) => `${v}%`} onCommit={(v) => set('mix:music', { music: { volume: v / 100 } })} test="live-mix-music-volume" title="The music's volume, the same as the player's slider" />
        </div>
        <p className="muted small live-mix-status" data-test="live-mix-music-status">
          {ROUTE_WORDS[mixer.music.route]}: {routeLine(mixer.music.route, mine ? player.out : { speakers: mixer.music.route !== 'viewers', stream: null, pipe: false, leaks: false }, live)}
        </p>
      </div>

      <div className="live-mix-block" data-test="live-mix-zoom">
        <div className="live-mix-line">
          <strong className="live-mix-name">Zoom on the mouse</strong>
          <label className="row small live-mix-check" title="The shortcut while live; it works whatever app is in front">
            Shortcut
            <select value={zoom.key} onChange={(e) => set('mix:zoom', { zoom: { key: e.target.value as ZoomKey } })} data-test="live-mix-zoom-key">
              {ZOOM_KEYS.map((k) => (
                <option key={k} value={k}>
                  {ZOOM_KEY_WORDS[k]}
                </option>
              ))}
            </select>
          </label>
          <Slider label="Zoom" value={zoom.level} min={ZOOM_MIN} max={ZOOM_MAX} step={0.5} show={(v) => `×${v}`} onCommit={(v) => set('mix:zoom', { zoom: { level: v } })} disabled={zoom.key === 'off'} test="live-mix-zoom-level" title="How far it zooms in" />
        </div>
        <p className="muted small live-mix-status" data-test="live-mix-zoom-status">
          {zoom.key === 'off'
            ? 'No zoom shortcut.'
            : zoomNow?.on
              ? `Viewers see the stream zoomed ×${zoomNow.level} on your mouse. ${ZOOM_KEY_WORDS[zoom.key]} again for the whole picture.`
              : `${ZOOM_KEY_WORDS[zoom.key]} on its own (not with another key) while live: viewers see the stream zoom in on your mouse and follow it. Your own screen doesn’t change.`}
        </p>
      </div>
    </section>
  )
}
