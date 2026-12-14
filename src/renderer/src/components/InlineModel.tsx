// A 3D model inside the chat (ChatEmbedView.tsx): the Viewer tab's own engine and loaders (viewer/engine.ts,
// viewer/loaders.ts), with only orbit, pan and zoom. Zoom with the wheel only after a click into it, so scrolling the
// chat over it still scrolls the chat. On unmount everything goes: the model's geometry, materials and textures, the
// renderer, and the WebGL context itself (ViewerEngine.dispose calls forceContextLoss), not merely hidden.

import { useEffect, useRef, useState } from 'react'
import { ViewerEngine } from '../viewer/engine'
import { disposeObject, loadModel } from '../viewer/loaders'
import { assetBase } from '../viewer/urls'
import { ORBIT_SPEED } from '../../../shared/finishedModels'

// The check page (scripts/chat-embeds-check.mjs) counts contexts made and lost here.
type Probe = { made: number; lost: number; disposed: number; errors?: string[] }
const probe = (): Probe | null => ((globalThis as { __chatEmbedProbe?: Probe }).__chatEmbedProbe ?? null)

// orbit: it circles the whole model by itself (a turntable round the middle of its bounds, the whole model in frame) until
// it is clicked or dragged (a finished Evani.commons model: FinishedModelCard.tsx). onUse: every click, drag or wheel turn
// on it (the card's idle clock starts again). Neither ever moves the keyboard focus.
export default function InlineModel({ src, ext, name, orbit = false, onUse }: { src: string; ext: string; name: string; orbit?: boolean; onUse?: () => void }) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [warn, setWarn] = useState('')
  const [orbiting, setOrbiting] = useState(orbit)
  const use = useRef(onUse)
  use.current = onUse
  useEffect(() => {
    const c = canvas.current
    const h = host.current
    if (!c || !h) return
    let cancelled = false
    let engine: ViewerEngine
    try {
      engine = new ViewerEngine(c)
    } catch (e) {
      ;(probe()?.errors ?? []).push(`engine: ${String((e as Error)?.message ?? e)}`)
      setState('error')
      return
    }
    const p = probe()
    if (p) {
      p.made++
      c.addEventListener('webglcontextlost', () => p.lost++, { once: true })
    }
    engine.controls.enableZoom = false
    // The turntable: OrbitControls turns the camera round its target (the middle of the model's bounds, engine.frame).
    engine.controls.autoRotate = orbit
    engine.controls.autoRotateSpeed = ORBIT_SPEED
    setOrbiting(orbit)
    const zoomOn = () => {
      engine.controls.enableZoom = true
      // A click or the start of a drag stops the circling for good (the owner looks round it himself).
      if (engine.controls.autoRotate) {
        engine.controls.autoRotate = false
        setOrbiting(false)
      }
      use.current?.()
    }
    const zoomOff = () => (engine.controls.enableZoom = false)
    const wheel = () => use.current?.()
    c.addEventListener('pointerdown', zoomOn)
    c.addEventListener('wheel', wheel, { passive: true })
    h.addEventListener('pointerleave', zoomOff)
    const ro = new ResizeObserver(() => engine.resize(h.clientWidth, h.clientHeight))
    ro.observe(h)
    engine.resize(h.clientWidth, h.clientHeight)
    ;(async () => {
      try {
        const base = await assetBase()
        const loaded = await loadModel(src, ext, { base, renderer: engine.renderer })
        if (cancelled) return disposeObject(loaded.object)
        engine.setObject(loaded.object, loaded.clips)
        if (loaded.clips.length) engine.playClip(0)
        setWarn(loaded.warnings.length ? `${loaded.warnings.length} part${loaded.warnings.length === 1 ? '' : 's'} didn’t load` : '')
        setState('ready')
      } catch (e) {
        p?.errors?.push(`load: ${String((e as Error)?.message ?? e)}`)
        if (!cancelled) setState('error')
      }
    })()
    return () => {
      cancelled = true
      ro.disconnect()
      c.removeEventListener('pointerdown', zoomOn)
      c.removeEventListener('wheel', wheel)
      h.removeEventListener('pointerleave', zoomOff)
      disposeObject(engine.object)
      engine.setObject(null)
      engine.dispose()
      if (p) p.disposed++
    }
  }, [src, ext, orbit])
  return (
    <div ref={host} className="embed-model" data-test="embed-model" data-orbit={orbiting && state === 'ready' ? 'yes' : 'no'} aria-label={`3D model: ${name}`}>
      <canvas ref={canvas} tabIndex={-1} title={orbiting ? 'Turning by itself: click or drag it to stop and look round it yourself' : 'Drag to turn it, right-drag to move it; click, then scroll to zoom'} />
      {state !== 'ready' && (
        <div className={state === 'error' ? 'embed-model-note error-line' : 'embed-model-note muted'} role="status">
          {state === 'error' ? 'This 3D model couldn’t be drawn here. Open it in its tab.' : 'Loading the 3D model…'}
        </div>
      )}
      {warn && <div className="embed-model-warn muted small">{warn}</div>}
    </div>
  )
}
