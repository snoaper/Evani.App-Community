// A live, watch-only view of the window an agent is driving (src/main/watch.ts):
// Chrome, Blender, a desktop app, or a program from the PC button's list.
//
// It captures just that one window, a few frames a second and scaled down
// (WATCH_FPS, WATCH_MAX), into a muted <video> nothing can click: watching
// never focuses, raises, resizes or types into the window. The capture stops
// when you close the panel, when the window closes, and when the agent's
// session ends ("Session ended": the last picture stays, dimmed).
//
// Where it sits is watchHost.tsx's (inside the project panel, never over the
// chat): drag its header to move it, its bottom-left corner to size it, or
// minimise it to a chip (it keeps watching; restore shows it again).

import { useEffect, useRef, useState } from 'react'
import { isJpegBase64, liveFrameBox, liveNote } from '../../../shared/reveal'
import { WATCH_FPS, WATCH_MAX, WATCH_WORDS, type WatchSource } from '../../../shared/watch'
import { clampPlace, type Place, type Rect } from '../../../shared/watchLayout'
import { api } from '../util'
import { useWatchLive } from '../watchStore'
import '../watch.css'

export interface WatchSpec {
  key: string // the target's id, or `proc:<pid>`
  title: string // "Chrome", "Blender", the app or program
  where: string // "Weather app › Orchestrator"
  targetId?: string // an agent's target: ends with its session
  pid?: number // a program from the PC button's list
  named?: boolean // call it by its window's title once it's showing (a desktop app)
  live?: number // a headless test browser's pid: its page, over its debugging port (src/main/reveal.ts)
}

type State = { kind: 'finding' } | { kind: 'live'; title: string } | { kind: 'ended' } | { kind: 'closed' } | { kind: 'message'; text: string }

async function capture(sourceId: string): Promise<MediaStream> {
  // Electron's way to capture one window by its id; the frame rate and size are caps.
  const video = { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth: WATCH_MAX.width, maxHeight: WATCH_MAX.height, maxFrameRate: WATCH_FPS } }
  return navigator.mediaDevices.getUserMedia({ audio: false, video } as unknown as MediaStreamConstraints)
}

const CHIP_W = 230
// A live view whose frames keep failing (this many in a row, none good yet) says it can't be shown.
const BAD_FRAMES = 3

interface Props {
  spec: WatchSpec
  area: Rect // where it may go (the project panel)
  place?: Place // where it is (none while minimised)
  minimised: boolean
  chipIndex: number // its place in the row of chips, while minimised
  chipRow: Rect
  onPlace: (p: Place) => void // moved or sized: remember it
  onMinimise: (min: boolean) => void
  onClose: () => void
}

