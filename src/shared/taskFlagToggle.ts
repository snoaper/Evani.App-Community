// Switching Research or QQloop on for a task that is already running, from the task card in the
// Threads tab (PromptGroupRow.tsx). Only switching ON, and only after the owner confirms a dialog
// that says the running job will be interrupted. Turning a flag off mid-job is not offered.
//
// The rules here are pure (no Electron, no files), shared by the card, the main process
// (src/main/taskFlagToggleCore.ts) and the tests:
//   - which flags a card offers, and the plain tooltip when it can't be switched on;
//   - the dialog's words;
//   - the one-shot confirm ticket (opened by a click, confirmed at most once, expires);
//   - the notices the running worker(s), the orchestrator and the researcher's report carry.
//
// Authority: the owner's click is the only thing that switches a flag on. The IPC is answered for
// Evani.App's own window only (index.ts handle / ownWindowOnly); no agent tool reaches it. The
// notices sent afterwards are Evani.App's own ("[From Evani.App]"): they never carry the
// owner-message header (src/shared/ownerWord.ts), so they grant nothing beyond turning the stage on.

import type { PromptStageView } from './promptStages'

export type TaskFlag = 'research' | 'qq'
export const TASK_FLAGS: readonly TaskFlag[] = ['research', 'qq']
export const isTaskFlag = (v: unknown): v is TaskFlag => v === 'research' || v === 'qq'

// Saved on the submitted request (SentRecord.stageToggles). Absent: never switched on mid-job.
export interface TaskFlagToggle {
  at: number
  // The workers that were running when it was switched on (each got one interrupt notice).
  workerIds: string[]
  // Research only: the line the researcher's brief carries, so its report finds its way back.
  token?: string
  // Research only: 'asked' until the report reached the worker(s).
  state?: 'asked' | 'delivered'
  researcherId?: string
  file?: string
  deliveredAt?: number
}
export type TaskFlagToggles = Partial<Record<TaskFlag, TaskFlagToggle>>

export const FLAG_LABEL: Record<TaskFlag, string> = { research: 'Research', qq: 'QQ' }

// Is the stage already on for this task (from the start, or switched on since)?
export function flagIsOn(stages: PromptStageView | undefined, flag: TaskFlag): boolean {
  if (!stages) return false
  return flag === 'qq' ? stages.qq !== 'off' : stages.research !== 'off' && stages.research !== 'skipped'
}

// What the card shows for one flag. `running`: the task hasn't finished (it has work going on).
// show false: plain text as before (no switch). enabled false: a disabled switch with `why`.
export function flagSwitch(stages: PromptStageView | undefined, flag: TaskFlag, running: boolean): { show: boolean; enabled: boolean; why: string } {
  if (!stages || !running) return { show: false, enabled: false, why: `${FLAG_LABEL[flag]} can only be switched on while the task is running.` }
  if (flagIsOn(stages, flag)) return { show: true, enabled: false, why: `${FLAG_LABEL[flag]} is already on for this task.` }
  return { show: true, enabled: true, why: flag === 'research' ? 'Switch Research on for this running task' : 'Switch QQloop on for this running task' }
}

// A task the card treats as still running (promptGroups.ts sections).
export const runningSection = (section: string): boolean => section === 'working' || section === 'waiting' || section === 'awaiting'

// The dialog's words: plain, no jargon.
export function confirmCopy(flag: TaskFlag): { title: string; body: string; confirm: string; cancel: string } {
  return flag === 'research'
    ? {
        title: 'Switch Research on?',
        body: 'This will interrupt the running job. A researcher starts looking for existing examples and ideas now, and the job carries on from where it is. When the findings are ready they are passed to the job to use.',
        confirm: 'Switch on and interrupt',
        cancel: 'Cancel'
      }
    : {
        title: 'Switch QQloop on?',
        body: 'This will interrupt the running job. It carries on from where it is, and before it finishes its work is checked by a separate reviewer and fixed where needed. This can make the job take longer.',
        confirm: 'Switch on and interrupt',
        cancel: 'Cancel'
      }
}

// ---- One-shot confirm tickets (main process) ----
// A click on the switch opens a ticket; the dialog's Confirm uses it once. A second Confirm (a
// double click, a held Enter key repeating), an expired or a cancelled ticket does nothing.

export const TICKET_MS = 5 * 60_000

export interface FlagTicket { id: string; projectId: string; key: string; flag: TaskFlag; at: number }

