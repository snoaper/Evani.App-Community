// A texture shown flat: the file's own pixels (HDR/EXR tone-mapped with an
// exposure slider), R/G/B/A toggles (one channel alone shows as grey), zoom
// with the wheel, drag to pan, double-click to fit. Works for texture files
// and for textures picked from a model's materials. For a changed file it can
// flip to the last committed version, or show the two side by side; the same
// works for a before/after pair (compareUrl is then the other picture).

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { FloatType, HalfFloatType, OrthographicCamera, Scene, WebGLRenderer, type Texture } from 'three'
import { textureProblems, type Problem, type ViewerThresholds } from '../../../shared/viewer'
import { errorText } from '../util'
import { fmtBytes } from './format'
import { ProblemList } from './inspector'
import { loadTexture } from './loaders'
import { textureBytes, textureFormat, textureSize } from './stats'
import { flatMaterial, flatQuad, showTexture } from './texShader'

export type TextureSource =
  | {
      kind: 'file'
      url: string
      ext: string
      size: number
      name: string
      compareUrl?: string // the last commit (default) or the other half of a before/after pair
      compareExt?: string
      compareLabels?: [string, string] // [the compared one, this one]; default last commit / working copy
      compareOnRight?: boolean // side by side: the compared one on the right (an "after" next to its "before")
      side?: boolean // start side by side
    }
  | { kind: 'texture'; texture: Texture; name: string }

interface Shown {
  texture: Texture
  hdr: boolean
  format: string
  width: number
  height: number
  owned: boolean // we loaded it, so we dispose it
}

interface Props {
  base: string
  source: TextureSource
  thresholds: ViewerThresholds
  captureRef?: MutableRefObject<(() => Promise<string | null>) | null>
  onProblems?: (problems: Problem[], summary: string) => void
  banner?: ReactNode // shown between the toolbar and the picture (the review note)
}

const CHANNELS = ['R', 'G', 'B', 'A'] as const

