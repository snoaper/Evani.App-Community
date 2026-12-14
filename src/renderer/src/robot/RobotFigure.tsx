// One robot, in a mood: the drawing (robotArt.tsx) split into layers that CSS
// moves on its own (pet.css, robot.css), so nothing is redrawn while it moves
// and no script runs for it:
//
//   .pet-shadow        the soft shadow it stands on
//   .pet-move          everything else: hops, bobs and leans
//     .robot-rig       turns as one (the busy wiggle), so parts stay attached
//       .robot-wig     its antenna, ears, tail... (sways or flaps on its own)
//       .pet-body      the main drawing
//       .pet-eyes-*    four eye layers (open, shut, happy, worried), faded
//       .robot-beacon  a small light that blinks
//
// No window or document access here: tests render it on the server.

import type { CSSProperties } from 'react'
import { hashString, PET_WORDS, type PetState } from '../../../shared/petCore'
import { robotInfo, schemeColors, type RobotId, type SchemeId } from '../../../shared/robotCore'
import { ROBOT_ART } from './robotArt'
import { BeaconGlow, EyeSockets, RobotEyes, eyeY, robotVars } from './robotKit'
import './robot.css'

export type FigureState = PetState | 'idle'

export interface RobotFigureProps {
  robot: RobotId
  scheme: SchemeId
  state: FigureState
  phaseKey: string // each robot blinks and moves at its own moment
  seen?: boolean
  alsoWorking?: boolean // "needs you" while work is running: it hops too (pet.css)
  className?: string
  label?: string
}

export function robotStyle(robot: RobotId, scheme: SchemeId, phaseKey: string): CSSProperties {
  const art = ROBOT_ART[robot]
  const pivot = art.wig?.pivot ?? [16, 16]
  return {
    ...robotVars(schemeColors(scheme)),
    '--pet-ey': `${(eyeY(art.eyes) / 32) * 100}%`,
    '--wig-o': `${(pivot[0] / 32) * 100}% ${(pivot[1] / 32) * 100}%`,
    // A whole number of 100 ms beats in, so every robot changes pose on the same frames (petSeen.ts).
    '--pet-phase': `-${(hashString(phaseKey) % 60) * 100}ms`
  } as CSSProperties
}

export function RobotFigure({ robot, scheme, state, phaseKey, seen = true, alsoWorking = false, className, label }: RobotFigureProps) {
  const art = ROBOT_ART[robot]
  const { Body, Wig, beacon } = art
  const onWig = !!beacon?.onWig && !!Wig
  const wig = Wig && (
    <span className={`robot-wig wig-${art.wig?.motion ?? 'sway'}`}>
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <Wig />
      </svg>
      {onWig && <BeaconGlow x={beacon!.at[0]} y={beacon!.at[1]} r={beacon!.r} />}
    </span>
  )
  return (
    <span
      className={`pet robot is-${state}${seen ? ' seen' : ''}${alsoWorking && state === 'attention' ? ' is-also-working' : ''}${className ? ` ${className}` : ''}`}
      style={robotStyle(robot, scheme, phaseKey)}
      data-pet={robot}
      data-robot={robot}
      data-scheme={scheme}
      data-state={state}
      role="img"
      aria-label={label ?? `${robotInfo(robot).name}: ${state === 'idle' ? 'awake' : PET_WORDS[state]}`}
    >
      <svg className="pet-shadow" viewBox="0 0 32 32" aria-hidden="true">
        <ellipse cx="16" cy="30" rx="9" ry="1.4" />
      </svg>
      <span className="pet-move">
        <span className="robot-rig">
          {!art.wig?.front && wig}
          <svg className="pet-body" viewBox="0 0 32 32" aria-hidden="true">
            <Body />
            <EyeSockets eyes={art.eyes} />
          </svg>
          {art.wig?.front && wig}
          <RobotEyes eyes={art.eyes} />
          {beacon && !onWig && <BeaconGlow x={beacon.at[0]} y={beacon.at[1]} r={beacon.r} />}
        </span>
      </span>
    </span>
  )
}
