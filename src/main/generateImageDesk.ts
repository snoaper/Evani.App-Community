// generate_image's wiring (the rules: generateImageCore.ts): which ChatGPT sign-in, the project's permission card,
// and the one `codex exec` turn with its other tools off. Registered at start-up (index.ts registerGenerateImage).
// The sign-in's credentials are never read or passed here: Codex reads its own folder (CODEX_HOME), as every
// OpenAI helper does (runModel.ts), and nothing about the account but its label reaches a log.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { getState, updateState } from './store'
import { getProviderCredential, codexModelsFor, listProviderAccounts, readCodexUsage, noteCodexCapacityFailure } from './providerAccounts'
import { usagePauses } from './usagePauseControl'
import { openAiUnusable } from '../shared/projectAccounts'
import { codexVersion, prepareCodexHome, setUpCodexGuard } from './codexGuard'
import { CODEX_GUARD_MIN_VERSION, versionAtLeast } from './codexGuardCore'
import { codexExecArgs, pickCodexModel, runCodexExec } from './codexRunCore'
import { codexCapacityFailure, codexOwnerOnCredits, codexOwnerPauseHolds } from '../shared/codexUsage'
import { holdCredits, startCreditWork } from './codexCreditGuard'
import { ownedSpawn } from './procOwner'
import { killTree } from './killTree'
import { stepCategory } from '../shared/safety'
import { GENERATE_IMAGE_TOOL_FULL_NAME } from '../shared/generatedImages'
import { generateImage, IMAGE_ONLY_CONFIG, type GenerateImageDeps, type ImageChoice, type OneShotResult } from './generateImageCore'
import { setGenerateImageDesk } from './generateImageTool'
import { setOpenAiSubscriptionSource } from '../shared/openAiPictures'
import * as chat from './chat'
import type { Project } from '../shared/types'

const log = (line: string) => console.log(`[generate image] ${line}`)
const RUN_LIMIT_MS = 6 * 60_000 // a picture takes a minute or two; a stuck call ends here

// The ChatGPT sign-in a project's pictures use: its OpenAI chat account, else its worker account, else the first connected.
function subscriptionPick(projectId: string) {
  const p = getState().projects.find((x) => x.id === projectId)
  const accounts = listProviderAccounts().filter((a) => a.provider === 'openai' && a.method === 'subscription' && a.status === 'connected')
  return accounts.find((a) => a.id === p?.chatAccount) ?? accounts.find((a) => a.id === p?.workerAccount) ?? accounts[0] ?? null
}

// Whether pictures can't run on this sign-in now, and why. A picture may run on the account's credits once its plan is
// used up or paused at its 98% line (the owner, 2026-11-20, TOOL-24): only Evani.App's own guard (floor, daily ceiling,
// a hold after a refusal: codexCreditGuard.ts) or a real block stops it then, and the guard's reason is said.
function pictureRoom(pick: NonNullable<ReturnType<typeof subscriptionPick>>, now = Date.now()): { paused: boolean; why?: string; credits: boolean } {
  const unusable = openAiUnusable(pick, false, now, 'owner')
  const paused = codexOwnerPauseHolds(usagePauses().some((v) => v.account === pick.id), pick.usage, now) || !!unusable
  const why = unusable ?? pick.usage?.creditGuard?.stop
  if (paused) return { paused, credits: false, ...(why ? { why } : {}) }
  return { paused: false, credits: codexOwnerOnCredits(pick.usage, now) }
}

function accountFor(projectId: string): ReturnType<GenerateImageDeps['account']> {
  const pick = subscriptionPick(projectId)
  if (!pick) return null
  let codexHome: string
  try {
    const c = getProviderCredential(pick.id)
    if (c.method !== 'subscription') return null
    codexHome = c.codexHome
  } catch {
    return null
  }
  const room = pictureRoom(pick)
  return { id: pick.id, label: pick.label || 'ChatGPT', codexHome, ...(room.paused ? { paused: true } : {}), ...(room.why ? { why: room.why } : {}), ...(room.credits ? { credits: true } : {}) }
}

