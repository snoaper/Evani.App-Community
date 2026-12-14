// The Motion tab's music controls, beside the finished video's exports: what the video plays as
// music and why it was chosen, "Not this music" (it is remembered, and the next best style for the
// brief and design plays instead; on a piece the Motion AI composed for the video, the AI writes a
// different one), "I like this", and the optional custom-track maker (an add-on that runs on this
// PC's graphics card; nothing downloads until Install is pressed).

import { useEffect, useState } from 'react'
import type { MotionMusicInfo } from '../../../shared/motion'
import { api, errorText } from '../util'

const BUSY = new Set(['installing', 'waiting', 'making'])

export default function MotionMusic({ pid, slug, version, onError }: { pid: string; slug: string; version: number; onError: (e: string) => void }) {
  const [info, setInfo] = useState<MotionMusicInfo | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'' | 'verdict' | 'install' | 'make'>('')

  useEffect(() => {
    let live = true
    void api
      .motionMusic(pid, slug)
      .then((i) => live && setInfo(i))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [pid, slug, version])

  // While the add-on installs or makes a track, look again every second and a half.
  const working = !!info && BUSY.has(info.gen.state)
  useEffect(() => {
    if (!working) return
    const t = setInterval(() => {
      void api
        .motionMusic(pid, slug)
        .then(setInfo)
        .catch(() => {})
    }, 1500)
    return () => clearInterval(t)
  }, [working, pid, slug])

  useEffect(() => setNote(''), [slug])

  if (!info) return null
  const m = info.music
  const g = info.gen

  const verdict = async (v: 'like' | 'reject') => {
    setBusy('verdict')
    try {
      const r = await api.motionMusicVerdict(pid, slug, v)
      if (!r.ok) onError(r.error)
      else {
        setInfo(r.info)
        setNote(r.message)
      }
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const install = async () => {
    setBusy('install')
    try {
      const r = await api.motionMusicInstall()
      if (!r.ok) onError(r.error)
      setInfo(await api.motionMusic(pid, slug))
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const make = async () => {
    setBusy('make')
    try {
      const r = await api.motionMusicMake(pid, slug)
      if (!r.ok) onError(r.error)
      else {
        setInfo(r.info)
        setNote(r.message)
      }
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const name = m ? m.label ?? (m.src ? m.src.split('/').pop() : m.preset) : null
  return (
    <div className="motion-music" data-test="motion-music">
      <div className="motion-music-top">
        <b>Music</b>
        <span className="ellipsis" title={m?.variant ?? undefined} data-test="motion-music-name">
          {name ?? 'None yet'}
          {m?.bpm ? <span className="muted small"> · {Math.round(m.bpm)} bpm</span> : null}
        </span>
        <span className="spacer" />
        {m && !m.song && (
          <>
            <button className="text-button small" disabled={!!busy || m.liked} aria-pressed={!!m.liked} onClick={() => void verdict('like')} title="Remember that you like this music: videos here lean towards it" data-test="motion-music-like">
              {m.liked ? 'Liked' : 'I like this'}
            </button>
            <button className="evanidev-tool" disabled={!!busy} onClick={() => void verdict('reject')} title={m.composed ? 'Ask Motion AI to write a different piece for this video (this one is remembered as turned down)' : "Swap it for the next best music for this video, and don't pick this style here again"} data-test="motion-music-reject">
              Not this music
            </button>
          </>
        )}
      </div>
      {m?.composed && m.variant && (
        <div className="muted small" data-test="motion-music-composed">
          Written by Motion AI: {m.variant}
        </div>
      )}
      {m?.reason && <div className="muted small" data-test="motion-music-reason">{m.reason}</div>}
      {m?.scoreProblem && (
        <div className="muted small" data-test="motion-music-score-problem">
          The composed piece has a mistake, so the picked style plays until Motion AI fixes it.
        </div>
      )}
      <details className="motion-music-custom" data-test="motion-music-custom">
        <summary className="small">Make a custom track</summary>
        {!g.installed ? (
          <>
            <p className="small">An optional add-on can make a track just for this video on this PC’s graphics card. It is a big download ({g.size}), and nothing is downloaded until you press Install.</p>
            <p className="small motion-music-rights">{g.rights}</p>
            <button className="evanidev-tool" disabled={!!busy || working} onClick={() => void install()} data-test="motion-music-install">
              Install the add-on
            </button>
          </>
        ) : (
          <>
            <p className="small motion-music-rights">{g.rights}</p>
            <button className="evanidev-tool" disabled={!!busy || working} onClick={() => void make()} data-test="motion-music-make">
              Make a custom track
            </button>
          </>
        )}
        {g.message && (
          <div className="small" role="status" data-test="motion-music-gen">
            {g.message}
          </div>
        )}
        {working && g.progress !== undefined && (
          <div className="motion-progress" role="progressbar" aria-label="Custom track progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={g.progress}>
            <div style={{ width: `${g.progress}%` }} />
          </div>
        )}
      </details>
      {note && (
        <div className="small" role="status" data-test="motion-music-note">
          {note}
        </div>
      )}
    </div>
  )
}
