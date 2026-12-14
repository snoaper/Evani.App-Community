// Automatic worker routing at the moment a worker starts (src/shared/workerRoute.ts chooses;
// workerAccount.ts wires it into the Agent-call guard and run_worker_on_account).
//
// In Automatic account mode the orchestrator's pick of worker is a request. When the chooser
// changes it, the Agent call is refused with a plain note saying what to start instead and
// why (the same way a worker on another account is redirected to run_worker_on_account):
//   - another worker (a step down for usage): "start it again with subagent_type X"
//   - another account (Claude or a Codex agent on OpenAI): "start it with run_worker_on_account"
// The route is remembered for that task for a while (RouteBook), so the call that follows
// gets the same answer and goes through, and the worker's Threads row shows the reason
// (activity.ts asks noteFor when it starts). An orchestrator that sends the original worker
// again after MAX_DENIALS refusals gets it as asked: never a loop.
//
// Manual mode never gets here (routeForCall returns null). Pure: no Electron.
// tests/workerRouteStart.test.mjs.

import type { WorkerRoute } from '../shared/workerRoute'
import { currentToggles, modelEffortOn } from '../shared/modelToggles'
import { RUN_WORKER_TOOL_FULL_NAME } from './workerAccountCore'

export const ROUTE_KEEP_MS = 10 * 60_000
export const MAX_DENIALS = 2

interface Entry {
  requested: string
  route: WorkerRoute
  at: number
  denied: number
  togglesKey: string
}

const keyOf = (projectId: string, task: string) => `${projectId}\n${task.replace(/\s+/g, ' ').trim()}`

// Recent automatic routes, by project and task.
export class RouteBook {
  private entries = new Map<string, Entry>()
  private keepMs: number
  constructor(keepMs = ROUTE_KEEP_MS) {
    this.keepMs = keepMs
  }

  private live(projectId: string, task: string, now: number): Entry | undefined {
    for (const [k, e] of this.entries) if (now - e.at > this.keepMs) this.entries.delete(k)
    return this.entries.get(keyOf(projectId, task))
  }

  remember(projectId: string, task: string, requested: string, route: WorkerRoute, now: number): void {
    this.entries.set(keyOf(projectId, task), { requested, route, at: now, denied: 0, togglesKey: JSON.stringify(currentToggles()) })
  }

  // The route this task got, when `worker` is the one asked for or the one it runs as.
  find(projectId: string, task: string, worker: string, now: number): Entry | undefined {
    const e = this.live(projectId, task, now)
    return e && (e.requested === worker || e.route.worker === worker) ? e : undefined
  }

  noteDenied(projectId: string, task: string, now: number): void {
    const e = this.live(projectId, task, now)
    if (e) e.denied++
  }

  // The line a worker's Threads row shows: the reason, when it runs as the route says.
  noteFor(projectId: string, task: string, worker: string, now: number): string | undefined {
    const e = this.live(projectId, task, now)
    return e?.route.changed && e.route.worker === worker ? e.route.reason : undefined
  }
}

export interface RouteCallInput {
  automatic: boolean // Automatic account mode, and no account the user named for this worker
  projectId: string
  task: string // the Agent call's description
  worker: string // the Agent call's subagent_type
  book: RouteBook
  choose: (requested: string) => WorkerRoute | null
  now: number
  ownModel?: boolean // the project runs on a model of the user's own: its workers stay there, no Claude account picked
  available?: (route: WorkerRoute) => boolean // live usage revalidation before accepting a cached route
}

// The route for one worker start (null: as asked).
export function routeForCall(i: RouteCallInput): WorkerRoute | null {
  if (!i.automatic || i.ownModel) return null
  const hit = i.book.find(i.projectId, i.task, i.worker, i.now)
  const model = hit?.route.codexModel
  const t = currentToggles()
  if (hit && (!i.available || i.available(hit.route)) && hit.togglesKey === JSON.stringify(t) && (!model || (!t.offModels.includes(model) && (!hit.route.effort || modelEffortOn(t, model, hit.route.effort))))) {
    // Sent as asked again after being told twice: it runs as asked.
    if (i.worker === hit.requested && hit.route.worker !== i.worker && hit.denied >= MAX_DENIALS) return null
    return hit.route
  }
  const route = i.choose(i.worker)
  if (route?.changed) i.book.remember(i.projectId, i.task, i.worker, route, i.now)
  return route
}

const LOAD = `if that tool isn't loaded yet, load it first with ToolSearch "select:${RUN_WORKER_TOOL_FULL_NAME}"`

// Why an Agent call is refused for its route (null: it goes through, or another rule decides).
// `ownSession`: the route puts it on another account than the orchestrator's.
export function routeRedirect(callWorker: string, route: WorkerRoute | null, ownSession: boolean): string | null {
  if (!route?.changed) return null
  if (route.worker !== callWorker) {
    const how = ownSession
      ? `with the ${RUN_WORKER_TOOL_FULL_NAME} tool (it runs in a session of its own on ${route.accountLabel}; ${LOAD})`
      : 'with the Agent tool'
    return (
      `Evani.App (automatic accounts) adjusted this worker for usage: ${route.reason} ` +
      `Start it again now with subagent_type "${route.worker}" and exactly the same description and prompt, ${how}. ` +
      "Don't pick another worker. Tell the user in one short line where it runs and why; the reason also shows on the worker's row in Threads."
    )
  }
  if (!ownSession) return null
  return (
    `Evani.App (automatic accounts) put this worker on ${route.accountLabel} for usage: ${route.reason} ` +
    `It can't run inside your session, so start it now with the ${RUN_WORKER_TOOL_FULL_NAME} tool, with exactly the same subagent_type ("${route.worker}"), description and prompt (${LOAD}). ` +
    "Don't pick another worker or account. Its report comes to you later as a message; tell the user in one short line where it runs and why."
  )
}
