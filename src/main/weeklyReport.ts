// The weekly "how we'll know" report (THREADS-072, GOAL-011; Stage 5 S8), wired to the running app. The counting is
// src/shared/weeklyReport.ts; the files and the desk are src/main/weeklyReportCore.ts.
//
// Behind Stage 2's switch jobs.weekly (src/shared/featureFlags.ts; "shadow" by default). It runs only while the job
// record itself runs (jobs.shadow: S0), whose files it reads.
//   - shadow: once a week (Monday 00:00 UTC, checked a few minutes after start and every 6 hours) the finished week is
//     counted, with no model call, and written to logs/how-we-know/<Monday>.json and .md; nothing is shown.
//   - on: the same, and Settings › App & projects shows the latest report (jobs:weekly, HowWeKnowSettings.tsx).
//   - off: nothing is counted or written.
// The files are read asynchronously, a few milliseconds at a time, so the count never holds the app up. jobs:weekly is
// registered on every start whatever the switch says (index.ts handle), so the preload's call always has its handler.

import { app } from 'electron'
import { switchMode, tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { headless } from './health'
import { jobRecordRuns, jobRecordsOf } from './jobShadow'
import { getState } from './store'
import { createWeeklyDesk, type WeeklyDesk } from './weeklyReportCore'
import { WEEKLY_SWITCH, type WeeklyAnswer, type WeeklyMode } from '../shared/weeklyReport'

const FIRST_MS = 4 * 60_000
const EVERY_MS = 6 * 60 * 60_000

let forced: WeeklyMode | null = null
let tripped: string | null = null
let desk: WeeklyDesk | null = null

// Tests only: the switch's mode without its files.
export function setWeeklyModeForTests(mode: WeeklyMode | null): void {
  forced = mode
  tripped = null
}

// The switch's mode, off while the record itself doesn't run (or the switch tripped this run).
export function weeklyMode(): WeeklyMode {
  if (tripped) return 'off'
  if (forced) return forced
  if (!jobRecordRuns()) return 'off'
  try {
    return switchMode(WEEKLY_SWITCH) as WeeklyMode
  } catch {
    return 'off'
  }
}

function trip(why: string): void {
  if (tripped) return
  tripped = why
  healthLog('jobs-weekly-off', { why })
  tripSwitch(WEEKLY_SWITCH, why)
}

function deskOf(): WeeklyDesk {
  desk ??= createWeeklyDesk({ dataDir: () => app.getPath('userData'), mode: weeklyMode, log: (kind, data) => healthLog(kind, data), trip })
  return desk
}

// Settings' card (jobs:weekly). Never throws: anything wrong is "nothing to show".
export function weeklyForWindow(): WeeklyAnswer {
  try {
    const projects = getState().projects
    return deskOf().answer(
      (projectId) => projects.find((p) => p.id === projectId)?.name,
      (projectId, job) => (jobRecordsOf(projectId) ?? []).find((j) => `J${j.no}` === job)?.title
    )
  } catch {
    return { mode: weeklyMode(), report: null, names: {}, titles: {} }
  }
}

export function setupWeeklyReport(): void {
  // A hidden smoke copy has no week of real use to count.
  if (headless && process.env.EVANI_WEEKLY_IN_TESTS !== '1') return
  const run = (): void => void deskOf().pass()
  setTimeout(run, FIRST_MS).unref?.()
  setInterval(run, EVERY_MS).unref?.()
}

// For a support look (and tests).
export const weeklyStatus = () => ({ mode: weeklyMode(), tripped })
