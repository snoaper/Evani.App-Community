// One Android phone in an App Studio review frame (src/shared/androidPreview.ts):
// the phone's live picture on a canvas, with your clicks and drags as touches,
// typing as keys (Esc is the phone's Back), pasting as typed text and the
// wheel as a scroll. While the phone gets ready it shows the steps; when it
// can't, the reason in plain words with Try again; when the released app wants
// a sign-in, a note over the live phone.
//
// The pictures come straight from the phones' process (phoneStream.ts); the
// frame says how big it is on screen (so the phone sends no more pixels than
// that) and stops them while it's hidden.

import { useEffect, useRef, useState } from 'react'
import { PHONE_SCREEN, frameRequestSize, keyForPhone, pointerToDevice, wheelToPhone, type PhoneSide, type PhoneState, type PhoneInput } from '../../../shared/androidPreview'
import { onPhoneStream, sendToPhones } from '../phoneStream'

interface Props {
  side: PhoneSide
  state: PhoneState | null
  view: { width: number; height: number } // the screen's size in the frame (CSS pixels, before the zoom)
  scale: number
  active: boolean // the frame is showing (the tab is visible, nothing covers it)
  onAction: (action: 'retry' | 'screen' | 'restart') => void
  canvasRef?: (side: PhoneSide, el: HTMLCanvasElement | null) => void
}

const MOVE_MS = 8 // at most one finger move per this many ms

