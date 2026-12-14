// How the EVANI AI mascot is drawn: a round comic robot built from the shared
// robot kit (robot/robotKit.tsx), so it is one of the project robots' family:
// the same ink outline, comic shading (Shell), shine (Glint), dark screen
// (Screen), antenna, rivets and glowing eyes (RobotEyes). 32 x 32 box, like
// every robot. Each piece is its own layer in EvaniMascot.tsx, so mascot.css
// can move it without redrawing anything.

import { Antenna, Bolt, Glint, Ink, Screen, Shell, circ, ell, mirror, rr, type EyeSpec } from '../robot/robotKit'

export const HEAD = { cx: 16, cy: 18.4, r: 10.4 }
export const EYES: EyeSpec = { at: [12.5, 19.5, 18.2], r: 2.1, socket: false }
export const BEACON = { x: 16, y: 3.8, r: 1.3 }

// The head: one round shell with its shade crescent and shine, and the visor.
// Sticker Shop adds a hard ink shadow behind it (mascot.css).
export function Head() {
  const { cx, cy, r } = HEAD
  return (
    <>
      <path className="fk evm-stk-shadow" d={circ(cx + 1.5, cy + 1.5, r)} />
      <Shell d={circ(cx, cy, r)} lift={1.8} />
      <Glint x={10.4} y={12.4} w={3.6} angle={-42} />
      <Screen d={rr(8, 13.2, 16, 11.2, 5.4)} glare="M10.3 15.3Q11 14.1 12.6 13.9" />
    </>
  )
}

// Side bolts ("ears"): metal, they perk up when it listens.
const EAR = rr(3.1, 14.8, 4.3, 7.2, 2)
export function Ears() {
  return (
    <>
      <Shell d={EAR} c="t" lift={0.9} />
      <Shell d={mirror(EAR)} c="t" lift={0.9} />
      <Bolt x={5.25} y={18.4} r={0.8} />
      <Bolt x={26.75} y={18.4} r={0.8} />
    </>
  )
}

export const Aerial = () => <Antenna x={16} y={8.6} tx={BEACON.x} ty={BEACON.y} r={2} />

// Mouths, glowing on the visor.
export const MouthSmile = () => <Ink d="M13.8 21.9q2.2 1.7 4.4 0" w={1.1} c="g" />
export const MouthHmm = () => <Ink d="M14 22.6l1.33-0.55 1.33 0.55 1.33-0.55" w={1} c="g" />
export const MouthOpen = () => <path className="fg" d={ell(16, 22.5, 2.1, 1.5)} />

// The thinking dot that orbits the head, with a fainter one trailing.
export function OrbitDot() {
  return (
    <>
      <Shell d={circ(16, 4.6, 1.5)} c="a" lift={0.6} />
      <path className="fa" d={circ(9.1, 6.45, 0.9)} opacity={0.55} />
    </>
  )
}
