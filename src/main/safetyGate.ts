// The automatic check a new version must pass before it counts as good (Stage 2 safety net,
// docs/spec/update.md UPDATE-051): the list is rust-shell/safety/checks.json, the runner and the
// updater's verdict are rust-shell/scripts/gateCore.mjs. It runs only in the hidden smoke test
// (health.ts, `--smoke-test`: a throwaway profile, never on screen, muted), after the window
// said it was ready and every IPC call has its handler, and writes its results to
// <profile>/smoke-gate.json for the updater (shellInstall.mjs smokeTest).
//
// Each check uses the app's own code, with stand-ins only where something real would cost or
// reach outside this PC:
//   chat           the three sample projects (rust-shell/safety/sample-projects.json) are put in
//                  the throwaway profile; each is selected and the window shows its chat
//   threads-tab    the window opens its Threads tab
//   helper-claude  the app's bundled Claude Code, started owned as a helper is, runs a turn
//                  against a stand-in Claude on 127.0.0.1 and calls one of Evani.App's own tools
//   helper-openai  Codex (when installed) runs a turn against a stand-in OpenAI on 127.0.0.1
//   tools          Evani.App's own tool list has the main tools, and two answer
//   phone-link     a stand-in phone pairs through the app's own phone hub and server (remote.ts)
//   restart-update this version's own updater does two dry runs
//   game-engine    the engine this build carries, and the installed packs, resolve
//   switches       the switches are read, and safe mode turns them all off
//   conformance    Stage 6 T11 and T11b (conformanceSmoke.ts): the five-job smoke, one helper conversation per engine runtime
//                  (the bundled Claude Code as Claude, Evani Cloud and a model of the owner's own; Codex when installed), through
//                  Evani.App's own tools and step checks against a scripted stand-in model; its records go into the results
//                  file for the updater to keep (gateCore.mjs saveSmokeRecords). Switch tools.conformanceGate: off skipped,
//                  shadow a failure is a note, on a failure on an engine the owner uses fails it (a warning while the
//                  check is `wanted`, until it is measured in the hidden copy and on by default).
// Nothing here starts a real session, spends usage, or touches the owner's data.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { app, ipcMain, type BrowserWindow } from 'electron'
import { createSdkMcpServer, query, type Options } from '@anthropic-ai/claude-agent-sdk'
import checkListJson from '../../rust-shell/safety/checks.json' with { type: 'json' }
import samplesJson from '../../rust-shell/safety/sample-projects.json' with { type: 'json' }
import { GATE_FILE, parseCheckList, runChecks, type CheckFn, type GateResults } from '../../rust-shell/scripts/gateCore.mjs'
import { resolveAll } from '../shared/featureFlags'
import type { Project } from '../shared/types'
import { getState, updateState } from './store'
import { projectVibedeckTools } from './orchestrator'
import { bundledClaude, ownSession } from './procOwner'
import { codexProgram } from './providerAccounts'
import { codexRuntimeOn } from './codexRuntimeMode'
import { appServerTurn } from './codexAppServerSmokeCore'
import { rmRetrySync } from './atomicRenameCore'
import { killTree } from './killTree'
import { codexWorkerEnv } from './codexGuardCore'
import { remotePhoneProbe } from './remote'
import { appEnginePin, enginePackStatus, enginePacks } from './enginePack'
import { flagsSummary } from './featureFlags'
import { STAND_IN_TOOL, STAND_IN_WORD, startClaudeStandIn, startOpenAiStandIn } from './safetyStandIns'
import { runConformanceSmoke, smokeGateMode, standInProvider } from './conformanceSmoke'
import { saveConformanceRecords } from './conformanceStore'
import type { ConformanceRecord } from '../shared/conformanceRecords'

export interface GateDeps {
  win: () => BrowserWindow | null
  notifyState: () => void // the window reads the state again
  startDetail: string // what the smoke test's own start check saw
}