export default function PhoneScreen({ side, state, view, scale, active, onAction, canvasRef }: Props) {
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const [streaming, setStreaming] = useState(false)
  const [showAnyway, setShowAnyway] = useState(false)
  const [noticeHidden, setNoticeHidden] = useState(false)
  const [showDetail, setShowDetail] = useState(false)
  const drawn = useRef(false)
  const phase = state?.phase ?? 'idle'
  const live = phase === 'ready' || phase === 'signin' || (phase === 'failed' && showAnyway && state?.error?.kind === 'screen')

  useEffect(() => {
    if (phase !== 'failed') setShowAnyway(false)
    if (phase !== 'signin') setNoticeHidden(false)
  }, [phase])

  // ---- Pictures in ----
  useEffect(
    () =>
      onPhoneStream((m) => {
        if (m.side !== side) return
        if (m.type === 'stream') {
          setStreaming(m.on)
          if (!m.on) drawn.current = false
          return
        }
        const c = canvas.current
        if (c && m.pixels.length >= m.width * m.height * 4) {
          if (c.width !== m.width || c.height !== m.height) {
            c.width = m.width
            c.height = m.height
          }
          const ctx = c.getContext('2d', { alpha: false })
          if (ctx) ctx.putImageData(new ImageData(new Uint8ClampedArray(m.pixels.buffer as ArrayBuffer, m.pixels.byteOffset, m.width * m.height * 4), m.width, m.height), 0, 0)
          drawn.current = true
        }
        sendToPhones({ type: 'drawn', side, seq: m.seq })
      }),
    [side]
  )

  // ---- The frame's size on screen, and whether it shows ----
  const wantStream = active && live
  useEffect(() => {
    const send = () => {
      const size = frameRequestSize({ cssWidth: view.width * scale, cssHeight: view.height * scale, pixelRatio: window.devicePixelRatio || 1 })
      sendToPhones({ type: 'view', side, width: size.width, height: size.height, visible: wantStream && document.visibilityState === 'visible' })
    }
    send()
    document.addEventListener('visibilitychange', send)
    return () => document.removeEventListener('visibilitychange', send)
  }, [side, wantStream, view.width, view.height, scale])
  useEffect(
    () => () => {
      sendToPhones({ type: 'view', side, width: 2, height: 2, visible: false })
    },
    [side]
  )

  // ---- Input out ----
  const send = (input: PhoneInput) => sendToPhones({ type: 'input', side, input })
  const finger = useRef<{ down: boolean; last: number; x: number; y: number }>({ down: false, last: 0, x: 0, y: 0 })

  const at = (e: { clientX: number; clientY: number }, clamp = false) => {
    const c = canvas.current
    if (!c) return null
    const r = c.getBoundingClientRect()
    return pointerToDevice({ x: e.clientX - r.left, y: e.clientY - r.top }, { width: r.width, height: r.height }, PHONE_SCREEN, clamp)
  }

  useEffect(() => {
    const c = canvas.current
    if (!c) return
    // The wheel needs a listener that may cancel the page's own scrolling.
    const onWheel = (e: WheelEvent) => {
      if (!live) return
      e.preventDefault()
      const p = at(e, true)
      const r = c.getBoundingClientRect()
      const dy = wheelToPhone(e.deltaY, e.deltaMode, r.height, PHONE_SCREEN.height)
      if (p && dy) send({ type: 'wheel', x: p.x, y: p.y, dy, dx: 0 })
    }
    c.addEventListener('wheel', onWheel, { passive: false })
    return () => c.removeEventListener('wheel', onWheel)
  }, [live, side])

  const pointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!live || e.button !== 0) return
    const p = at(e)
    if (!p) return
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    finger.current = { down: true, last: performance.now(), x: p.x, y: p.y }
    send({ type: 'touch', x: p.x, y: p.y, down: true })
  }
  const pointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const f = finger.current
    if (!f.down) return
    const now = performance.now()
    if (now - f.last < MOVE_MS) return
    const p = at(e, true)
    if (!p || (p.x === f.x && p.y === f.y)) return
    f.last = now
    f.x = p.x
    f.y = p.y
    send({ type: 'touch', x: p.x, y: p.y, down: true })
  }
  const pointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const f = finger.current
    if (!f.down) return
    f.down = false
    const p = at(e, true) ?? { x: f.x, y: f.y }
    send({ type: 'touch', x: p.x, y: p.y, down: false })
  }

  const keyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!live) return
    const k = keyForPhone(e)
    if (!k) return
    e.preventDefault()
    e.stopPropagation()
    send(k)
  }
  const paste = (e: React.ClipboardEvent<HTMLCanvasElement>) => {
    const text = e.clipboardData.getData('text/plain')
    if (!live || !text) return
    e.preventDefault()
    send({ type: 'text', text: text.slice(0, 2000) })
  }

  // ---- What shows over it ----
  const note = { transform: `scale(${1 / scale})`, transformOrigin: '0 0', width: view.width * scale, height: view.height * scale }
  const steps = state?.steps ?? []
  const lastLine = state?.log?.length ? state.log[state.log.length - 1] : ''

  return (
    <>
      <canvas
        ref={(el) => {
          canvas.current = el
          canvasRef?.(side, el)
        }}
        className={`phone-canvas${live ? ' live' : ''}`}
        tabIndex={live ? 0 : -1}
        width={PHONE_SCREEN.width / 2}
        height={PHONE_SCREEN.height / 2}
        title={live ? 'The phone: click and drag to touch, type to type, Esc for Back, the wheel to scroll' : ''}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        onKeyDown={keyDown}
        onPaste={paste}
        onContextMenu={(e) => e.preventDefault()}
      />
      {!live && (
        <div className="review-slot-note phone-note" style={note}>
          {phase === 'failed' && state?.error ? (
            <div className="phone-error">
              <strong>{state.error.title}</strong>
              {state.error.detail &&
                (state.error.detail.length > 260 && !showDetail ? (
                  <button className="text-button small" onClick={() => setShowDetail(true)}>
                    Show the details
                  </button>
                ) : (
                  <pre className="studio-install phone-detail">{state.error.detail}</pre>
                ))}
              <div className="row">
                <button className="primary" onClick={() => onAction('retry')}>
                  Try again
                </button>
                {state.error.kind === 'screen' && (
                  <button onClick={() => setShowAnyway(true)} title="Use the phone as it is">
                    Show the phone anyway
                  </button>
                )}
              </div>
            </div>
          ) : phase === 'stopped' ? (
            <p className="muted">The phone is off.</p>
          ) : (
            <div className="phone-steps">
              {steps.length ? (
                <ol>
                  {steps.map((s) => (
                    <li key={s.id} className={s.state}>
                      <span className="phone-step-mark">{s.state === 'done' ? '✓' : s.state === 'doing' ? <span className="spinner" /> : '·'}</span>
                      {s.label}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="muted">
                  <span className="spinner" /> Getting the phone…
                </p>
              )}
              {lastLine && <div className="phone-log muted small ellipsis" title={state?.log?.join('\n')}>{lastLine}</div>}
            </div>
          )}
        </div>
      )}
      {live && !streaming && (
        <div className="review-slot-note phone-note" style={note}>
          <p className="muted">
            <span className="spinner" /> Connecting to the phone…
          </p>
        </div>
      )}
      {phase === 'signin' && state?.notice && !noticeHidden && (
        <div className="phone-notice" style={{ transform: `scale(${1 / scale})`, transformOrigin: '0 0', width: view.width * scale }}>
          <span>{state.notice}</span>
          <span className="row">
            <button className="small" onClick={() => onAction('screen')} title="Look again now that you’ve signed in">
              I’ve signed in
            </button>
            <button className="icon-button small" title="Hide this note" onClick={() => setNoticeHidden(true)}>
              ✕
            </button>
          </span>
        </div>
      )}
    </>
  )
}
