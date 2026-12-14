// The watch panels (components/WatchPanel.tsx), in a root of their own on <body>,
// so they stay open while the chat scrolls, its rows are redrawn or you switch
// tabs or projects. They sit inside the project panel on the right, never over
// the chat or its message box (src/shared/watchLayout.ts): tiled from the bottom
// right, moved by their header, sized from their corner (remembered for this
// session), or minimised to a chip. Opening one already open shows it again; at
// most MAX are open at once.

import { useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import WatchPanel, { type WatchSpec } from './components/WatchPanel'
import { watchName, type WatchTarget } from '../../shared/watch'
import { arrange, dockArea, type Place, type Rect } from '../../shared/watchLayout'

const MAX = 3
const PLACES_KEY = 'vibedeck.watch.places'
let root: Root | null = null
let open: WatchSpec[] = []
const minimised = new Set<string>()

function loadPlaces(): Record<string, Place> {
  try {
    return JSON.parse(sessionStorage.getItem(PLACES_KEY) || '{}') as Record<string, Place>
  } catch {
    return {}
  }
}
let places: Record<string, Place> = loadPlaces()

function savePlace(key: string, place: Place): void {
  places = { ...places, [key]: place }
  try {
    sessionStorage.setItem(PLACES_KEY, JSON.stringify(places))
  } catch {
    // Only remembered while the window is open, then.
  }
  render()
}

// The project panel's box, kept current as the window or the splitter moves.
function rectOf(el: Element | null): Rect | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}
function useDockArea(): Rect {
  const measure = () => dockArea(rectOf(document.querySelector('.project-side')), { width: window.innerWidth, height: window.innerHeight })
  const [area, setArea] = useState<Rect>(measure)
  useEffect(() => {
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const next = measure()
        setArea((was) => (was.x === next.x && was.y === next.y && was.width === next.width && was.height === next.height ? was : next))
      })
    }
    const ro = new ResizeObserver(update)
    ro.observe(document.body)
    const side = document.querySelector('.project-side')
    if (side) ro.observe(side)
    window.addEventListener('resize', update)
    update()
    return () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])
  return area
}

function Dock({ specs }: { specs: WatchSpec[] }) {
  const area = useDockArea()
  const keys = specs.map((s) => s.key)
  const { places: at, chipRow } = arrange(area, keys, places, minimised)
  const chips = specs.filter((s) => minimised.has(s.key))
  return (
    <div className="watch-dock">
      {specs.map((spec) => (
        <WatchPanel
          key={spec.key}
          spec={spec}
          area={area}
          place={at[spec.key]}
          minimised={minimised.has(spec.key)}
          chipIndex={chips.indexOf(spec)}
          chipRow={chipRow}
          onPlace={(p) => savePlace(spec.key, p)}
          onMinimise={(min) => {
            if (min) minimised.add(spec.key)
            else minimised.delete(spec.key)
            render()
          }}
          onClose={() => closeWatch(spec.key)}
        />
      ))}
    </div>
  )
}

function render(): void {
  if (!root) {
    const host = document.createElement('div')
    host.className = 'watch-host'
    document.body.appendChild(host)
    root = createRoot(host)
  }
  root.render(open.length ? <Dock specs={open} /> : null)
}

export function openWatch(spec: WatchSpec): void {
  if (!open.some((s) => s.key === spec.key)) open = [...open, spec].slice(-MAX)
  minimised.delete(spec.key)
  for (const k of minimised) if (!open.some((s) => s.key === k)) minimised.delete(k)
  render()
}

export function closeWatch(key: string): void {
  open = open.filter((s) => s.key !== key)
  minimised.delete(key)
  render()
}

// An agent's target: "Watching Chrome", "Weather app › Fix the sign-in page".
export function openWatchTarget(t: WatchTarget): void {
  openWatch({ key: t.id, title: t.kind === 'desktop' ? 'an app' : watchName(t.kind), where: `${t.projectName} › ${t.thread}`, targetId: t.id, named: t.kind === 'desktop' })
}
