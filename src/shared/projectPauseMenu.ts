// The "Pause project" / "Resume project" item in a project's right-click menu
// (Sidebar.tsx). Which label shows, and whether it can be pressed, for the two
// ways a project is held: you paused it (src/main/workPause.ts) or its account
// is paused near a plan limit (src/main/usagePause.ts). Pure, so tests load it.

import { holdingText, type WorkPauseView } from './stopWork'
import type { UsagePauseView } from './usagePause'

export interface ProjectPauseItem {
  label: string
  action: 'pause' | 'resume'
  disabled: boolean
  title: string
  // Resume only: the usage-paused accounts to "resume now anyway" (usagePause:resume).
  usageAccounts: string[]
  // Resume only: your own pause is on, so resume it too (work:resume).
  resumeWork: boolean
}

export function projectPauseItem(
  projectId: string,
  workPauses: (Pick<WorkPauseView, 'projectId' | 'phase'> & Pick<Partial<WorkPauseView>, 'osTasks'>)[],
  usagePauses: Pick<UsagePauseView, 'account' | 'projects' | 'phase'>[],
  updating = false
): ProjectPauseItem {
  const own = workPauses.find((v) => v.projectId === projectId)
  const held = usagePauses.filter((v) => v.projects.includes(projectId))
  if (!own && !held.length) {
    return {
      label: 'Pause project',
      action: 'pause',
      disabled: updating,
      title: updating ? 'Evani.App is pausing everything for an update; try again after it restarts' : 'Stop its work at a safe point and wait. Nothing is lost; Resume carries on.',
      usageAccounts: [],
      resumeWork: false
    }
  }
  const resuming = own?.phase === 'resuming' || (!own && held.every((v) => v.phase === 'resuming'))
  return {
    label: resuming ? 'Resuming…' : 'Resume project',
    action: 'resume',
    disabled: resuming,
    title: resuming
      ? 'Already starting again'
      : held.length && !own
        ? 'Carry on now, before the plan limit resets; this limit window will not pause it again'
        : own?.osTasks?.length
          ? `Carry on where it left off, with everything it knew. ${holdingText(own.osTasks)}: they start again too.`
          : 'Carry on where it left off, with everything it knew',
    usageAccounts: held.filter((v) => v.phase !== 'resuming').map((v) => v.account),
    resumeWork: !!own
  }
}