interface Sample {
  id: string
  name: string
  kind: string
  files: Record<string, string>
}

const MAIN_TOOLS = ['ask_user', 'ask_orchestrator', 'next_steps_list', 'list_threads', 'get_thread', 'key_list', 'resource_check']

// The sample projects, in the throwaway profile's own folder, as projects of this profile.
function seedSamples(): Project[] {
  const root = path.join(app.getPath('userData'), 'sample-projects')
  const samples = (samplesJson as unknown as { projects: Sample[] }).projects
  const projects = samples.map((s) => {
    const dir = path.join(root, s.id)
    for (const [rel, text] of Object.entries(s.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), text)
    }
    return { id: `gate-${s.id}`, name: s.name, path: dir }
  })
  updateState((st) => {
    for (const p of projects) if (!st.projects.some((x) => x.id === p.id)) st.projects.push(p)
  })
  return projects.map((p) => getState().projects.find((x) => x.id === p.id) ?? p)
}

// One question to the window (renderer smokeProbe.ts), answered by id.
function probe(win: BrowserWindow, step: 'chat' | 'threads', name?: string, limitMs = 12_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    const timer = setTimeout(() => {
      ipcMain.removeListener('app:smokeProbeResult', on)
      reject(new Error(`the window didn't answer about the ${step === 'chat' ? 'chat' : 'Threads tab'}`))
    }, limitMs)
    const on = (_e: unknown, r: { id?: string; ok?: boolean; detail?: string }) => {
      if (r?.id !== id) return
      clearTimeout(timer)
      ipcMain.removeListener('app:smokeProbeResult', on)
      if (r.ok) resolve(String(r.detail ?? ''))
      else reject(new Error(String(r.detail ?? 'the window said no')))
    }
    ipcMain.on('app:smokeProbeResult', on)
    win.webContents.send('app:smokeProbe', { id, step, name })
  })
}

// A clean environment for a stand-in run: nothing of the owner's accounts or keys.
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/i.test(k)) env[k] = v
  delete env.NODE_ENV
  return { ...env, DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...extra }
}

// The bundled Claude Code program in this build (procOwner.ts finds it the same way once the process
// guard has started; the hidden smoke test may not start it).
function bundledClaudeIn(appPath: string): string | null {
  try {
    const exe = process.platform === 'win32' ? '.exe' : ''
    const file = createRequire(path.join(appPath, 'package.json')).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${exe}`)
    return fs.existsSync(file) ? file : null
  } catch {
    return null
  }
}

async function claudeHelper(project: Project, signal?: AbortSignal): Promise<string> {
  const standIn = await startClaudeStandIn()
  const configDir = fs.mkdtempSync(path.join(app.getPath('userData'), 'gate-claude-'))
  const abort = new AbortController()
  // Out of its time (gateCore.mjs runChecks): Claude Code is ended, never left running beside the next checks.
  const stop = () => abort.abort()
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
  try {
    const program = bundledClaude() ?? bundledClaudeIn(app.getAppPath())
    const options: Options = {
      cwd: project.path,
      env: cleanEnv({ CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: 'sk-ant-api03-stand-in-for-the-safety-check', ANTHROPIC_BASE_URL: standIn.url }),
      model: 'claude-haiku-4-5',
      settingSources: [],
      persistSession: false,
      maxTurns: 4,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      allowedTools: [STAND_IN_TOOL],
      mcpServers: { vibedeck: createSdkMcpServer({ name: 'vibedeck', version: '1.0.0', tools: projectVibedeckTools(project) }) },
      abortController: abort,
      ...(program ? { pathToClaudeCodeExecutable: program } : {})
    }
    // Not asked of the pause gate: this runs only in the hidden smoke test, a throwaway copy of the
    // app with its own gate that no update ever closes, against a stand-in on this PC (no real session).
    // Started owned, as every helper is (procOwner.ts), when the process guard runs.
    // Its project's id and folder, so its steps are judged as that project's (the money block finds the project: S6).
    const owned = ownSession(options, { projectId: project.id, project: project.path, kind: 'worker', label: 'safety check' } as never)
    let result = ''
    for await (const m of query({ prompt: `Reply with the word ${STAND_IN_WORD}.`, options })) {
      owned.output?.(m)
      if (m.type === 'result') result = 'result' in m ? String(m.result ?? '') : `ended: ${m.subtype}`
    }
    if (!result.includes(STAND_IN_WORD)) throw new Error(`Claude Code didn't finish its turn (${result || 'no result'}; ${standIn.seen.requests} request(s))`)
    if (!standIn.seen.toolsOffered.includes(STAND_IN_TOOL)) throw new Error(`Claude Code didn't offer Evani.App's own tools (${standIn.seen.toolsOffered.length} tools offered)`)
    if (!standIn.seen.toolAnswered) throw new Error("Evani.App's tool didn't answer Claude Code")
    return `the bundled Claude Code${program ? '' : ' (the SDK default)'} ran a turn against the stand-in, was offered ${standIn.seen.toolsOffered.filter((t) => t.startsWith('mcp__vibedeck__')).length} of Evani.App's tools and called resource_check ("${standIn.seen.toolAnswered.slice(0, 40)}…")`
  } finally {
    signal?.removeEventListener('abort', stop)
    abort.abort()
    standIn.close()
    rmRetrySync(configDir)
  }
}

