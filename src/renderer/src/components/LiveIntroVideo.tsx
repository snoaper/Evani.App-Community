// Evani.Live › Intro video (quick version; tidy later): pick a video file, set its volume (0-200 %),
// Play / Stop. Before going live, Play arms it: it plays as the stream starts. While live, it plays
// into the stream at once, full frame with its sound; when it ends the normal layout comes back.
// The Layout preview shows it too (LiveIntroStage), muted while live so the PC's own sound capture
// never doubles it.
import React, { useEffect, useRef, useState } from 'react'
import { api } from '../util'

export interface IntroView {
  ok: true
  file: string | null
  name: string | null
  volume: number
  armed: boolean
  playing: boolean
  live: boolean
  url: string | null
  startedAt: number | null
}
type IntroResult = IntroView | { ok: false; error: string }

const EVENT = 'evani-live-intro'
let last: IntroView | null = null
const publish = (v: IntroView) => {
  last = v
  window.dispatchEvent(new CustomEvent(EVENT, { detail: v }))
}
export const introCall = (op: Record<string, unknown>): Promise<IntroResult> => call(op)
const call = async (op: Record<string, unknown>): Promise<IntroResult> => {
  const r = (await api.liveIntro(op)) as IntroResult
  if (r.ok) publish(r)
  return r
}

export function useIntro(): IntroView | null {
  const [v, setV] = useState<IntroView | null>(last)
  useEffect(() => {
    const on = (e: Event) => setV((e as CustomEvent<IntroView>).detail)
    window.addEventListener(EVENT, on)
    return () => window.removeEventListener(EVENT, on)
  }, [])
  return v
}

export function LiveIntroVideo(): React.JSX.Element {
  const v = useIntro()
  const [err, setErr] = useState<string | null>(null)
  const [vol, setVol] = useState<number | null>(null)
  useEffect(() => {
    void call({ kind: 'get' })
  }, [])
  // while it plays or waits for the stream, keep the row current (it ends by itself)
  useEffect(() => {
    if (!v?.playing && !v?.armed) return
    const t = setInterval(() => void call({ kind: 'get' }), 1500)
    return () => clearInterval(t)
  }, [v?.playing, v?.armed])
  const run = async (op: Record<string, unknown>) => {
    const r = await call(op)
    setErr(r.ok ? null : r.error)
  }
  const shown = vol ?? Math.round((v?.volume ?? 1) * 100)
  const busy = !!v && (v.playing || v.armed)
  return (
    <div className="live-intro-row" data-test="live-intro" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '8px 0' }}>
      <strong>Intro video</strong>
      <span className="muted small" title={v?.file ?? ''} style={{ minWidth: 0, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {v?.name ?? 'None picked'}
      </span>
      <button className="btn small" onClick={() => void run({ kind: 'pick' })} data-test="live-intro-pick">
        {v?.file ? 'Change…' : 'Pick video…'}
      </button>
      <label className="small" style={{ display: 'flex', alignItems: 'center', gap: 6 }} title="The intro's volume in the stream">
        Volume
        <input
          type="range"
          min={0}
          max={200}
          step={5}
          value={shown}
          onChange={(e) => setVol(Number(e.target.value))}
          onPointerUp={() => vol !== null && void run({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))}
          onKeyUp={() => vol !== null && void run({ kind: 'volume', volume: vol / 100 }).then(() => setVol(null))}
          data-test="live-intro-volume"
        />
        <span style={{ minWidth: 40 }}>{shown}%</span>
      </label>
      {busy ? (
        <button className="btn small" onClick={() => void run({ kind: 'stop' })} data-test="live-intro-stop">
          Stop
        </button>
      ) : (
        <button className="btn small primary" disabled={!v?.file} onClick={() => void run({ kind: 'play' })} data-test="live-intro-play">
          Play
        </button>
      )}
      <span className="muted small">{v?.playing ? 'Playing in the stream' : v?.armed ? 'Plays as soon as you go live' : ''}</span>
      {err && <span className="small" style={{ color: 'var(--danger, #e66)' }}>{err}</span>}
    </div>
  )
}

// Over the Layout preview: the intro, in step with the stream (muted while live).
export function LiveIntroStage(): React.JSX.Element | null {
  const v = useIntro()
  const ref = useRef<HTMLVideoElement>(null)
  const show = !!v?.url && (v.playing || v.armed)
  useEffect(() => {
    const el = ref.current
    if (!el || !v) return
    el.volume = v.live ? 0 : Math.min(1, v.volume)
    el.muted = v.live
    if (v.playing && v.startedAt) {
      const at = (Date.now() - v.startedAt) / 1000
      if (Math.abs(el.currentTime - at) > 1.5) el.currentTime = at
    }
    void el.play().catch(() => undefined)
  }, [v, show])
  if (!show || !v?.url) return null
  return (
    <video
      ref={ref}
      src={v.url}
      playsInline
      style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', objectFit: 'contain', background: '#000', zIndex: 60, pointerEvents: 'none' }}
      data-test="live-intro-stage"
    />
  )
}
