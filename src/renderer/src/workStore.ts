// Pause / Resume / Stop for a project's work, and the "remove what the stopped
// work did" questions (src/main/stopWork.ts, src/shared/stopWork.ts): one live
// subscription shared by the chat, the Threads tab, Burn mode and the dialog.

import { useEffect, useState } from 'react'
import type { JobPauseView, StopOffer, WorkPauseView } from '../../shared/stopWork'
import type { StopConfirm, StopUndoView } from '../../shared/stopUndo'
import { setChatState } from './chatStore'
import { api } from './util'

let pauses: WorkPauseView[] = []
let offers: StopOffer[] = []
let jobs: JobPauseView[] = [] // single jobs you paused (src/main/jobPause.ts)
let undos: StopUndoView[] = [] // Undo for a Stop, for a minute (src/shared/stopUndo.ts)
let asking: { confirm: StopConfirm; answer: (stop: boolean) => void } | null = null // "Stop 2 running helpers?"
let listening = false
const undoSubs = new Set<(v: StopUndoView[]) => void>()
const askSubs = new Set<(v: typeof asking) => void>()
const pauseSubs = new Set<(v: WorkPauseView[]) => void>()
const offerSubs = new Set<(v: StopOffer[]) => void>()
const jobSubs = new Set<(v: JobPauseView[]) => void>()

function setPauses(next: WorkPauseView[]): void {
  pauses = next
  for (const s of pauseSubs) s(next)
}

function setJobs(next: JobPauseView[]): void {
  jobs = next
  for (const s of jobSubs) s(next)
}

function setOffers(next: StopOffer[]): void {
  offers = next
  for (const s of offerSubs) s(next)
}

function setUndos(next: StopUndoView[]): void {
  undos = next
  for (const s of undoSubs) s(next)
}

function setAsking(next: typeof asking): void {
  asking = next
  for (const s of askSubs) s(next)
}

function listen(): void {
  if (listening) return
  listening = true
  api.onWorkPauses(setPauses)
  api.onStopOffers(setOffers)
  api.onJobPauses(setJobs)
  api.getWorkPauses().then(setPauses).catch(() => {})
  api.getJobPauses().then(setJobs).catch(() => {})
  api.getStopOffers().then(setOffers).catch(() => {})
  api.onStopUndos(setUndos)
  api.getStopUndos().then(setUndos).catch(() => {})
}

function useLive<T>(subs: Set<(v: T) => void>, get: () => T): T {
  const [current, setCurrent] = useState(get)
  useEffect(() => {
    listen()
    subs.add(setCurrent)
    setCurrent(get())
    return () => {
      subs.delete(setCurrent)
    }
  }, [])
  return current
}

export const useWorkPauses = () => useLive(pauseSubs, () => pauses)
export const useStopOffers = () => useLive(offerSubs, () => offers)
export const useJobPauses = () => useLive(jobSubs, () => jobs)
export const useStopUndos = () => useLive(undoSubs, () => undos)
export const useStopAsking = () => useLive(askSubs, () => asking)
export const stopAskingNow = () => asking // the open question, if any (tests/stopUndo.test.mjs)

// ---- Ask first, then Undo (src/shared/stopUndo.ts; the Evani Bible's REPO-25) ----

// Ask "Stop 2 running helpers?" (StopConfirmDialog answers). A question already open is answered Cancel first.
export function askStopConfirm(confirm: StopConfirm): Promise<boolean> {
  asking?.answer(false)
  return new Promise((resolve) => {
    const entry = {
      confirm,
      answer: (stop: boolean) => {
        if (asking === entry) setAsking(null)
        resolve(stop)
      }
    }
    setAsking(entry)
  })
}

// Before a Stop: ask first when it would end several helpers or one that has worked a while. False: Cancel (nothing
// changes). The preview failing never blocks a Stop: it just stops, and Undo is there afterwards.
export async function confirmStop(projectId: string, agentId?: string): Promise<boolean> {
  let confirm: StopConfirm | null = null
  try {
    confirm = await api.stopPreview(projectId, agentId)
  } catch {
    confirm = null
  }
  return confirm ? askStopConfirm(confirm) : true
}

