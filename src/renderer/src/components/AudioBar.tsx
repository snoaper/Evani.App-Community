// A compact sound player (play or pause, seek, time, volume): the audio twin of the chat's video player, used in the
// orchestrator chat's inline viewer (ChatEmbedView.tsx), the step-row viewer (ArtifactViewer.tsx) and a helper's thread
// view (ThreadMedia.tsx). Its helpers and rules: src/shared/audioBar.ts.
//
//   - Never plays by itself: no autoplay, no preload of the whole file (metadata only); it plays on the owner's click.
//   - Unmounted (a scrolled-away viewer closes), it stops and lets go of its file.
//   - A file that won't play shows a plain sentence in the bar's place, never a broken player.
//   - "Playing" with its clock standing still (the PC's sound output takes no sound) pauses with a plain note; Play retries.
//   - Sizes by its own width (@container in audioBar.css): the volume folds away when the bar is narrow.

import { useEffect, useRef, useState } from 'react'
import { AUDIO_WORDS, clampVolume, clockText, seekTime, seekValue, watchClock, type ClockWatch } from '../../../shared/audioBar'
import '../audioBar.css'

export default function AudioBar({ src, name, onBroken }: { src: string; name: string; onBroken?: () => void }) {
  const audio = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [length, setLength] = useState<number | null>(null)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [broken, setBroken] = useState(false)
  const [seeking, setSeeking] = useState(false)
  const seekingNow = useRef(false)
  const [noSound, setNoSound] = useState(false)
  const seek = (on: boolean) => {
    seekingNow.current = on
    setSeeking(on)
  }

  useEffect(() => {
    const a = audio.current
    setPlaying(false)
    setTime(0)
    setLength(null)
    setBroken(false)
    setNoSound(false)
    return () => {
      if (!a) return
      a.pause()
      a.removeAttribute('src')
      a.load()
    }
  }, [src])

  // While it plays, a clock that stands still (no working sound output) stops it with a plain note (watchClock).
  useEffect(() => {
    const a = audio.current
    if (!playing || !a) return
    let watch: ClockWatch | null = null
    const timer = window.setInterval(() => {
      const r = watchClock(watch, { time: a.currentTime, now: Date.now(), canMove: !a.paused && !a.seeking && !seekingNow.current && a.readyState >= 3 && a.playbackRate > 0 })
      watch = r.watch
      if (!r.stuck) return
      a.pause()
      setNoSound(true)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [playing])

  if (broken) {
    return (
      <div className="audio-bar audio-bar-broken" role="status" data-test="audio-bar-broken" title={name}>
        {AUDIO_WORDS.cantPlay}
      </div>
    )
  }

  const toggle = () => {
    const a = audio.current
    if (!a) return
    if (a.paused) {
      setNoSound(false)
      void a.play().catch(() => undefined)
    }
    else a.pause()
  }
  const known = length !== null && Number.isFinite(length) && length > 0

  return (
    <div className="audio-bar" data-test="audio-bar" data-playing={playing ? 'true' : 'false'} role="group" aria-label={name}>
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => setLength(e.currentTarget.duration)}
        onDurationChange={(e) => setLength(e.currentTarget.duration)}
        onTimeUpdate={(e) => !seeking && setTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false)
          setTime(0)
        }}
        onError={() => {
          setBroken(true)
          onBroken?.()
        }}
      />
      <button type="button" className="audio-bar-play" data-test="audio-bar-play" aria-label={playing ? AUDIO_WORDS.pause : AUDIO_WORDS.play} title={playing ? AUDIO_WORDS.pause : AUDIO_WORDS.play} onClick={toggle}>
        {playing ? (
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M4 3h3v10H4zM9 3h3v10H9z" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M5 3.5v9l7-4.5z" />
          </svg>
        )}
      </button>
      {noSound ? (
        <span className="audio-bar-note ellipsis" role="status" data-test="audio-bar-no-sound" title={AUDIO_WORDS.noSound}>
          {AUDIO_WORDS.noSound}
        </span>
      ) : (
        <span className="audio-bar-name ellipsis" title={name}>
          {name}
        </span>
      )}
      <input
        type="range"
        className="audio-bar-seek"
        data-test="audio-bar-seek"
        aria-label={AUDIO_WORDS.seek}
        min={0}
        max={1000}
        step={1}
        value={known ? seekValue(time, length!) : 0}
        disabled={!known}
        onPointerDown={() => seek(true)}
        onPointerUp={() => seek(false)}
        onBlur={() => seek(false)}
        onChange={(e) => {
          const t = seekTime(Number(e.currentTarget.value) / 1000, length ?? 0)
          setTime(t)
          if (audio.current) audio.current.currentTime = t
        }}
      />
      <span className="audio-bar-time" data-test="audio-bar-time">
        {clockText(time)} / {known ? clockText(length) : clockText(null)}
      </span>
      <button
        type="button"
        className="audio-bar-mute"
        aria-label={muted ? AUDIO_WORDS.unmute : AUDIO_WORDS.mute}
        title={muted ? AUDIO_WORDS.unmute : AUDIO_WORDS.mute}
        onClick={() => {
          const next = !muted
          setMuted(next)
          if (audio.current) audio.current.muted = next
        }}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.5 6v4h2.5l3.5 3V3L5 6z" fill="currentColor" stroke="none" />
          {muted ? <path d="M11 6l3 4M14 6l-3 4" /> : <path d="M11 6a3 3 0 010 4M12.6 4.4a5.5 5.5 0 010 7.2" />}
        </svg>
      </button>
      <input
        type="range"
        className="audio-bar-volume"
        aria-label={AUDIO_WORDS.volume}
        min={0}
        max={100}
        step={1}
        value={Math.round((muted ? 0 : volume) * 100)}
        onChange={(e) => {
          const v = clampVolume(Number(e.currentTarget.value) / 100)
          setVolume(v)
          setMuted(v === 0)
          if (audio.current) {
            audio.current.volume = v
            audio.current.muted = v === 0
          }
        }}
      />
    </div>
  )
}
