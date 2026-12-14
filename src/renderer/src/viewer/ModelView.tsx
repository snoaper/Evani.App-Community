// One model in 3D: orbit/pan/zoom (or fly with WASD for scenery), frame to
// fit, grid and axes, environment lighting (presets or the project's own
// HDRIs) with the background on or off, wireframe, normals and bounds,
// animation clips, a scene graph, materials, and stats checked against the
// project's budgets. A changed file can be compared with its last commit,
// side by side or by flipping between them.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { Group, Mesh, MeshStandardMaterial, SphereGeometry, type Object3D, type Texture } from 'three'
import { modelProblems, type AssetEntry, type ModelStats, type Problem, type ViewerThresholds } from '../../../shared/viewer'
import { api, errorText } from '../util'
import { ENV_PRESETS, ViewerEngine, type CompareMode, type EngineState, type EnvPreset, type ToneName } from './engine'
import { fileName, fmtMetres, fmtNum } from './format'
import { AnimationsPanel, MaterialsPanel, StatsPanel } from './inspector'
import { disposeObject, loadModel, loadTexture } from './loaders'
import SceneTree from './SceneTree'
import { computeStats, listMaterials, statsWithTextures, type MaterialEntry } from './stats'
import TextureView, { type TextureSource } from './TextureView'
import { assetFileUrl, fileUrl, headUrl } from './urls'

type Tab = 'stats' | 'materials' | 'anim' | 'scene'

interface Props {
  base: string
  projectId: string
  asset: AssetEntry
  envPreview?: boolean // an HDR/EXR: spheres lit by it
  environments: AssetEntry[] // the project's HDR/EXR files
  thresholds: ViewerThresholds
  canCompare: boolean
  // Compare with this instead of the last commit (the other half of a before/after pair); opens side by side.
  compareWith?: { url: string; ext: string; labels: [string, string] } // labels: [that one, this one]
  banner?: ReactNode // shown between the toolbar and the view (the review note)
  keysActive: boolean
  captureRef: MutableRefObject<(() => Promise<string | null>) | null>
  onSummary: (text: string) => void
  onThumb: (asset: AssetEntry, key: string) => void
  onEditBudgets: () => void
  onFlyChange: (flying: boolean) => void
}

const NON_PBR = /Phong|Lambert|Basic|Toon/

// Three spheres (mirror, satin, matte) to judge an HDRI's lighting.
function lightingSpheres(): Group {
  const group = new Group()
  const geometry = new SphereGeometry(0.5, 64, 32)
  const looks = [
    { metalness: 1, roughness: 0.04, color: 0xffffff },
    { metalness: 0.4, roughness: 0.35, color: 0xd0a070 },
    { metalness: 0, roughness: 0.9, color: 0xe8e8e8 }
  ]
  looks.forEach((look, i) => {
    const mesh = new Mesh(geometry, new MeshStandardMaterial(look))
    mesh.position.x = (i - 1) * 1.25
    mesh.position.y = 0.5
    mesh.name = ['Mirror', 'Satin', 'Matte'][i]
    group.add(mesh)
  })
  return group
}

function decodeBase64(data: string): Uint8Array {
  const bin = atob(data)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// A square thumbnail from what's on screen, for models too big to thumbnail in the background.
async function thumbFromPng(png: string): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([decodeBase64(png) as BlobPart], { type: 'image/png' }))
  const side = Math.min(bitmap.width, bitmap.height)
  const canvas = new OffscreenCanvas(256, 256)
  canvas.getContext('2d')!.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256)
  bitmap.close()
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })).arrayBuffer())
}

// For the orchestrator: the figures and anything over budget.
function summaryLine(stats: ModelStats, problems: Problem[]): string {
  const largest = stats.textures.reduce((m, t) => Math.max(m, t.width, t.height), 0)
  const issues = problems.filter((p) => p.level !== 'info')
  return [
    `Stats: ${fmtNum(stats.triangles)} triangles, ${fmtNum(stats.drawCalls)} draw calls, ${stats.materials} materials, ${stats.textures.length} textures${largest ? ` (largest ${largest}px)` : ''}`,
    `Size: ${fmtMetres(stats.size.x)} × ${fmtMetres(stats.size.y)} × ${fmtMetres(stats.size.z)}`,
    ...(issues.length ? ['Over budget / problems:', ...issues.map((p) => `- ${p.text}`)] : [])
  ].join('\n')
}

