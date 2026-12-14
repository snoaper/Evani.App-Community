// Stage 5 S7: the phone shows the PC's record (docs/refactor/stage5-job-core.md 3.3, 8.1, 10.4 S7), wired to the
// running app. The rules are src/shared/jobPhone.ts; the desk src/main/jobPhoneCore.ts; the phone's call list
// src/main/remoteApiCore.ts (phone.hello, jobs.timeline, jobs.seen); the phone page src/renderer/src/remote/.
//
// Behind Stage 2's switch jobs.phone ("shadow" by default). It runs only while the job record itself runs (jobs.shadow):
//   - a page says what it understands when it connects (phone.hello); the PC answers with the switch's mode and how its
//     own Threads tab draws (jobs.readers, jobs.plans), so the page draws the same;
//   - shadow and on, once a page has said it reads them: every job view and task the phone gets carries the PC's own
//     words and the actions the one table allows each kind of phone, and every card its phone mode (remoteApiCore.ts
//     pickJobs, pickAsks); the page compares its own answer with the PC's and reports the differences (jobs.seen),
//     logged to logs/job-shadow.jsonl ("phone" lines) and counted in jobs/<project>/shadow.json "phone";
//   - on: the page draws the PC's words, the PC's timeline for each row (jobs.timeline: the same answer as the PC's own
//     jobs:timeline), each card as the PC decides; keeps a tap that can't reach the PC and sends it by itself; marks
//     "Last updated HH:MM" while the link is down. A waiting job whose words for the phone would show a forbidden word
//     trips the switch off (Stage 2: a step's own watch).
// Off (or the record not running): the phone gets exactly today's data and draws as today. No new IPC channel.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { jobRecordRuns, setShadowReportExtras } from './jobShadow'
import { readersMode } from './jobReaders'
import { plansMode } from './jobPlansMode'
import { timelineFor } from './jobPlans'
import { tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { phoneSwitchMode, phoneSwitchTripped } from './jobPhoneMode'
import { createPhoneDesk, type PhoneDesk } from './jobPhoneCore'
import { PHONE_SWITCH, type PhoneDiff, type PhoneHello, type PhoneHelloAnswer, type PhoneJobView, type PhoneMode } from '../shared/jobPhone'
import type { TimelineAnswer, TimelineRef } from '../shared/jobPlans'

let tripped: string | null = null
let desk: PhoneDesk | null = null
let pcBuild: () => string | null = () => null

// The switch's mode, off while the record itself doesn't run (or the switch tripped this run).
export function phoneMode(): PhoneMode {
  if (tripped || !jobRecordRuns()) return 'off'
  return phoneSwitchMode()
}

function appendLog(lines: string[]): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), lines.join('\n') + '\n')
  } catch {
    // Logging must never be the thing that fails.
  }
}

function trip(why: string): void {
  if (tripped) return
  tripped = why
  phoneSwitchTripped()
  healthLog('jobs-phone-off', { why })
  tripSwitch(PHONE_SWITCH, why)
}

function deskOf(): PhoneDesk {
  desk ??= createPhoneDesk({ mode: phoneMode, readers: readersMode, plans: plansMode, pcBuild: () => pcBuild(), log: appendLog, trip })
  return desk
}

// remote.ts gives the PC's own phone page build (the shadow tells an older page from a bug by it).
export function setPhonePcBuild(fn: () => string | null): void {
  pcBuild = fn
}

// A page's hello (phone.hello).
export const phoneHello = (deviceId: string, hello: PhoneHello): PhoneHelloAnswer => deskOf().hello(deviceId, hello)
// What rides along for phones (remoteApiCore.ts PickOptions.phone): the mode once a page reads the PC's words, else off.
export const phoneExtrasMode = (): PhoneMode => (phoneMode() === 'off' ? 'off' : deskOf().sendsExtras())
// One row's timeline for a phone: the PC's own answer with the switch on; none otherwise (as the PC's own row then).
export function phoneTimeline(projectId: string, ref: TimelineRef, all: boolean): TimelineAnswer {
  return phoneMode() === 'on' ? timelineFor(projectId, ref, all) : { mode: 'off', lines: [] }
}
export const phoneSeen = (projectId: string, deviceId: string, seen: { build: string | null; diffs: readonly PhoneDiff[] }): number => deskOf().seen(projectId, deviceId, seen)
// The activity a phone was just sent (remote.ts remoteForward): its words for waiting jobs are checked (switch on).
export function phoneWatch(projectId: string, picked: unknown): void {
  if (phoneMode() !== 'on') return
  const views = (picked as { jobs?: { views?: PhoneJobView[] } } | null)?.jobs?.views
  if (Array.isArray(views) && views.length) deskOf().watch(projectId, views)
}

export function setupJobPhone(): void {
  setShadowReportExtras((projectId) => (phoneMode() === 'off' || !desk ? undefined : { phone: { mode: phoneMode(), ...desk.report(projectId) } }))
}

// For a support look (and tests).
export const jobPhoneStatus = () => ({ mode: phoneMode(), tripped, pages: desk?.pages() ?? 0 })
