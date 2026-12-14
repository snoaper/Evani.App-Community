// A finished Evani.commons column's 3D model in the orchestrator chat (src/shared/finishedModels.ts): Electron's side of
// finishedModelsCore.ts. The board's saves come from customTabsCore.ts (boardSaved), the window's calls here:
//   finishedModels:view        the cards of a project (dismissed ones left out)
//   finishedModels:loadInDev   Load in Evani.dev: the item's built Evani.dev view in the project's Evani.dev tab
//   finishedModels:changed     (to the window) a project's cards changed
// The export: cargo only, with fixed arguments, in Evani.App's own work folder (userData/asset-model-export), hidden, below
// normal priority, about 60% of the cores, through the computer queue, stopped by its own PID if it runs too long
// (commons.ts runTool). The column's folder, branch, scores and pictures are only read.

import { app } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFinishedModels, type ExportRequest, type FinishedModels } from './finishedModelsCore'
import { findProject, getState } from './store'
import { CHAT_EMBEDS_DIR, chatEmbedsBase, makeEmbed } from './chatEmbedsCore'
import { keysFolder } from './keyFolderGate'
import { finishedModelCardId, MODEL_BUILD_TIMEOUT_MS, type FinishedModelsView } from '../shared/finishedModels'
import { hiddenTabsFor, isTabShown } from '../shared/projectTabs'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export const EXPORT_WORK_DIR = 'asset-model-export'
const EXPORT_BIN = 'evani-app-model-export'
const BUILD_TIMEOUT_MS = MODEL_BUILD_TIMEOUT_MS // also how long the chat waits for a model before saying it took too long
const RUN_TIMEOUT_MS = 3 * 60_000

// Hidden test copies only (scripts/finished-model-defer-live.mjs): a check may hold a model's making to see the chat while it
// is made, and shorten the chat's wait for it (VIBEDECK_MODEL_WAIT_MS).
const TEST_COPY = process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1'
const testHolds = new Map<string, { wait: Promise<void>; go: () => void }>()
const testWaitMs = TEST_COPY && Number(process.env.VIBEDECK_MODEL_WAIT_MS) > 0 ? Number(process.env.VIBEDECK_MODEL_WAIT_MS) : undefined

