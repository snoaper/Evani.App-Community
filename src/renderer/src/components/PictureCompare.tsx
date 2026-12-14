// The picture comparison viewer: an "Expected" picture and a "Current result" picture side by side, in the way an image
// change is reviewed in a design tool. Stands alone: plain props, no knowledge of review findings (the paged findings dialog
// places it at the top of each page).
//
//   - Side by side by default (stacked when its own box is narrow); both pictures fitted without distortion.
//   - Zoom and pan (wheel, drag, + / - / Fit buttons, keys on a focused picture), shared, so the same spot stays lined up.
//   - Overlay (an opacity slider) and Difference (changed pixels in pink, with a small tolerance) only when both pictures
//     are the same pixel size; otherwise only side by side.
//   - One side missing: the other alone, with a plain line. Areas to outline are drawn on the current picture.
//   - A picture that can't be shown says so in words, never a broken icon; one Evani.App never had "wasn't captured" (REPO-17).
//
// The maths is in src/shared/pictureCompare.ts (tests/pictureCompare.test.mjs); the look in ../pictureCompare.css, which uses
// the app's own colours so Dark, Light and Sticker all follow.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import {
  DEFAULT_TOLERANCE,
  FIT_VIEW,
  MODE_LABELS,
  availableModes,
  boxAspect,
  clampZoom,
  diffPixels,
  diffSummary,
  keyAction,
  layoutPicture,
  outlineBox,
  panBy,
  wheelFactor,
  zoomAt,
  zoomPercent,
  ZOOM_STEP,
  type CompareMode,
  type Rect,
  type Size,
  type View
} from '../../../shared/pictureCompare'
import '../pictureCompare.css'

/** A picture to show: a source the renderer can display (a data: URL, a blob: URL, a file or http address), or a reason it isn't there. */
export type ComparePicture = {
  src?: string | null
  /** A short line under the heading, e.g. the picture's name. */
  caption?: string
  /** `missing`: Evani.App never had it ("wasn't captured"). `unreadable`: it is there but can't be read (say why in `why`). `loading`: still being read. */
  status?: 'loading' | 'missing' | 'unreadable'
  why?: string
}

export type PictureCompareProps = {
  expected?: ComparePicture | null
  current?: ComparePicture | null
  /** Areas to outline on the current picture, in that picture's own pixels. */
  areas?: Rect[]
  /** Areas to outline on the current picture as fractions (0 to 1) of its size, as a review finding names them (QQ-18). */
  areaFractions?: { x: number; y: number; w: number; h: number }[]
  /** Per-channel difference (0-255) that still counts as the same pixel in Difference mode. */
  tolerance?: number
  className?: string
}

type Loaded =
  | { state: 'none' }
  | { state: 'loading' }
  | { state: 'missing' }
  | { state: 'failed'; why?: string }
  | { state: 'ok'; size: Size; img: HTMLImageElement; src: string }

/** Reads a picture's size by loading it; a failure is a plain state, never a broken icon. */
function usePicture(p: ComparePicture | null | undefined): Loaded {
  const src = p?.src ?? ''
  const status = p?.status
  const why = p?.why
  const present = !!p
  // No picture given: none from the first frame (never a moment's empty "Expected" box).
  const [loaded, setLoaded] = useState<Loaded>(() => (present ? { state: 'loading' } : { state: 'none' }))
  useEffect(() => {
    if (!present) return setLoaded({ state: 'none' })
    if (status === 'missing') return setLoaded({ state: 'missing' })
    if (status === 'unreadable') return setLoaded({ state: 'failed', why })
    if (!src) return setLoaded(status === 'loading' ? { state: 'loading' } : { state: 'missing' })
    let gone = false
    setLoaded({ state: 'loading' })
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (gone) return
      const size = { width: img.naturalWidth, height: img.naturalHeight }
      setLoaded(size.width > 0 && size.height > 0 ? { state: 'ok', size, img, src } : { state: 'failed' })
    }
    img.onerror = () => !gone && setLoaded({ state: 'failed' })
    img.src = src
    return () => {
      gone = true
      img.onload = null
      img.onerror = null
    }
  }, [present, src, status, why])
  return loaded
}

const stateLine = (l: Loaded): string => {
  switch (l.state) {
    case 'loading':
      return 'Loading…'
    case 'missing':
      return "This picture wasn't captured."
    case 'failed':
      return l.why ? `This picture is ${l.why}.` : "This picture can't be shown."
    default:
      return ''
  }
}

