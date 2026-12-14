// The robot kit: the shared parts every comic robot is drawn from, so 36
// robots (robotArt.tsx), and any other robot in the app, look like one family.
// Drawn in a 32 x 32 box; the ground is y 29 (a soft shadow sits at y 30).
//
// Conventions
//   - Colours come from classes, never hard-coded, so one drawing wears every
//     colour set (src/shared/robotCore.ts, schemeColors) in every theme:
//       fb body   fs body shade   fh highlight   fa accent   fx accent shade
//       ft metal  fu metal shade  fv dark screen fg glow     fk ink
//     and the same letters as strokes: sb, sa, st, sg, sk, sh.
//     robotVars() turns a colour set into the CSS variables these read (robot.css).
//   - Outlines: one ink weight (OUTLINE) round every part, comic style; a part
//     that is several shapes melts into one silhouette with <Blob>.
//   - Shading: <Shell> fills a part, then shows a darker crescent along its
//     lower edge (the part again, lifted, clipped to itself) and outlines it.
//   - Eyes are drawn by <RobotEyes> on their own layers so they can blink and
//     change with the mood without redrawing the body.
//
// Shared by: the project robots (RobotFigure.tsx). Keep it free of window and
// document access so it renders anywhere (tests render it on the server).

import { useId, type CSSProperties, type ReactNode } from 'react'
import type { RobotColors } from '../../../shared/robotCore'

export const OUTLINE = 1.3

export type Tone = 'b' | 's' | 'h' | 'a' | 'x' | 't' | 'u' | 'v' | 'g' | 'k'
const SHADE: Partial<Record<Tone, Tone>> = { b: 's', a: 'x', t: 'u', h: 't' }

// The CSS variables a robot's classes read.
export function robotVars(c: RobotColors): CSSProperties {
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [`--r${k}`, v])) as CSSProperties
}

// ---- Path helpers (numbers rounded so the markup stays small) ----

const n = (v: number) => String(Math.round(v * 100) / 100)

export function rr(x: number, y: number, w: number, h: number, r: number): string {
  const q = Math.min(r, w / 2, h / 2)
  return `M${n(x + q)} ${n(y)}H${n(x + w - q)}A${n(q)} ${n(q)} 0 0 1 ${n(x + w)} ${n(y + q)}V${n(y + h - q)}A${n(q)} ${n(q)} 0 0 1 ${n(x + w - q)} ${n(y + h)}H${n(x + q)}A${n(q)} ${n(q)} 0 0 1 ${n(x)} ${n(y + h - q)}V${n(y + q)}A${n(q)} ${n(q)} 0 0 1 ${n(x + q)} ${n(y)}Z`
}
export const ell = (cx: number, cy: number, rx: number, ry: number) => `M${n(cx - rx)} ${n(cy)}A${n(rx)} ${n(ry)} 0 1 0 ${n(cx + rx)} ${n(cy)}A${n(rx)} ${n(ry)} 0 1 0 ${n(cx - rx)} ${n(cy)}Z`
export const circ = (cx: number, cy: number, r: number) => ell(cx, cy, r, r)
export function poly(...pts: number[]): string {
  let d = ''
  for (let i = 0; i < pts.length; i += 2) d += `${i ? 'L' : 'M'}${n(pts[i])} ${n(pts[i + 1])}`
  return `${d}Z`
}
// A five-point star.
export function star(cx: number, cy: number, r: number): string {
  const pts: number[] = []
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5
    const q = i % 2 ? r * 0.45 : r
    pts.push(cx + q * Math.cos(a), cy + q * Math.sin(a))
  }
  return poly(...pts)
}
// The same path mirrored across the middle (x 16), for left/right pairs.
export const mirror = (d: string) => d.replace(/([MLHCSQTA])([^MLHCSQTAZVmlhcsqtazv]*)/g, (_, cmd: string, args: string) => cmd + mirrorArgs(cmd, args))
function mirrorArgs(cmd: string, args: string): string {
  const v = args.trim().split(/[ ,]+/).filter(Boolean).map(Number)
  if (!v.length) return args
  if (cmd === 'H') return v.map((x) => n(32 - x)).join(' ')
  if (cmd === 'A') {
    const out: string[] = []
    for (let i = 0; i < v.length; i += 7) out.push([v[i], v[i + 1], v[i + 2], v[i + 3], 1 - v[i + 4], n(32 - v[i + 5]), v[i + 6]].join(' '))
    return out.join(' ')
  }
  return v.map((x, i) => (i % 2 === 0 ? n(32 - x) : n(x))).join(' ')
}

