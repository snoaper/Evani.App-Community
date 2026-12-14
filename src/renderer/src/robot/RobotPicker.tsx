// "Choose robot…" from a project's right-click menu: a big live preview, the
// robots in groups (All, People, Animals, Prehistoric), each a small moving
// preview, and the colour sets as swatches. Resting the mouse on a robot or a
// colour shows it in the preview; a click saves it straight away
// (src/main/projectMascot.ts, mascot:pick). "Automatic" goes back to the one
// Evani.App picked.

import { useEffect, useState, type CSSProperties } from 'react'
import { ROBOTS, ROBOT_CATEGORIES, ROBOT_SCHEMES, robotInfo, schemeColors, schemeInfo, type ResolvedRobot, type RobotCategory, type RobotId, type SchemeId } from '../../../shared/robotCore'
import { RobotFigure } from './RobotFigure'
import { robotVars } from './robotKit'
import '../pet/pet.css'

interface Props {
  projectId: string
  projectName: string
  robot: ResolvedRobot
  onPick: (change: { robot?: string | null; scheme?: string | null }) => void
  onClose: () => void
}

type Group = 'all' | RobotCategory

export default function RobotPicker({ projectId, projectName, robot, onPick, onClose }: Props) {
  const [group, setGroup] = useState<Group>('all')
  const [hoverRobot, setHoverRobot] = useState<RobotId | null>(null)
  const [hoverScheme, setHoverScheme] = useState<SchemeId | null>(null)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])

  const shownRobot = hoverRobot ?? robot.robot
  const shownScheme = hoverScheme ?? robot.scheme
  const list = ROBOTS.filter((r) => group === 'all' || r.category === group)
  const auto = `${robotInfo(robot.auto.robot).name} in ${schemeInfo(robot.auto.scheme).name.toLowerCase()}`

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal pet-picker robot-picker" role="dialog" aria-modal="true" aria-label={`Choose a robot for ${projectName}`} data-test="pet-picker" onMouseDown={(e) => e.stopPropagation()}>
        <div className="robot-picker-head">
          <RobotFigure robot={shownRobot} scheme={shownScheme} state="idle" phaseKey={projectId} className="robot-preview" />
          <div>
            <h2>{projectName}’s robot</h2>
            <div className="robot-picker-name" data-test="robot-preview-name">
              {robotInfo(shownRobot).name}, {schemeInfo(shownScheme).name.toLowerCase()}
            </div>
          </div>
        </div>

        <div className="robot-tabs" role="tablist" aria-label="Robot groups">
          {([{ id: 'all', name: 'All' }, ...ROBOT_CATEGORIES] as { id: Group; name: string }[]).map((g) => (
            <button key={g.id} role="tab" aria-selected={group === g.id} className={`robot-tab${group === g.id ? ' selected' : ''}`} onClick={() => setGroup(g.id)} data-group={g.id}>
              {g.name}
            </button>
          ))}
        </div>
        <div className="pet-grid robot-grid" onMouseLeave={() => setHoverRobot(null)}>
          {list.map((r) => (
            <button
              key={r.id}
              className={`pet-choice${r.id === robot.robot ? ' selected' : ''}`}
              onClick={() => onPick({ robot: r.id })}
              onMouseEnter={() => setHoverRobot(r.id)}
              onFocus={() => setHoverRobot(r.id)}
              onBlur={() => setHoverRobot(null)}
              title={r.name}
              data-robot={r.id}
              aria-pressed={r.id === robot.robot}
            >
              <RobotFigure robot={r.id} scheme={shownScheme} state="idle" phaseKey={`${projectId}:${r.id}`} label={r.name} />
              <span>{r.name.replace(/ Bot$/, '')}</span>
            </button>
          ))}
        </div>

        <div className="pet-picker-label">Colour</div>
        <div className="pet-swatches" onMouseLeave={() => setHoverScheme(null)}>
          {ROBOT_SCHEMES.map((s) => (
            <button
              key={s.id}
              className={`pet-swatch${s.id === robot.scheme ? ' selected' : ''}`}
              style={robotVars(schemeColors(s.id)) as CSSProperties}
              onClick={() => onPick({ scheme: s.id })}
              onMouseEnter={() => setHoverScheme(s.id)}
              onFocus={() => setHoverScheme(s.id)}
              onBlur={() => setHoverScheme(null)}
              title={s.name}
              aria-label={s.name}
              data-scheme={s.id}
              aria-pressed={s.id === robot.scheme}
            />
          ))}
        </div>
        <div className="pet-picker-actions">
          <button onClick={() => onPick({ robot: null, scheme: null })} disabled={!robot.chosen} title={`Go back to the ${auto} Evani.App picked`}>
            Automatic
          </button>
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