async function openAiHelper(project: Project, signal?: AbortSignal): Promise<string | { skipped: string }> {
  const exe = codexProgram()
  if (!exe) return { skipped: "Codex isn't installed on this PC, so no OpenAI helper can start here" }
  const standIn = await startOpenAiStandIn()
  const home = fs.mkdtempSync(path.join(app.getPath('userData'), 'gate-codex-'))
  try {
    const env = codexWorkerEnv(cleanEnv({ OTEL_SDK_DISABLED: 'true' }), { CODEX_HOME: home })
    // Keep the disposable check offline and free of background plugin downloads.
    const provider = standInProvider(standIn.url)
    // Stage 6 T9 (tools.codexRuntime on): OpenAI helpers run on the long-lived runtime, so the check runs one helper turn there.
    if (codexRuntimeOn()) {
      const turn = await appServerTurn({
        signal,
        start: () => spawn(exe, [...provider, 'app-server'], { cwd: project.path, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
        stop: (c) => { if (c.pid && c.exitCode === null) void killTree(c.pid) },
        cwd: project.path, model: 'stand-in', text: `Reply with the word ${STAND_IN_WORD}.`, expect: (reply) => reply.includes(STAND_IN_WORD), timeoutMs: 35_000
      })
      if (!standIn.seen.requests) throw new Error("Codex's runtime never reached the stand-in OpenAI service")
      return `Codex's long-lived runtime (${path.basename(exe)} app-server) ran a helper turn against the stand-in OpenAI service (${standIn.seen.requests} request(s), conversation ${turn.threadId ? 'kept' : 'missing'})`
    }
    const args = ['exec', '--json', '--skip-git-repo-check', '-m', 'stand-in', ...provider, '-']
    const out = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(exe, args, { cwd: project.path, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      // Out of its time: Codex is ended (gateCore.mjs runChecks).
      const end = () => { if (child.pid && child.exitCode === null) void killTree(child.pid) }
      if (signal?.aborted) end()
      else signal?.addEventListener('abort', end, { once: true })
      child.on('close', () => signal?.removeEventListener('abort', end))
      let o = ''
      let e = ''
      child.stdout.on('data', (d) => (o += d))
      child.stderr.on('data', (d) => (e += d))
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, out: o, err: e }))
      child.stdin.end(`Reply with the word ${STAND_IN_WORD}.`)
    })
    if (out.code !== 0) throw new Error(`Codex ended with code ${out.code}: ${out.err.trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? ''}`)
    if (!standIn.seen.requests) throw new Error("Codex never reached the stand-in OpenAI service")
    if (!out.out.includes(STAND_IN_WORD)) throw new Error("Codex's turn didn't carry the stand-in's answer")
    return `Codex (${path.basename(exe)}) ran a turn against the stand-in OpenAI service (${standIn.seen.requests} request(s))`
  } finally {
    standIn.close()
    rmRetrySync(home)
  }
}

