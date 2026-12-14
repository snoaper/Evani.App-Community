// Owner-approved admin work, one yes per job, wired to the running app (SAFE-33, docs/admin-prompts.md "One yes per
// job"; the rules: adminJobsCore.ts, the words: src/shared/adminJobs.ts):
//   - the job: the worker that asked and the workers Evani.App itself handed that task on to (src/shared/adminJobChain.ts,
//     M1 of the 18 Nov review): never a thread's other links, which agents can make; it ends when its latest worker
//     finished and nobody of the job carries it on;
//   - the card in Evani.App: the card desk's 'adminjob' card (askUserControl.ts), Evani.App's fixed words, answered
//     only by the owner's own click (never "I'm away" or EVANI AI: away.ts YOURS_SOURCES), labelled the weaker way;
//   - the phones: admin.list / admin.decide / admin.stop and the event adminApproval:update (remote.ts setAdminPort),
//     each Yes or No with the phone's own name;
//   - kept across Restart & update in Evani.App's data folder (admin-prompts/job-approvals.json, REPO-16);
//   - adminPrompts.ts configures it (configureAdminJobs: the switch, the admin log, the session's end) and asks it
//     before every run_as_admin command (gate) and for each always-ask command (askCommand).
// Evani.Link's jobs and the other PC never reach it: the only ways in are the in-process tools and Evani.App's window.

import { app, ipcMain } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  ADMIN_JOB_CARD_IMPACT,
  ADMIN_JOB_CARD_TITLE,
  ADMIN_JOB_CARD_WORDS,
  ADMIN_JOB_NO,
  ADMIN_JOB_YES,
  adminJobCardOf,
  adminJobKey,
  adminJobLine,
  isAdminJobKey,
  type AdminApprover,
  type AdminEndWhy
} from '../shared/adminJobs'
import { ownerHeader } from '../shared/ownerWord'
import { adminJobEndedRuns, adminJobOfRuns } from '../shared/adminJobChain'
import { appCarryOnAwaited, getActivity, onActivityChange } from './activity'
import { createAdminJobs, pcCardOutcome, type AdminJobLogEntry, type AdminJobsSaved, type AdminReady, type ToolAnswer } from './adminJobsCore'
import { onAttentionAnswer, onAttentionCheck, raiseAttention, settleAttention } from './askUserControl'
import { onReleaseAskWaits } from './askUserTool'
import * as chat from './chat'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import { queue } from './queueControl'
import { onPairingChanged, remoteForward, remotePairedDevices, remotePhonesPaired, setAdminPort } from './remote'
import { getState } from './store'

let ready: () => Promise<AdminReady> = async () => ({ ok: false, off: true, why: '' })
let logLine: (e: AdminJobLogEntry) => void = () => {}
let onChanged: () => void = () => {}
// S8: the phones paired when the switch was turned on (adminPrompts.ts keeps them with the switch).
let switchPhones: () => readonly string[] = () => []

/** adminPrompts.ts: the switch and its availability, the admin log, what to do when approvals change, and when the switch was turned on (S8). */
export function configureAdminJobs(o: { ready: () => Promise<AdminReady>; log: (e: AdminJobLogEntry) => void; changed: () => void; switchPhones?: () => readonly string[] }): void {
  ready = o.ready
  logLine = o.log
  onChanged = o.changed
  if (o.switchPhones) switchPhones = o.switchPhones
}

const saveFile = (): string => path.join(app.getPath('userData'), 'admin-prompts', 'job-approvals.json')

// The job, from the project's runs as activity.ts recorded them: joined only by Evani.App's own hand-overs (M1).
const jobOf = (projectId: string, agentId: string) => adminJobOfRuns(getActivity(projectId).runs, agentId)
const jobEnded = (projectId: string, jobId: string) => adminJobEndedRuns(getActivity(projectId).runs, jobId, (id) => appCarryOnAwaited(projectId, id))

// S8: phones paired now that were paired when the switch was turned on (they may answer one always-ask command), and
// those paired since (job cards only), by name for the phones' strip and Settings.
const commandPhones = (): string[] => {
  const ids = new Set(switchPhones())
  return remotePairedDevices().filter((d) => ids.has(d.id)).map((d) => d.id)
}
const newPhones = (): { id: string; name: string }[] => {
  const ids = new Set(switchPhones())
  return remotePairedDevices().filter((d) => !ids.has(d.id))
}

const viaOf = (by: AdminApprover) => (by.kind === 'phone' ? ('phone' as const) : ('card' as const))

