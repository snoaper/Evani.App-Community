// Evani.Map's "What is this?" in the app (the rules: src/shared/evaniMapWhat.ts; the facts and the desks:
// evaniMapWhatCore.ts). Two window calls:
//   evaniMap:what      one one-off question to the AI about a group or a file, with the map's facts. Read-only: the
//                      cheapest switched-on Claude model (Haiku first, the shared ladder REPO-30), no tools at all, in a
//                      folder of Evani.App's own (so no project file is read into it), only in the owner's Claude bundle
//                      (SAFE-14: never ChatGPT, a model of his own or a paid key). Not the main chat: it is never
//                      interrupted.
//   evaniMap:lookInto  the owner's own "Look into it": one read-only helper through the app's own start path (the one
//                      custom tabs use, filed as an ordinary helper thread), only for an issue this side found itself.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createMapWhat } from './evaniMapWhatCore'
import { evaniMapDesk } from './evaniMap'
import { getActivity } from './activity'
import { getNextSteps, getState } from './store'
import { runModel } from './runModel'
import { recordHelperUsage } from './projectCosts'
import { safetyGuideNote } from './safety'
import { tabParentRequest } from '../shared/tabParent'
import type { MapQuery } from '../shared/evaniMap'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// The model's own folder: nothing of the project is read into the question but the facts it is given.
function quietFolder(): string {
  const dir = path.join(app.getPath('userData'), 'evani-map-what')
  fs.mkdirSync(dir, { recursive: true })
  const settings = path.join(dir, 'settings.json')
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ alwaysThinkingEnabled: false }))
  return dir
}

// The worker for a look: a mid-sized one of the project's roster (it reads and reports, it changes nothing).
const LOOK_WORKERS = ['sonnet-medium', 'sonnet-high', 'opus-medium', 'opus-high', 'sonnet-low']
const DAY = 24 * 3600_000

const what = createMapWhat({
  status: (projectId) => evaniMapDesk().status(projectId),
  cluster: (projectId, id) => evaniMapDesk().cluster(projectId, id),
  ask: (projectId, query) => evaniMapDesk().ask(projectId, query as MapQuery),
  openSteps: (projectId) => getNextSteps(projectId).steps.filter((s) => s.status === 'open').map((s) => ({ title: s.title, detail: s.detail })),
  recentFailures: (projectId) => {
    const since = Date.now() - 7 * DAY
    return getActivity(projectId)
      .runs.filter((r) => r.end?.kind === 'failed' && (r.end.at ?? r.endedAt ?? 0) >= since)
      .slice(-20)
      .map((r) => ({ task: r.task, reason: r.end?.reason ?? '' }))
  },
  model: async (projectId, q) => {
    const dir = quietFolder()
    const raw = await runModel({
      kind: 'Map what is this',
      projectId,
      cwd: dir,
      timeoutMs: 90_000,
      input: q.prompt,
      claudeOnly: true,
      args: ['-p', '--safe-mode', '--model', 'haiku', '--settings', path.join(dir, 'settings.json'), '--system-prompt', q.system, '--tools', '', '--no-session-persistence', '--output-format', 'json']
    })
    const result = JSON.parse(raw)
    recordHelperUsage(projectId, 'map what is this', result) // the Costs tab counts it (no transcript is left)
    if (result.is_error) throw new Error('The AI could not answer just now. Try again in a moment.')
    return String(result.result ?? '')
  },
  startHelper: async (projectId, o) => {
    const project = getState().projects.find((p) => p.id === projectId)
    if (!project) return { ok: false, error: 'That project is no longer here.' }
    const { startTabWorker, tabWorkerNames } = await import('./workerAccount')
    const roster = tabWorkerNames(project)
    const worker = LOOK_WORKERS.find((w) => roster.includes(w)) ?? roster[0]
    if (!worker) return { ok: false, error: 'This project has no helper that can look into it.' }
    const r = await startTabWorker(project, {
      tabId: 'evani-map',
      plain: true,
      worker,
      title: o.title,
      prompt: [o.brief, safetyGuideNote(projectId)].filter(Boolean).join('\n\n'),
      topic: 'Evani.Map: look into it',
      request: tabParentRequest({ projectId, folder: project.path, tabId: 'evani-map', key: o.key, title: o.title }),
      claim: () => undefined
    })
    return r.ok ? r : { ok: false, error: r.error }
  },
  helperRunning: (projectId, agentId) => {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    return !!run && !run.endedAt && !run.end
  }
})

export function registerEvaniMapWhat(handle: Handle): void {
  const known = (projectId: unknown): string | null => {
    const id = String(projectId ?? '')
    return getState().projects.some((p) => p.id === id) ? id : null
  }
  handle('evaniMap:what', (projectId: string, target: unknown, again?: boolean) => {
    const id = known(projectId)
    return id ? what.explain(id, target, again === true) : { ok: false, error: 'That project is no longer here.' }
  })
  handle('evaniMap:lookInto', (projectId: string, target: unknown) => {
    const id = known(projectId)
    return id ? what.lookInto(id, target) : { ok: false, error: 'That project is no longer here.' }
  })
}