export default function WatchPanel({ spec, area, place, minimised, chipIndex, chipRow, onPlace, onMinimise, onClose }: Props) {
  const [state, setState] = useState<State>({ kind: 'finding' })
  // While dragging: where it is now (saved when you let go).
  const [moving, setMoving] = useState<Place | null>(null)
  const drag = useRef<{ x: number; y: number; start: Place; mode: 'move' | 'size'; now?: Place } | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const live = useWatchLive(spec.targetId)

  const [last, setLast] = useState<string | null>(null)

  // How big its pictures should be: about what the screen area shows, in real pixels
  // (null while it's hidden, e.g. minimised: the main process then uses its default).
  const screenBox = () => {
    const el = screen.current
    return el ? liveFrameBox(el.clientWidth, el.clientHeight, window.devicePixelRatio) : null
  }

  // Stop capturing; keep the last picture (a stopped video goes black).
  const stop = () => {
    const v = video.current
    if (stream.current && v && v.videoWidth > 0) {
      try {
        const c = document.createElement('canvas')
        c.width = v.videoWidth
        c.height = v.videoHeight
        c.getContext('2d')?.drawImage(v, 0, 0)
        setLast(c.toDataURL('image/jpeg', 0.8))
      } catch {
        // No picture to keep: the message still says why it stopped.
      }
    }
    stream.current?.getTracks().forEach((t) => t.stop())
    stream.current = null
  }

  // A headless test browser: frames of its page arrive from the main process (no window to capture).
  // Each is decoded before it's shown, so a picture that can't load is never put
  // on screen (no broken-picture icon): until a good one comes, it says why.
  const [frame, setFrame] = useState<string | null>(null)
  const [bad, setBad] = useState(0) // frames that weren't pictures, since the last good one
  const [waitingPage, setWaitingPage] = useState(false) // the test has no page open just now
  useEffect(() => {
    const pid = spec.live
    if (!pid) return
    let gone = false
    let sent = 0 // frames in arrival order: only a newer one replaces what's shown
    let shown = 0
    const off = api.onRevealFrame((f) => {
      if (gone || f.pid !== pid) return
      if (f.ended) return setState((was) => (was.kind === 'live' || was.kind === 'finding' ? { kind: 'closed' } : was))
      if (f.waiting) {
        shown = ++sent
        setFrame(null)
        setBad(0)
        setWaitingPage(true)
        return
      }
      if (!isJpegBase64(f.data)) return void (f.bad && setBad((n) => n + 1))
      const n = ++sent
      const url = `data:image/jpeg;base64,${f.data}`
      const img = new Image()
      img.src = url
      img
        .decode()
        .then(() => {
          if (gone || n <= shown) return
          shown = n
          setFrame(url)
          setBad(0)
          setWaitingPage(false)
          if (f.title) setState((was) => (was.kind === 'live' && was.title !== f.title ? { kind: 'live', title: f.title! } : was))
        })
        .catch(() => !gone && setBad((b) => b + 1))
    })
    api
      .revealLiveStart(pid, screenBox() ?? undefined)
      .then((r) => {
        if (gone) return
        setState((was) => (was.kind === 'closed' ? was : r.ok ? { kind: 'live', title: r.title } : { kind: 'message', text: r.message }))
      })
      .catch(() => !gone && setState({ kind: 'message', text: WATCH_WORDS.failed }))
    return () => {
      gone = true
      off()
      void api.revealLiveStop(pid).catch(() => {})
    }
  }, [spec.key])

  // Sizing the panel (or the app, or moving to another screen) asks for pictures at the new size,
  // so the page stays sharp and, scaled to fit, is always shown whole. Debounced: a drag is many sizes.
  useEffect(() => {
    const pid = spec.live
    const el = screen.current
    if (!pid || !el || typeof ResizeObserver === 'undefined') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const send = () => {
      const box = screenBox()
      if (box) void api.revealLiveSize(pid, box).catch(() => {})
    }
    const ro = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(send, 250)
    })
    ro.observe(el)
    return () => {
      clearTimeout(timer)
      ro.disconnect()
    }
  }, [spec.key])

  useEffect(() => {
    if (spec.live) return
    let gone = false
    void (async () => {
      let source: WatchSource
      try {
        source = spec.targetId ? await api.watchSource(spec.targetId) : await api.watchProcSource(spec.pid ?? 0, spec.title)
      } catch {
        source = { ok: false, message: WATCH_WORDS.failed }
      }
      if (gone) return
      if (!source.ok) return setState(source.message === WATCH_WORDS.ended ? { kind: 'ended' } : { kind: 'message', text: source.message })
      try {
        const s = await capture(source.sourceId)
        if (gone) return s.getTracks().forEach((t) => t.stop())
        stream.current = s
        const track = s.getVideoTracks()[0]
        track?.addEventListener('ended', () => {
          if (!gone) setState((was) => (was.kind === 'live' ? { kind: 'closed' } : was))
        })
        if (video.current) video.current.srcObject = s
        setState({ kind: 'live', title: source.title })
      } catch {
        if (!gone) setState({ kind: 'message', text: `${WATCH_WORDS.failed} It may be closed or minimised.` })
      }
    })()
    return () => {
      gone = true
      stop()
    }
  }, [spec.key])

  // The agent's session ended: stop capturing, keep the last picture.
  useEffect(() => {
    if (live) return
    stop()
    setState({ kind: 'ended' })
  }, [live])

  useEffect(() => {
    if (state.kind === 'closed') stop()
  }, [state.kind])

  const note =
    state.kind === 'finding'
      ? WATCH_WORDS.finding
      : state.kind === 'ended'
        ? WATCH_WORDS.ended
        : state.kind === 'closed'
          ? WATCH_WORDS.closed
          : state.kind === 'message'
            ? state.text
            : spec.live
              ? liveNote({ hasFrame: !!frame, bad: bad >= BAD_FRAMES, waitingPage })
              : ''
  const showing = spec.live
    ? !!frame && !waitingPage
    : state.kind === 'live' || ((state.kind === 'ended' || state.kind === 'closed') && !!video.current?.srcObject)

  // Moving (by the header) and sizing (by the bottom-left corner, keeping the right edge).
  const at = moving ?? place
  const startDrag = (e: React.PointerEvent, mode: 'move' | 'size') => {
    if (minimised || !place || e.button !== 0 || (mode === 'move' && (e.target as Element).closest('button'))) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, start: place, mode }
  }
  const onDrag = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    const width = d.start.width - dx
    d.now =
      d.mode === 'move'
        ? clampPlace({ ...d.start, x: d.start.x + dx, y: d.start.y + dy }, area)
        : clampPlace({ x: d.start.x + d.start.width - width, y: d.start.y, width }, area)
    setMoving(d.now)
  }
  const endDrag = () => {
    const d = drag.current
    if (!d) return
    drag.current = null
    if (d.now) onPlace(d.now) // the latest, even if the last move hasn't been drawn yet
    setMoving(null)
  }

  const chipLeft = chipRow.x + chipRow.width - (chipIndex + 1) * CHIP_W - chipIndex * 8
  const box: React.CSSProperties = minimised
    ? { left: Math.max(chipRow.x, chipLeft), top: chipRow.y, width: CHIP_W }
    : at
      ? { left: at.x, top: at.y, width: at.width }
      : { visibility: 'hidden' }
  const shownTitle = spec.named && state.kind === 'live' ? state.title : spec.title

  return (
    <section
      className={`watch-panel${minimised ? ' min' : ''}${moving ? ' moving' : ''}`}
      style={box}
      role="dialog"
      aria-label={`Watching ${spec.title}`}
      data-test="watch-panel"
      data-state={state.kind}
      data-key={spec.key}
      data-min={minimised ? '1' : undefined}
    >
      <header className="watch-head" onPointerDown={(e) => startDrag(e, 'move')} onPointerMove={onDrag} onPointerUp={endDrag} onPointerCancel={endDrag} title={minimised ? undefined : 'Drag to move'}>
        <span className={`watch-dot${state.kind === 'live' ? ' live' : ''}`} aria-hidden />
        <div className="watch-titles">
          <div className="watch-title ellipsis" title={state.kind === 'live' ? state.title : spec.title}>
            Watching {shownTitle}
          </div>
          <div className="watch-where ellipsis muted">{spec.where}</div>
        </div>
        {minimised ? (
          <button className="watch-btn" title="Show it again" aria-label="Restore" data-test="watch-restore" onClick={() => onMinimise(false)}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
              <rect x="3" y="3.5" width="10" height="9" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
            </svg>
          </button>
        ) : (
          <button className="watch-btn" title="Minimise to a chip (it keeps watching)" aria-label="Minimise" data-test="watch-minimise" onClick={() => onMinimise(true)}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
              <path d="M3.5 11.5h9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        )}
        <button className="watch-btn" title="Stop watching" aria-label="Close" data-test="watch-close" onClick={onClose}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      <div className="watch-only small">
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
          <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </svg>
        {WATCH_WORDS.only}
      </div>
      <div ref={screen} className={`watch-screen${showing ? '' : ' empty'}${state.kind === 'ended' || state.kind === 'closed' ? ' over' : ''}`} aria-hidden={!showing}>
        {spec.live ? (
          frame &&
          !waitingPage && (
            <img
              className="watch-frame"
              src={frame}
              alt=""
              draggable={false}
              data-test="watch-frame"
              onError={() => {
                setFrame(null)
                setBad((b) => b + 1)
              }}
            />
          )
        ) : (
          <video ref={video} autoPlay muted playsInline disablePictureInPicture tabIndex={-1} data-test="watch-video" />
        )}
        {last && state.kind !== 'live' &&<img className="watch-last" src={last} alt="" draggable={false} data-test="watch-last" />}
        {note && (
          <div className="watch-message" role="status" data-test="watch-message">
            {note}
          </div>
        )}
      </div>
      {!minimised && (
        <div className="watch-resize" title="Drag to resize" data-test="watch-resize" onPointerDown={(e) => startDrag(e, 'size')} onPointerMove={onDrag} onPointerUp={endDrag} onPointerCancel={endDrag} aria-hidden>
          <svg viewBox="0 0 12 12" width="12" height="12">
            <path d="M2 4l6 6M2 8l2 2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </div>
      )}
    </section>
  )
}
