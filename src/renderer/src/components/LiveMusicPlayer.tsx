// Live Studio's music player (owner 2026-12-08): the size of two scene tiles (Intro and Screen + camera,
// with the gap between them), under them on the left. The track's name and the playlist button on top;
// Play or Stop, Reset, the volume and who hears it underneath. The playlist opens as a small popover:
// add files, put them in order, take one off. It plays in the window's own player (liveMusicEngine.ts),
// so it carries on through scene switches; src/shared/liveMusicPlayer.ts says where it is heard.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { musicSettingsOf } from '../../../shared/liveMixer'
import { MUSIC_ROUTES, ROUTE_SHORT, ROUTE_WORDS, routeLine, trackName, PLAYLIST_MAX, type MusicRoute } from '../../../shared/liveMusicPlayer'
import { api } from '../util'
import { musicEngine } from '../liveMusicEngine'
import type { Act } from './LiveStudio'

// Two tiles' size: the first tile's left to the second's right, and a tile's height.
function useTwoTiles(from: RefObject<HTMLElement | null>): { w: number; h: number } | null {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const el = from.current
    if (!el) return
    const measure = () => {
      const tiles = el.querySelectorAll<HTMLElement>('[data-test="ls-scene"]')
      if (tiles.length < 2) return
      const a = tiles[0].getBoundingClientRect()
      const b = tiles[1].getBoundingClientRect()
      const w = Math.round((b.right - a.left) * 100) / 100
      const h = Math.round(a.height * 100) / 100
      if (w > 0 && h > 0) setSize((s) => (s && s.w === w && s.h === h ? s : { w, h }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    el.querySelectorAll('[data-test="ls-scene"]').forEach((t) => ro.observe(t))
    return () => ro.disconnect()
  }, [from])
  return size
}

export function LiveMusicPlayer({ view, pid, act, tiles }: { view: LiveView; pid: string; act: Act; tiles: RefObject<HTMLElement | null> }) {
  const snap = useSyncExternalStore(musicEngine.subscribe, musicEngine.get)
  const size = useTwoTiles(tiles)
  const [open, setOpen] = useState(false)
  const [vol, setVol] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const m = musicSettingsOf(view.settings)
  useEffect(() => {
    musicEngine.attach(pid, view)
  }, [pid, view])

  // the playlist popover closes on Esc or a click outside
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), setOpen(false))
    const down = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false)
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerdown', down, true)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerdown', down, true)
    }
  }, [open])

  const mine = snap.pid === pid
  const names = mine && snap.tracks.length ? snap.tracks.map((t) => t.name) : m.playlist.map(trackName)
  const has = names.length > 0
  const playing = mine && snap.playing
  const index = mine ? snap.index : -1
  const current = index >= 0 ? names[index] : has ? names[0] : null
  const live = view.phase === 'live' || view.phase === 'starting'
  const route: MusicRoute = m.route
  const shown = vol ?? Math.round(m.volume * 100)
  const line = routeLine(route, mine ? snap.out : { speakers: route !== 'viewers', stream: null, pipe: false, leaks: false }, live)
  const leaks = mine && snap.out.leaks

  const op = async (o: Record<string, unknown>) => {
    const r = await api.liveMusic(pid, o)
    if (!r.ok) setErr(r.error || null)
    else {
      setErr(null)
      if (mine) musicEngine.setTracks(r.tracks)
    }
  }
  const pick = () => void op({ kind: 'pick' })
  const toggle = () => {
    if (!mine) musicEngine.attach(pid, view)
    if (playing) musicEngine.stop()
    else void musicEngine.play()
  }
  const commitVolume = () => {
    if (vol === null) return
    const v = vol / 100
    musicEngine.holdVolume(null)
    setVol(null)
    if (v !== m.volume) act('mix:music', () => api.liveSetSettings(pid, { mixer: { music: { volume: v } } } as never))
  }
  const setRoute = (r: MusicRoute) => {
    musicEngine.setRoute(r)
    act('mix:music', () => api.liveSetSettings(pid, { mixer: { music: { route: r } } } as never), `Music: ${ROUTE_WORDS[r].toLowerCase()}.`)
  }
  const style = size ? { width: `${size.w}px`, height: `${size.h}px` } : undefined
  const error = err ?? (mine ? snap.error : null)

  return (
    <div ref={box} className={`ls-music${playing ? ' playing' : ''}${has ? '' : ' empty'}`} style={style} role="group" aria-label="Music" data-test="ls-music" data-playing={playing ? 'true' : 'false'} data-level={mine ? snap.level.toFixed(4) : '0'} title={error ?? line}>
      <div className="ls-music-top">
        <span className={`ls-music-ico${playing ? ' on' : ''}`} aria-hidden="true">
          ♫
        </span>
        <span className="ls-music-name ellipsis" title={current ?? 'No music picked'} data-test="ls-music-track">
          {current ?? 'Music'}
        </span>
        {has && (
          <button type="button" className="ls-music-btn ls-music-list" aria-expanded={open} aria-label={`Playlist: ${names.length} ${names.length === 1 ? 'track' : 'tracks'}`} title="Playlist" onClick={() => setOpen(!open)} data-test="ls-music-playlist">
            <span aria-hidden="true">☰</span>
            <span className="ls-music-count">{names.length}</span>
          </button>
        )}
      </div>
      {has ? (
        <div className="ls-music-row">
          <button type="button" className={`ls-music-btn ls-music-play${playing ? ' on' : ''}`} aria-label={playing ? 'Stop' : 'Play'} title={playing ? 'Stop (pauses where it is)' : 'Play'} onClick={toggle} data-test="ls-music-play">
            <span aria-hidden="true">{playing ? '■' : '▶'}</span>
          </button>
          <button type="button" className="ls-music-btn" aria-label="Reset" title="Back to the start of the first track" onClick={() => void musicEngine.reset()} data-test="ls-music-reset">
            <span aria-hidden="true">⏮</span>
          </button>
          <input
            type="range"
            className="ls-music-vol"
            min={0}
            max={200}
            step={5}
            value={shown}
            aria-label="Music volume"
            title={`Volume ${shown}%`}
            onChange={(e) => {
              const v = Number(e.target.value)
              setVol(v)
              musicEngine.holdVolume(v / 100)
            }}
            onPointerUp={commitVolume}
            onKeyUp={commitVolume}
            onBlur={commitVolume}
            data-test="ls-music-volume"
          />
          <select className={`ls-music-route${leaks ? ' warn' : ''}`} value={route} aria-label="Who hears the music" title={line} onChange={(e) => setRoute(e.target.value as MusicRoute)} data-test="ls-music-route">
            {MUSIC_ROUTES.map((r) => (
              <option key={r} value={r}>
                {ROUTE_SHORT[r]}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="ls-music-row">
          <button type="button" className="ls-music-pick" onClick={pick} data-test="ls-music-pick">
            Pick music…
          </button>
        </div>
      )}
      {open && (
        <div className="ls-pop up ls-music-pop" role="dialog" aria-label="Playlist" data-test="ls-music-pop">
          <div className="ls-music-pop-head">
            <b>Playlist</b>
            <span className="small muted">Blends into the next track, then starts again from the top.</span>
          </div>
          <ol className="ls-music-tracks">
            {names.map((n, i) => {
              const missing = mine ? !!snap.tracks[i]?.missing : false
              return (
                <li key={`${i}-${n}`} className={`ls-music-track${i === index ? ' on' : ''}`} data-test="ls-music-row">
                  <span className="ls-music-track-no small muted" aria-hidden="true">
                    {i === index && playing ? '♪' : i + 1}
                  </span>
                  <span className="ls-music-track-name ellipsis" title={m.playlist[i] ?? n}>
                    {n}
                    {missing && <span className="small muted"> (missing)</span>}
                  </span>
                  <button type="button" className="ls-music-mini" aria-label={`Move ${n} up`} disabled={i === 0} onClick={() => void op({ kind: 'move', index: i, by: -1 })}>
                    ↑
                  </button>
                  <button type="button" className="ls-music-mini" aria-label={`Move ${n} down`} disabled={i === names.length - 1} onClick={() => void op({ kind: 'move', index: i, by: 1 })}>
                    ↓
                  </button>
                  <button type="button" className="ls-music-mini" aria-label={`Take ${n} off the playlist`} onClick={() => void op({ kind: 'remove', index: i })} data-test="ls-music-remove">
                    ✕
                  </button>
                </li>
              )
            })}
          </ol>
          <div className="ls-music-pop-foot">
            <button type="button" className="small" disabled={names.length >= PLAYLIST_MAX} onClick={pick} data-test="ls-music-add">
              Add music…
            </button>
            <button type="button" className="text-button small" onClick={() => (setOpen(false), musicEngine.stop(), void op({ kind: 'clear' }))} data-test="ls-music-clear">
              Clear the list
            </button>
          </div>
          <p className={`small ls-music-line${leaks ? ' warn' : ' muted'}`} data-test="ls-music-line">
            {ROUTE_WORDS[route]}: {line}
          </p>
          {error && <p className="small ls-music-error">{error}</p>}
        </div>
      )}
    </div>
  )
}