/** A box showing one picture's layer (or a plain line), zoomed and panned by the shared view. */
function Stage({
  natural,
  view,
  onView,
  label,
  children,
  line
}: {
  natural?: Size
  view: View
  onView: (v: View) => void
  label: string
  children?: ReactNode
  line?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [dims, setDims] = useState<Size>({ width: 0, height: 0 })
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ x: number; y: number; id: number } | null>(null)
  const hasPicture = !!natural
  const latest = useRef({ natural, dims, view, onView })
  latest.current = { natural, dims, view, onView }

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const read = (): void => setDims((d) => (d.width === el.clientWidth && d.height === el.clientHeight ? d : { width: el.clientWidth, height: el.clientHeight }))
    read()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasPicture])

  // The wheel needs a listener that may cancel the page's own scrolling; React's onWheel can't.
  useEffect(() => {
    const el = box.current
    if (!el || !natural) return
    const onWheel = (e: WheelEvent): void => {
      const { natural: n, dims: d, view: v, onView: set } = latest.current
      if (!n || d.width <= 0) return
      const f = wheelFactor(e.deltaY, e.deltaMode)
      if (f === 1) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      set(zoomAt(v, n, d, v.zoom * f, { x: e.clientX - r.left, y: e.clientY - r.top }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [natural])

  const rect = natural && dims.width > 0 ? layoutPicture(natural, dims, view) : undefined
  const scale = rect && natural ? rect.width / natural.width : 0

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!natural || e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* a synthetic pointer: carry on without capture */
    }
    setDragging(true)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d || !natural || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    d.x = e.clientX
    d.y = e.clientY
    if (dx || dy) onView(panBy(view, natural, dims, dx, dy))
  }
  const endDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (drag.current?.id === e.pointerId) drag.current = null
    setDragging(false)
  }
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!natural || e.ctrlKey || e.metaKey || e.altKey) return
    const a = keyAction(e.key, dims, e.shiftKey)
    if (!a) return
    e.preventDefault()
    if (a.kind === 'fit') onView(FIT_VIEW)
    else if (a.kind === 'zoom') onView(zoomAt(view, natural, dims, view.zoom * (a.direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP)))
    else onView(panBy(view, natural, dims, a.dx, a.dy))
  }

  if (!natural) {
    return (
      <div className="pc-stage pc-stage-empty" role="group" aria-label={label}>
        <span className="pc-line">{line}</span>
      </div>
    )
  }
  return (
    <div
      ref={box}
      className="pc-stage"
      data-zoomed={view.zoom > 1.001 ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      role="group"
      aria-label={`${label}. Plus and minus zoom, the arrow keys move, 0 fits the whole picture.`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    >
      <div className="pc-layer" data-sharp={scale > 2 ? 'true' : undefined} style={{ left: rect?.x ?? 0, top: rect?.y ?? 0, width: rect?.width ?? 0, height: rect?.height ?? 0 }}>
        {children}
      </div>
    </div>
  )
}

function Outlines({ areas, natural }: { areas?: Rect[]; natural: Size }) {
  const boxes = (areas ?? []).map((a) => outlineBox(a, natural)).filter((b): b is NonNullable<typeof b> => !!b)
  return (
    <>
      {boxes.map((b, i) => (
        <span key={i} className="pc-outline" data-test="picture-outline" aria-hidden="true" style={{ left: `${b.left}%`, top: `${b.top}%`, width: `${b.width}%`, height: `${b.height}%` }} />
      ))}
    </>
  )
}

const imgOf = (l: Loaded): string => (l.state === 'ok' ? l.src : '')

export function PictureCompare({ expected, current, areas: pixelAreas, areaFractions, tolerance = DEFAULT_TOLERANCE, className }: PictureCompareProps) {
  const exp = usePicture(expected)
  const cur = usePicture(current)
  // Fractions become the current picture's own pixels once it has loaded.
  const fracSize = cur.state === 'ok' ? cur.size : undefined
  const areas = useMemo<Rect[] | undefined>(
    () => (areaFractions?.length && fracSize ? [...(pixelAreas ?? []), ...areaFractions.map((f) => ({ x: f.x * fracSize.width, y: f.y * fracSize.height, width: f.w * fracSize.width, height: f.h * fracSize.height }))] : pixelAreas),
    [pixelAreas, areaFractions, fracSize]
  )
  const [mode, setMode] = useState<CompareMode>('side')
  const [view, setView] = useState<View>(FIT_VIEW)
  const [mix, setMix] = useState(50)
  const [diff, setDiff] = useState<{ state: 'busy' } | { state: 'ok'; text: string } | { state: 'error' }>({ state: 'busy' })
  const canvas = useRef<HTMLCanvasElement>(null)
  const ids = useId()

  const expSize = exp.state === 'ok' ? exp.size : undefined
  const curSize = cur.state === 'ok' ? cur.size : undefined
  const modes = useMemo(() => availableModes(expSize, curSize), [expSize, curSize])
  const active: CompareMode = modes.includes(mode) ? mode : 'side'

  // A new picture starts again at fit, in side by side.
  const key = `${expected?.src ?? ''}|${current?.src ?? ''}`
  useEffect(() => {
    setView(FIT_VIEW)
    setMode('side')
  }, [key])

  // Difference: compare the two pictures' pixels on a canvas and paint the changes.
  const showDiff = active === 'difference' && exp.state === 'ok' && cur.state === 'ok'
  useEffect(() => {
    if (!showDiff || exp.state !== 'ok' || cur.state !== 'ok') return
    const { width, height } = exp.size
    try {
      const read = (img: HTMLImageElement): Uint8ClampedArray => {
        const c = document.createElement('canvas')
        c.width = width
        c.height = height
        const ctx = c.getContext('2d', { willReadFrequently: true })
        if (!ctx) throw new Error('no canvas')
        ctx.drawImage(img, 0, 0, width, height)
        return ctx.getImageData(0, 0, width, height).data
      }
      const result = diffPixels(read(exp.img), read(cur.img), width, height, tolerance)
      const out = canvas.current
      const ctx = out?.getContext('2d')
      if (!out || !ctx) throw new Error('no canvas')
      out.width = width
      out.height = height
      ctx.putImageData(new ImageData(result.pixels, width, height), 0, 0)
      setDiff({ state: 'ok', text: diffSummary(result) })
    } catch {
      setDiff({ state: 'error' })
    }
  }, [showDiff, exp, cur, tolerance])

  const aspect = boxAspect([expSize, curSize])
  const style = { '--pc-aspect': aspect } as CSSProperties
  const anyOk = !!expSize || !!curSize
  const zoomBy = useCallback((f: number) => setView((v) => (clampZoom(v.zoom * f) <= 1 ? FIT_VIEW : { ...v, zoom: clampZoom(v.zoom * f) })), [])

  const hasExpected = exp.state !== 'none'
  const hasCurrent = cur.state !== 'none'
  const outlined = (areas ?? []).filter((a) => curSize && outlineBox(a, curSize)).length

  const pane = (kind: 'expected' | 'current', l: Loaded, p: ComparePicture | null | undefined, heading: string): ReactNode => {
    const ok = l.state === 'ok'
    return (
      <figure className="pc-pane" data-pane={kind} data-state={l.state}>
        <Stage natural={ok ? l.size : undefined} view={view} onView={setView} label={heading} line={stateLine(l)}>
          {ok && (
            <>
              <img src={imgOf(l)} alt={heading} draggable={false} decoding="async" />
              {kind === 'current' && <Outlines areas={areas} natural={l.size} />}
            </>
          )}
        </Stage>
        <figcaption className="pc-cap">
          <span className="pc-cap-name">{heading}</span>
          {p?.caption && (
            <span className="pc-cap-extra" title={p.caption}>
              {p.caption}
            </span>
          )}
          {kind === 'current' && outlined > 0 && <span className="pc-sr">{outlined === 1 ? ' One area is outlined.' : ` ${outlined} areas are outlined.`}</span>}
        </figcaption>
      </figure>
    )
  }

  let body: ReactNode
  let note: string | undefined
  if (!hasExpected && !hasCurrent) {
    body = <p className="pc-line pc-none">There are no pictures to show.</p>
  } else if (active === 'overlay' && expSize && cur.state === 'ok' && exp.state === 'ok') {
    body = (
      <figure className="pc-pane" data-pane="overlay">
        <Stage natural={expSize} view={view} onView={setView} label="Expected picture with the current result over it">
          <img src={exp.src} alt="Expected" draggable={false} decoding="async" />
          <img className="pc-over" src={cur.src} alt="Current result" draggable={false} decoding="async" style={{ opacity: mix / 100 }} />
          <Outlines areas={areas} natural={expSize} />
        </Stage>
        <figcaption className="pc-cap pc-mix">
          <label htmlFor={`${ids}-mix`}>
            <span className="pc-mix-end">Expected</span>
            <input
              id={`${ids}-mix`}
              type="range"
              min={0}
              max={100}
              step={1}
              value={mix}
              onChange={(e) => setMix(Number(e.target.value))}
              aria-label="How much of the current result shows over the expected picture"
              aria-valuetext={`${mix}% current result`}
            />
            <span className="pc-mix-end">Current result</span>
          </label>
        </figcaption>
      </figure>
    )
  } else if (active === 'difference' && expSize && cur.state === 'ok' && exp.state === 'ok') {
    body = (
      <figure className="pc-pane" data-pane="difference">
        {diff.state === 'error' ? (
          <Stage view={view} onView={setView} label="Difference" line="These pictures can't be compared here." />
        ) : (
          <Stage natural={expSize} view={view} onView={setView} label="Difference between the expected picture and the current result">
            <canvas ref={canvas} className="pc-diff" role="img" aria-label="Differences, in pink" />
            <Outlines areas={areas} natural={expSize} />
          </Stage>
        )}
        <figcaption className="pc-cap">
          <span className="pc-cap-name">Difference</span>
          <span className="pc-cap-extra" data-test="picture-diff-summary">
            {diff.state === 'ok' ? diff.text : diff.state === 'error' ? "These pictures can't be compared here." : 'Comparing…'}
          </span>
        </figcaption>
      </figure>
    )
  } else if (hasExpected && hasCurrent) {
    body = (
      <div className="pc-pair">
        {pane('expected', exp, expected, 'Expected')}
        {pane('current', cur, current, 'Current result')}
      </div>
    )
    if (exp.state === 'ok' && cur.state === 'ok' && modes.length === 1) note = "The two pictures are different sizes, so they can't be laid over each other."
  } else if (hasCurrent) {
    body = <div className="pc-pair pc-solo">{pane('current', cur, current, 'Current result')}</div>
    note = 'There is no expected picture to compare with.'
  } else {
    body = <div className="pc-pair pc-solo">{pane('expected', exp, expected, 'Expected')}</div>
    note = 'There is no current result to compare with.'
  }

  return (
    <section className={`pc${className ? ` ${className}` : ''}`} style={style} data-test="picture-compare" data-mode={active} aria-label="Picture comparison">
      {(modes.length > 1 || anyOk) && (
        <div className="pc-bar">
          {modes.length > 1 && (
            <div className="pc-seg" role="group" aria-label="How to compare the pictures">
              {modes.map((m) => (
                <button key={m} type="button" className="pc-seg-btn" aria-pressed={active === m} data-mode={m} onClick={() => setMode(m)}>
                  {MODE_LABELS[m]}
                </button>
              ))}
            </div>
          )}
          {anyOk && (
            <div className="pc-zoom" role="group" aria-label="Zoom">
              <button type="button" className="pc-btn" aria-label="Zoom out" title="Zoom out (−)" data-act="out" disabled={view.zoom <= 1} onClick={() => zoomBy(1 / ZOOM_STEP)}>
                −
              </button>
              <output className="pc-zoom-read" aria-live="polite" aria-label="Zoom level">
                {zoomPercent(view.zoom)}
              </output>
              <button type="button" className="pc-btn" aria-label="Zoom in" title="Zoom in (+)" data-act="in" onClick={() => zoomBy(ZOOM_STEP)}>
                +
              </button>
              <button type="button" className="pc-btn pc-fit" aria-label="Fit the whole picture" title="Fit the whole picture (0)" data-act="fit" disabled={view.zoom <= 1} onClick={() => setView(FIT_VIEW)}>
                Fit
              </button>
            </div>
          )}
        </div>
      )}
      {body}
      {note && <p className="pc-line pc-note">{note}</p>}
      {anyOk && <p className="pc-hint">Scroll to zoom, drag to move. Click a picture, then use + − 0 and the arrow keys.</p>}
    </section>
  )
}

/** An area to outline: x, y, width, height in the current picture's own pixels. */
export type CompareArea = Rect