// A unique id for a clip path (several robots share a page).
function useClip(): string {
  return `rc${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
}

// ---- Parts ----

// A filled, shaded and outlined part. `lift` is how deep the shade is.
export function Shell({ d, c = 'b', lift = 1.6, flat = false, line = true }: { d: string; c?: Tone; lift?: number; flat?: boolean; line?: boolean }) {
  const id = useClip()
  const shade = SHADE[c]
  return (
    <>
      {shade && !flat ? (
        <>
          <clipPath id={id}>
            <path d={d} />
          </clipPath>
          <path d={d} className={`f${shade}`} />
          <g clipPath={`url(#${id})`}>
            <path d={d} className={`f${c}`} transform={`translate(-0.4 ${-lift})`} />
          </g>
        </>
      ) : (
        <path d={d} className={`f${c}`} />
      )}
      {line && <path d={d} className="ol" />}
    </>
  )
}

// Several shapes as one silhouette: one outline round the whole, then the fills.
export function Blob({ ds, c = 'b', flat = true }: { ds: string[]; c?: Tone; flat?: boolean }) {
  return (
    <>
      {ds.map((d, i) => (
        <path key={`o${i}`} d={d} className="olb" />
      ))}
      {ds.map((d, i) => (flat ? <path key={i} d={d} className={`f${c}`} /> : <Shell key={i} d={d} c={c} line={false} />))}
    </>
  )
}

// An outlined stroke (an antenna stalk, a tail, a neck): ink underneath, colour on top.
export function Rod({ d, c = 't', w = 1.6 }: { d: string; c?: Tone; w?: number }) {
  return (
    <>
      <path d={d} className="sk" strokeWidth={w + OUTLINE * 1.6} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <path d={d} className={`s${c}`} strokeWidth={w} fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </>
  )
}

// A plain ink line (seams, mouths, brows).
export function Ink({ d, w = 1, c = 'k' }: { d: string; w?: number; c?: Tone }) {
  return <path d={d} className={`s${c}`} strokeWidth={w} fill="none" strokeLinecap="round" strokeLinejoin="round" />
}

// A rivet.
export function Bolt({ x, y, r = 0.9, c = 't' }: { x: number; y: number; r?: number; c?: Tone }) {
  return <circle cx={x} cy={y} r={r} className={`f${c} olt`} />
}

// The comic shine on a curved part.
export function Glint({ x, y, w = 2.8, angle = -35 }: { x: number; y: number; w?: number; angle?: number }) {
  return <rect x={x - w / 2} y={y - 0.55} width={w} height={1.1} rx={0.55} className="fh glint" transform={`rotate(${angle} ${x} ${y})`} />
}

// A dark screen or visor, with a soft reflection along its top.
export function Screen({ d, glare }: { d: string; glare?: string }) {
  return (
    <>
      <path d={d} className="fv ol" />
      {glare && <path d={glare} className="sh glare" strokeWidth={0.8} fill="none" strokeLinecap="round" />}
    </>
  )
}

// A grille mouth: a dark slot with metal bars.
export function Grille({ x, y, w, h, bars = 3 }: { x: number; y: number; w: number; h: number; bars?: number }) {
  const step = w / (bars + 1)
  return (
    <>
      <path d={rr(x, y, w, h, Math.min(1, h / 2))} className="fv ol" />
      {Array.from({ length: bars }, (_, i) => (
        <path key={i} d={`M${n(x + step * (i + 1))} ${n(y + 0.5)}V${n(y + h - 0.5)}`} className="st" strokeWidth={0.8} />
      ))}
    </>
  )
}

// A little blush on the cheeks.
export const Cheek = ({ x, y }: { x: number; y: number }) => <ellipse cx={x} cy={y} rx={1.6} ry={0.9} className="fa cheek" />

// An antenna: a stalk from (x, y) to (tx, ty) with a ball on top (the ball is
// where a beacon light goes: RobotArt.beacon).
export function Antenna({ x, y, tx, ty, r = 1.7, c = 'a' }: { x: number; y: number; tx: number; ty: number; r?: number; c?: Tone }) {
  return (
    <>
      <Rod d={`M${n(x)} ${n(y)}L${n(tx)} ${n(ty)}`} w={1.2} />
      <Shell d={circ(tx, ty, r)} c={c} lift={0.8} />
    </>
  )
}

// ---- Eyes ----