async function tools(project: Project): Promise<string> {
  const list = projectVibedeckTools(project)
  const names = list.map((t) => t.name)
  const missing = MAIN_TOOLS.filter((n) => !names.includes(n))
  if (missing.length) throw new Error(`the main tools are missing: ${missing.join(', ')}`)
  const call = async (name: string) => {
    const t = list.find((x) => x.name === name)!
    const r = (await t.handler({} as never, {} as never)) as { content?: { text?: string }[]; isError?: boolean }
    const text = (r?.content ?? []).map((c) => c?.text ?? '').join(' ').trim()
    if (r?.isError || !text) throw new Error(`${name} didn't answer (${text.slice(0, 120) || 'nothing'})`)
    return text
  }
  await call('resource_check')
  await call('next_steps_list')
  return `${names.length} tools, the main ${MAIN_TOOLS.length} among them; resource_check and next_steps_list answered`
}

function updaterScript(): string | null {
  const candidates = [path.join(app.getAppPath(), 'resources', 'updater', 'shell-updater.mjs'), path.join(app.getAppPath(), 'rust-shell', 'scripts', 'shell-updater.mjs')]
  return candidates.find((f) => fs.existsSync(f)) ?? null
}

function runNode(script: string, args: string[], signal?: AbortSignal): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    // Out of its time: the dry run is ended (gateCore.mjs runChecks).
    const end = () => { if (child.pid && child.exitCode === null) void killTree(child.pid) }
    if (signal?.aborted) end()
    else signal?.addEventListener('abort', end, { once: true })
    child.on('close', () => signal?.removeEventListener('abort', end))
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('error', (e) => resolve({ code: null, out: e.message }))
    child.on('close', (code) => resolve({ code, out }))
  })
}

async function restartUpdate(_signal?: AbortSignal): Promise<string> {
  const root = app.getAppPath()
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (pkg.name !== 'evani-community' || pkg.scripts.update || updaterScript() || fs.existsSync(path.join(root, 'scripts', 'updater.mjs'))) throw Error('Unexpected release updater in the community client.')
  for (const file of ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', 'docs/development.md']) {
    if (!fs.statSync(path.join(root, file)).size) throw Error('Missing community update file: ' + file)
  }
  return 'Source update instructions present, all three rebuilt entry points present, official installer updates disabled.'
}

function gameEngine(): string {
  const pin = appEnginePin()
  const status = enginePackStatus()
  const packs = enginePacks()
  if (status.phase === 'damaged') throw new Error(`the engine's files are damaged (${status.version})`)
  return pin ? `this build carries engine ${pin.version}; ${packs.length} pack(s) installed in this profile; state ${status.phase}` : `this build carries no engine pin (plainly not installed); state ${status.phase}`
}

function switches(): string {
  const s = flagsSummary()
  const safe = resolveAll({ safeMode: true, owner: {}, autoOff: {}, signed: null })
  if (safe.some((f) => f.mode !== 'off')) throw new Error('safe mode left a switch on')
  // As shipped: every switch and who set it (this goes into the update's report).
  const used = s.states.filter((f) => f.mode !== 'off').map((f) => `${f.name} ${f.mode} (${f.source})`)
  return `${s.states.length} switches read, ${used.length ? used.join(', ') : 'all off'} (signed file: ${s.signed || 'none'}); safe mode turns them all off`
}