export const adminJobs = createAdminJobs({
  now: Date.now,
  newId: () => `aj-${randomUUID()}`,
  randomHex: (n) => randomBytes(n).toString('hex'),
  ready: () => ready(),
  jobOf,
  jobEnded,
  projectName: (id) => getState().projects.find((p) => p.id === id)?.name ?? '',
  phonePaired: () => remotePhonesPaired(),
  // S8: one always-ask command only on a phone paired before the switch was turned on.
  commandPhonePaired: () => remotePhonesPaired() && commandPhones().length > 0,
  phoneMayAnswerCommand: (deviceId) => !!deviceId && commandPhones().includes(deviceId),
  newPhones: () => newPhones().map((d) => d.name),
  raiseCard: (r, phone) =>
    void raiseAttention({
      source: 'adminjob',
      key: adminJobKey(r.id),
      projectId: r.projectId,
      agentId: r.agentId,
      thread: r.jobTitle,
      original: { question: ADMIN_JOB_CARD_TITLE, reason: ADMIN_JOB_CARD_WORDS, impact: ADMIN_JOB_CARD_IMPACT, options: [ADMIN_JOB_YES, ADMIN_JOB_NO] },
      choicesOnly: true,
      adminJob: adminJobCardOf(r, phone)
    }),
  settleCard: (id, why) => void settleAttention((x) => x.key === adminJobKey(id), why),
  broadcast: (list) => remoteForward('adminApproval:update', [list]),
  notice: (projectId, line, tone) => chat.postNotice(projectId, line, tone),
  tell: (projectId, agentId, text, owner) => {
    void queue.sendToThread(projectId, agentId, text, 'steer', [], !!owner, owner ? viaOf(owner) : undefined).catch((e) => console.warn(`[admin jobs] message not delivered: ${(e as Error).message}`))
  },
  log: (e) => logLine(e),
  load: () => {
    try {
      return JSON.parse(fs.readFileSync(saveFile(), 'utf8')) as AdminJobsSaved
    } catch {
      return null
    }
  },
  save: (s) => {
    const f = saveFile()
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const tmp = `${f}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s))
    fs.renameSync(tmp, f)
  },
  changed: () => onChanged()
})

/** The tool's answer, with the owner's mark when it is his own decision (src/shared/ownerWord.ts). */
export const adminToolResult = (r: ToolAnswer) => ({
  content: [{ type: 'text' as const, text: r.owner ? `${ownerHeader(viaOf(r.owner))}\n${r.text}` : r.text }],
  ...(r.isError ? { isError: true } : {})
})

/** The threads' lines (ThreadsPanel.tsx): each live yes, with its job and its words. */
export function adminJobLines(): { id: string; projectId: string; jobId: string; line: string }[] {
  const now = Date.now()
  return adminJobs.list().active.map((g) => ({ id: g.id, projectId: g.projectId, jobId: g.jobId, line: adminJobLine(g, now) }))
}

let started = false
export function setupAdminJobs(): void {
  if (started) return
  started = true
  adminJobs.restore()
  // The owner's own click on the card in Evani.App: the weaker way (a program on this PC could imitate it). A dismissal,
  // an automatic or an EVANI AI answer approves nothing: the request stays on the phone until it runs out.
  onAttentionAnswer('adminjob', (r) => {
    if (!isAdminJobKey(r.key)) return 'app'
    const byUser = r.state === 'answered' && !r.auto && (!r.decidedBy || r.decidedBy === 'user')
    if (!byUser) return 'app'
    const by: AdminApprover = r.answeredOn === 'phone' ? { kind: 'phone', device: 'your phone', deviceId: '' } : { kind: 'pc' }
    // S9: the phone's answer won by a moment: the card says how it really ended, not "You chose ...".
    const late = pcCardOutcome(adminJobs.answer(r.key.slice('adminjob:'.length), r.answer === ADMIN_JOB_YES, by))
    if (late) Object.assign(r, late)
    return 'app'
  })
  onAttentionCheck('adminjob', (r) => (isAdminJobKey(r.key) && adminJobs.waitingRequest(r.key.slice('adminjob:'.length)) ? null : 'That admin approval is no longer waiting: it was answered on your phone or ended.'))
  setAdminPort({
    list: () => adminJobs.phoneList(),
    decide: (projectId, id, decision, device) => {
      if (adminJobs.projectOf(id) !== projectId) throw new Error('That admin approval is no longer waiting.')
      const a = adminJobs.answer(id, decision.yes, { kind: 'phone', device: device.name, deviceId: device.id })
      if (!a.ok) throw new Error(a.why)
      return adminJobs.phoneList()
    },
    stop: (projectId, id) => {
      if (adminJobs.projectOf(id) !== projectId || !adminJobs.revoke(id, 'revoked-phone')) throw new Error('That admin approval has already ended.')
      return adminJobs.phoneList()
    }
  })
  // Restart & update or a pause: waiting calls return now ("still waiting"); job cards stay, one-command cards end.
  onReleaseAskWaits((projectIds) => adminJobs.releaseWaits(projectIds))
  // S8: a phone paired while a job's yes is live is said in that job's chat and on the other phones (it answers job cards
  // only until the switch is turned on again).
  let known = new Set(remotePairedDevices().map((d) => d.id))
  onPairingChanged(() => {
    const now = remotePairedDevices()
    const added = now.filter((d) => !known.has(d.id))
    known = new Set(now.map((d) => d.id))
    if (!added.length) return
    for (const projectId of new Set(adminJobs.list().active.map((g) => g.projectId)))
      chat.postNotice(projectId, `A phone was paired while admin work is approved: ${added.map((d) => `“${d.name}”`).join(', ')}. It can answer job cards but not risky commands. If you didn’t pair it, revoke it in Settings › Evani Remote.`, 'info')
    adminJobs.phonesChanged()
  })
  // A job's end ends its yes.
  onActivityChange(() => adminJobs.sweep(), 'admin jobs')
  setInterval(() => adminJobs.sweep(), 60_000).unref?.()
  const own = (fn: (...a: any[]) => unknown) => async (event: Electron.IpcMainInvokeEvent, ...a: any[]) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(...a)
  }
  ipcMain.handle('adminJobs:lines', own(() => adminJobLines()))
  ipcMain.handle(
    'adminJobs:revoke',
    own((id: unknown, where: unknown) => {
      const why: AdminEndWhy = where === 'thread' ? 'revoked-thread' : 'revoked-settings'
      return { ok: typeof id === 'string' && adminJobs.revoke(id, why) }
    })
  )
  for (const c of ['adminJobs:lines', 'adminJobs:revoke']) registeredChannels.add(c)
}