export interface EyeSpec {
  at: [x1: number, x2: number, y: number] | [x: number, y: number]
  r?: number // the glowing eye (default 2)
  square?: boolean
  socket?: boolean // a dark socket drawn round each eye (default yes; robots with a visor say no)
}

export const eyePoints = (e: EyeSpec): [number, number][] => (e.at.length === 3 ? [[e.at[0], e.at[2]], [e.at[1], e.at[2]]] : [[e.at[0], e.at[1]]])
export const eyeY = (e: EyeSpec) => e.at[e.at.length - 1]

// The sockets, drawn into the body layer.
export function EyeSockets({ eyes }: { eyes: EyeSpec }) {
  if (eyes.socket === false) return null
  const r = (eyes.r ?? 2) + 0.95
  return (
    <>
      {eyePoints(eyes).map(([x, y], i) => (
        <path key={i} d={eyes.square ? rr(x - r, y - r, 2 * r, 2 * r, r * 0.45) : circ(x, y, r)} className="fv ol" />
      ))}
    </>
  )
}

const line = { fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const

// Four looks, one layer each (only opacity and transform ever change):
//   open (glowing, with a highlight), shut (a dim line), happy (^ ^), worried.
export function RobotEyes({ eyes, layerClass = 'pet-eyes' }: { eyes: EyeSpec; layerClass?: string }) {
  const r = eyes.r ?? 2
  const pts = eyePoints(eyes)
  const shape = (x: number, y: number, s: number) => (eyes.square ? <rect x={x - s} y={y - s} width={2 * s} height={2 * s} rx={s * 0.4} className="fg" /> : <circle cx={x} cy={y} r={s} className="fg" />)
  return (
    <>
      <svg className={`${layerClass} ${layerClass}-open`} viewBox="0 0 32 32" aria-hidden="true">
        {pts.map(([x, y], i) => (
          <g key={i}>
            <circle cx={x} cy={y} r={r + 0.7} className="fg eye-halo" />
            {shape(x, y, r)}
            <circle cx={x - r * 0.38} cy={y - r * 0.38} r={Math.max(0.45, r * 0.32)} className="fh" />
          </g>
        ))}
      </svg>
      <svg className={`${layerClass} ${layerClass}-shut`} viewBox="0 0 32 32" aria-hidden="true">
        {pts.map(([x, y], i) => (
          <path key={i} d={`M${n(x - r)} ${n(y + 0.3)}H${n(x + r)}`} className="sg eye-dim" strokeWidth={1.1} {...line} />
        ))}
      </svg>
      <svg className={`${layerClass} ${layerClass}-happy`} viewBox="0 0 32 32" aria-hidden="true">
        {pts.map(([x, y], i) => (
          <path key={i} d={`M${n(x - r)} ${n(y + 0.8)}Q${n(x)} ${n(y - r * 1.3)} ${n(x + r)} ${n(y + 0.8)}`} className="sg" strokeWidth={1.3} {...line} />
        ))}
      </svg>
      <svg className={`${layerClass} ${layerClass}-worried`} viewBox="0 0 32 32" aria-hidden="true">
        {pts.map(([x, y], i) => (
          <g key={i}>
            {shape(x, y + 0.4, r * 0.7)}
            <path d={pts.length === 2 ? (i === 0 ? `M${n(x - r - 0.6)} ${n(y - r - 1.2)}L${n(x + r * 0.6)} ${n(y - r - 2.3)}` : `M${n(x + r + 0.6)} ${n(y - r - 1.2)}L${n(x - r * 0.6)} ${n(y - r - 2.3)}`) : `M${n(x - r - 0.6)} ${n(y - r - 2.2)}L${n(x + r + 0.6)} ${n(y - r - 1.2)}`} className="sk" strokeWidth={1.1} {...line} />
          </g>
        ))}
      </svg>
    </>
  )
}

// A light that can blink on its own layer: the bulb is drawn in the part it
// sits on, the glow on a layer above it.
export const BeaconBulb = ({ x, y, r = 1.3 }: { x: number; y: number; r?: number }) => <circle cx={x} cy={y} r={r} className="fx olt" />
export function BeaconGlow({ x, y, r = 1.3, className = 'robot-beacon' }: { x: number; y: number; r?: number; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx={x} cy={y} r={r * 1.9} className="fg beacon-halo" />
      <circle cx={x} cy={y} r={r * 0.8} className="fg" />
      <circle cx={x - r * 0.3} cy={y - r * 0.3} r={r * 0.3} className="fh" />
    </svg>
  )
}

export type Children = { children?: ReactNode }