let core: FinishedModels | null = null
let broadcast: ((channel: string, ...args: unknown[]) => void) | null = null

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const tomlPath = (p: string) => p.replace(/\\/g, '/').replace(/"/g, '\\"')

// The exporter's source, shipped with Evani.App (resources/asset-model-export/main.rs).
function exporterSource(): string | null {
  for (const root of [app.getAppPath(), path.join(__dirname, '..', '..'), process.resourcesPath ?? '']) {
    if (!root) continue
    const f = path.join(root, 'resources', 'asset-model-export', 'main.rs')
    if (fs.existsSync(f)) return f
  }
  return null
}

// What a failed build says to the owner: plain words only (the tool's own words go to the log).
function plainWhy(r: { code: number | null; stderr: string; error?: string }): string {
  if (r.error && /isn’t installed|ENOENT|not on the PATH/i.test(r.error)) return 'This computer can’t build Evani.dev code (Rust isn’t installed), so the 3D model couldn’t be made.'
  if (r.code === null) return 'Making the 3D model took too long and was stopped.'
  return 'The item’s code didn’t build into a 3D model on this computer.'
}

async function exportParts(r: ExportRequest): Promise<{ ok: true } | { ok: false; why: string }> {
  const src = exporterSource()
  if (!src) return { ok: false, why: 'This copy of Evani.App is missing its model maker.' }
  const root = path.join(app.getPath('userData'), EXPORT_WORK_DIR)
  const work = path.join(root, sha(path.resolve(r.crate.dir)).slice(0, 16))
  const target = path.join(root, `target-${sha(path.resolve(r.crate.procedural)).slice(0, 12)}`)
  try {
    fs.mkdirSync(path.join(work, 'src'), { recursive: true })
    fs.copyFileSync(src, path.join(work, 'src', 'main.rs'))
    fs.writeFileSync(
      path.join(work, 'Cargo.toml'),
      [
        '# Made by Evani.App for a finished Evani.commons column (src/main/finishedModels.ts). Rewritten before every export.',
        '[package]',
        `name = "${EXPORT_BIN}"`,
        'version = "0.0.0"',
        'edition = "2024"',
        'publish = false',
        '',
        '[workspace]',
        '',
        '[dependencies]',
        `asset = { package = "${r.crate.packageName}", path = "${tomlPath(r.crate.dir)}" }`,
        `evani-procedural = { path = "${tomlPath(r.crate.procedural)}" }`,
        ''
      ].join('\n')
    )
    if (r.crate.lock) fs.copyFileSync(r.crate.lock, path.join(work, 'Cargo.lock'))
    fs.rmSync(r.out, { force: true })
  } catch (e) {
    return { ok: false, why: `Evani.App couldn’t set up the model maker (${(e as Error).message}).` }
  }
  const { runTool } = await import('./commons')
  const { buildJobs } = await import('./commonsLoadCore')
  const { endCommonsLoad, queueCommonsLoad } = await import('./computerQueue')
  const id = crypto.randomUUID()
  const jobs = buildJobs(os.cpus().length)
  const admitted = await queueCommonsLoad({ id, projectId: r.projectId, projectName: getState().projects.find((p) => p.id === r.projectId)?.name, title: `Evani.commons: ${r.title}`, cores: jobs })
  if (admitted !== 'admitted') return { ok: false, why: 'Making the 3D model was cancelled.' }
  try {
    const env = { CARGO_TARGET_DIR: target }
    let built = await runTool('cargo', ['build', '--release', '--offline', '-j', String(jobs)], { cwd: work, env, timeoutMs: BUILD_TIMEOUT_MS })
    // A crate this PC hasn't downloaded yet: once more with the network (crates.io, as any build of the item does).
    if (built.code !== 0 && built.code !== null && !built.error && /offline|failed to download|no matching package|failed to select a version|not been downloaded/i.test(built.stderr)) {
      built = await runTool('cargo', ['build', '--release', '-j', String(jobs)], { cwd: work, env, timeoutMs: BUILD_TIMEOUT_MS })
    }
    if (built.code !== 0) {
      console.log(`[finished-models] the export of ${r.crate.packageName} didn't build: ${(built.error ?? built.stderr).slice(-1500)}`)
      return { ok: false, why: plainWhy(built) }
    }
    const exe = path.join(target, 'release', process.platform === 'win32' ? `${EXPORT_BIN}.exe` : EXPORT_BIN)
    const ran = await runTool(exe, [r.out], { cwd: work, timeoutMs: RUN_TIMEOUT_MS })
    if (ran.code !== 0 || !fs.existsSync(r.out)) {
      const said = /evani-model-export: (.+)/.exec(ran.stderr)?.[1]?.trim()
      console.log(`[finished-models] the export of ${r.crate.packageName} failed: ${(ran.error ?? ran.stderr).slice(-800)}`)
      return { ok: false, why: said && /drawn on the graphics card only/.test(said) ? 'This item is drawn by the graphics card only, so it has no shape Evani.App can show here.' : ran.code === null ? 'Making the 3D model took too long and was stopped.' : 'The item’s code ran, but it made no 3D model.' }
    }
    return { ok: true }
  } finally {
    endCommonsLoad(id, 'done')
  }
}

export function finishedModels(): FinishedModels {
  return (core ??= createFinishedModels({
    dataDir: app.getPath('userData'),
    now: () => Date.now(),
    project: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p && p.path ? { id: p.id, name: p.name, path: p.path } : null
    },
    exportParts,
    ...(testWaitMs ? { makeWaitMs: testWaitMs } : {}),
    keep: async (project, rel, title) => {
      if (TEST_COPY) await testHolds.get(rel.replace(/\\/g, '/'))?.wait
      const base = chatEmbedsBase() ?? path.join(app.getPath('userData'), CHAT_EMBEDS_DIR)
      const made = await makeEmbed(base, project, { title, items: [{ path: rel, title }] }, { keysFolders: [keysFolder()].filter(Boolean) })
      return made.ok ? { ok: true, embedId: made.embed.id } : { ok: false, why: `The model was made, but the chat couldn’t keep it: ${made.message}` }
    },
    changed: (projectId) => announceFinishedModelsChanged(projectId),
    log: (line) => console.log(line)
  }))
}

