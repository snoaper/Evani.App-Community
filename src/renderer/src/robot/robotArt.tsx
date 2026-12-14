// The robots: 36 original comic robots drawn from the kit (robotKit.tsx), in
// a 32 x 32 box, standing on y 29. Each one has:
//   Body    the main drawing (its own layer; never redrawn while it moves)
//   Wig     the part that moves on its own: an antenna, ears, a tail, wings,
//           a plume... (`wig.pivot` is where it turns; `front` puts it over the
//           body; `motion` sway turns it, flap squashes it up and down)
//   eyes    where the glowing eyes go (drawn by RobotEyes, so they can blink)
//   beacon  a small light that blinks on its own layer (on the wig or the body)
// Names and groups are in src/shared/robotCore.ts (ROBOTS).

import type { JSX } from 'react'
import type { RobotId } from '../../../shared/robotCore'
import { Antenna, BeaconBulb, Blob, Bolt, Cheek, Glint, Grille, Ink, Rod, Screen, Shell, circ, ell, mirror, poly, rr, star, type EyeSpec } from './robotKit'

export interface RobotArt {
  Body: () => JSX.Element
  Wig?: () => JSX.Element
  wig?: { pivot: [number, number]; front?: boolean; motion?: 'sway' | 'flap' }
  eyes: EyeSpec
  beacon?: { at: [number, number]; r?: number; onWig?: boolean }
}

// A left part and its mirror image on the right.
const Pair = ({ d, c, lift }: { d: string; c?: 'b' | 'a' | 't' | 'h' | 'v'; lift?: number }) => (
  <>
    <Shell d={d} c={c} lift={lift} />
    <Shell d={mirror(d)} c={c} lift={lift} />
  </>
)
const Dot = ({ x, y, r = 0.5, c = 'k' }: { x: number; y: number; r?: number; c?: string }) => <circle cx={x} cy={y} r={r} className={`f${c}`} />

