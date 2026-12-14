// A project's robot on its sidebar row: a comic robot drawn in SVG
// (robot/RobotFigure.tsx) and moved with CSS only (pet.css, robot/robot.css),
// no canvas and no WebGL. Every motion is a transform or an opacity on its own
// small layer, so the compositor runs it without redrawing.
//
//   SidebarPet  the one on a project's row: its state from the window's
//               signals (src/shared/petCore.ts), the short "done" moment after
//               work ends, and the amber "needs you" dot until you've seen it

import { useEffect, useReducer, useRef } from 'react'
import { DONE_MS, PET_WORDS, nextShown, type PetState, type Shown } from '../../../shared/petCore'
import type { RobotId, SchemeId } from '../../../shared/robotCore'
import { RobotFigure } from '../robot/RobotFigure'
import { forcedState, hoverPet, notePetState, usePetSeen, usePetsForced } from './petSeen'
import './pet.css'

export type { FigureState } from '../robot/RobotFigure'

interface SidebarProps {
  projectId: string
  robot: RobotId
  scheme: SchemeId
  state: Exclude<PetState, 'done'>
  alsoWorking?: boolean
  selected: boolean
}

export function SidebarPet({ projectId, robot, scheme, state, alsoWorking = false, selected }: SidebarProps) {
  const ref = useRef<HTMLSpanElement>(null)
  const seen = usePetSeen(projectId)
  usePetsForced()
  const forced = forcedState(projectId)
  // Working that ends quietly is "done" for a moment, then asleep.
  const shownRef = useRef<Shown | null>(null)
  const [, bump] = useReducer((x: number) => x + 1, 0)
  const shown = forced ? { state: forced, since: 0 } : nextShown(shownRef.current, state, Date.now())
  if (!forced) shownRef.current = shown
  useEffect(() => {
    if (forced || shown.state !== 'done') return
    const t = setTimeout(bump, Math.max(0, DONE_MS - (Date.now() - shown.since)) + 30)
    return () => clearTimeout(t)
  }, [forced, shown.state, shown.since])

  useEffect(() => {
    notePetState(projectId, shown.state, selected)
  }, [projectId, shown.state, selected])

  // Resting the mouse on the row (not just the pet) counts as seeing it.
  useEffect(() => {
    const row = ref.current?.closest('li')
    if (!row) return
    const enter = () => hoverPet(projectId, true)
    const leave = () => hoverPet(projectId, false)
    row.addEventListener('mouseenter', enter)
    row.addEventListener('mouseleave', leave)
    return () => {
      row.removeEventListener('mouseenter', enter)
      row.removeEventListener('mouseleave', leave)
      notePetState(projectId, null, false)
    }
  }, [projectId])

  return (
    <span ref={ref} className="pet-slot" data-pet-project={projectId}>
      <RobotFigure robot={robot} scheme={scheme} state={shown.state} phaseKey={projectId} seen={seen} alsoWorking={alsoWorking} label={PET_WORDS[shown.state]} />
      {/* "Needs you", without motion too: until you've seen it (petSeen.ts). */}
      {(!seen || (alsoWorking && shown.state === 'attention')) && <span className="pet-dot" />}
    </span>
  )
}
