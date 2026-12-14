// Project robots (src/shared/robotCore.ts): saving each project's automatic
// robot the first time it's shown (older animal pets move to their robot, and
// every older field is kept), your own choice of robot and colour from
// "Choose robot…", and "Open folder" from the project's ⋯ menu.
//
//   mascot:ensure    save the automatic robot for every project that has none yet
//   mascot:pick      set or clear (null) your robot and colour for one project
//   projects:openFolder  the project's folder in Explorer

import { shell } from 'electron'
import { findProject, getState, updateState } from './store'
import { autoRobots, lockWithRobot, savedRobotAuto, withRobotPick } from '../shared/robotCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerMascots(handle: Handle): void {
  handle('mascot:ensure', () => {
    if (getState().projects.every((p) => savedRobotAuto(p.mascot))) return getState()
    return updateState((s) => {
      const autos = autoRobots(s.projects)
      for (const p of s.projects) if (!savedRobotAuto(p.mascot)) p.mascot = lockWithRobot(p.mascot, autos.get(p.id)!)
    })
  })

  handle('mascot:pick', (id: string, change: { robot?: string | null; scheme?: string | null }) => {
    const project = findProject(String(id))
    // Checked before saving anything: an unknown robot or colour throws here.
    withRobotPick(project.mascot, { robot: change?.robot, scheme: change?.scheme })
    return updateState((s) => {
      const p = s.projects.find((x) => x.id === project.id)
      if (!p) return
      // Moved to robots first (so "Automatic" has one to go back to), then your choice.
      const lock = savedRobotAuto(p.mascot) ? p.mascot : lockWithRobot(p.mascot, autoRobots(s.projects).get(p.id)!)
      p.mascot = withRobotPick(lock, { robot: change?.robot, scheme: change?.scheme })
    })
  })

  handle('projects:openFolder', async (id: string) => {
    const error = await shell.openPath(findProject(String(id)).path)
    if (error) throw new Error(error)
  })
}
