// The Motion tab's Music editor (Evani.motion Audio), a drop-down beside the exports: the video's
// song (music written as code: tracks, decks, DJ moves), "Add the example song" when there is none,
// and the live deck screen: two decks (filter, resonance, level, key; hold for stutter, brake or
// scratch), the crossfader and the master echo and reverb. "Play live" plays the song through the
// live engine (src/renderer/src/motion/songLive.ts) with the timeline following it; "Record take"
// does the same and saves every move on the song's clip, so the preview and every export play the
// take exactly. The song itself is code: changes to it go through Motion AI.

import { useEffect, useRef, useState } from 'react'
import { controlRange, songSeconds, type MotionSong } from '../../../shared/motionSong'
import type { SongDeckView } from '../../../shared/motionSongEngine'
import type { MixSong } from '../motion/audioMix'
import { api, errorText } from '../util'

export interface DeckLink {
  songId: string | null // the song the decks play now (live), or null
  recording: boolean
  ready: boolean // the engine runs and the clock has started (the controls work from here)
  start(songId: string, record: boolean): void
  stop(): void
  control(k: string, v: number): void
  view(): SongDeckView | null
}

const DECKS = ['A', 'B'] as const
type DeckName = (typeof DECKS)[number]
type Vals = Record<string, number>

const KNOBS: { p: string; label: string; step: number; show: (v: number) => string; tip: string }[] = [
  { p: 'filter', label: 'Filter', step: 0.01, show: (v) => (Math.abs(v) < 0.02 ? 'off' : v < 0 ? `low-pass ${Math.round(-v * 100)}%` : `high-pass ${Math.round(v * 100)}%`), tip: 'Left: low-pass (darker), right: high-pass (thinner); the middle is off' },
  { p: 'res', label: 'Resonance', step: 0.01, show: (v) => `${Math.round(v * 100)}%`, tip: 'How much the filter rings at its edge' },
  { p: 'gain', label: 'Level', step: 0.01, show: (v) => `${Math.round(v * 100)}%`, tip: 'The deck’s volume' },
  { p: 'pitch', label: 'Key', step: 1, show: (v) => (v === 0 ? '0' : `${v > 0 ? '+' : ''}${v} st`), tip: 'Shift the deck’s key in semitones; the tempo stays' }
]

// Hold buttons: the value sent while held (stutter: the slice in beats; brake and scratch: beats).
const HOLDS: { p: 'stutter' | 'brake' | 'scratch'; label: string; v: number; tip: string }[] = [
  { p: 'stutter', label: 'Stutter', v: 0.25, tip: 'Hold to repeat a sixteenth-note slice of this deck' },
  { p: 'brake', label: 'Brake', v: 2, tip: 'Hold for a vinyl brake: the deck slows to a stop over two beats' },
  { p: 'scratch', label: 'Scratch', v: 1, tip: 'Hold to scratch this deck back and forth' }
]

function startVals(s: MotionSong): Vals {
  const v: Vals = { xfade: s.xfade, 'master.delay': s.master.delay.wet, 'master.reverb': s.master.reverb.wet }
  DECKS.forEach((d, i) => {
    const k = s.decks[i]
    v[`deck${d}.filter`] = k.filter
    v[`deck${d}.res`] = k.res
    v[`deck${d}.gain`] = k.gain
    v[`deck${d}.pitch`] = k.pitch
  })
  return v
}

function viewVals(w: SongDeckView): Vals {
  const v: Vals = { xfade: w.xfade, 'master.delay': w.master.delay, 'master.reverb': w.master.reverb }
  DECKS.forEach((d, i) => {
    const k = w.decks[i]
    if (!k) return
    v[`deck${d}.filter`] = k.filter
    v[`deck${d}.res`] = k.res
    v[`deck${d}.gain`] = k.gain
    v[`deck${d}.pitch`] = k.pitch
  })
  return v
}

const instName = (t: MotionSong['tracks'][number]): string => (t.inst.type === 'drums' ? `drums, ${t.inst.preset}` : `${t.inst.type}, ${t.inst.preset}`)