// After the built-in Evani.commons tab saved its board (customTabsCore.ts boardSaved). Never throws.
export function boardSaved(projectId: string, data: Record<string, unknown>): void {
  try {
    finishedModels().takeBoard(projectId, data)
  } catch (e) {
    console.log(`[finished-models] ${(e as Error).message}`)
  }
}

export function announceFinishedModelsChanged(projectId: string): void {
  broadcast?.('finishedModels:changed', projectId)
}

// The orchestrator chat's cards: only those whose model is ready or failed (never one still being made), dismissed ones left out.
export async function finishedModelsView(projectId: string): Promise<FinishedModelsView> {
  const v = finishedModels().chatView(projectId)
  const { dismissals } = await import('./cardDismiss')
  return { cards: v.cards.filter((c) => !dismissals.isDismissed(projectId, finishedModelCardId(c.id))) }
}

// Load in Evani.dev: the item's built view (its studio page) in the project's Evani.dev tab, as Evani.commons' own Load does.
export async function finishedModelLoadInDev(projectId: string, cardId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return { ok: false, reason: 'This project is no longer in Evani.App.' }
  if (!isTabShown(hiddenTabsFor(project, getState().settings), 'evanidev')) return { ok: false, reason: 'The Evani.dev tab is hidden in this project. Show it (Customize tabs), then try again.' }
  const folder = finishedModels().devFolderOf(projectId, cardId)
  if (!folder) return { ok: false, reason: 'No Evani.dev view of this item was found on this computer.' }
  const card = finishedModels().view(projectId).cards.find((c) => c.id === cardId)
  const r = await (await import('./evaniDev')).showCommonsLoad({ projectId, name: card?.asset || 'the model', what: { kind: 'build', folder }, params: {} })
  return r.ok ? { ok: true } : { ok: false, reason: `${r.reason}${r.fix ? ` ${r.fix}` : ''}` }
}

export function registerFinishedModels(handle: Handle, send: (channel: string, ...args: unknown[]) => void): void {
  broadcast = send
  handle('finishedModels:view', (projectId: unknown) => finishedModelsView(String(projectId)))
  handle('finishedModels:loadInDev', (projectId: unknown, cardId: unknown) => {
    findProject(String(projectId))
    return finishedModelLoadInDev(String(projectId), String(cardId))
  })
}

// Hidden test copies only (VIBEDECK_HEADLESS=1 and VIBEDECK_CHAT_TEST=1; scripts/finished-model-live.mjs): a board's save as
// the tab makes it, so a check can finish a made-up column in a test project without the tab or its helpers.
if (TEST_COPY) {
  ;(globalThis as any).__vibedeckFinishedModelsTest = {
    hold: (rel: string) => {
      if (testHolds.has(rel)) return true
      let go = () => {}
      const wait = new Promise<void>((r) => (go = r))
      testHolds.set(rel, { wait, go })
      return true
    },
    release: (rel: string) => {
      testHolds.get(rel)?.go()
      return testHolds.delete(rel)
    },
    board: (projectId: string, data: Record<string, unknown>) => finishedModels().takeBoard(projectId, data),
    idle: () => finishedModels().idle(),
    view: (projectId: string) => finishedModels().view(projectId),
    chatView: (projectId: string) => finishedModels().chatView(projectId)
  }
}
