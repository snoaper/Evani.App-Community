// Evani.commons "Build your own scene" in the running app (tab 1.5.143): the scene desk (commonsSceneDeskCore.ts) over the
// real scene list (commons-global), the engine checkout (the blocks' home, commonsFlow.ts blocksHome), the Evani.commons
// tab's own helper host (its agents ability: the model and effort the owner picked for the scene, from the helper types
// and OpenAI models switched on in Settings; today's Opus 5.5 or newer at high when he picked none; never a paid key) and Evani.App's
// capability server for the 3D view (htmlServeCore.ts: 127.0.0.1 only, a secret address, sandboxed, read only), whose
// addresses the tab alone may frame (tabFramesCore.ts). customTabs.ts wires it (setCommonsSceneWiring).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { COMMONS_EVENT_CHANNEL, COMMONS_TAB_ID } from '../shared/commons'
import { ACCOUNT_METHODS } from '../shared/tabAbilities'
import { toolEnv } from './appStudioDev'
import { myItems, myScenes } from './commons'
import type { AbilityCall } from './commons/adapters'
import { openEngine, runCommand, type Engine } from './commons/engine'
import { blocksHome } from './commonsFlow'
import { createSceneDesk, type SceneDesk } from './commonsSceneDeskCore'
import { createHtmlServers, type HtmlServers } from './htmlServeCore'
import { runLowPath } from './runLow'
import { findProject, getState } from './store'
import { bundleReadingsNow } from './bundleSource'
import { autoPauseOf } from '../shared/shrink'
import { sceneModelProblem } from '../shared/commonsSceneModel'
import { allowTabFrame } from './tabFramesCore'

export interface SceneWiring {
  ability(projectId: string): AbilityCall
  emit(projectId: string, tabId: string, event: Record<string, unknown>): void
}
let wiring: SceneWiring | null = null
export function setCommonsSceneWiring(w: SceneWiring): void {
  wiring = w
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const engines = new Map<string, Engine>()
let views: HtmlServers | null = null
let desk: SceneDesk | null = null
let seq = 0
// The pause line the bundle's Fable→Opus fallback reads (modelFallbackNow.ts), so a model this says may run is never
// moved to another there.
const pauseAtNow = (): number => {
  const pause = autoPauseOf(getState().settings)
  return pause.enabled ? pause.percent : 100
}

export function commonsSceneDesk(): SceneDesk | null {
  if (desk) return desk
  if (!wiring) return null
  const w = wiring
  desk = createSceneDesk({
    scenes: myScenes(),
    engineDir: () => {
      const home = blocksHome()
      if (!home) return null
      try {
        return findProject(home).path || null
      } catch {
        return null
      }
    },
    // Hidden, below normal priority, one command at a time per checkout (engine.ts).
    engine: (dir) => {
      let e = engines.get(dir)
      if (!e) engines.set(dir, (e = openEngine({ command: ['node', runLowPath(), 'cargo', 'xtask'], cwd: dir, env: toolEnv() })))
      return e
    },
    buildDir: (id) => path.join(app.getPath('userData'), 'commons-scene-builds', id),
    ownItems: () => myItems().list().items.map((i) => ({ key: i.key, name: i.name, style: i.style })),
    // The latest result (REPO-44): the engine's own picture tool, as its scene worker shot its test scene (headless Chrome
    // on the graphics card, muted, a fresh profile, closed by its PID; a picture that is blank or one flat colour is
    // refused). Hidden, below normal priority, one at a time (the desk queues them).
    shoot: async (dir, site, outDir) => {
      fs.mkdirSync(outDir, { recursive: true })
      const file = path.join(outDir, 'latest.png')
      fs.rmSync(file, { force: true })
      const run = await runCommand({ command: ['node', runLowPath(), 'node', 'tools/studio/asset-shoot.mjs'], cwd: dir, env: toolEnv(), timeoutMs: 8 * 60_000 }, ['--dist', site, '--out', outDir, '--size', '1280x800', '--tier', 'high', '--view-param', 'kit.proc_field.fly_fov_y', '--shots', '50:latest.png', '--settle-ms', '3000', '--frames', '40', '--timeout-s', '420'])
      if (run.code === 0 && fs.existsSync(file)) return { ok: true, file }
      const said = run.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? 'it printed nothing'
      return { ok: false, words: `the engine's picture tool stopped (exit ${run.code ?? 'none'}): ${said.slice(0, 200)}` }
    },
    runLow: () => runLowPath(),
    tabId: COMMONS_TAB_ID,
    // The scene's own pick (tab 1.5.150; the desk chose it from this list and checked it can run): a Claude helper type
    // by its roster name, or an OpenAI account's model and effort, the same spec a column's helper starts with (models.js
    // specOf). Never another model in its place.
    accounts: async (projectId) => {
      const list = await w.ability(projectId)(ACCOUNT_METHODS.list, {}).catch(() => null)
      return list && 'result' in list ? list.result : null
    },
    modelProblem: (choice, accounts) => sceneModelProblem(choice, { readings: bundleReadingsNow(), now: Date.now(), pauseAt: pauseAtNow(), accounts }),
    start: async (projectId, spec) => {
      const call = w.ability(projectId)
      const m = spec.model
      const model = m.kind === 'openai' ? { account: m.account, model: m.modelId, ...(m.effort ? { effort: m.effort } : {}) } : { worker: m.pick }
      const r = await call('evani/agents/start', { title: spec.title, brief: spec.brief, topic: spec.topic, ...model })
      if ('error' in r) return { ok: false, words: r.error.message || 'the helper host refused' }
      const agentId = isObj(r.result) && typeof r.result.agentId === 'string' ? r.result.agentId : ''
      return agentId ? { ok: true, agentId } : { ok: false, words: 'the helper host gave no id' }
    },
    wake: async (projectId, agentId, text) => {
      const r = await w.ability(projectId)('evani/agents/send', { agentId, text })
      return 'error' in r ? { ok: false, words: r.error.message || 'it could not be woken' } : { ok: true }
    },
    serve: async (index) => {
      views ??= createHtmlServers({ capability: true })
      const r = await views.open(index)
      if (!allowTabFrame(r.url)) throw new Error('the 3D view’s address isn’t one the tab may show')
      return r.url
    },
    emit: (projectId, event) => w.emit(projectId, COMMONS_TAB_ID, { channel: COMMONS_EVENT_CHANNEL, eventId: `sc-${Date.now()}-${++seq}`, ...event }),
    now: () => Date.now(),
    // A missing part made by itself as his own item: the same My items add as the tab's "Add as your own item" (myItems().add).
    addOwnItem: async (projectId, input) => {
      const r = myItems().add({ ...input, projectDir: findProject(projectId).path })
      return 'problem' in r ? { ok: false, words: r.problem } : { ok: true, item: { key: r.item.key, name: r.item.name } }
    },
    log: (line) => console.log(line)
  })
  return desk
}

// The helper host's events for the Evani.commons tab: a scene helper's turn that ended without its answer.
export function commonsSceneHostEvent(tabId: string, event: Record<string, unknown>): void {
  if (tabId !== COMMONS_TAB_ID || event?.type !== 'result' || typeof event.agentId !== 'string' || !desk) return
  try {
    desk.helperEnded(event.agentId)
  } catch (e) {
    console.warn(`[commons] after a scene helper’s turn: ${(e as Error)?.message ?? e}`)
  }
}
export async function stopSceneViews(): Promise<void> {
  await views?.stopAll().catch(() => undefined)
}
