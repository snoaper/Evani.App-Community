// The EVANI AI mascot: a friendly round comic robot, the assistant's face, in
// the project robots' family (drawn from the shared robot kit: mascotArt.tsx).
// Moved with CSS only (mascot.css), the robots' technique: every part is its
// own small layer moved by a transform or an opacity, in held poses on a
// shared 100 ms beat, so the compositor runs it without redrawing. No timers
// or animation loops in here.
//
//   <EvaniMascot state="listening" size={26} level={0.4} />
//
// state  idle (blinks, breathes), listening (antenna and ears perk up, eyes
//        widen, a ring pulses with the mic level), thinking (eyes look about,
//        a dot orbits, the antenna light blinks), speaking (the mouth talks)
// level  0..1, the microphone level while listening (optional)
// Reduced motion: each state is a still pose instead (mascot.css).

import type { CSSProperties, ReactNode } from 'react'
import { MASCOT_SCHEME, MASCOT_WORDS, type MascotState } from '../../../shared/mascot'
import { schemeColors } from '../../../shared/robotCore'
import { BeaconGlow, RobotEyes, robotVars } from '../robot/robotKit'
import { Aerial, BEACON, EYES, Ears, Head, MouthHmm, MouthOpen, MouthSmile, OrbitDot } from './mascotArt'
import '../robot/robot.css'
import './mascotStore'
import './mascot.css'

// Its colour set, as the robots' CSS variables (--rb, --rs, ... --rk).
const COLORS = robotVars(schemeColors(MASCOT_SCHEME))

interface Props {
  state: MascotState
  size?: number
  level?: number
  className?: string
  label?: string
}

const Layer = ({ name, children }: { name: string; children: ReactNode }) => (
  <svg className={`evm-layer ${name}`} viewBox="0 0 32 32" aria-hidden="true">
    {children}
  </svg>
)

export default function EvaniMascot({ state, size = 26, level, className, label }: Props) {
  const style = {
    ...COLORS,
    width: size,
    height: size,
    ...(level !== undefined && state === 'listening' ? { '--evm-level': Math.max(0, Math.min(1, level)).toFixed(2) } : {})
  } as CSSProperties
  return (
    <span
      className={`evm robot is-${state}${size < 22 ? ' is-tiny' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      data-state={state}
      data-test="evani-mascot"
      role="img"
      aria-label={label ?? `EVANI AI: ${MASCOT_WORDS[state]}`}
    >
      <Layer name="evm-shadow">
        <ellipse cx="16" cy="30.3" rx="8" ry="1.3" />
      </Layer>
      <Layer name="evm-ring">
        <circle className="sa" cx="16" cy="18.4" r="13" fill="none" strokeWidth={1.2} />
      </Layer>
      <span className="evm-move">
        <Layer name="evm-ears">
          <Ears />
        </Layer>
        <Layer name="evm-antenna">
          <Aerial />
        </Layer>
        <Layer name="evm-ripple">
          <circle className="sa" cx={BEACON.x} cy={BEACON.y} r="3.6" fill="none" strokeWidth={1} />
        </Layer>
        <BeaconGlow x={BEACON.x} y={BEACON.y} r={BEACON.r} className="evm-layer evm-beacon" />
        <Layer name="evm-body">
          <Head />
        </Layer>
        <span className="evm-eyes">
          <RobotEyes eyes={EYES} layerClass="evm-eye" />
        </span>
        <Layer name="evm-mouth evm-mouth-smile">
          <MouthSmile />
        </Layer>
        <Layer name="evm-mouth evm-mouth-hmm">
          <MouthHmm />
        </Layer>
        <Layer name="evm-mouth evm-mouth-open">
          <MouthOpen />
        </Layer>
      </span>
      <Layer name="evm-orbit">
        <OrbitDot />
      </Layer>
    </span>
  )
}