export default function ModelView(props: Props) {
  const { base, projectId, asset, envPreview, environments, thresholds, canCompare, keysActive, captureRef, onSummary, onThumb, onEditBudgets, onFlyChange } = props
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [engine, setEngine] = useState<ViewerEngine | null>(null)
  const [state, setState] = useState<EngineState | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [units, setUnits] = useState<string | undefined>()
  const [stats, setStats] = useState<ModelStats | null>(null)
  const [textures, setTextures] = useState<Texture[]>([])
  const [materials, setMaterials] = useState<MaterialEntry[]>([])
  const [object, setObject] = useState<Object3D | null>(null)
  const [before, setBefore] = useState<ModelStats | null>(null)
  const [compare, setCompare] = useState<CompareMode>('off')
  const [compareError, setCompareError] = useState('')
  const [showingOld, setShowingOld] = useState(false)
  const [tab, setTab] = useState<Tab>(asset.scene ? 'scene' : 'stats')
  const [env, setEnv] = useState<string>(() => (envPreview ? `hdr:${asset.path}` : localStorage.getItem('viewerEnv') || 'studio'))
  const [look, setLook] = useState(false)
  const [flat, setFlat] = useState<TextureSource | null>(null)
  const [inspectorHeight, setInspectorHeight] = useState(() => Number(localStorage.getItem('viewerInspector')) || 240)
  const compareObject = useRef<Object3D | null>(null)
  const compareLoad = useRef<string | null>(null) // the asset whose committed version is loading
  const pairUrl = props.compareWith?.url
  const labels: [string, string] = props.compareWith?.labels ?? ['Last commit', 'Working copy']

  // The engine, for the life of the view.
  useLayoutEffect(() => {
    const e = new ViewerEngine(canvas.current!)
    e.onFlyExit = () => {
      setState({ ...e.state })
      onFlyChange(false)
    }
    setEngine(e)
    setState({ ...e.state })
    const ro = new ResizeObserver(() => {
      const el = host.current
      if (el) e.resize(el.clientWidth, el.clientHeight)
    })
    ro.observe(host.current!)
    return () => {
      ro.disconnect()
      disposeObject(e.object)
      disposeObject(e.compareObject)
      e.dispose()
      onFlyChange(false)
    }
  }, [])

  const set = (changes: Partial<EngineState>) => {
    if (!engine) return
    engine.set(changes)
    setState({ ...engine.state })
    if (changes.fly !== undefined) onFlyChange(changes.fly)
  }

  // Load the model.
  useEffect(() => {
    if (!engine) return
    let cancelled = false
    setLoading(true)
    setError('')
    setWarnings([])
    setStats(null)
    setBefore(null)
    setCompare('off')
    setCompareError('')
    setFlat(null)
    if (asset.scene) setTab('scene')
    else setTab((t) => (t === 'scene' || t === 'anim' ? 'stats' : t))
    engine.setCompare(null)
    disposeObject(compareObject.current)
    compareObject.current = null
    compareLoad.current = null
    ;(async () => {
      try {
        const loaded = envPreview
          ? { object: lightingSpheres(), clips: [], warnings: [], units: undefined }
          : await loadModel(assetFileUrl(base, projectId, asset), asset.ext, { base, renderer: engine.renderer })
        if (cancelled) {
          disposeObject(loaded.object)
          return
        }
        const old = engine.object
        engine.setObject(loaded.object, loaded.clips)
        disposeObject(old)
        const result = statsWithTextures(loaded.object, loaded.clips, envPreview ? undefined : asset.size)
        const mats = listMaterials(loaded.object)
        setObject(loaded.object)
        setStats(result.stats)
        setTextures(result.textures)
        setMaterials(mats)
        setWarnings(loaded.warnings)
        setUnits(loaded.units)
        if (!envPreview) onSummary(summaryLine(result.stats, modelProblems(result.stats, thresholds)))
        // Old-style materials only respond to lights, not the environment.
        const nonPbr = mats.some((m) => NON_PBR.test(m.material.type))
        set({ lights: envPreview ? false : nonPbr || env === 'none', background: envPreview ? true : engine.state.background })
        // Too big for a background thumbnail: take one from this view.
        if (!asset.thumb && !envPreview) {
          setTimeout(() => {
            if (cancelled || engine.object !== loaded.object) return
            thumbFromPng(engine.capture())
              .then((data) => api.viewerSaveThumb(projectId, asset.path, asset.mtimeMs, asset.size, data))
              .then((key) => onThumb(asset, key))
              .catch(() => {})
          }, 600)
        }
      } catch (e) {
        if (!cancelled) {
          engine.setObject(null)
          setError(`Couldn't open ${fileName(asset.path)}: ${errorText(e)}`)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [engine, asset.path, asset.mtimeMs, envPreview])

  // Environment lighting.
  useEffect(() => {
    if (!engine) return
    const hdr = env.startsWith('hdr:') ? env.slice(4) : null
    const source = hdr ? environments.find((e) => e.path === hdr) ?? (envPreview ? asset : null) : null
    engine
      .setEnvironment(
        env as EnvPreset | `hdr:${string}`,
        source ? () => loadTexture(fileUrl(base, projectId, source.path), source.ext, { base, renderer: engine.renderer }).then((t) => t.texture) : undefined
      )
      .catch((e) => setError(`Couldn't load that environment: ${errorText(e)}`))
    if (!envPreview) localStorage.setItem('viewerEnv', env.startsWith('hdr:') ? 'studio' : env)
  }, [engine, env])

  // A before/after partner to compare with (or not any more): start again, side by side.
  useEffect(() => {
    if (!engine) return
    engine.setCompare(null)
    disposeObject(compareObject.current)
    compareObject.current = null
    compareLoad.current = null
    setBefore(null)
    setCompareError('')
    setCompare(pairUrl ? 'side' : 'off')
  }, [engine, pairUrl])

  // Compare with the last commit. Loaded once per asset; switching between
  // side by side and flip doesn't load it again (or drop a load under way).
  useEffect(() => {
    if (!engine) return
    engine.setCompareMode(compare)
    setShowingOld(false)
    // Keyed by what's loading too, so a last-commit load still under way can't
    // stand in for a before/after partner picked meanwhile.
    const forPath = pairUrl ? `${asset.path}\n${pairUrl}` : asset.path
    if (compare === 'off' || compareObject.current || compareLoad.current === forPath) return
    compareLoad.current = forPath
    setCompareError('')
    loadModel(pairUrl ?? headUrl(base, projectId, asset.path), props.compareWith?.ext ?? asset.ext, { base, renderer: engine.renderer })
      .then((loaded) => {
        // Moved on to another asset meanwhile.
        if (compareLoad.current !== forPath) return disposeObject(loaded.object)
        compareLoad.current = null
        compareObject.current = loaded.object
        engine.setCompare(loaded.object)
        setBefore(computeStats(loaded.object, loaded.clips))
      })
      .catch((e) => {
        if (compareLoad.current !== forPath) return
        compareLoad.current = null
        setCompareError(`Couldn't load ${pairUrl ? labels[0].toLowerCase() : 'the committed version'}: ${errorText(e)}`)
        setCompare('off')
      })
  }, [engine, compare])

  captureRef.current = async () => (engine ? engine.capture() : null)

  // F: frame. T: flip between versions.
  useEffect(() => {
    if (!keysActive || !engine) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (e.ctrlKey || e.metaKey || e.altKey || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || engine.state.fly) return
      if (e.key === 'f' || e.key === 'F') engine.frame(undefined, true)
      if ((e.key === 't' || e.key === 'T') && engine.compareMode === 'toggle') {
        engine.toggleCompareSide()
        setShowingOld(engine.showCompare)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [keysActive, engine])

  const problems: Problem[] = useMemo(() => (stats && !envPreview ? modelProblems(stats, thresholds) : []), [stats, thresholds])

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startY = e.clientY
    const start = inspectorHeight
    const onMove = (m: MouseEvent) => {
      const h = Math.min(Math.max(start + startY - m.clientY, 80), window.innerHeight - 200)
      setInspectorHeight(h)
      localStorage.setItem('viewerInspector', String(Math.round(h)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const toggle = (key: keyof EngineState, label: string, title: string) => (
    <button className={state?.[key] ? 'seg active' : 'seg'} onClick={() => set({ [key]: !state?.[key] })} title={title}>
      {label}
    </button>
  )

  const openTexture = (texture: Texture, name: string) => setFlat({ kind: 'texture', texture, name })
  const errorCount = problems.filter((p) => p.level !== 'info').length

  return (
    <div className="model-view">
      <div className="view-toolbar">
        <button className="seg" onClick={() => engine?.frame(undefined, true)} title="Frame the whole model (F)">
          Frame
        </button>
        {toggle('grid', 'Grid', 'Ground grid in metres')}
        {toggle('axes', 'Axes', 'Origin axes (X red, Y green, Z blue)')}
        {toggle('wireframe', 'Wire', 'Wireframe')}
        {toggle('normals', 'Normals', 'Vertex normals')}
        {toggle('bounds', 'Bounds', 'Bounding box')}
        <select value={env} onChange={(e) => setEnv(e.target.value)} title="Environment lighting">
          {ENV_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
          {(environments.length > 0 || envPreview) && (
            <optgroup label="Project HDRIs">
              {(envPreview && !environments.some((e) => e.path === asset.path) ? [asset, ...environments] : environments).map((e) => (
                <option key={e.path} value={`hdr:${e.path}`}>
                  {fileName(e.path)}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {toggle('background', 'Backdrop', 'Show the environment behind the model')}
        <button className={look ? 'seg active' : 'seg'} onClick={() => setLook(!look)} title="Exposure, tone mapping, lights">
          Look ▾
        </button>
        {!envPreview && toggle('fly', 'Fly', 'Fly through the scene: click the view, WASD to move, drag to look, Esc to stop')}
        {canCompare && !envPreview && (
          <select value={compare} onChange={(e) => setCompare(e.target.value as CompareMode)} title={pairUrl ? `Compare with ${labels[0].toLowerCase()}` : 'Compare with the version in the last commit'}>
            <option value="off">Compare: off</option>
            <option value="side">Side by side</option>
            <option value="toggle">Flip (T)</option>
          </select>
        )}
        {compare === 'toggle' && (
          <button
            className="seg active"
            onClick={() => {
              engine?.toggleCompareSide()
              setShowingOld(!!engine?.showCompare)
            }}
          >
            {showingOld ? labels[0] : labels[1]}
          </button>
        )}
      </div>
      {props.banner}
      {look && state && (
        <div className="look-popover">
          <label className="inline-range">
            Exposure
            <input type="range" min={-3} max={3} step={0.05} value={Math.log2(state.exposure)} onChange={(e) => set({ exposure: Math.pow(2, Number(e.target.value)) })} />
          </label>
          <label className="inline-range">
            Tone
            <select value={state.tone} onChange={(e) => set({ tone: e.target.value as ToneName })}>
              <option value="aces">ACES</option>
              <option value="agx">AgX</option>
              <option value="neutral">Khronos neutral</option>
              <option value="linear">Linear</option>
              <option value="none">None</option>
            </select>
          </label>
          <label className="inline-range">
            Blur
            <input type="range" min={0} max={1} step={0.05} value={state.blur} onChange={(e) => set({ blur: Number(e.target.value) })} />
          </label>
          <label className="checkbox small">
            <input type="checkbox" checked={state.lights} onChange={(e) => set({ lights: e.target.checked })} />
            Key + fill lights
          </label>
        </div>
      )}
      <div className="model-canvas" ref={host}>
        <canvas ref={canvas} tabIndex={0} />
        {loading && <div className="view-overlay">Loading {fileName(asset.path)}…</div>}
        {error && <div className="view-overlay error">{error}</div>}
        {compare === 'side' && before && (
          <>
            <div className="compare-label left">{labels[0]}</div>
            <div className="compare-label right">{labels[1]}</div>
          </>
        )}
        {compare !== 'off' && !before && !compareError && <div className="compare-label single">{pairUrl ? `Loading ${labels[0].toLowerCase()}…` : 'Loading the committed version…'}</div>}
        {state?.fly && <div className="fly-hint">WASD move · Q/E down/up · drag to look · wheel: speed · Shift: fast · Esc: stop</div>}
        {engine?.normalsSkipped && state?.normals && <div className="fly-hint">Normals shown on the smaller meshes only (too many vertices).</div>}
        {flat && (
          <div className="flat-overlay">
            <div className="row">
              <strong className="ellipsis">{flat.name}</strong>
              <span className="spacer" />
              <button onClick={() => setFlat(null)}>Close</button>
            </div>
            <TextureView base={base} source={flat} thresholds={thresholds} />
          </div>
        )}
      </div>
      {compareError && <div className="error-line">{compareError}</div>}
      {!envPreview && (
        <div className="inspector" style={{ height: inspectorHeight }}>
          <div className="inspector-resize" onMouseDown={startResize} />
          <div className="tabs inspector-tabs">
            {(
              [
                ['stats', `Stats${errorCount ? ` (${errorCount})` : ''}`],
                ['materials', `Materials${stats ? ` (${stats.materials})` : ''}`],
                ['anim', `Animations${stats?.animations.length ? ` (${stats.animations.length})` : ''}`],
                ['scene', 'Scene']
              ] as [Tab, string][]
            ).map(([id, label]) => (
              <button key={id} className={tab === id ? 'tab active' : 'tab'} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <div className="inspector-body">
            {!stats && <p className="muted padded">{loading ? 'Loading…' : ''}</p>}
            {stats && tab === 'stats' && (
              <StatsPanel
                stats={stats}
                before={before}
                problems={problems}
                warnings={warnings}
                units={units}
                onEditBudgets={onEditBudgets}
                onTexture={(i) => textures[i] && openTexture(textures[i], stats.textures[i].name)}
              />
            )}
            {stats && tab === 'materials' && <MaterialsPanel materials={materials} onTexture={openTexture} />}
            {stats && tab === 'anim' && engine && <AnimationsPanel key={asset.path} engine={engine} />}
            {stats && tab === 'scene' && engine && object && <SceneTree key={object.uuid} root={object} engine={engine} />}
          </div>
        </div>
      )}
    </div>
  )
}
