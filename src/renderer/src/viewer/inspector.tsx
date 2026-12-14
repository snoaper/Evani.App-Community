// The model inspector's tabs: Stats (with budget problems and, when
// comparing, the committed version's figures), Materials and Animations.

import { useEffect, useRef, useState } from 'react'
import type { Material, Texture } from 'three'
import type { ModelStats, Problem } from '../../../shared/viewer'
import type { ViewerEngine } from './engine'
import { fmtBytes, fmtMetres, fmtNum } from './format'
import { materialProperties, TEXTURE_SLOTS, textureSize, type MaterialEntry } from './stats'

// ---- Stats ----

function Delta({ now, before }: { now: number; before?: number }) {
  if (before === undefined || before === now) return null
  const d = now - before
  return (
    <span className={d > 0 ? 'delta up' : 'delta down'}>
      {' '}
      ({d > 0 ? '+' : ''}
      {fmtNum(d)} from {fmtNum(before)})
    </span>
  )
}

export function ProblemList({ problems }: { problems: Problem[] }) {
  if (!problems.length) return <div className="problem ok">Within budget.</div>
  return (
    <div className="problems">
      {problems.map((p, i) => (
        <div key={i} className={`problem ${p.level}`}>
          {p.level === 'error' ? '✕' : p.level === 'warn' ? '!' : 'i'} {p.text}
        </div>
      ))}
    </div>
  )
}