export default function MotionSongEditor({ pid, slug, songs, songWritten, ready, deck, onError }: { pid: string; slug: string; songs: MixSong[]; songWritten: boolean; ready: boolean; deck: DeckLink; onError: (e: string) => void }) {
  const [pick, setPick] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const s = songs.find((x) => x.id === pick) ?? songs[0]
  const armed = !!s && deck.songId === s.id // live play asked for (it may still be starting)
  const live = armed && deck.ready
  const [vals, setVals] = useState<Vals>(() => (s ? startVals(s.song) : {}))
  const dragging = useRef(new Set<string>())
  const holding = useRef(new Set<string>())
  const [held, setHeld] = useState<string[]>([])

  // A new song (or version): the controls start where the song does.
  const sKey = s ? `${s.id}|${s.song.bpm}|${s.song.bars}|${JSON.stringify(s.song.decks)}|${s.song.xfade}` : ''
  useEffect(() => {
    if (s) setVals(startVals(s.song))
  }, [sKey])
  useEffect(() => setNote(''), [slug])

  // While live, the controls follow the engine (automation and the take move them too), except the one being dragged.
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => {
      const w = deck.view()
      if (!w) return
      const next = viewVals(w)
      setVals((old) => {
        const out = { ...old }
        let changed = false
        for (const [k, v] of Object.entries(next)) {
          if (dragging.current.has(k) || Math.abs((old[k] ?? 0) - v) < 1e-4) continue
          out[k] = v
          changed = true
        }
        return changed ? out : old
      })
    }, 80)
    return () => clearInterval(t)
  }, [live])

  // Leaving live play lets go of any held button.
  useEffect(() => {
    if (live) return
    holding.current.clear()
    setHeld([])
  }, [live])

  const move = (k: string, v: number) => {
    setVals((o) => ({ ...o, [k]: v }))
    if (live) deck.control(k, v)
  }

  const hold = (k: string, v: number, on: boolean) => {
    if (!live) return
    if (on === holding.current.has(k)) return
    if (on) holding.current.add(k)
    else holding.current.delete(k)
    setHeld([...holding.current])
    deck.control(k, on ? v : 0)
  }

  const save = async (change: Parameters<typeof api.motionSong>[2]) => {
    setBusy(true)
    try {
      const r = await api.motionSong(pid, slug, change)
      if (!r.ok) onError(r.error)
      else setNote(r.message)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const range = (k: string): [number, number] => controlRange(k) ?? [0, 1]

  const slider = (k: string, label: string, step: number, show: (v: number) => string, tip: string, cls = '') => {
    const [lo, hi] = range(k)
    const v = vals[k] ?? 0
    return (
      <label className={`motion-deck-knob ${cls}`} title={live ? tip : `${tip}. Press Play live to use the decks.`} key={k}>
        <span className="motion-deck-knob-top">
          <span className="ellipsis">{label}</span>
          <span className="muted motion-deck-val">{show(v)}</span>
        </span>
        <input
          type="range"
          min={lo}
          max={hi}
          step={step}
          value={v}
          disabled={!live}
          aria-label={`${label}: ${show(v)}`}
          onPointerDown={() => dragging.current.add(k)}
          onPointerUp={() => dragging.current.delete(k)}
          onBlur={() => dragging.current.delete(k)}
          onChange={(e) => move(k, Number(e.currentTarget.value))}
          onDoubleClick={() => s && move(k, startVals(s.song)[k] ?? 0)}
          data-test={`motion-deck-${k}`}
        />
      </label>
    )
  }

  const deckBox = (d: DeckName, i: number) => {
    const tracks = s ? s.song.tracks.filter((t) => t.deck === i) : []
    return (
      <div className="motion-deck" data-test={`motion-deck-${d}`} key={d}>
        <div className="motion-deck-name">
          <b>Deck {d}</b>
          <span className="muted small ellipsis" title={tracks.map((t) => t.id).join(', ')}>
            {tracks.length ? tracks.map((t) => t.id).join(', ') : 'no tracks'}
          </span>
        </div>
        {KNOBS.map((n) => slider(`deck${d}.${n.p}`, n.label, n.step, n.show, n.tip))}
        <div className="motion-deck-holds">
          {HOLDS.map((h) => {
            const k = `deck${d}.${h.p}`
            const on = held.includes(k)
            return (
              <button
                key={k}
                className={`evanidev-tool motion-deck-hold${on ? ' on' : ''}`}
                disabled={!live}
                aria-pressed={on}
                title={live ? h.tip : `${h.tip}. Press Play live to use the decks.`}
                onPointerDown={(e) => {
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId)
                  } catch {
                    // a pointer the page can't capture: the button still works
                  }
                  hold(k, h.v, true)
                }}
                onPointerUp={() => hold(k, h.v, false)}
                onPointerCancel={() => hold(k, h.v, false)}
                onLostPointerCapture={() => hold(k, h.v, false)}
                onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && !e.repeat && (e.preventDefault(), hold(k, h.v, true))}
                onKeyUp={(e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), hold(k, h.v, false))}
                onBlur={() => hold(k, h.v, false)}
                data-test={`motion-deck-${k}`}
              >
                {h.label}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  const xf = vals.xfade ?? 0
  return (
    <details className="motion-song" data-test="motion-song">
      <summary>
        <b>Music editor</b>
        <span className="muted small ellipsis motion-song-sum" title={s ? `Evani.motion Audio · ${s.song.title || s.id}` : 'Evani.motion Audio'}>
          Evani.motion Audio{s ? ` · ${s.song.title || s.id}` : ''}
        </span>
      </summary>
      {!s && songWritten ? (
        <p className="muted small" data-test="motion-song-wait">
          {ready ? 'The song in motion.json can’t be played yet: the note under the preview says why. Ask Motion AI to fix it.' : 'The song is loading with the sound. Press Play once if this stays.'}
        </p>
      ) : !s ? (
        <div className="motion-song-empty" data-test="motion-song-empty">
          <p className="small">
            No song yet. A song is music written as code: drums, bass, chords and a lead on two decks, with DJ moves such as filter sweeps and crossfades. It sounds the same in the preview and in every export. Ask Motion AI for one (for example “a 120 bpm house track that builds with a filter sweep”), or start from the example.
          </p>
          <button className="evanidev-tool" disabled={busy} onClick={() => void save({ action: 'example' })} title="Write the example song into this motion and play it as its music" data-test="motion-song-example">
            Add the example song
          </button>
        </div>
      ) : (
        <>
          {songs.length > 1 && (
            <select className="motion-song-pick" value={s.id} onChange={(e) => setPick(e.currentTarget.value)} aria-label="Song" disabled={!!deck.songId}>
              {songs.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.song.title || x.id}
                </option>
              ))}
            </select>
          )}
          <div className="motion-song-info small" data-test="motion-song-info">
            <span className="ellipsis" title={s.src ? `Written in ${s.src}` : 'Written in motion.json'}>
              {Math.round(s.song.bpm)} bpm · {s.song.bars} bars · {Math.round(songSeconds(s.song))} s{s.src ? ` · ${s.src}` : ''}
            </span>
            {s.take?.length ? <span className="motion-song-take">Take saved: {s.take.length} moves</span> : <span className="muted">No take yet</span>}
          </div>
          <ul className="motion-song-tracks" data-test="motion-song-tracks">
            {s.song.tracks.map((t) => (
              <li key={t.id} title={`${t.id}: ${instName(t)}, deck ${t.deck === 0 ? 'A' : 'B'}, ${t.notes.length} notes`}>
                <span className="motion-song-deckbadge">{t.deck === 0 ? 'A' : 'B'}</span>
                <span className="ellipsis">{t.id}</span>
                <span className="muted ellipsis">{instName(t)}</span>
              </li>
            ))}
          </ul>
          <div className={`motion-decks${live ? ' live' : ''}`} data-test="motion-decks">
            {deckBox('A', 0)}
            <div className="motion-deck-mixer" data-test="motion-deck-mixer">
              {slider('master.delay', 'Echo', 0.01, (v) => `${Math.round(v * 100)}%`, 'How much of the song goes to the echo')}
              {slider('master.reverb', 'Reverb', 0.01, (v) => `${Math.round(v * 100)}%`, 'How much of the song goes to the reverb')}
              {slider('xfade', 'Crossfader', 0.01, (v) => (v < 0.02 ? 'A' : v > 0.98 ? 'B' : `A ${Math.round((1 - v) * 100)} · B ${Math.round(v * 100)}`), 'Slide from deck A (left) to deck B (right)', 'motion-deck-xfade')}
              <div className="motion-deck-xfade-ends muted small" aria-hidden="true">
                <span>A</span>
                <span style={{ opacity: 0.4 + 0.6 * xf }}>B</span>
              </div>
            </div>
            {deckBox('B', 1)}
          </div>
          <div className="motion-song-actions">
            {armed ? (
              <button className="primary" onClick={() => deck.stop()} data-test="motion-song-stop">
                {deck.recording ? '■ Stop and save the take' : '■ Stop'}
              </button>
            ) : (
              <>
                <button className="evanidev-tool" disabled={!!deck.songId || busy} onClick={() => deck.start(s.id, false)} title="Play the song live from the playhead, with the decks working; nothing is saved" data-test="motion-song-live">
                  ▶ Play live
                </button>
                <button className="evanidev-tool motion-song-rec" disabled={!!deck.songId || busy} onClick={() => deck.start(s.id, true)} title="Play live from the playhead and record every move; Stop saves the take on the song, and exports play it" data-test="motion-song-record">
                  ● Record take
                </button>
                {!!s.take?.length && (
                  <button className="text-button small" disabled={busy} onClick={() => void save({ action: 'take', id: s.id, take: null })} title="Remove the saved take: the song plays as written" data-test="motion-song-clear">
                    Clear take
                  </button>
                )}
              </>
            )}
          </div>
          {armed && (
            <div className="small motion-song-livebar" role="status" data-test="motion-song-livebar" data-ready={live ? '1' : undefined}>
              {!live ? 'Getting the decks ready…' : deck.recording ? '● Recording: your moves are saved when you stop.' : 'Live: the decks are yours. Nothing is saved.'}
            </div>
          )}
          <p className="muted small">The song is code: ask Motion AI to change its notes, sounds or moves.</p>
        </>
      )}
      {note && (
        <div className="small" role="status" data-test="motion-song-note">
          {note}
        </div>
      )}
    </details>
  )
}