export function createFlagTickets(o: { now(): number; newId(): string; ttlMs?: number }) {
  const open = new Map<string, FlagTicket>()
  const ttl = o.ttlMs ?? TICKET_MS
  const sweep = () => { const now = o.now(); for (const [id, t] of open) if (now - t.at > ttl) open.delete(id) }
  return {
    open(projectId: string, key: string, flag: TaskFlag): FlagTicket {
      sweep()
      // One open ticket per task and flag: a new click replaces an older one.
      for (const [id, t] of open) if (t.projectId === projectId && t.key === key && t.flag === flag) open.delete(id)
      const t: FlagTicket = { id: o.newId(), projectId, key, flag, at: o.now() }
      open.set(t.id, t)
      return { ...t }
    },
    // The ticket, removed: it can't be used again. Null when unknown, expired, already used or cancelled.
    take(id: unknown, projectId: unknown): FlagTicket | null {
      sweep()
      const t = typeof id === 'string' ? open.get(id) : undefined
      if (!t || t.projectId !== projectId) return null
      open.delete(t.id)
      return t
    },
    cancel(id: unknown): void { if (typeof id === 'string') open.delete(id) },
    size: () => { sweep(); return open.size }
  }
}

// ---- What the agents are told ----

const clip = (s: string, n: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t }

export const researchToken = (id: string): string => `Research ref: ${id}`

export function qqOnWorkerText(o: { title: string; others: number }): string {
  return `[From Evani.App] The owner switched QQloop review on for this task while you were working (they confirmed it on the task card in Evani.App). ` +
    `Don't start again: carry on from where you are. QQloop is now on for this task. When your work is done and checked, call request_review (mcp__vibedeck__request_review) with a one-paragraph summary of what you did and the scope (files, areas, every aspect; captures for anything visual), wait for its issue list, fix what comes back and call it again until it passes or the round cap is reached. Then finish your report as usual.` +
    (o.others > 0 ? ` This task has ${o.others} other worker${o.others === 1 ? '' : 's'}: the review covers the combined result, so call it once your part is done; if it says other parts are still running, say so in your report.` : '')
}

export function researchOnWorkerText(o: { title: string }): string {
  return `[From Evani.App] The owner switched Research on for this task while you were working (they confirmed it on the task card in Evani.App). ` +
    `A researcher is now looking for prior art (existing examples, libraries and approaches). Don't stop or start again: carry on from where you are. ` +
    `When its Prior art report arrives as a message, read it and use what fits from that point on (say in your report what you used or why not).`
}

export function researchOrchestratorText(o: { title: string; request: string; token: string; workerIds: string[] }): string {
  return `[From Evani.App] The owner switched Research on for the running task "${clip(o.title, 120)}" (they confirmed it on its task card). ` +
    `Start one researcher worker now (Agent tool, subagent_type "researcher", in the background) to find prior art for this request: ${clip(o.request, 1500)}\n` +
    `Put this exact line in its prompt: "${o.token}". ` +
    (o.workerIds.length ? `Don't stop, restart or brief the running worker${o.workerIds.length === 1 ? '' : 's'} (${o.workerIds.join(', ')}) about it: Evani.App has told ${o.workerIds.length === 1 ? 'it' : 'them'} and passes the report on when it lands. ` : 'Give its report to the workers on this task when it lands. ') +
    `Don't wait for it yourself.`
}

export function researchReportWorkerText(o: { file?: string; topic?: string; findings?: { title: string; url?: string; borrow?: string; licence?: string }[]; recommendation?: string; raw?: string }): string {
  const lines = [`[From Evani.App] The Prior art report you were told about has arrived${o.topic ? ` (${clip(o.topic, 120)})` : ''}. Use what fits from here on, without starting again.`]
  if (o.file) lines.push(`Full report: ${o.file}`)
  for (const f of (o.findings ?? []).slice(0, 8)) lines.push(`- ${clip(f.title, 120)}${f.url ? ` (${f.url})` : ''}${f.borrow ? `: ${clip(f.borrow, 300)}` : ''}${f.licence ? ` [licence: ${clip(f.licence, 40)}]` : ''}`)
  if (o.recommendation) lines.push(`Recommendation: ${clip(o.recommendation, 600)}`)
  if (!o.findings?.length && o.raw) lines.push(clip(o.raw, 6000))
  return lines.join('\n')
}

// A researcher that just finished: is it the one asked for by this toggle? Its brief carries the line.
export const researcherMatches = (toggle: TaskFlagToggle | undefined, brief: string | null | undefined): boolean =>
  !!toggle?.token && toggle.state === 'asked' && !!brief && brief.includes(researchToken(toggle.token))