export default function TextureView({ base, source, thresholds, captureRef, onProblems, banner }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const gl = useRef<{ renderer: WebGLRenderer; scene: Scene; camera: OrthographicCamera; material: ReturnType<typeof flatMaterial>; quad: ReturnType<typeof flatQuad> } | null>(null)
  const [shown, setShown] = useState<Shown | null>(null)
  const [before, setBefore] = useState<Shown | null>(null)
  const [showBefore, setShowBefore] = useState(false)
  const [side, setSide] = useState(false)
  const [mask, setMask] = useState([true, true, true, true])
  const [exposure, setExposure] = useState(1)
  // auto: fitted by itself (not zoomed or moved by you), so it fits again when the space changes.
  const [view, setView] = useState<{ zoom: number; x: number; y: number; fitted: boolean; auto?: boolean }>({ zoom: 1, x: 0, y: 0, fitted: false })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const drag = useRef<{ x: number; y: number } | null>(null)

  // One renderer for the life of the view.
  useLayoutEffect(() => {
    const renderer = new WebGLRenderer({ canvas: canvas.current!, antialias: false, preserveDrawingBuffer: false })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    const scene = new Scene()
    const camera = new OrthographicCamera(-1, 1, 1, -1, -1, 1)
    const material = flatMaterial()
    const quad = flatQuad(material)
    scene.add(quad)
    gl.current = { renderer, scene, camera, material, quad }
    const ro = new ResizeObserver(() => {
      const el = host.current
      if (!el) return
      renderer.setSize(el.clientWidth, el.clientHeight, false)
      setView((v) => (v.auto ? { ...v, fitted: false } : { ...v })) // fit again, or just redraw
    })
    ro.observe(host.current!)
    return () => {
      ro.disconnect()
      quad.geometry.dispose()
      material.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
      gl.current = null
    }
  }, [])

  // Load the texture (and the committed version, if there is one).
  useEffect(() => {
    let cancelled = false
    const owned: Shown[] = []
    setError('')
    setBefore(null)
    setShowBefore(false)
    setSide(source.kind === 'file' && !!source.side)
    setView((v) => ({ ...v, fitted: false }))
    const fromFile = async (url: string, ext: string): Promise<Shown> => {
      const t = await loadTexture(url, ext, { base, renderer: gl.current!.renderer })
      const s = { texture: t.texture, hdr: t.hdr, format: t.format, width: t.width, height: t.height, owned: true }
      owned.push(s)
      return s
    }
    const run = async () => {
      setLoading(true)
      try {
        let s: Shown
        if (source.kind === 'file') s = await fromFile(source.url, source.ext)
        else {
          const { width, height } = textureSize(source.texture)
          s = { texture: source.texture, hdr: source.texture.type === FloatType || source.texture.type === HalfFloatType, format: textureFormat(source.texture), width, height, owned: false }
        }
        if (cancelled) return
        setShown(s)
        if (source.kind === 'file' && source.compareUrl) {
          fromFile(source.compareUrl, source.compareExt ?? source.ext)
            .then((b) => !cancelled && setBefore(b))
            .catch(() => {})
        }
      } catch (e) {
        if (!cancelled) setError(`Couldn't open it: ${errorText(e)}`)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    run()
    return () => {
      cancelled = true
      for (const s of owned) s.texture.dispose()
    }
  }, [source])

  const sideBySide = side && !!before && !!shown
  const current = showBefore && before && !sideBySide ? before : shown
  const labels: [string, string] = (source.kind === 'file' && source.compareLabels) || ['Last commit', 'Working copy']
  const compareRight = source.kind === 'file' && !!source.compareOnRight

  // Problems and the one-line summary for the orchestrator.
  useEffect(() => {
    if (!shown || !onProblems) return
    const problems = textureProblems([{ name: source.name, width: shown.width, height: shown.height, slots: [] }], thresholds)
    onProblems(problems, `Texture: ${shown.width}×${shown.height}, ${shown.format}`)
  }, [shown, thresholds])

  // Draw: one picture, or the two side by side (each half zooms and pans together).
  const draw = () => {
    const g = gl.current
    const el = host.current
    if (!g || !el || !current) return
    const w = el.clientWidth
    const h = el.clientHeight
    const half = Math.floor(w / 2)
    const panes = sideBySide
      ? (compareRight ? [shown!, before!] : [before!, shown!]).map((s, i) => ({ shown: s, x: i * half, width: i ? w - half : half }))
      : [{ shown: current, x: 0, width: w }]
    g.renderer.setClearColor(0x161616)
    g.renderer.setScissorTest(sideBySide)
    for (const p of panes) {
      g.camera.left = -p.width / 2
      g.camera.right = p.width / 2
      g.camera.top = h / 2
      g.camera.bottom = -h / 2
      g.camera.updateProjectionMatrix()
      g.renderer.setViewport(p.x, 0, p.width, h)
      if (sideBySide) g.renderer.setScissor(p.x, 0, p.width, h)
      showTexture(g.material, p.shown.texture, p.shown.hdr)
      g.material.uniforms.mask.value.set(...mask.map((on) => (on ? 1 : 0)))
      g.material.uniforms.exposure.value = exposure
      g.material.uniforms.checker.value = 12 * Math.min(window.devicePixelRatio, 2)
      g.quad.scale.set(p.shown.width * view.zoom, p.shown.height * view.zoom, 1)
      g.quad.position.set(view.x, view.y, 0)
      g.renderer.render(g.scene, g.camera)
    }
    g.renderer.setScissorTest(false)
    g.renderer.setViewport(0, 0, w, h)
  }

  useEffect(() => {
    const el = host.current
    if (!el || !current) return
    if (!view.fitted && current.width && current.height) {
      const w = sideBySide ? el.clientWidth / 2 : el.clientWidth
      const zoom = Math.min(w / current.width, el.clientHeight / current.height) * 0.95
      setView({ zoom, x: 0, y: 0, fitted: true, auto: true })
      return
    }
    draw()
  }, [current, mask, exposure, view, sideBySide, compareRight])

  if (captureRef) {
    captureRef.current = async () => {
      const g = gl.current
      if (!g) return null
      draw()
      return g.renderer.domElement.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
    }
  }

  const fit = () => setView((v) => ({ ...v, fitted: false }))
  const oneToOne = () => setView({ zoom: 1 / Math.min(window.devicePixelRatio, 2), x: 0, y: 0, fitted: true })
  const onWheel = (e: React.WheelEvent) => {
    const el = host.current!
    const rect = el.getBoundingClientRect()
    // Zoom around the mouse (in whichever half it's over, side by side).
    const pane = sideBySide ? rect.width / 2 : rect.width
    const mx = ((e.clientX - rect.left) % pane) - pane / 2
    const my = -(e.clientY - rect.top - rect.height / 2)
    const factor = e.deltaY > 0 ? 1 / 1.15 : 1.15
    setView((v) => {
      const zoom = Math.min(Math.max(v.zoom * factor, 0.01), 64)
      const k = zoom / v.zoom
      return { zoom, x: mx - (mx - v.x) * k, y: my - (my - v.y) * k, fitted: true }
    })
  }

  const toggleChannel = (i: number, solo: boolean) => {
    setMask((m) => (solo ? m.map((_, j) => j === i) : m.map((on, j) => (j === i ? !on : on))))
  }

  return (
    <div className="texture-view">
      <div className="view-toolbar">
        {CHANNELS.map((c, i) => (
          <button
            key={c}
            className={mask[i] ? `seg active ch-${c}` : `seg ch-${c}`}
            title={`${c} channel (click; Shift+click to show it alone)`}
            onClick={(e) => toggleChannel(i, e.shiftKey)}
          >
            {c}
          </button>
        ))}
        <button className="seg" onClick={() => setMask([true, true, true, true])} title="All channels">
          RGBA
        </button>
        {current?.hdr && (
          <label className="inline-range" title="Exposure">
            Exposure
            <input type="range" min={-6} max={6} step={0.1} value={Math.log2(exposure)} onChange={(e) => setExposure(Math.pow(2, Number(e.target.value)))} />
          </label>
        )}
        <span className="spacer" />
        {before && (
          <button
            className={side ? 'seg active' : 'seg'}
            onClick={() => {
              setSide(!side)
              setShowBefore(false)
              fit()
            }}
            title={`Show ${labels[1].toLowerCase()} and ${labels[0].toLowerCase()} next to each other`}
          >
            Side by side
          </button>
        )}
        {before && !side && (
          <button className={showBefore ? 'seg active' : 'seg'} onClick={() => setShowBefore(!showBefore)} title={`Flip between ${labels[1].toLowerCase()} and ${labels[0].toLowerCase()}`}>
            {showBefore ? `Showing: ${labels[0].toLowerCase()}` : `Showing: ${labels[1].toLowerCase()}`}
          </button>
        )}
        <button className="seg" onClick={fit} title="Fit (double-click)">
          Fit
        </button>
        <button className="seg" onClick={oneToOne} title="One texture pixel per screen pixel">
          1:1
        </button>
      </div>
      {banner}
      <div
        className="texture-canvas"
        ref={host}
        onWheel={onWheel}
        onDoubleClick={fit}
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY }
          ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (!drag.current) return
          const dx = e.clientX - drag.current.x
          const dy = e.clientY - drag.current.y
          drag.current = { x: e.clientX, y: e.clientY }
          setView((v) => ({ ...v, x: v.x + dx, y: v.y - dy, fitted: true, auto: false }))
        }}
        onPointerUp={() => (drag.current = null)}
      >
        <canvas ref={canvas} />
        {loading && <div className="view-overlay">Loading…</div>}
        {error && <div className="view-overlay error">{error}</div>}
        {sideBySide && (
          <>
            <div className="compare-label left">{compareRight ? labels[1] : labels[0]}</div>
            <div className="compare-label right">{compareRight ? labels[0] : labels[1]}</div>
          </>
        )}
        {!sideBySide && showBefore && before && <div className="compare-label single">{labels[0]}</div>}
      </div>
      {shown && (
        <div className="texture-info">
          <span>
            <strong>{shown.width}×{shown.height}</strong> · {shown.format}
            {source.kind === 'file' ? ` · ${fmtBytes(source.size)} on disk` : ''} · ~{fmtBytes(textureBytes(shown.texture))} on the GPU · zoom {Math.round(view.zoom * 100)}%
          </span>
          <ProblemList problems={textureProblems([{ name: source.name, width: shown.width, height: shown.height, slots: [] }], thresholds)} />
        </div>
      )}
    </div>
  )
}