export const ROBOT_ART: Record<RobotId, RobotArt> = {
  // ---------------- People ----------------
  boxy: {
    Body: () => (
      <>
        <Shell d={rr(9.5, 24, 13, 5, 2)} c="t" lift={1} />
        <Pair d={circ(5.6, 16.8, 2.4)} c="a" lift={0.9} />
        <Shell d={rr(6, 8.5, 20, 16.5, 3.5)} />
        <Glint x={9.6} y={11.2} />
        <Grille x={11.5} y={20} w={9} h={3} />
      </>
    ),
    Wig: () => <Antenna x={16} y={9} tx={16} ty={3.4} />,
    wig: { pivot: [16, 9] },
    eyes: { at: [12, 20, 15.4], r: 2.1 },
    beacon: { at: [16, 3.4], r: 1.2, onWig: true }
  },
  tincan: {
    Body: () => (
      <>
        <Shell d={rr(10, 26, 4, 3, 1)} c="t" lift={0.6} />
        <Shell d={rr(18, 26, 4, 3, 1)} c="t" lift={0.6} />
        <Shell d="M7 10.5V24.6A9 2.8 0 0 0 25 24.6V10.5Z" />
        <Shell d={ell(16, 10.5, 9, 2.8)} c="h" lift={0.6} />
        <Ink d="M7 14.4A9 2.6 0 0 0 25 14.4" w={0.9} />
        <Glint x={9.2} y={20} w={4.4} angle={90} />
        <Ink d="M12.4 22.6l1.2 1 1.2-1 1.2 1 1.2-1 1.2 1 1.2-1" w={0.9} />
      </>
    ),
    Wig: () => <Antenna x={20} y={10} tx={23} ty={3.4} r={1.5} />,
    wig: { pivot: [20, 10] },
    eyes: { at: [12.4, 19.6, 18.4], r: 2 },
    beacon: { at: [23, 3.4], r: 1.1, onWig: true }
  },
  rocket: {
    Body: () => (
      <>
        <Shell d={poly(8.2, 17.6, 3.2, 25.4, 3.2, 29, 8.6, 27)} c="a" lift={1} />
        <Shell d={mirror(poly(8.2, 17.6, 3.2, 25.4, 3.2, 29, 8.6, 27))} c="a" lift={1} />
        <Shell d="M16 2.2C21.5 5.2 24.5 11 24.5 18.5V27.2Q24.5 29 22.7 29H9.3Q7.5 29 7.5 27.2V18.5C7.5 11 10.5 5.2 16 2.2Z" />
        <Shell d="M16 2.2C19.2 4 21.4 6.7 22.8 9.6H9.2C10.6 6.7 12.8 4 16 2.2Z" c="a" lift={0.9} />
        <Shell d={circ(16, 15.6, 5.2)} c="t" lift={1} />
        <Glint x={10.2} y={14} w={4} angle={-75} />
        <Ink d="M13.4 23.2Q16 25 18.6 23.2" w={1} />
        <Ink d="M7.6 26.2H24.4" w={0.8} />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M10.6 27.6C10.4 30.4 13 32 16 34C19 32 21.6 30.4 21.4 27.6Z" c="a" flat />
        <path d="M13 28C13.2 30 14.6 31 16 32C17.4 31 18.8 30 19 28Z" className="fg" />
      </>
    ),
    wig: { pivot: [16, 27.6], motion: 'flap' },
    eyes: { at: [16, 15.6], r: 2.7 }
  },
  knight: {
    Body: () => (
      <>
        <Shell d={rr(8, 24.4, 16, 4.6, 2)} c="t" lift={1} />
        <Shell d="M7 26V15.5C7 9.5 11 6 16 6C21 6 25 9.5 25 15.5V26Q25 27 24 27H8Q7 27 7 26Z" />
        <Ink d="M16 6.4V12.6" w={1} />
        <Screen d={rr(8.6, 13.2, 14.8, 5.4, 2.4)} glare="M10.6 14.3H14.6" />
        <Ink d="M12.6 21.4v2.4M16 21.4v2.4M19.4 21.4v2.4" w={1.1} />
        <Glint x={10.4} y={10.2} angle={-50} />
      </>
    ),
    Wig: () => <Shell d="M16.6 7.6C15 3.6 18 0.6 23 1.2C27 1.8 28.6 5 27.6 8.6C25.6 6 22.6 5.2 19.6 7.8Z" c="a" lift={1} />,
    wig: { pivot: [17, 7.6] },
    eyes: { at: [12.6, 19.4, 15.9], r: 1.5, square: true, socket: false }
  },
  chef: {
    Body: () => (
      <>
        <Shell d={rr(9.5, 25, 13, 4, 2)} c="t" lift={0.8} />
        <Shell d={rr(7, 12.5, 18, 14, 4.5)} />
        <Shell d={rr(9.5, 10, 13, 4, 1.2)} c="h" lift={0.8} />
        <Blob ds={[circ(11.3, 7.6, 3.6), circ(16, 5.6, 4.2), circ(20.7, 7.6, 3.6)]} c="h" />
        <Ink d="M13.4 7.8Q13.8 9.2 13.6 10M18.6 7.8Q18.2 9.2 18.4 10" w={0.8} />
        <Ink d="M14 24.6Q16 25.8 18 24.6" w={1} />
        <Cheek x={10.2} y={21.4} />
        <Cheek x={21.8} y={21.4} />
      </>
    ),
    Wig: () => <Shell d="M16 21.2C14.6 19.8 12.2 19.9 11 21.6C10.4 22.5 9.4 22.6 8.8 21.9C9.4 24 12 24.4 13.8 23C14.8 22.3 15.6 22 16 22.4C16.4 22 17.2 22.3 18.2 23C20 24.4 22.6 24 23.2 21.9C22.6 22.6 21.6 22.5 21 21.6C19.8 19.9 17.4 19.8 16 21.2Z" c="v" />,
    wig: { pivot: [16, 21.8], front: true },
    eyes: { at: [12.4, 19.6, 17.2], r: 1.9 }
  },
  astro: {
    Body: () => (
      <>
        <Shell d={rr(8, 24, 16, 5, 2.2)} c="t" lift={1} />
        <Pair d={rr(3.4, 14, 4, 7, 1.6)} c="a" lift={0.9} />
        <Shell d={circ(16, 15.4, 10.6)} />
        <Screen d={ell(16, 16.2, 7.4, 5.6)} glare="M10.8 14.4Q12.4 11.9 15.4 11.5" />
        <path d="M14 19.6Q16 20.8 18 19.6" className="sg" strokeWidth={1} fill="none" strokeLinecap="round" />
        <Glint x={8.8} y={9.8} angle={-50} w={3.2} />
      </>
    ),
    Wig: () => <Antenna x={26.4} y={14.6} tx={28.6} ty={7.2} r={1.4} />,
    wig: { pivot: [26.4, 14.6] },
    eyes: { at: [13, 19, 16.4], r: 1.8, socket: false },
    beacon: { at: [28.6, 7.2], r: 1, onWig: true }
  },
  wizard: {
    Body: () => (
      <>
        <Shell d={rr(8, 14, 16, 13.5, 4)} />
        <Shell d="M9.6 22.6H22.4L16 29.2Z" c="h" lift={1} />
        <Ink d="M13 23.6L16 27.6L19 23.6" w={0.8} />
        <Ink d="M14.2 21.4H17.8" w={1} />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M8.6 14C11 9 13 4.5 15 2.2C16 1.2 17.6 1.6 19.6 3C18.4 3.6 17.8 4.6 18.3 6L23.4 14Z" c="a" />
        <Shell d={ell(16, 14.4, 10.5, 2.4)} c="a" lift={0.8} />
        <path d={star(15.6, 9.4, 2.2)} className="fx olt" />
      </>
    ),
    wig: { pivot: [16, 14.6], front: true },
    eyes: { at: [12.6, 19.4, 18.6], r: 1.8 },
    beacon: { at: [15.6, 9.5], r: 1.1, onWig: true }
  },
  ninja: {
    Body: () => (
      <>
        <Shell d={rr(6, 7.5, 20, 21, 7)} />
        <Shell d={rr(5.6, 9.2, 20.8, 4.2, 1.6)} c="a" lift={0.8} />
        <Shell d={rr(12, 9.6, 8, 3.4, 1)} c="t" lift={0.6} />
        <BeaconBulb x={16} y={11.3} r={0.9} />
        <Screen d={rr(8, 14, 16, 5.2, 2.6)} />
        <Ink d="M10.4 24.4Q16 26.6 21.6 24.4" w={0.9} />
      </>
    ),
    Wig: () => <Shell d="M24.5 10.4C27 10.2 29.5 8.6 30.8 6.6C30.9 8.8 29.6 11 27.8 12.2C29.6 12.6 30.8 14.2 31 16C29.2 14.4 26.8 13.6 24.5 13.8Z" c="a" lift={0.6} />,
    wig: { pivot: [25, 12] },
    eyes: { at: [12.2, 19.8, 16.6], r: 1.6, socket: false },
    beacon: { at: [16, 11.3], r: 0.9 }
  },
  diver: {
    Body: () => (
      <>
        <Shell d={rr(13.5, 2.6, 5, 3.6, 1.5)} c="t" lift={0.6} />
        <Shell d={rr(6.5, 24, 19, 5, 2.4)} c="t" lift={1} />
        <Shell d={circ(16, 15, 11)} />
        <Pair d={circ(5.4, 15.4, 2.4)} c="t" lift={0.8} />
        <Shell d={circ(16, 15.6, 6.8)} c="a" lift={1} />
        <Screen d={circ(16, 15.6, 5.1)} glare="M12.6 13.4Q13.8 11.4 16 11.1" />
        <Bolt x={9.4} y={26.5} r={0.7} />
        <Bolt x={16} y={26.6} r={0.7} />
        <Bolt x={22.6} y={26.5} r={0.7} />
        <BeaconBulb x={16} y={4.4} r={1.1} />
      </>
    ),
    Wig: () => <Rod d="M24.6 21C28.6 22 30.8 25 30 28.6" c="u" w={2.2} />,
    wig: { pivot: [24.6, 21] },
    eyes: { at: [13.8, 18.2, 15.9], r: 1.5, socket: false },
    beacon: { at: [16, 4.4], r: 1.1 }
  },
  builder: {
    Body: () => (
      <>
        <Shell d={rr(9, 25, 14, 4, 2)} c="t" lift={0.8} />
        <Shell d={rr(7, 12, 18, 15, 4.5)} />
        <Shell d="M7.3 13.5C7.3 7.6 11 4.8 16 4.8C21 4.8 24.7 7.6 24.7 13.5Z" c="a" />
        <Shell d={rr(14.6, 4.9, 2.8, 8.4, 1.2)} c="a" lift={0.5} />
        <Shell d={rr(4.6, 12.4, 22.8, 2.8, 1.4)} c="a" lift={0.8} />
        <path d={rr(11.5, 21.4, 9, 3.6, 1.8)} className="fh ol" />
        <Ink d="M11.8 23.2H20.2M14.5 21.6V24.8M17.5 21.6V24.8" w={0.6} />
      </>
    ),
    Wig: () => <Antenna x={21.6} y={7.4} tx={25.4} ty={2.4} r={1.3} />,
    wig: { pivot: [21.6, 7.4] },
    eyes: { at: [12.4, 19.6, 17.8], r: 1.9 },
    beacon: { at: [25.4, 2.4], r: 1, onWig: true }
  },
  dj: {
    Body: () => (
      <>
        <Shell d={rr(9.5, 25, 13, 4, 2)} c="t" lift={0.8} />
        <Shell d={rr(7, 9.5, 18, 17, 7)} />
        <Rod d="M5.8 16.6C5.8 4.4 26.2 4.4 26.2 16.6" c="a" w={2} />
        <Pair d={rr(3.2, 13.4, 5.4, 8.6, 2.4)} c="a" />
        <Screen d="M9 14.2H23V16.4C23 18.6 21.6 19.6 19.8 19.6C18 19.6 16.8 18.4 16.4 17H15.6C15.2 18.4 14 19.6 12.2 19.6C10.4 19.6 9 18.6 9 16.4Z" glare="M10.4 15.3H12.8" />
        <Ink d="M13.4 22.6Q16 24.6 18.6 22.6" w={1.1} />
        <BeaconBulb x={5.9} y={17.7} r={1} />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M25.4 8.2V2.8L29.4 1.8V7.2" c="g" w={0.9} />
        <Shell d={ell(24.4, 8.4, 1.6, 1.2)} c="g" />
        <Shell d={ell(28.4, 7.4, 1.6, 1.2)} c="g" />
      </>
    ),
    wig: { pivot: [25, 10] },
    eyes: { at: [12.2, 19.8, 16.8], r: 1.5, socket: false },
    beacon: { at: [5.9, 17.7], r: 1 }
  },
  telly: {
    Body: () => (
      <>
        <Shell d={rr(9, 24.4, 3.2, 4.6, 1)} c="t" lift={0.6} />
        <Shell d={rr(19.8, 24.4, 3.2, 4.6, 1)} c="t" lift={0.6} />
        <Shell d={rr(4.8, 8, 22.4, 18, 3.5)} />
        <Screen d={rr(7.4, 10.6, 13.8, 12.8, 3.2)} glare="M9.4 12.6Q10.8 11.9 12.8 11.9" />
        <Shell d={circ(24.2, 13.6, 1.5)} c="a" lift={0.6} />
        <Shell d={circ(24.2, 18.2, 1.5)} c="t" lift={0.6} />
        <Ink d="M22.8 21.6H25.6M22.8 23.2H25.6" w={0.8} />
        <path d="M11.6 19Q14.3 21 17 19" className="sg" strokeWidth={1.1} fill="none" strokeLinecap="round" />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M16 8.6L10.6 2M16 8.6L21.4 2" w={0.9} />
        <Shell d={circ(10.6, 2, 1.2)} c="a" lift={0.5} />
        <Shell d={circ(21.4, 2, 1.2)} c="a" lift={0.5} />
      </>
    ),
    wig: { pivot: [16, 8.6] },
    eyes: { at: [11.6, 17, 15.6], r: 1.7, square: true, socket: false },
    beacon: { at: [21.4, 2], r: 0.9, onWig: true }
  },

  // ---------------- Animals ----------------
  cat: {
    Body: () => (
      <>
        <Pair d={poly(6.8, 15, 7.6, 3.6, 14.4, 10.2)} />
        <path d={poly(8.4, 11.4, 8.9, 6.4, 11.9, 9.6)} className="fa" />
        <path d={mirror(poly(8.4, 11.4, 8.9, 6.4, 11.9, 9.6))} className="fa" />
        <Shell d={rr(5.5, 9.5, 21, 18.5, 7.5)} />
        <path d={poly(14.8, 20.8, 17.2, 20.8, 16, 22.2)} className="fa olt" />
        <Ink d="M13.8 23Q14.9 24.2 16 23Q17.1 24.2 18.2 23" w={0.9} />
        <Ink d="M3.6 19.8L8.8 20.6M3.8 23L8.8 22.2M28.4 19.8L23.2 20.6M28.2 23L23.2 22.2" w={0.7} />
        <Glint x={8.8} y={13} />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M23 26C28 27 30.4 23 29 18.6C28.5 17 27.4 16.4 26.4 16.6" c="b" w={2.4} />
        <BeaconBulb x={26.6} y={16.6} r={1} />
      </>
    ),
    wig: { pivot: [23, 26] },
    eyes: { at: [11.8, 20.2, 17], r: 2.1 },
    beacon: { at: [26.6, 16.6], r: 1, onWig: true }
  },
  dog: {
    Body: () => (
      <>
        <Shell d={rr(7, 8.5, 18, 19.5, 7)} />
        <BeaconBulb x={16} y={10.9} r={1} />
        <Shell d={ell(16, 22.8, 5.4, 3.8)} c="h" lift={0.8} />
        <Shell d={ell(16, 20.8, 2.2, 1.4)} c="v" />
        <Ink d="M16 22.2V23.4M13.8 24.2Q16 25.6 18.2 24.2" w={0.9} />
        <Glint x={10} y={11.6} />
      </>
    ),
    Wig: () => <Pair d="M9.6 10.2C4.6 9.6 2 14.4 2.8 19.6C3.2 22 5.6 22.4 7 20.4C8 18.6 8.4 15.6 9.8 13Z" c="a" />,
    wig: { pivot: [16, 11] },
    eyes: { at: [12.4, 19.6, 15.8], r: 2 },
    beacon: { at: [16, 10.9], r: 1 }
  },
  owl: {
    Body: () => (
      <>
        <Pair d={poly(6.6, 12, 7.6, 3.4, 13, 8.6)} c="a" />
        <Shell d={rr(5.5, 7, 21, 22, 9.5)} />
        <path d="M16 11.6C14 9.4 6.8 9 7.2 15.4C7.6 20.8 13 21.4 16 19C19 21.4 24.4 20.8 24.8 15.4C25.2 9 18 9.4 16 11.6Z" className="fh olt" />
        <Shell d={poly(14.4, 18.4, 17.6, 18.4, 16, 22)} c="a" lift={0.6} />
        <Ink d="M12.4 24.4L14 25.8L15.6 24.4M16.4 24.4L18 25.8L19.6 24.4" w={0.8} />
      </>
    ),
    Wig: () => <Pair d="M6.6 14.6C2.6 16.2 2 21.8 3.4 25.6C5.6 24.8 7 22.4 7.2 19.4Z" c="a" />,
    wig: { pivot: [16, 18] },
    eyes: { at: [11.6, 20.4, 15.2], r: 2.3 }
  },
  frog: {
    Body: () => (
      <>
        <Blob ds={[ell(16, 20.6, 12, 8), circ(10, 11.8, 4.6), circ(22, 11.8, 4.6)]} flat={false} />
        <Ink d="M8.6 21.4Q16 27.2 23.4 21.4" w={1.1} />
        <Cheek x={7.6} y={23} />
        <Cheek x={24.4} y={23} />
        <Dot x={14.6} y={18.4} r={0.45} />
        <Dot x={17.4} y={18.4} r={0.45} />
      </>
    ),
    Wig: () => <Antenna x={16} y={13.4} tx={16} ty={5.6} r={1.4} />,
    wig: { pivot: [16, 13.4] },
    eyes: { at: [10, 22, 11.8], r: 2.1 },
    beacon: { at: [16, 5.6], r: 1, onWig: true }
  },
  fox: {
    Body: () => (
      <>
        <Pair d={poly(6.2, 14, 7, 2.6, 13.6, 9.2)} />
        <path d={poly(8, 11.2, 8.4, 5.8, 11.4, 8.8)} className="fv" />
        <path d={mirror(poly(8, 11.2, 8.4, 5.8, 11.4, 8.8))} className="fv" />
        <Shell d="M5.5 13.2C5.5 9.6 10 8 16 8C22 8 26.5 9.6 26.5 13.2C26.5 18.6 21 26 16 28.6C11 26 5.5 18.6 5.5 13.2Z" />
        <path d="M7 16.4C10 18.6 13.2 18.8 16 18.6C18.8 18.8 22 18.6 25 16.4C23.2 21.2 19.6 25.8 16 27.8C12.4 25.8 8.8 21.2 7 16.4Z" className="fh olt" />
        <Shell d={ell(16, 25, 1.8, 1.2)} c="v" />
        <Bolt x={16} y={11.2} r={0.8} c="a" />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M21 25C25.5 27 30 25 30.5 20C30.8 17 29 15 27.4 14.6C27.6 18.6 25.4 21.6 21.6 22.4Z" />
        <path d="M27.4 14.6C29 15 30.8 17 30.5 20C29.6 19 28.4 17.2 27.4 14.6Z" className="fh olt" />
      </>
    ),
    wig: { pivot: [21, 24] },
    eyes: { at: [12, 20, 14.4], r: 1.9 }
  },
  bear: {
    Body: () => (
      <>
        <Pair d={circ(8.8, 10.6, 4)} />
        <path d={circ(8.8, 10.6, 1.9)} className="fa olt" />
        <path d={circ(23.2, 10.6, 1.9)} className="fa olt" />
        <Shell d={rr(5.5, 9.5, 21, 19, 8.5)} />
        <Shell d={ell(16, 22.8, 5.6, 4)} c="h" lift={0.8} />
        <Shell d={ell(16, 21, 2, 1.3)} c="v" />
        <Ink d="M16 22.3V23.6M14 24.4Q16 25.8 18 24.4" w={0.9} />
        <Glint x={9.4} y={14} />
      </>
    ),
    Wig: () => <Antenna x={16} y={10} tx={16} ty={3.4} r={1.5} />,
    wig: { pivot: [16, 10] },
    eyes: { at: [12, 20, 16.6], r: 1.9 },
    beacon: { at: [16, 3.4], r: 1.1, onWig: true }
  },
  octopus: {
    Body: () => (
      <>
        <Shell d="M4.6 20.4C4.6 10.4 9.6 4.6 16 4.6C22.4 4.6 27.4 10.4 27.4 20.4C27.4 22.4 25.8 23.4 24 23.4H8C6.2 23.4 4.6 22.4 4.6 20.4Z" />
        <path d={circ(8.6, 12.4, 1.3)} className="fa" />
        <path d={circ(23.4, 12.6, 1)} className="fa" />
        <path d={circ(21, 7.8, 0.8)} className="fa" />
        <path d={ell(16, 19.8, 1.3, 1.1)} className="fv ol" />
        <Glint x={10.8} y={8} />
        <BeaconBulb x={16} y={6.8} r={1} />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M8 19C6 23 3.6 24 2.6 27.6" c="b" w={2.8} />
        <Rod d="M11.6 21C11 25 9.8 27 10.2 29" c="b" w={2.8} />
        <Rod d="M20.4 21C21 25 22.2 27 21.8 29" c="b" w={2.8} />
        <Rod d="M24 19C26 23 28.4 24 29.4 27.6" c="b" w={2.8} />
      </>
    ),
    wig: { pivot: [16, 20] },
    eyes: { at: [11.8, 20.2, 14.6], r: 2.1 },
    beacon: { at: [16, 6.8], r: 1 }
  },
  penguin: {
    Body: () => (
      <>
        <Shell d={ell(12.4, 28.2, 2.8, 1.2)} c="a" lift={0.4} />
        <Shell d={ell(19.6, 28.2, 2.8, 1.2)} c="a" lift={0.4} />
        <Shell d={rr(6.5, 5, 19, 23.8, 9.5)} />
        <Shell d="M16 11.4C11.2 11.4 9.6 14.8 9.6 19.6C9.6 24.6 12.4 27.4 16 27.4C19.6 27.4 22.4 24.6 22.4 19.6C22.4 14.8 20.8 11.4 16 11.4Z" c="h" lift={1} />
        <Shell d={poly(14.2, 16.6, 17.8, 16.6, 16, 19)} c="a" lift={0.5} />
        <path d={rr(13.8, 21.4, 4.4, 3.2, 0.8)} className="ft olt" />
        <Dot x={15} y={23} r={0.55} c="g" />
        <Dot x={17} y={23} r={0.55} c="a" />
        <BeaconBulb x={16} y={7.6} r={1} />
      </>
    ),
    Wig: () => <Pair d="M7.6 13.6C3.8 15.2 2.6 20.2 3.2 24.2C5.4 23.8 7.2 21.2 7.8 18.2Z" />,
    wig: { pivot: [16, 16] },
    eyes: { at: [12.8, 19.2, 13.4], r: 1.7 },
    beacon: { at: [16, 7.6], r: 1 }
  },
  rabbit: {
    Body: () => (
      <>
        <Shell d={rr(6.5, 11.5, 19, 17, 7.5)} />
        <Shell d={ell(16, 22, 1.5, 1.1)} c="a" />
        <Ink d="M16 23.1V24M14.4 24.4Q15.2 25.2 16 24.4Q16.8 25.2 17.6 24.4" w={0.8} />
        <path d={rr(15, 24.8, 2, 1.8, 0.4)} className="fh olt" />
        <Cheek x={10.2} y={22.6} />
        <Cheek x={21.8} y={22.6} />
      </>
    ),
    Wig: () => (
      <>
        <g transform="rotate(-10 11.3 14)">
          <Shell d={rr(8.8, 0.6, 5, 15, 2.5)} />
          <path d={rr(10.3, 2.8, 2, 9.6, 1)} className="fa" />
        </g>
        <g transform="rotate(10 20.7 14)">
          <Shell d={rr(18.2, 0.6, 5, 15, 2.5)} />
          <path d={rr(19.7, 2.8, 2, 9.6, 1)} className="fa" />
        </g>
      </>
    ),
    wig: { pivot: [16, 14] },
    eyes: { at: [12.4, 19.6, 18.2], r: 1.9 }
  },
  turtle: {
    Body: () => (
      <>
        <Shell d="M3.6 23.5C3.6 13 9 7 16 7C23 7 28.4 13 28.4 23.5Z" />
        <Ink d="M9.4 11.6L12 16H20L22.6 11.6M12 16L9.8 22.6M20 16L22.2 22.6" w={0.8} />
        <BeaconBulb x={16} y={10.4} r={1} />
        <Shell d={rr(2.6, 21.8, 26.8, 3.6, 1.8)} c="t" lift={0.7} />
        <Shell d={ell(16, 23.6, 6, 5)} c="a" />
        <Ink d="M14 26.2Q16 27.4 18 26.2" w={0.9} />
      </>
    ),
    Wig: () => <Pair d={ell(5.8, 27.2, 3.4, 1.9)} c="a" />,
    wig: { pivot: [16, 25] },
    eyes: { at: [13.6, 18.4, 22.8], r: 1.5 },
    beacon: { at: [16, 10.4], r: 1 }
  },
  panda: {
    Body: () => (
      <>
        <Pair d={circ(8.8, 10.8, 3.8)} c="v" />
        <Shell d={rr(5.5, 9.5, 21, 19, 8.5)} />
        <path d={ell(12, 17.4, 3.2, 4)} className="fv" transform="rotate(25 12 17.4)" />
        <path d={ell(20, 17.4, 3.2, 4)} className="fv" transform="rotate(-25 20 17.4)" />
        <Shell d={ell(16, 23.2, 4.6, 3.2)} c="h" lift={0.6} />
        <Shell d={ell(16, 21.8, 1.7, 1.1)} c="v" />
        <Ink d="M14.6 24.6Q16 25.6 17.4 24.6" w={0.8} />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M16 10.6V3.6" c="a" w={1.6} />
        <Ink d="M15 7.2H17" w={0.7} />
        <Shell d="M16.4 4.6C18.4 2.2 21.6 2 23.2 3C21.8 5 19 5.8 16.4 4.6Z" c="a" lift={0.5} />
      </>
    ),
    wig: { pivot: [16, 10.6] },
    eyes: { at: [12, 20, 17.2], r: 1.7, socket: false }
  },
  chimp: {
    Body: () => (
      <>
        <Pair d={circ(5.4, 17, 3.6)} />
        <path d={circ(5.4, 17, 1.9)} className="fh olt" />
        <path d={circ(26.6, 17, 1.9)} className="fh olt" />
        <Shell d="M16 8C9 8 6.6 12 6.6 17C6.6 24 10.6 28.4 16 28.4C21.4 28.4 25.4 24 25.4 17C25.4 12 23 8 16 8Z" />
        <Shell d="M16 13.4C13.6 11.4 9.6 12.6 9.6 16.4C9.6 19 11.4 20.2 13.2 20.2H18.8C20.6 20.2 22.4 19 22.4 16.4C22.4 12.6 18.4 11.4 16 13.4Z" c="h" lift={0.6} />
        <Shell d={ell(16, 23.8, 5, 3.6)} c="h" lift={0.8} />
        <Dot x={14.6} y={22.2} r={0.5} />
        <Dot x={17.4} y={22.2} r={0.5} />
        <Ink d="M13.8 25Q16 26.6 18.2 25" w={0.9} />
      </>
    ),
    Wig: () => <Rod d="M16 8.4C14 6 15.6 3.4 18 4.2" c="b" w={1.8} />,
    wig: { pivot: [16, 8.4] },
    eyes: { at: [12.6, 19.4, 16.6], r: 1.7, socket: false }
  },
  gorilla: {
    Body: () => (
      <>
        <Pair d={circ(6.2, 15.6, 2.4)} />
        <Shell d="M2.6 28.6C2.6 21 6 17 9.6 15.4H22.4C26 17 29.4 21 29.4 28.6Z" c="s" lift={0.8} />
        <Shell d="M16 5.4C11 5.4 8.4 8.4 8 11.4C6.4 13 6.6 17 8.4 20C9.4 24.6 12 27 16 27C20 27 22.6 24.6 23.6 20C25.4 17 25.6 13 24 11.4C23.6 8.4 21 5.4 16 5.4Z" />
        <Shell d={ell(16, 8.4, 3.4, 2)} c="s" lift={0.5} />
        <Shell d="M9.6 15.6C9.6 13.6 12.6 13 16 14.4C19.4 13 22.4 13.6 22.4 15.6C22.4 17 20.6 17.6 16 17.6C11.4 17.6 9.6 17 9.6 15.6Z" c="v" lift={0.5} />
        <Shell d={ell(16, 22.6, 6, 4)} c="v" lift={0.8} />
        <path d={ell(13.8, 21.2, 0.7, 0.5)} className="fh" />
        <path d={ell(18.2, 21.2, 0.7, 0.5)} className="fh" />
        <Ink d="M12.6 24.4Q16 26.2 19.4 24.4" w={1} />
      </>
    ),
    Wig: () => <Pair d={circ(4.4, 24.4, 2.6)} c="v" />,
    wig: { pivot: [4.4, 22] },
    eyes: { at: [12.8, 19.2, 16.4], r: 1.3, socket: false }
  },
  mouse: {
    Body: () => (
      <>
        <Pair d={circ(8.2, 10, 5.4)} />
        <path d={circ(8.2, 10, 3.2)} className="fa olt" />
        <path d={circ(23.8, 10, 3.2)} className="fa olt" />
        <Shell d={rr(7.5, 11.5, 17, 17, 8)} />
        <Shell d={circ(16, 22.4, 1.4)} c="a" lift={0.4} />
        <Ink d="M5 20.8L10.4 21.8M5.4 24L10.4 23.2M27 20.8L21.6 21.8M26.6 24L21.6 23.2" w={0.7} />
        <path d={rr(15, 24.4, 2, 1.8, 0.4)} className="fh olt" />
      </>
    ),
    Wig: () => <Rod d="M21 26C26 27.6 29.6 25 28.6 21.6C28 19.4 25.6 19.6 25.8 21.6" c="a" w={1.3} />,
    wig: { pivot: [21, 26] },
    eyes: { at: [12.6, 19.4, 18.4], r: 1.7 }
  },

  // ---------------- Prehistoric ----------------
  trex: {
    Body: () => (
      <>
        <Shell d={rr(8.5, 23, 5, 6, 2)} />
        <Shell d={rr(14.5, 24, 4.5, 5, 2)} lift={1} />
        <Shell d={ell(12.8, 21.6, 6.8, 6)} />
        <path d={ell(14.4, 23.6, 3.4, 3.2)} className="fh" />
        <Rod d="M18.6 21.2L21.4 22.4L22 24" c="b" w={1.4} />
        <Shell d="M15.8 15.4H27.6C27.6 17.8 25.8 19 23.6 19H17.4Z" />
        <Shell d="M11 9.6C11 6.6 13.4 4.4 16.8 4.4H26C28.6 4.4 30.4 6.2 30.4 8.8V12.6C30.4 14 29.4 14.8 28 14.8H16.2C14.4 16.8 13 18 11 18Z" />
        <path d={poly(17, 14.8, 18, 16.4, 19, 14.8, 20, 16.4, 21, 14.8, 22, 16.4, 23, 14.8, 24, 16.4, 25, 14.8)} className="fh olt" />
        <Dot x={28.2} y={7.4} />
        <Bolt x={13.6} y={9.6} r={0.7} c="a" />
        <Bolt x={11.8} y={13.4} r={0.7} c="a" />
      </>
    ),
    Wig: () => <Shell d="M9.4 20.6C5.4 20.6 2.2 18.4 1 14.4C3.6 16.8 6.2 17.4 9.6 17Z" />,
    wig: { pivot: [9.6, 19] },
    eyes: { at: [20.4, 9.4], r: 2 }
  },
  triceratops: {
    Body: () => (
      <>
        <Shell d="M10.6 13L7.4 3.6L13.6 10.2Z" c="h" lift={0.6} />
        <Shell d={mirror('M10.6 13L7.4 3.6L13.6 10.2Z')} c="h" lift={0.6} />
        <Shell d="M8.5 15C8.5 11 11.6 9.4 16 9.4C20.4 9.4 23.5 11 23.5 15V21.5C23.5 25 20.5 27 16 27C11.5 27 8.5 25 8.5 21.5Z" />
        <Shell d="M12.6 24.4C13.2 27 14.6 29 16 29C17.4 29 18.8 27 19.4 24.4Z" c="t" lift={0.6} />
        <Shell d={poly(14.6, 21.6, 16, 17, 17.4, 21.6)} c="h" lift={0.5} />
        <Dot x={14.2} y={22.8} r={0.45} />
        <Dot x={17.8} y={22.8} r={0.45} />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M3 17C3 8 9 3 16 3C23 3 29 8 29 17C29 19 27.6 20 26 20H6C4.4 20 3 19 3 17Z" c="a" />
        <Bolt x={6.4} y={11} r={0.8} />
        <Bolt x={10.2} y={6.4} r={0.8} />
        <Bolt x={21.8} y={6.4} r={0.8} />
        <Bolt x={25.6} y={11} r={0.8} />
        <BeaconBulb x={16} y={5} r={1} />
      </>
    ),
    wig: { pivot: [16, 20] },
    eyes: { at: [12.8, 19.2, 15.2], r: 1.7 },
    beacon: { at: [16, 5], r: 1, onWig: true }
  },
  stego: {
    Body: () => (
      <>
        <Shell d={poly(5.6, 18.4, 6.8, 10.4, 10.6, 15.4)} c="a" lift={0.7} />
        <Shell d={poly(9.4, 15, 12.4, 6.6, 15.4, 13.6)} c="a" lift={0.7} />
        <Shell d={poly(14.2, 13.8, 17.6, 7, 19.4, 14.6)} c="a" lift={0.7} />
        <Shell d={rr(7, 24, 4, 5, 1.6)} />
        <Shell d={rr(14, 24, 4, 5, 1.6)} />
        <Shell d={ell(12.4, 21, 9, 6.2)} />
        <path d={circ(8.8, 20.6, 1.1)} className="fa" />
        <path d={circ(12.6, 24, 0.9)} className="fa" />
        <Shell d={rr(17.8, 14.2, 12.4, 10.6, 5)} />
        <Ink d="M25.4 21.8Q27.6 22.8 29.2 21.6" w={0.9} />
      </>
    ),
    Wig: () => (
      <>
        <Shell d={poly(2.4, 18.4, 0.8, 13.8, 4.4, 17.6)} c="h" lift={0.4} />
        <Shell d="M7.6 22C4.6 22 2.6 20.6 1.6 18.2C3.8 19.2 5.6 19.2 7.8 18.4Z" />
      </>
    ),
    wig: { pivot: [7.6, 20.6] },
    eyes: { at: [23.4, 18.6], r: 2 }
  },
  ptero: {
    Body: () => (
      <>
        <Rod d="M14 25.6V28.6M18 25.6V28.6" w={1} />
        <Shell d={ell(16, 22.2, 4.4, 5)} />
        <Shell d={poly(13, 9.6, 3.6, 4.4, 13.6, 6.8)} c="a" lift={0.5} />
        <BeaconBulb x={4.8} y={4.9} r={0.9} />
        <Shell d={rr(10.6, 5.6, 11, 9.4, 4.4)} />
        <Shell d="M20.6 9.2L30.4 12L20.6 13.8Z" c="a" lift={0.5} />
      </>
    ),
    Wig: () => (
      <>
        <Pair d="M15 17.4L1.2 9.8C1.4 14.8 3.4 20.4 7 23.6C8.8 22 10.6 21.6 12.6 22.6Z" c="a" />
        <Ink d={'M12.8 18.8L4.4 12.8M12.4 20.6L5.6 18.4' + mirror('M12.8 18.8L4.4 12.8M12.4 20.6L5.6 18.4')} w={0.7} />
      </>
    ),
    wig: { pivot: [16, 16.4], motion: 'flap' },
    eyes: { at: [16.4, 10.2], r: 1.9 },
    beacon: { at: [4.8, 4.9], r: 0.9 }
  },
  mammoth: {
    Body: () => (
      <>
        <Shell d={poly(11.6, 8, 13, 3.4, 14.6, 6.6, 16, 2.4, 17.4, 6.6, 19, 3.4, 20.4, 8)} c="a" lift={0.5} />
        <Shell d={rr(7, 6, 18, 17.5, 8)} />
        <Rod d="M16 18.6V25.4C16 27.6 17.8 28.4 19.4 27.4" c="b" w={4} />
        <Ink d="M14.2 21.4H17.8M14.2 24H17.8" w={0.7} />
        <Rod d="M12.2 20.4C12.4 24.4 10.4 26.6 7.4 27.2" c="h" w={1.8} />
        <Rod d={mirror('M12.2 20.4C12.4 24.4 10.4 26.6 7.4 27.2')} c="h" w={1.8} />
        <Glint x={10.6} y={9.6} />
      </>
    ),
    Wig: () => (
      <>
        <Pair d="M8.4 9.6C3.2 9 1.2 13.4 1.6 17.6C2 21 4.6 22.6 8.4 21.6Z" />
        <path d="M6.8 12C4.2 12.2 3.4 15 3.8 17.4C4.2 19.2 5.6 19.8 6.8 19.4Z" className="fa" />
        <path d={mirror('M6.8 12C4.2 12.2 3.4 15 3.8 17.4C4.2 19.2 5.6 19.8 6.8 19.4Z')} className="fa" />
      </>
    ),
    wig: { pivot: [16, 14] },
    eyes: { at: [12, 20, 14], r: 1.8 }
  },
  sabre: {
    Body: () => (
      <>
        <Shell d={rr(5.5, 7.5, 21, 19, 8)} />
        <path d={poly(14.6, 7.8, 16, 11.8, 17.4, 7.8)} className="fa" />
        <path d={poly(5.8, 13.4, 9.4, 14.8, 5.8, 16)} className="fa" />
        <path d={mirror(poly(5.8, 13.4, 9.4, 14.8, 5.8, 16))} className="fa" />
        <Shell d={poly(12.6, 21.4, 13.6, 28.8, 15, 21.4)} c="h" lift={0.4} />
        <Shell d={mirror(poly(12.6, 21.4, 13.6, 28.8, 15, 21.4))} c="h" lift={0.4} />
        <Shell d={ell(16, 20.2, 5.6, 3.6)} c="h" lift={0.6} />
        <Shell d={poly(14.6, 18.4, 17.4, 18.4, 16, 19.8)} c="a" />
        <Ink d="M16 19.8V21M14 21.6Q15 22.6 16 21.6Q17 22.6 18 21.6" w={0.8} />
      </>
    ),
    Wig: () => <Pair d={poly(6.6, 13, 7.4, 4.6, 13.4, 8.6)} />,
    wig: { pivot: [16, 12] },
    eyes: { at: [12, 20, 14.6], r: 1.9 }
  },
  brachio: {
    Body: () => (
      <>
        <Shell d={rr(5.5, 24, 3.6, 5, 1.4)} />
        <Shell d={rr(13, 24, 3.6, 5, 1.4)} />
        <Rod d="M13.6 20C17 16 19 13 21.4 7.4" c="b" w={4.6} />
        <Shell d={ell(11, 22, 7.6, 5.6)} />
        <path d={circ(8, 20, 1.2)} className="fa" />
        <path d={circ(11.6, 24.2, 0.9)} className="fa" />
        <path d={circ(14.2, 19.6, 0.8)} className="fa" />
        <Shell d={rr(17.6, 2.4, 12.4, 7.6, 3.8)} />
        <Ink d="M26.2 7.6Q28.2 8.2 29.4 7.2" w={0.9} />
      </>
    ),
    Wig: () => <Shell d="M5.2 22C2.8 21.6 1.4 20 1.2 17.6C2.6 19 4 19.4 5.8 19.2Z" />,
    wig: { pivot: [5.6, 21] },
    eyes: { at: [23.2, 5.8], r: 1.6 }
  },
  ankylo: {
    Body: () => (
      <>
        <Shell d={rr(7, 24.4, 4, 4.6, 1.4)} />
        <Shell d={rr(15, 24.4, 4, 4.6, 1.4)} />
        <Shell d={poly(7.4, 16.6, 8.4, 12.6, 10.6, 15.2)} c="a" lift={0.4} />
        <Shell d={poly(11.6, 14, 13.4, 10.2, 15.2, 13.4)} c="a" lift={0.4} />
        <Shell d={poly(16.4, 13.6, 18.6, 10.4, 19.6, 14.4)} c="a" lift={0.4} />
        <Shell d="M4 24C4 16.6 8.8 13 15 13C20.6 13 24 16.6 24 24Z" />
        <Bolt x={9.6} y={19} r={0.9} c="a" />
        <Bolt x={14} y={17.4} r={0.9} c="a" />
        <Bolt x={18.2} y={19} r={0.9} c="a" />
        <Shell d={rr(3.4, 22.4, 21.4, 2.6, 1.3)} c="t" lift={0.5} />
        <Shell d={rr(20.4, 15.4, 10, 8.8, 4)} />
        <Ink d="M26.6 21.4Q28.4 22 29.6 21" w={0.9} />
      </>
    ),
    Wig: () => (
      <>
        <Rod d="M6 21.6C3.6 21 2.4 19.6 2 17.6" c="b" w={2.2} />
        <Shell d={ell(2.4, 16.2, 2.2, 1.9)} c="a" lift={0.5} />
      </>
    ),
    wig: { pivot: [6, 21] },
    eyes: { at: [25.4, 19], r: 1.7 }
  },
  raptor: {
    Body: () => (
      <>
        <Rod d="M11.6 24L10.4 28.6H13" c="b" w={2} />
        <Rod d="M15.4 24L16 28.6H18.4" c="b" w={2} />
        <Shell d={ell(13.4, 21.6, 5.6, 5.2)} />
        <Rod d="M17.4 20.6L20.4 21.6" c="b" w={1.4} />
        <Ink d="M20.4 21.6Q21.8 22.4 21.2 24" w={0.9} />
        <Shell d="M9.4 11C9.4 7.6 12 5.4 15.4 5.4H25.4C28.4 5.4 30.4 7.4 30.4 9.8C30.4 12.6 28.4 14.4 25.6 14.6L17.6 15.4C16.2 17.4 14 18.4 11.8 18Z" />
        <Ink d="M18 12.6H28.4" w={0.9} />
        <path d={poly(19, 12.6, 19.8, 14, 20.6, 12.6, 21.4, 14, 22.2, 12.6, 23, 14, 23.8, 12.6, 24.6, 14, 25.4, 12.6)} className="fh olt" />
        <Dot x={28.4} y={8} />
        <path d={poly(12.6, 6.6, 13.8, 9.6, 15, 6)} className="fa" />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M12 8.4C8.4 6.8 5 7.6 2.8 10.2C5.8 9.8 7.8 10.6 9.6 12.2Z" c="a" lift={0.6} />
        <Shell d="M11 11.4C8 11.2 5.6 12.6 4.4 15C7 14.2 9 14.6 10.6 15.6Z" c="a" lift={0.6} />
      </>
    ),
    wig: { pivot: [11, 10] },
    eyes: { at: [19.4, 9], r: 1.9 }
  },
  parasaur: {
    Body: () => (
      <>
        <Shell d={rr(9.5, 24.4, 3.8, 4.6, 1.4)} />
        <Shell d={rr(15, 24.4, 3.8, 4.6, 1.4)} />
        <Shell d={ell(13.4, 22.2, 7.4, 5.6)} />
        <path d={ell(14.8, 24, 3.6, 2.6)} className="fh" />
        <Shell d="M22 9.4H28C29.6 9.4 30.6 10.6 30.6 12C30.6 13.6 29.6 14.8 28 14.8H22Z" c="a" lift={0.6} />
        <Shell d={rr(10, 6.4, 15, 10, 5)} />
        <Dot x={28.6} y={11} />
      </>
    ),
    Wig: () => <Rod d="M12.6 8.8C10 5.8 6.6 3.4 2.8 3" c="a" w={2.8} />,
    wig: { pivot: [13, 9] },
    eyes: { at: [16.6, 10.8], r: 1.9 },
    beacon: { at: [2.9, 3], r: 0.9, onWig: true }
  },
  dimetro: {
    Body: () => (
      <>
        <Rod d="M8.4 24.6L7 28.6" c="b" w={2} />
        <Rod d="M16.6 25L17.6 28.8" c="b" w={2} />
        <Rod d="M5 23C2.4 23.4 1.4 25 1.6 27.4" c="b" w={2} />
        <Shell d={ell(13.6, 22.6, 9.6, 4.6)} />
        <Shell d={rr(19.4, 15.8, 11.2, 9, 4.2)} />
        <Ink d="M23.6 22.6H29.4" w={0.8} />
        <path d={poly(24.4, 22.6, 25, 24, 25.6, 22.6, 26.2, 24, 26.8, 22.6, 27.4, 24, 28, 22.6)} className="fh olt" />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M5.6 19.6C6 12 8.6 6.4 12.6 4.4C16.6 6 19.2 11 19.8 19.6Z" c="a" />
        <Ink d="M8.2 19L9.4 9.4M11 19L12 5.8M14 19L14.6 6.8M17 19L17 11.2" w={0.7} />
      </>
    ),
    wig: { pivot: [12.6, 19.6], motion: 'flap' },
    eyes: { at: [25, 19.4], r: 1.8 }
  },
  plesio: {
    Body: () => (
      <>
        <Rod d="M4.4 22.4C2.2 21.6 1.4 20 1.4 18.6" c="b" w={1.8} />
        <Rod d="M17 20C21 17 22.4 13 23 8" c="b" w={4.2} />
        <Shell d={ell(12.4, 22.6, 9, 5.4)} />
        <path d={circ(9, 21.2, 1.1)} className="fa" />
        <path d={circ(13, 19.4, 0.9)} className="fa" />
        <path d={ell(13.4, 25.4, 6, 1.6)} className="fh" />
        <Shell d={rr(18.8, 3.4, 11.6, 7.6, 3.8)} />
        <Ink d="M25.6 8.8Q27.6 9.6 29.4 8.4" w={0.9} />
      </>
    ),
    Wig: () => (
      <>
        <Shell d="M8 23.6C5 25 3.2 27.4 3 29.2C6 29 8.6 27.4 10.4 25.4Z" c="a" lift={0.6} />
        <Shell d="M17 24C19 26.2 21.8 28 24.6 28.6C24 26.4 21.8 24.4 19 23.2Z" c="a" lift={0.6} />
      </>
    ),
    wig: { pivot: [13, 24] },
    eyes: { at: [23, 6.8], r: 1.6 }
  }
}