async function ask(projectId: string, agentId: string, prompt: string, signal?: AbortSignal): Promise<ImageChoice> {
  const p = getState().projects.find((x) => x.id === projectId)
  const short = prompt.length > 160 ? `${prompt.slice(0, 159)}…` : prompt
  const r = await chat.askChoiceInChat(
    projectId,
    {
      agentId,
      label: 'Make a picture with ChatGPT?',
      detail: `A Claude thread wants ChatGPT to make a picture: “${short}”. It uses your ChatGPT plan’s allowance (pictures use it faster than text) and saves the picture in this project’s generated-images folder.`,
      step: stepCategory(GENERATE_IMAGE_TOOL_FULL_NAME, { prompt }, p?.path ?? ''),
      allowLabel: 'Allow in this project',
      onceLabel: 'Just this once',
      declineLabel: 'Not now',
      userOnly: true
    },
    signal
  )
  return r.choice
}

function remember(projectId: string): void {
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (p) p.imageGenAllowed = true
  })
}

// One picture at a time per ChatGPT sign-in: parallel calls (three reference pictures asked at once) wait their turn
// instead of running side by side on one Codex folder and plan, where they hung to the time limit (Evani.Dev, 4 Nov).
const lanes = new Map<string, Promise<unknown>>()
function oneAtATime<T>(account: string, job: () => Promise<T>): Promise<T> {
  const prev = lanes.get(account) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(job)
  const tail = run.catch(() => {})
  lanes.set(account, tail)
  void tail.then(() => {
    if (lanes.get(account) === tail) lanes.delete(account)
  })
  return run
}

function runOnce(o: Parameters<GenerateImageDeps['runOnce']>[0]): Promise<OneShotResult> {
  return oneAtATime(o.account, () => (o.signal?.aborted ? Promise.resolve({ ok: false, failed: 'it was stopped before it started' }) : runOnceNow(o)))
}