export function StatsPanel({
  stats,
  before,
  problems,
  warnings,
  units,
  onTexture,
  onEditBudgets
}: {
  stats: ModelStats
  before?: ModelStats | null
  problems: Problem[]
  warnings: string[]
  units?: string
  onTexture: (index: number) => void
  onEditBudgets: () => void
}) {
  const gpu = stats.textures.reduce((sum, t) => sum + (t.gpuBytes ?? 0), 0)
  const rows: [string, React.ReactNode][] = [
    ['Triangles', <>{fmtNum(stats.triangles)}<Delta now={stats.triangles} before={before?.triangles} /></>],
    ['Vertices', <>{fmtNum(stats.vertices)}<Delta now={stats.vertices} before={before?.vertices} /></>],
    ['Meshes', <>{fmtNum(stats.meshes)}{stats.instances ? ` (+${fmtNum(stats.instances)} instances)` : ''}<Delta now={stats.meshes} before={before?.meshes} /></>],
    ['Draw calls', <>{fmtNum(stats.drawCalls)}<Delta now={stats.drawCalls} before={before?.drawCalls} /></>],
    ['Materials', <>{fmtNum(stats.materials)}<Delta now={stats.materials} before={before?.materials} /></>],
    ['Textures', <>{fmtNum(stats.textures.length)} · ~{fmtBytes(gpu)} on the GPU<Delta now={stats.textures.length} before={before?.textures.length} /></>],
    ['Nodes', fmtNum(stats.nodes)],
    ['Size', `${fmtMetres(stats.size.x)} × ${fmtMetres(stats.size.y)} × ${fmtMetres(stats.size.z)}`],
    ['File size', <>{fmtBytes(stats.fileSize)}<Delta now={stats.fileSize ?? 0} before={before?.fileSize} /></>]
  ]
  if (stats.skinnedMeshes) rows.push(['Skinned', `${stats.skinnedMeshes} mesh${stats.skinnedMeshes === 1 ? '' : 'es'}, ${stats.bones} bones`])
  if (stats.morphTargets) rows.push(['Morph targets', fmtNum(stats.morphTargets)])
  if (stats.points) rows.push(['Points', fmtNum(stats.points)])
  if (stats.lines) rows.push(['Line segments', fmtNum(stats.lines)])
  if (stats.animations.length) rows.push(['Animations', `${stats.animations.length} clip${stats.animations.length === 1 ? '' : 's'}`])

  return (
    <div className="inspector-scroll">
      <ProblemList problems={problems} />
      <div className="row">
        <span className="muted small">{before ? 'Compared with the last commit.' : units ?? 'glTF units are metres.'}</span>
        <span className="spacer" />
        <button className="text-button small" onClick={onEditBudgets}>
          Budgets…
        </button>
      </div>
      <table className="stats-table">
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th>{label}</th>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {stats.textures.length > 0 && (
        <>
          <h4>Textures</h4>
          <table className="stats-table textures">
            <tbody>
              {stats.textures.map((t, i) => (
                <tr key={i} className="clickable" onClick={() => onTexture(i)} title={t.slots.join('\n')}>
                  <th className="ellipsis">{t.name}</th>
                  <td className={t.failed ? 'bad' : ''}>{t.failed ? "didn't load" : `${t.width}×${t.height}`}</td>
                  <td className="muted">{t.format}</td>
                  <td className="muted">{fmtBytes(t.gpuBytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {warnings.length > 0 && (
        <>
          <h4>Loading</h4>
          {warnings.slice(0, 30).map((w, i) => (
            <div key={i} className="problem warn small">
              {w}
            </div>
          ))}
        </>
      )}
    </div>
  )
}

// ---- Materials ----

// A small preview of a texture's image (when it's one the browser can draw).
function TexturePreview({ texture, onClick }: { texture: Texture; onClick: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const { width, height } = textureSize(texture)
  useEffect(() => {
    const image = texture.image as CanvasImageSource | undefined
    const ctx = ref.current?.getContext('2d')
    if (!ctx || !image) return
    const drawable =
      (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) ||
      (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) ||
      (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement)
    if (!drawable) return
    try {
      ctx.drawImage(image, 0, 0, 40, 40)
    } catch {
      // closed or not ready
    }
  }, [texture])
  return <canvas ref={ref} width={40} height={40} className="tex-preview" title={`${width}×${height}: open flat`} onClick={onClick} />
}

export function MaterialsPanel({ materials, onTexture }: { materials: MaterialEntry[]; onTexture: (texture: Texture, name: string) => void }) {
  const [open, setOpen] = useState<Material | null>(null)
  if (!materials.length) return <p className="muted padded">No materials.</p>
  return (
    <div className="inspector-scroll">
      {materials.map((entry, i) => {
        const m = entry.material
        const expanded = open === m
        const color = (m as unknown as { color?: { getHexString: () => string } }).color
        return (
          <div key={m.uuid} className="material">
            <div className="material-head" onClick={() => setOpen(expanded ? null : m)}>
              <span className="tree-icon">{expanded ? '▾' : '▸'}</span>
              {color && <span className="swatch-dot" style={{ background: `#${color.getHexString()}` }} />}
              <span className="ellipsis">{m.name || `Material ${i + 1}`}</span>
              <span className="spacer" />
              <span className="muted small">
                {m.type.replace(/^Mesh|Material$/g, '')} · {entry.meshes} mesh{entry.meshes === 1 ? '' : 'es'} · {entry.textures.length} tex
              </span>
            </div>
            {expanded && (
              <div className="material-body">
                <table className="stats-table">
                  <tbody>
                    {materialProperties(m).map(([label, value]) => (
                      <tr key={label}>
                        <th>{label}</th>
                        <td>
                          {value.startsWith('#') && <span className="swatch-dot" style={{ background: value.split(' ')[0] }} />}
                          {value}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {entry.textures.map(({ slot, texture }) => {
                  const { width, height } = textureSize(texture)
                  const name = texture.name || TEXTURE_SLOTS[slot]
                  return (
                    <div key={slot} className="material-texture">
                      <TexturePreview texture={texture} onClick={() => onTexture(texture, name)} />
                      <div>
                        <div>{TEXTURE_SLOTS[slot]}</div>
                        <div className="muted small">
                          {name} · {width}×{height}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ---- Animations ----

const SPEEDS = [0.25, 0.5, 1, 1.5, 2]

export function AnimationsPanel({ engine }: { engine: ViewerEngine }) {
  const clips = engine.animations
  const [current, setCurrent] = useState(-1)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [speed, setSpeed] = useState(1)
  const last = useRef(0)

  useEffect(() => {
    engine.onFrame = () => {
      const now = performance.now()
      if (now - last.current > 60) {
        last.current = now
        setTime(engine.time)
      }
    }
    return () => {
      engine.onFrame = null
    }
  }, [engine])

  if (!clips.length) return <p className="muted padded">No animation clips.</p>
  const clip = clips[current]

  const play = (i: number) => {
    engine.playClip(i)
    engine.setSpeed(speed)
    setCurrent(i)
    setPlaying(true)
  }
  const toggle = () => {
    if (current < 0) return play(0)
    engine.setPaused(playing)
    setPlaying(!playing)
  }

  return (
    <div className="inspector-scroll">
      <div className="row anim-controls">
        <button className="primary" onClick={toggle} title={playing ? 'Pause' : 'Play'}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          min={0}
          max={clip?.duration ?? 1}
          step={0.001}
          value={clip ? time % (clip.duration || 1) : 0}
          disabled={!clip}
          onChange={(e) => {
            if (playing) {
              engine.setPaused(true)
              setPlaying(false)
            }
            engine.seek(Number(e.target.value))
            setTime(Number(e.target.value))
          }}
        />
        <span className="mono small">
          {clip ? `${(time % (clip.duration || 1)).toFixed(2)} / ${clip.duration.toFixed(2)}s` : '–'}
        </span>
        <select
          value={speed}
          onChange={(e) => {
            setSpeed(Number(e.target.value))
            engine.setSpeed(Number(e.target.value))
          }}
          title="Speed"
        >
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </div>
      {clips.map((c, i) => (
        <div key={i} className={i === current ? 'anim-row active' : 'anim-row'} onClick={() => play(i)}>
          <span className="ellipsis">{c.name || `Clip ${i + 1}`}</span>
          <span className="spacer" />
          <span className="muted small">
            {c.duration.toFixed(2)}s · {c.tracks.length} tracks
          </span>
        </div>
      ))}
    </div>
  )
}
