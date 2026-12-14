import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Project } from '../shared/types'
import { isModelProviderId } from '../shared/modelProviders'
import { codexUsageNeedsRefresh } from '../shared/codexUsage'
import { openAiUnusable } from '../shared/projectAccounts'
import { writeFileAtomicSync } from './atomicWriteCore'
import { codexModelsFor, listProviderAccounts, getProviderCredential, readCodexUsage } from './providerAccounts'
import { routedCapabilities } from './conformanceRouting'
import { usagePauses } from './usagePauseControl'
import { codexGateWhy } from './codexHelperLive'
import { pauseGate } from './pauseGateCore'
import { codexVersion, prepareCodexHome, setUpCodexGuard } from './codexGuard'
import { CODEX_GUARD_MIN_VERSION, versionAtLeast } from './codexGuardCore'
import { codexDeviceTools } from './deviceMcpHttp'
import type { SharedToolDesk } from './deviceMcpHttpCore'
import { ownedSpawn } from './procOwner'
import { killTree } from './killTree'
import { savePictures } from './messagePictures'
import { runCodexHelper } from './codexHelperRuntimeCore'
import { filmChoices, filmDefault, filmKey, type CodexFilm, type FilmTurn, type MotionTarget } from './motionCodexCore'

// Account consent and thread ids belong to the desktop, outside editable project files.
function bindingPath(p: Project, dir: string) {
  const hash = createHash('sha256').update(JSON.stringify([p.id, path.resolve(dir)])).digest('hex')
  return path.join(app.getPath('userData'), 'motion-models', hash + '.json')
}
export function readFilmTarget(p: Project, dir: string): MotionTarget | undefined {
  const file = bindingPath(p, dir)
  if (!fs.existsSync(file)) return
  const t = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (t.kind === 'claude' || t.kind === 'codex' && t.account && t.model) return t
  throw Error('This film’s model selection could not be read.')
}
export function keepFilmTarget(p: Project, dir: string, t: MotionTarget) {
  if (t.kind === 'orchestrator') return
  const file = bindingPath(p, dir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeFileAtomicSync(file, JSON.stringify(t))
}

function accounts() {
  return listProviderAccounts().filter(a => a.provider === 'openai' && a.status === 'connected' && a.method === 'subscription')
    .map(a => ({ id: a.id, label: a.label, models: codexModelsFor(a.id) }))
}
export function motionModels() {
  return [{ key: 'claude', label: 'Claude · project account', target: { kind: 'claude' } as MotionTarget }, ...filmChoices(accounts())]
}
export function motionTarget(p: Project, key?: unknown, job?: import('./motionJobCore').MotionJobArgs): MotionTarget {
  if (key === 'claude') return { kind: 'claude' }
  if (key) {
    const found = motionModels().find(m => m.key === key)
    if (!found) throw Error('This Motion model or effort is unavailable. Choose another or refresh Models in Settings.')
    return found.target
  }
  return filmDefault(p, accounts(), isModelProviderId(p.workerAccount), job)
}

// Refresh an expired meter before accepting a new brief, so refusal leaves the draft intact.
export async function refreshFilm(p: Project, target?: MotionTarget) {
  const account = target ? target.kind === 'codex' ? target.account : undefined : p.workerAccount || p.chatAccount
  if (!account || isModelProviderId(account)) return
  const a = listProviderAccounts().find(a => a.id === account && a.provider === 'openai' && a.method === 'subscription')
  if (a && (!codexModelsFor(account).length || codexUsageNeedsRefresh(a.usage, Date.now()))) await readCodexUsage(account, true)
}

export function checkFilm(p: Project, t: MotionTarget, pictures = false, runId = '') {
  if (t.kind !== 'codex') return
  const paused = codexGateWhy(p.id, runId) || pauseGate.blocked('gameAi', p.id)
  if (paused) throw Error(paused)
  const a = listProviderAccounts().find(a => a.provider === 'openai' && a.id === t.account)
  if (!a) throw Error('This film’s OpenAI account is unavailable. Choose another model.')
  const reason = openAiUnusable(a, true, Date.now(), false)
  if (reason) throw Error(reason)
  if (usagePauses().some(v => v.account === a.id && v.phase !== 'resuming')) throw Error('This OpenAI account is paused.')
  motionTarget(p, filmKey(t))
  const caps = routedCapabilities({ engine: 'codex', model: t.model, label: t.model })
  if (!caps.tools || (pictures && !caps.imagesIn)) throw Error('Choose a Motion model that supports tools' + (pictures ? ' and pictures.' : '.'))
  return a.label
}

export async function launchFilm(p: Project, t: CodexFilm, turn: FilmTurn, instructions: string, desk: SharedToolDesk) {
  const id = 'motion-' + randomUUID()
  const check = () => {
    turn.signal.throwIfAborted()
    return checkFilm(p, t, !!turn.images.length, id)!
  }
  const track = pauseGate.track('gameAi', 'Motion AI · ' + t.model, p.id)
  let tools: Awaited<ReturnType<typeof codexDeviceTools>> = null
  let guard: import('./codexGuard').CodexGuardSetup | undefined
  const finish = async () => {
    tools?.end()
    try { await guard?.end() } finally { track.end() }
  }
  try {
    await refreshFilm(p, t)
    const label = check()
    const cred = getProviderCredential(t.account)
    if (cred.method !== 'subscription') throw Error('Motion needs a ChatGPT sign-in.')
    const problem = prepareCodexHome(cred.codexHome)
    if (problem) throw Error(problem)
    const exe = cred.codexPath
    const version = await codexVersion(exe)
    if (!versionAtLeast(version, CODEX_GUARD_MIN_VERSION)) throw Error('Update Codex to run Motion with Evani’s safety checks.')
    check()
    tools = await codexDeviceTools(p.id, id, undefined, {
      definitions: desk.definitions,
      async call(projectId, runId, def, args, signal) {
        if (projectId !== p.id || runId !== id || signal.aborted) throw Error('Motion session ended.')
        check()
        return desk.call(projectId, runId, def, args, signal)
      }
    })
    if (!tools) throw Error('Motion tools could not start.')
    const setup = await setUpCodexGuard(p, id, { CODEX_HOME: cred.codexHome, ...tools.env }, { exe, version }, { mode: 'read', runtime: true })
    if ('error' in setup) throw Error(setup.error)
    guard = setup.guard
    check()
    const args = [...guard.args, ...tools.args, ...(guard.sandbox ?? []), '-c', 'cli_auth_credentials_store="file"', 'app-server']
    const env = guard.env
    const images = savePictures(turn.images, { projectId: p.id, agentId: id })
    if (images.length !== turn.images.length) throw Error('A picture could not be saved. Please attach it again.')
    const run = runCodexHelper({
      start: () => {
        check()
        return ownedSpawn(exe, args, { env, cwd: p.path, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
          { name: p.name + ' · Motion AI', kind: 'studio', provider: 'codex', projectId: p.id, project: p.path, account: label }, { belowNormal: true })
      },
      stop: child => { if (child.pid && child.exitCode === null) void killTree(child.pid) },
      cwd: p.path, model: t.model, effort: t.effort, threadId: t.threadId, instructions, input: turn.input, images,
      hookCommand: guard.hookCommand, protectedProfile: !!guard.sandbox?.length, filmSession: true,
      watch: guard.watch, approve: async () => false, ask: async () => ({}), log: () => {},
      pausedWhy: () => codexGateWhy(p.id, id),
      validateTurn: () => { check(); return { model: t.model, effort: t.effort } },
      onThread: turn.thread,
      onStep: step => turn.progress(step.now || 'Working on the film…')
    })
    return { ...run, done: run.done.finally(finish) }
  } catch (e) {
    await finish()
    throw e
  }
}