async function runOnceNow(o: Parameters<GenerateImageDeps['runOnce']>[0]): Promise<OneShotResult> {
  const project = getState().projects.find((x) => x.id === o.projectId)
  let cred
  try {
    cred = getProviderCredential(o.account)
  } catch (e) {
    return { ok: false, failed: (e as Error).message }
  }
  if (cred.method !== 'subscription') return { ok: false, failed: 'This account isn’t a ChatGPT sign-in.' }
  const homeProblem = prepareCodexHome(cred.codexHome)
  if (homeProblem) return { ok: false, failed: `its Codex folder couldn’t be made (${homeProblem}).` }
  const version = await codexVersion(cred.codexPath)
  if (!versionAtLeast(version, CODEX_GUARD_MIN_VERSION)) return { ok: false, failed: `Evani.App’s checks need Codex ${CODEX_GUARD_MIN_VERSION} or newer.` }
  await readCodexUsage(o.account, true).catch(() => {})
  const pick = pickCodexModel(codexModelsFor(o.account), null, 'This ChatGPT account')
  if ('error' in pick) return { ok: false, failed: pick.error }
  const runId = `image-${randomBytes(6).toString('hex')}`
  // Every step refused ('text') but Codex's own picture tool (`pictures`): Codex sends that tool through the same
  // PreToolUse check, so a plain 'text' run refused the picture itself and answered "without making a picture".
  const set = await setUpCodexGuard({ ...(project ?? {}), id: o.projectId, name: project?.name ?? 'Evani.App', path: o.cwd, allowedPaths: [] } as Project, runId, { CODEX_HOME: o.codexHome }, { exe: cred.codexPath, version }, { mode: 'text', pictures: true })
  if ('error' in set) return { ok: false, failed: set.error }
  const guard = set.guard
  let child: ChildProcess | null = null
  let timedOut = false
  // On credits: the card says "On credits" while it runs (codexCreditGuard.ts).
  const endCredits = o.credits ? startCreditWork(o.account) : undefined
  const stop = () => {
    if (child?.pid && child.exitCode === null) void killTree(child.pid)
  }
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, RUN_LIMIT_MS)
  o.signal?.addEventListener('abort', stop, { once: true })
  try {
    // Reference pictures (EGM, TOOL-36): already copied into the run's own folder; attached with -i. None: as before.
    const args = codexExecArgs({ cwd: o.cwd, model: pick.model.id, guard: guard.args, sandbox: guard.sandbox, readOnly: true, ephemeral: true, tools: IMAGE_ONLY_CONFIG, ...(o.images?.length ? { images: o.images } : {}) })
    let imageItem: unknown
    let stoppedBy: string | undefined
    const r = await runCodexExec({
      stopOversized: stop,
      start: () => ownedSpawn(cred.codexPath, args, { env: guard.env, cwd: o.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { name: `${project?.name ?? 'Evani.App'} · picture (ChatGPT)`, account: o.account, project: project?.path ?? o.cwd, projectId: o.projectId, provider: 'codex', kind: 'helper' }, { belowNormal: true }),
      onStarted: (c) => {
        child = c
      },
      input: o.input,
      onEvent: (ev) => {
        if (ev?.type === 'item.completed' && ev.item?.type === 'image_generation') imageItem = ev.item
        const why = guard.watch(ev)
        if (why) {
          stoppedBy ??= why
          stop()
        }
      }
    })
    if (r.failed && codexCapacityFailure(r.failed)) {
      noteCodexCapacityFailure(o.account)
      // Refused for a limit while on credits: no credits there for a while, so the next picture doesn't try again.
      if (o.credits) holdCredits(o.account)
    }
    log(`${runId}: ended${timedOut ? ' at the time limit' : r.failed ? ' with a failure' : stoppedBy ? ' (stopped by the safety check)' : ''}${!imageItem && r.lastMessage ? `; its answer: ${r.lastMessage.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`)
    return { ok: !r.failed && !timedOut, ...(r.threadId ? { threadId: r.threadId } : {}), ...(r.failed ? { failed: r.failed } : {}), ...(timedOut ? { timedOut: true } : {}), ...(imageItem ? { imageItem } : {}), ...(r.lastMessage ? { answer: r.lastMessage } : {}), ...(stoppedBy ? { stoppedBy } : {}) }
  } finally {
    endCredits?.()
    clearTimeout(timer)
    o.signal?.removeEventListener('abort', stop)
    await guard.end().catch(() => {})
    void readCodexUsage(o.account, true).catch(() => {})
  }
}

function scratch(): { dir: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evani-picture-'))
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

export function registerGenerateImage(): void {
  const deps: GenerateImageDeps = {
    account: accountFor,
    // readCodexUsage without force reads only a reading older than its fresh age, at most once per 30 seconds.
    freshen: async (projectId) => {
      const pick = subscriptionPick(projectId)
      if (!pick) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([readCodexUsage(pick.id).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 15_000) })]) }
      finally { if (timer) clearTimeout(timer) }
    },
    project: (id) => {
      const p = getState().projects.find((x) => x.id === id)
      return p ? { path: p.path, allowed: !!p.imageGenAllowed } : null
    },
    ask,
    remember,
    runOnce,
    scratch,
    files: {
      exists: (p) => { try { return fs.statSync(p).isFile() } catch { return false } },
      size: (p) => fs.statSync(p).size,
      real: (p) => fs.realpathSync.native(p),
      copy: (from, to) => fs.copyFileSync(from, to)
    },
    log,
    creditsRefused: (account) => holdCredits(account)
  }
  // key_list and ask_user put this sign-in first for OpenAI pictures (TOOL-24): its name and whether it is paused only.
  // The account list only (no credential is opened), the same pick accountFor makes.
  setOpenAiSubscriptionSource((projectId) => {
    const a = subscriptionPick(projectId)
    if (!a) return null
    const paused = pictureRoom(a).paused
    return { label: a.label || 'ChatGPT', ...(paused ? { paused: true } : {}) }
  })
  setGenerateImageDesk({ generate: (projectId, args, signal, o) => generateImage(deps, projectId, 'orchestrator', args, signal, o) })
}
