// The scene graph: every node in the model, to select (outlined in the view),
// hide or show, and focus the camera on. Only the rows on screen are drawn,
// so scenes with thousands of nodes stay quick.

import { useMemo, useRef, useState } from 'react'
import { MathUtils, type Object3D } from 'three'
import type { ViewerEngine } from './engine'
import { fmtNum } from './format'
import { computeStats, materialsOf, meshTriangles } from './stats'
import Dictate from '../components/Dictate'

const ROW = 22

interface Row {
  node: Object3D
  depth: number
  label?: string // the node's path, when filtering
}

function nodeName(node: Object3D): string {
  return node.name || `(${node.type})`
}

function typeTag(node: Object3D): string {
  const n = node as Object3D & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean; isMesh?: boolean; isBone?: boolean; isLight?: boolean; isCamera?: boolean }
  if (n.isSkinnedMesh) return 'skinned'
  if (n.isInstancedMesh) return 'instanced'
  if (n.isMesh) return 'mesh'
  if (n.isBone) return 'bone'
  if (n.isLight) return 'light'
  if (n.isCamera) return 'camera'
  return node.children.length ? 'group' : ''
}

export default function SceneTree({ root, engine }: { root: Object3D; engine: ViewerEngine }) {
  const [expanded, setExpanded] = useState<Set<Object3D>>(() => new Set([root, ...(root.children.length < 40 ? root.children : [])]))
  const [selected, setSelected] = useState<Object3D | null>(null)
  const [filter, setFilter] = useState('')
  const [, setTick] = useState(0)
  const [top, setTop] = useState(0)
  const [height, setHeight] = useState(400)
  const scroller = useRef<HTMLDivElement>(null)

  const rows = useMemo(() => {
    const out: Row[] = []
    const query = filter.trim().toLowerCase()
    if (query) {
      const walk = (node: Object3D, path: string) => {
        for (const child of node.children) {
          const p = path ? `${path} / ${nodeName(child)}` : nodeName(child)
          if (out.length < 5000 && child.name.toLowerCase().includes(query)) out.push({ node: child, depth: 0, label: p })
          walk(child, p)
        }
      }
      walk(root, '')
      return out
    }
    const walk = (node: Object3D, depth: number) => {
      for (const child of node.children) {
        out.push({ node: child, depth })
        if (expanded.has(child)) walk(child, depth + 1)
      }
    }
    walk(root, 0)
    return out
  }, [root, expanded, filter])

  const select = (node: Object3D) => {
    const next = selected === node ? null : node
    setSelected(next)
    engine.select(next)
  }
  const toggleVisible = (node: Object3D) => {
    node.visible = !node.visible
    engine.invalidate()
    setTick((t) => t + 1)
  }
  const toggle = (node: Object3D) => {
    const next = new Set(expanded)
    if (next.has(node)) next.delete(node)
    else next.add(node)
    setExpanded(next)
  }
  const showAll = () => {
    root.traverse((o) => (o.visible = true))
    engine.invalidate()
    setTick((t) => t + 1)
  }

  const first = Math.max(0, Math.floor(top / ROW) - 10)
  const last = Math.min(rows.length, Math.ceil((top + height) / ROW) + 10)

  const details = useMemo(() => {
    if (!selected) return null
    const stats = computeStats(selected)
    const mats = new Set<string>()
    selected.traverse((o) => materialsOf(o).forEach((m) => mats.add(m.name || m.type)))
    return { stats, mats: [...mats].slice(0, 12) }
  }, [selected])

  return (
    <div className="scene-tree">
      <div className="row">
        <Dictate>
          <input placeholder="Find a node…" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
        </Dictate>
        <button onClick={showAll} title="Show every node again">
          Show all
        </button>
      </div>
      <div
        className="scene-rows"
        ref={scroller}
        onScroll={(e) => {
          setTop(e.currentTarget.scrollTop)
          setHeight(e.currentTarget.clientHeight)
        }}
        onMouseEnter={(e) => setHeight(e.currentTarget.clientHeight)}
      >
        <div style={{ height: rows.length * ROW, position: 'relative' }}>
          {rows.slice(first, last).map(({ node, depth, label }, k) => {
            const i = first + k
            const tris = meshTriangles(node)
            return (
              <div
                key={node.uuid}
                className={node === selected ? 'scene-row selected' : 'scene-row'}
                style={{ top: i * ROW, paddingLeft: 4 + depth * 14 }}
                onClick={() => select(node)}
                onDoubleClick={() => engine.frame(node)}
                title={label ?? nodeName(node)}
              >
                <span
                  className="tree-icon"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (node.children.length && !label) toggle(node)
                  }}
                >
                  {node.children.length && !label ? (expanded.has(node) ? '▾' : '▸') : ''}
                </span>
                <span
                  className={node.visible ? 'eye' : 'eye off'}
                  title={node.visible ? 'Hide' : 'Show'}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleVisible(node)
                  }}
                >
                  {node.visible ? '●' : '○'}
                </span>
                <span className={node.visible ? 'ellipsis' : 'ellipsis muted'}>{label ?? nodeName(node)}</span>
                <span className="spacer" />
                {tris > 0 && <span className="muted small">{fmtNum(tris)} △</span>}
                <span className="muted small scene-type">{typeTag(node)}</span>
              </div>
            )
          })}
        </div>
      </div>
      {selected && details && (
        <div className="scene-details">
          <div className="row">
            <strong className="ellipsis">{nodeName(selected)}</strong>
            <span className="spacer" />
            <button onClick={() => engine.frame(selected)} title="Point the camera at it (or double-click the row)">
              Focus
            </button>
            <button onClick={() => toggleVisible(selected)}>{selected.visible ? 'Hide' : 'Show'}</button>
          </div>
          <div className="muted small mono">
            pos {selected.position.toArray().map((v) => v.toFixed(2)).join(', ')} · rot{' '}
            {[selected.rotation.x, selected.rotation.y, selected.rotation.z].map((v) => MathUtils.radToDeg(v).toFixed(0) + '°').join(', ')} · scale{' '}
            {selected.scale.toArray().map((v) => v.toFixed(2)).join(', ')}
          </div>
          <div className="muted small">
            {fmtNum(details.stats.triangles)} triangles · {details.stats.meshes} meshes · {details.stats.nodes} nodes below
            {details.mats.length ? ` · ${details.mats.join(', ')}` : ''}
          </div>
        </div>
      )}
    </div>
  )
}