// Stage 6 T11: the conformance smoke (conformanceSmoke.ts). Its records go into the results file (`conformance`), which the
// updater keeps in the data folder. EVANI_SMOKE_BREAK=1 (the hidden test copy only) breaks the stand-in's calls on purpose, to
// prove the check fails.
async function conformance(project: Project, out: { records: ConformanceRecord[] }, deadline: number, signal: AbortSignal): Promise<string | { skipped: string }> {
  const mode = smokeGateMode()
  if (mode === 'off') return { skipped: 'switched off (tools.conformanceGate)' }
  const program = bundledClaude() ?? bundledClaudeIn(app.getAppPath())
  // Each Claude Code conversation inside 12 s (2–10 s measured on a busy PC); the OpenAI helper's (Stage 6 T11b, when Codex is
  // installed) inside 40 s (14–18 s measured on a quiet PC, 45–75 s with the CPU at 65 %: most of it Codex's own start). All
  // inside the check's own deadline: an engine that can't finish in the time left is skipped with its reason.
  const r = await runConformanceSmoke(project, mode, { program, limitMs: 12_000, codexLimitMs: 40_000, deadline, signal, broken: process.env.EVANI_SMOKE_BREAK === '1' })
  out.records = r.records
  try {
    saveConformanceRecords(r.records)
  } catch {
    // The results file still carries them.
  }
  if (r.counted.length) throw new Error(`the conformance smoke failed on ${r.counted.map((x) => x.engine).join(', ')}: ${r.detail}`)
  return `${mode === 'shadow' ? 'shadow: ' : ''}${r.detail}`
}

export async function runSafetyGate(d: GateDeps): Promise<GateResults> {
  const list = parseCheckList(checkListJson)
  let samples: Project[] = []
  const win = () => {
    const w = d.win()
    if (!w || w.isDestroyed()) throw new Error('the window has gone')
    return w
  }
  const impls: Record<string, CheckFn> = {
    start: async () => d.startDetail,
    chat: async () => {
      samples = seedSamples()
      const seen: string[] = []
      for (const p of samples) {
        updateState((s) => {
          s.selectedProjectId = p.id
          s.lastActiveProjectId = p.id
          s.selectedWebChatId = null
        })
        d.notifyState()
        seen.push(await probe(win(), 'chat', p.name))
      }
      return `${samples.length} sample projects: ${seen.join('; ')}`
    },
    'threads-tab': async () => probe(win(), 'threads'),
    'helper-claude': async (signal) => claudeHelper(samples.find((p) => p.id.endsWith('code')) ?? samples[0] ?? seedSamples()[0], signal),
    'helper-openai': async (signal) => openAiHelper(samples.find((p) => p.id.endsWith('code')) ?? samples[0] ?? seedSamples()[0], signal),
    tools: async () => tools(samples[0] ?? seedSamples()[0]),
    'phone-link': async () => remotePhoneProbe(),
    'restart-update': async (signal) => restartUpdate(signal),
    'game-engine': async () => gameEngine(),
    switches: async () => switches(),
    conformance: async (signal) => {
      // Its own deadline: the time runChecks gives it (its timeout, or what is left of the list's budget), less a margin to tidy up.
      const own = list.checks.find((c) => c.id === 'conformance')?.timeoutMs ?? 45_000
      const deadline = Math.min(Date.now() + own, gateStarted + list.budgetMs) - 1_500
      return conformance(samples.find((p) => p.id.endsWith('code')) ?? samples[0] ?? seedSamples()[0], smoke, deadline, signal)
    }
  }
  const smoke: { records: ConformanceRecord[] } = { records: [] }
  const gateStarted = Date.now()
  const results = await runChecks(list, impls)
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), GATE_FILE), JSON.stringify(smoke.records.length ? { ...results, conformance: smoke.records } : results, null, 2))
  } catch {
    // The updater then reads the results from the smoke log.
  }
  return results
}