// Undo: the helpers carry on. The "Remove everything this work did?" question for that project is answered Keep (nothing
// is removed), since the work carries on.
export async function undoStop(undoId: string): Promise<void> {
  const view = await api.undoStop(undoId)
  setUndos([view, ...undos.filter((u) => u.id !== view.id)])
  for (const o of offers.filter((x) => x.state === 'offered' && x.projectId === view.projectId)) {
    try {
      noteOffer(await api.keepStoppedWork(o.id))
    } catch {
      // The question stays; Keep everything still answers it.
    }
  }
}

export async function dismissStopUndo(undoId: string): Promise<void> {
  setUndos(undos.filter((u) => u.id !== undoId))
  await api.dismissStopUndo(undoId)
}

export function useWorkPause(projectId: string | null | undefined): WorkPauseView | undefined {
  return useWorkPauses().find((v) => v.projectId === projectId)
}

// Pause: shows "Pausing…" at once (the push follows); errors come back to the caller.
export async function pauseProjectWork(projectId: string): Promise<void> {
  if (!pauses.some((v) => v.projectId === projectId)) {
    setPauses([...pauses, { projectId, phase: 'pausing', step: 'Pausing at a safe point…', pausedAt: Date.now(), workers: 0, turn: false }])
  }
  try {
    await api.pauseWork(projectId)
  } catch (e) {
    api.getWorkPauses().then(setPauses).catch(() => {})
    throw e
  }
}

// Resume: shows "Resuming…" at once, naming what carries on (the Resume button goes); the PC's push removes the
// pause once the run has carried on. Refused: the pause as the PC has it comes back, and the error goes to the caller.
export async function resumeProjectWork(projectId: string): Promise<void> {
  if (pauses.some((v) => v.projectId === projectId && v.phase === 'paused')) {
    setPauses(pauses.map((v) => (v.projectId === projectId ? { ...v, phase: 'resuming' as const, step: undefined } : v)))
  }
  try {
    await api.resumeWork(projectId)
  } catch (e) {
    api.getWorkPauses().then(setPauses).catch(() => {})
    throw e
  }
}

// Stop: ends the work for good; the question about removing it opens by itself. Asks first when it would end several
// helpers or one that has worked a while (confirmStop); Cancel changes nothing.
export async function stopProjectWork(projectId: string): Promise<void> {
  if (!(await confirmStop(projectId))) return
  const offer = await api.stopWork(projectId)
  if (offer && !offers.some((o) => o.id === offer.id) && offer.state === 'offered') setOffers([offer, ...offers])
}

// ---- One job (thread) ----

// Pause one job: shows "Pausing…" at once (the push follows); errors come back to the caller.
export async function pauseJob(projectId: string, agentId: string, task: string, worker: string): Promise<void> {
  if (!jobs.some((v) => v.agentId === agentId)) {
    setJobs([...jobs, { projectId, agentId, task, worker, phase: 'pausing', step: 'Pausing at a safe point…', pausedAt: Date.now() }])
  }
  try {
    await api.pauseJob(projectId, agentId)
  } catch (e) {
    api.getJobPauses().then(setJobs).catch(() => {})
    throw e
  }
}

export async function resumeJob(projectId: string, agentId: string): Promise<void> {
  await api.resumeJob(projectId, agentId)
}

// Stop one job for good; the question about removing what it did opens by itself.
export async function stopJob(projectId: string, agentId: string): Promise<void> {
  if (!(await confirmStop(projectId, agentId))) return
  const offer = await api.stopJob(projectId, agentId)
  if (offer && !offers.some((o) => o.id === offer.id) && offer.state === 'offered') setOffers([offer, ...offers])
}

// After a removal or its Undo the chat changed underneath: load it again.
export async function reloadChat(projectId: string): Promise<void> {
  try {
    setChatState(projectId, await api.openChat(projectId))
  } catch {
    // It loads next time the project opens.
  }
}

export function noteOffer(offer: StopOffer | null | undefined): void {
  if (!offer) return
  setOffers([offer, ...offers.filter((o) => o.id !== offer.id)])
}
