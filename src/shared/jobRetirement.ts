// Stage 5 S8 (docs/refactor/stage5-job-core.md 9, 10.3 and S8; docs/refactor/stage5-s8-switch-on.md): what of today's
// code each job switch makes removable once it has been on and proven, what replaces it, and what stays. Nothing is
// removed by this file or before the orchestrator's go after the week of comparisons: until then every old path here
// stays in the code, keeps running under "off" and keeps being computed for the comparator under "on" (design 10.1).
//
// The plan is data so it stays true: tests/jobRetirement.test.mjs checks every file and name below still exists (a
// rename makes it fail with the line to update), that each item belongs to a switch in the switch-on order, that each
// switch's old path is still reachable with the switch off, and that nothing on the keep list is ever retired.
//
// Pure data and helpers (no Electron, no files).

import { JOB_SWITCHES } from './jobSwitchOn'

export interface OldPath {
  id: string
  switch: string // the switch whose "on" (proven) makes it removable; 'all' = only after every job switch is on
  what: string // plain words: what it does today
  where: readonly { file: string; names: readonly string[] }[]
  replacedBy: string
  // Retire part only (a file shared with work that stays): which part goes.
  partly?: string
}

export const RETIRE: readonly OldPath[] = [
  // ---- jobs.binding (S3): attach by wording ----
  {
    id: 'binding-words', switch: 'jobs.binding', what: 'Which request a helper start served, worked out from its words, the active-job pointer and time windows',
    where: [
      { file: 'src/main/completionRequestCore.ts', names: ['servedRequest', 'recoverRequest', 'duplicateLaunch'] },
      { file: 'src/main/completionRequestBridge.ts', names: ['launchBindingRefusal', 'bindAnswerLinker', 'recoveredLaunchRequest'] },
      { file: 'src/shared/requestMatch.ts', names: ['betterRequest', 'sameTaskCarryOn'] },
      { file: 'src/shared/threadChain.ts', names: ['linkFor'] },
      { file: 'src/shared/promptGroups.ts', names: ['qqFollowUps', 'regroup'] },
      { file: 'src/main/requestResortCore.ts', names: ['resortSplitSeries'] },
      { file: 'src/main/nextStepsCore.ts', names: ['runsForStep'] },
      { file: 'src/shared/pendingTasks.ts', names: ['matchLaunch'] }
    ],
    replacedBy: 'the start packet and launch ticket (src/shared/startPacket.ts, src/main/startBinding.ts)',
    partly: 'the word and time-window matching; the request store and its ids stay'
  },
  // ---- jobs.waits (S1) ----
  {
    id: 'waits-as-blocks', switch: 'jobs.waits', what: 'A waiting helper read as blocked, stalled or "needs help" by the stall watch and the repair paths',
    where: [
      { file: 'src/shared/pendingAction.ts', names: ['blockedFromHold', 'blockedReasonOf'] },
      { file: 'src/main/threadCheckCore.ts', names: ['STALLED_MS', 'threadProblems'] }
    ],
    replacedBy: 'the recorded wait (AgentRun.wait, src/shared/jobWaits.ts, src/main/jobWaitsCore.ts)',
    partly: 'the readings of a wait as a block; real failures keep their path until jobs.resume'
  },
  // ---- jobs.readers (S2): the window's, list_threads' and the phone's own status computations ----
  {
    id: 'own-status', switch: 'jobs.readers', what: 'The Threads tab, list_threads and get_thread each working out a job’s section, chip and reason line',
    where: [
      { file: 'src/shared/promptGroups.ts', names: ['promptProgress', 'childProgress'] },
      { file: 'src/shared/threadOverview.ts', names: ['threadStatuses', 'jobJudgements', 'threadOverview'] },
      { file: 'src/shared/runStatus.ts', names: ['QUIET_MS', 'STUCK_MS', 'RunStatusKind'] }
    ],
    replacedBy: 'one JobView per job and shownOf (src/shared/jobCore.ts, src/shared/jobStatus.ts)'
  },
  {
    id: 'section-settle', switch: 'jobs.readers', what: 'The 45 s hold before a row moves section',
    where: [{ file: 'src/shared/sectionSettle.ts', names: ['SECTION_SETTLE_MS', 'settleSection', 'settleSections'] }],
    replacedBy: 'states that change only on events (design 3.3)'
  },
  {
    id: 'pending-action', switch: 'jobs.readers', what: 'The Pending action section and its reason kinds',
    where: [{ file: 'src/shared/pendingAction.ts', names: ['PENDING_LABEL', 'reasonOf', 'reasonForPending'] }],
    replacedBy: 'the eight states: waits, Working details, endings and marks (design 9)'
  },
  {
    id: 'healthy-marks', switch: 'jobs.readers', what: 'Stalled, Quiet, Stuck and "Checked · healthy" guessed from quiet time',
    where: [
      { file: 'src/shared/runStatus.ts', names: ['HealthyMark', 'HEALTHY_WHY_MAX'] },
      { file: 'src/main/workerResume.ts', names: ['markHealthy', 'stallLook'] }
    ],
    replacedBy: '"Working · quiet N min, still running" from real life signs'
  },
  {
    id: 'status-aliases', switch: 'all', what: 'list_threads’ old status names (needs-help; the stalled and help-needed filters), kept as aliases for one stage',
    where: [{ file: 'src/shared/threadOverview.ts', names: ['THREAD_FILTERS', 'help-needed', 'stalled'] }],
    replacedBy: 'the new states and their words (design 12, #10)'
  },
  // ---- jobs.resume (S4): the repair ladder ----
  {
    id: 'repair-ladder', switch: 'jobs.resume', what: 'The repair ladder: the recovery desk, "two tries then a help card", restarts per day',
    where: [
      { file: 'src/main/threadRecoveryCore.ts', names: ['needsHelpFrom', 'MAX_PER_HOUR'] },
      { file: 'src/shared/threadRecovery.ts', names: ['RECOVERY_TRIES', 'RECOVERY_DAY_ASKS'] },
      { file: 'src/main/threadRepairCore.ts', names: ['RESTARTS_PER_DAY'] }
    ],
    replacedBy: 'the resume engine: a pick-up from the checkpoint, then the orchestrator once, then Failed (src/main/jobResumeCore.ts)'
  },
  {
    id: 'resume-by-words', switch: 'jobs.resume', what: 'Picking work back up through the orchestrator’s words ("start a fresh worker", continue briefs) and the stall watch',
    where: [
      { file: 'src/main/workerResume.ts', names: ['resumeTryAgain', 'recoveryHold', 'checkIn'] },
      { file: 'src/main/threadStallCore.ts', names: ['createStallWatch'] }
    ],
    replacedBy: 'resumeTask, started by Evani.App itself (src/main/jobResumeCore.ts)',
    partly: 'the runner’s own tries and orchestrator messages; its timing hook stays until the engine owns it'
  },
  {
    id: 'interrupted-at-start', switch: 'jobs.resume', what: '"Interrupted", "lost" and "Stopped before finishing" at start-up, with a time limit',
    where: [{ file: 'src/shared/workerEnd.ts', names: ['RECENT_MS'] }],
    replacedBy: 'the start-up pick-up from the checkpoint, with no time limit (design 5.4)'
  },
  // ---- jobs.endings (S5): the orchestrator's delivery confirmations ----
  {
    id: 'delivery-confirmations', switch: 'jobs.endings', what: 'Delivery confirmations and check-ins the orchestrator had to answer before a job counted as done',
    where: [
      { file: 'src/main/deliveryConfirmCore.ts', names: ['confirmDelivery'] },
      { file: 'src/main/deliveryReportCore.ts', names: ['dueReports'] },
      { file: 'src/main/nextStepsCore.ts', names: ['judgeSent'] },
      { file: 'src/shared/promptStages.ts', names: ['WAIVABLE'] }
    ],
    replacedBy: 'the ending decided by Evani.App from evidence (src/shared/jobEndings.ts, src/main/jobEndingsCore.ts)'
  },
  // ---- jobs.plans (S6) ----
  {
    id: 'blocked-milestone', switch: 'jobs.plans', what: 'A helper’s "blocked" milestone state and a re-plan that starts its finished steps over',
    where: [{ file: 'src/main/planCore.ts', names: ['planToolDefs'] }],
    replacedBy: 'living plans: done, active or skipped, and a re-plan that keeps finished milestones (src/shared/jobPlans.ts)',
    partly: 'the older tool versions served while jobs.plans is off'
  },
  // ---- jobs.phone (S7) ----
  {
    id: 'phone-own-status', switch: 'jobs.phone', what: 'The phone page working out each job’s words and buttons itself',
    where: [{ file: 'src/renderer/src/phoneJobs.ts', names: ['usePcRecord', 'phoneJobsMode'] }],
    replacedBy: 'the PC’s own words and the one action table, sent with the phone’s data (src/shared/jobPhone.ts)',
    partly: 'the phone’s own fallback for pages and PCs that don’t say hello; the outbox and the mark stay'
  },
  // ---- every job switch on: the scaffolding of the move itself ----
  {
    id: 'bridge', switch: 'all', what: 'The bridge that turns today’s records into job events',
    where: [{ file: 'src/main/jobBridgeCore.ts', names: ['reconcile', 'legacyFactsOf'] }],
    replacedBy: 'each part recording its own events (design 3.5)',
    partly: 'the translations each step’s own recording replaced; derivedId and the importer’s catch-up after a rollback stay'
  },
  {
    id: 'comparators', switch: 'all', what: 'The comparisons of today’s answers beside the record',
    where: [
      { file: 'src/main/jobShadowCore.ts', names: ['compareJobs', 'compareBindings'] },
      { file: 'src/main/jobWaitsShadowCore.ts', names: ['compareWaits'] },
      { file: 'src/shared/jobResume.ts', names: ['compareResume'] }
    ],
    replacedBy: 'nothing: the record is the answer; the weekly report keeps counting the measures'
  },
  {
    id: 'switches', switch: 'all', what: 'The job switches themselves',
    where: [
      { file: 'src/shared/featureFlags.ts', names: ['jobs.shadow', 'jobs.waits', 'jobs.readers', 'jobs.binding', 'jobs.resume', 'jobs.endings', 'jobs.plans', 'jobs.phone'] },
      { file: 'src/main/jobWaitsMode.ts', names: ['waitsMode'] },
      { file: 'src/main/jobResumeMode.ts', names: ['resumeMode'] },
      { file: 'src/main/jobEndingsMode.ts', names: ['endingsMode'] },
      { file: 'src/main/jobPlansMode.ts', names: ['plansMode'] },
      { file: 'src/main/jobPhoneMode.ts', names: ['phoneSwitchMode'] }
    ],
    replacedBy: 'the new paths always on; Stage 2’s last good version is the rollback (design S8)'
  }
]

// What stays after S8 (design S8): the raw record of agent runs and the request store, so a rollback past S8 still
// finds its files current; thread_edit as an optional correction; archive and restore.
export const KEEP: readonly { what: string; file: string; names: readonly string[] }[] = [
  { what: 'activity/: the raw record of agent runs', file: 'src/main/activity.ts', names: ['getActivity'] },
  { what: 'prompt-engineer.json: the request store', file: 'src/main/promptEngineer.ts', names: ['prompt-engineer.json'] },
  { what: 'thread_edit: an optional correction, recorded on the timeline', file: 'src/main/threadRepairTool.ts', names: ['thread_edit'] },
  { what: 'archive and restore', file: 'src/main/threadRepairTool.ts', names: ['thread_archive', 'thread_restore'] }
]

// The switches whose "on" an item waits for (an 'all' item waits for every job switch but the weekly report's).
export const retireAfter = (p: OldPath): readonly string[] => (p.switch === 'all' ? JOB_SWITCHES.filter((s) => s !== 'jobs.weekly') : [p.switch])

// What could be removed now, given each switch's state: items whose switches are all on (and proven: the caller says).
export function removable(on: (name: string) => boolean): OldPath[] {
  return RETIRE.filter((p) => retireAfter(p).every(on))
}
