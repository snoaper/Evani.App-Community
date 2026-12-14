// First-time setup in the main process (the rules: src/shared/firstRun.ts; the screens:
// src/renderer/src/components/FirstRun.tsx). Saves where setup is in
// <userData>/first-run.json after every step, runs the update step (the download
// updater, appUpdate.ts), connects Claude and ChatGPT through the usual sign-ins
// (accounts.ts, providerAccounts.ts) and installs the program each connected AI
// needs (cliToolsCore.ts).
//
// On only for a real start of an installed or source copy, never for the
// side-by-side copy or a headless test copy, unless EVANI_FIRST_RUN=on (the
// headless checks, scripts/first-run-check.mjs). A headless copy can also be given
// a made-up world with EVANI_FIRST_RUN_FAKE (JSON, below): no real update, sign-in
// or install then happens; its state is kept in <userData>/first-run-fake.json.

import { app, BrowserWindow } from 'electron'
import os from 'node:os'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  FIRST_RUN_FILE,
  advance,
  checkProjectsFolder,
  isExistingUser,
  parseFirstRun,
  projectsChosen,
  restartFirstRun,
  resumeFirstRun,
  skipAi,
  toolsFor,
  updateFinished,
  type AiProvider,
  type FolderRules,
  type FirstRunFacts,
  type FirstRunState,
  type FirstRunStep,
  type FirstRunView,
  type ToolStatus,
  type UpdateProgress
} from '../shared/firstRun'
import { userProjects } from '../shared/assistant'
import { headless } from './health'
import { isSideBySide } from './sideBySide'
import { isNewer } from './appUpdateCore'
import { runUpdateStep, type UpdaterView, type UpdateStepDeps } from './firstRunUpdateCore'
import { ensureTool, installTool, installedLocations, type RunResult, type ToolDeps } from './cliToolsCore'
import { killTree } from './killTree'
import { cliPathFirstRunChanged, runCliPathSetup } from './cliPathSetup'
import { forgetCli } from './cliPathLive'

// ---- On or off, and the made-up world for headless checks ----

const wanted = process.env.EVANI_FIRST_RUN === 'on'
// Windows only for now; a headless test copy only when asked.
export const firstRunOn = headless ? wanted : process.platform === 'win32' && !isSideBySide()

interface FakeConfig {
  update?: 'latest' | 'offline' | 'slow' | 'available' | 'fail-install' | 'off'
  tools?: Partial<Record<AiProvider, 'ready' | 'missing' | 'fail'>>
  signIn?: 'ok' | 'fail'
  // What the folder picker "returns" in a headless check (nothing opens).
  // One folder, or a list handed out one per pick (the last one repeats).
  pickFolder?: string | string[]
  version?: string
}
const fake: FakeConfig | null = (() => {
  if (!headless || !process.env.EVANI_FIRST_RUN_FAKE) return null
  try {
    return JSON.parse(process.env.EVANI_FIRST_RUN_FAKE) as FakeConfig
  } catch {
    return {}
  }
})()
interface FakeWorld {
  evaniSignedIn: boolean
  linked: Record<AiProvider, boolean>
  installed: Record<AiProvider, boolean>
}
const fakeFile = () => path.join(app.getPath('userData'), 'first-run-fake.json')
function fakeWorld(): FakeWorld {
  try {
    return JSON.parse(fs.readFileSync(fakeFile(), 'utf8')) as FakeWorld
  } catch {
    const t = fake?.tools ?? {}
    return { evaniSignedIn: false, linked: { claude: false, openai: false }, installed: { claude: t.claude === 'ready', openai: t.openai === 'ready' } }
  }
}
function saveFake(w: FakeWorld): void {
  fs.writeFileSync(fakeFile(), JSON.stringify(w))
}

const version = (): string => fake?.version || app.getVersion()

// ---- The saved state ----

// Settings saved before this start: someone already used Evani.App here (read once, at load,
// before anything of this start could write them).
export const settingsExisted = (() => {
  try {
    return fs.existsSync(path.join(app.getPath('userData'), 'settings.json'))
  } catch {
    return true
  }
})()

const file = () => path.join(app.getPath('userData'), FIRST_RUN_FILE)
let state: FirstRunState | null = null
let getUserProjects: () => number = () => 0

function save(next: FirstRunState): FirstRunState {
  state = next
  try {
    const f = file()
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2))
    fs.renameSync(`${f}.tmp`, f)
  } catch (e) {
    console.error(`[first-run] couldn't save: ${(e as Error).message}`)
  }
  return next
}

function load(): FirstRunState | null {
  if (!firstRunOn) return null
  if (state) return state
  let saved: FirstRunState | null = null
  try {
    saved = parseFirstRun(JSON.parse(fs.readFileSync(file(), 'utf8')))
  } catch {
    saved = null
  }
  const existingUser = !saved && isExistingUser({ settingsExisted, userProjects: getUserProjects() })
  const next = resumeFirstRun(saved, { existingUser, version: version(), now: Date.now(), newer: isNewer })
  if (!saved || JSON.stringify(saved) !== JSON.stringify(next)) save(next)
  else state = next
  if (!saved) console.log(`[first-run] ${next.at === 'done' ? 'this computer already used Evani.App: no setup' : 'first start: setup begins'}`)
  return state
}

// ---- Telling the window ----

function send(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, ...args)
}

async function changed(): Promise<FirstRunView> {
  const v = await view()
  send('firstRun:changed', v)
  // Setup may have stopped covering the app: the command-tools note may show now (cliPathSetup.ts).
  cliPathFirstRunChanged()
  return v
}

// First-time setup is still under way on this computer (install time, for cliPathSetup.ts).
export function firstRunUnderWay(): boolean {
  const s = load()
  return !!s && s.at !== 'done'
}

// ---- What the window needs to know (facts) ----

interface Outside {
  evani(): Promise<{ signedIn: boolean; name?: string }>
  evaniSignIn(createAccount: boolean): Promise<{ ok: boolean; error?: string }>
  evaniCancel(): void
  claudeSignedIn(): Promise<{ signedIn: boolean; as?: string }>
  claudeSignIn(): void
  claudeCancel(): void
  openaiLinked(): { linked: boolean; as?: string }
  customLinked?(): { linked: boolean; name?: string }
  openaiSignIn(): string // the sign-in's account id
  openaiCancel(id: string): void
  projectsRoot(): string
  setProjectsRoot(folder: string): void
  pickFolder(defaultPath: string): Promise<string | null>
  claudeProgram(): string | null
  codexProgram(): string | null
  forgetCodex(): void
  updater: { view(): UpdaterView; check(): Promise<void>; watch(fn: () => void): () => void; install(): Promise<void> }
}
let outside: Outside | null = null

let claudeCache: { at: number; value: { signedIn: boolean; as?: string } } | null = null

async function facts(fresh = false): Promise<FirstRunFacts> {
  if (fake) {
    const w = fakeWorld()
    return { evaniSignedIn: w.evaniSignedIn, evaniName: w.evaniSignedIn ? 'Test Person' : undefined, linked: { ...w.linked }, linkedAs: { ...(w.linked.claude ? { claude: 'test@example.com' } : {}), ...(w.linked.openai ? { openai: 'ChatGPT' } : {}) }, version: version(), projectsRoot: outside?.projectsRoot() ?? '' }
  }
  const o = outside
  if (!o) return { evaniSignedIn: false, linked: { claude: false, openai: false }, linkedAs: {}, version: version(), projectsRoot: '' }
  const evani = await o.evani().catch(() => ({ signedIn: false }) as { signedIn: boolean; name?: string })
  let claude = { signedIn: false } as { signedIn: boolean; as?: string }
  const at = state?.at
  // Claude Code is asked only on the steps that need it (it takes a moment).
  // Done: only while the "connect an AI" reminder may be up, or when asked fresh (the Connect
  // panel, opened from "Connect Claude" by someone who has only ChatGPT: FirstRunReminder.tsx).
  if (fresh || at === 'ai' || at === 'tools' || at === 'tutorial' || (at === 'done' && state?.aiSkipped)) {
    if (!fresh && claudeCache && Date.now() - claudeCache.at < 20_000) claude = claudeCache.value
    else if (o.claudeProgram()) {
      claude = await o.claudeSignedIn().catch(() => ({ signedIn: false }))
      claudeCache = { at: Date.now(), value: claude }
    }
  }
  const openai = o.openaiLinked()
  const custom = o.customLinked?.()
  return {
    evaniSignedIn: evani.signedIn,
    evaniName: evani.name,
    linked: { claude: claude.signedIn, openai: openai.linked, ...(custom?.linked ? { custom: true } : {}) },
    ...(custom?.name ? { customName: custom.name } : {}),
    linkedAs: { ...(claude.as ? { claude: claude.as } : {}), ...(openai.as ? { openai: openai.as } : {}) },
    version: version(),
    projectsRoot: o.projectsRoot()
  }
}

export async function view(fresh = false): Promise<FirstRunView> {
  const s = load()
  return { state: s, facts: await facts(fresh) }
}

// ---- Steps ----

async function advanceFrom(from: FirstRunStep): Promise<FirstRunView> {
  const s = load()
  if (!s || s.at !== from) return view()
  // The sign-in step needs a sign-in; the AI step needs a connected AI (or Skip for now).
  if (from === 'evani' && !(await facts()).evaniSignedIn) throw new Error('Sign in to your Evani account first.')
  if (from === 'ai') {
    const f = await facts(true)
      if (!f.linked.claude && !f.linked.openai && !f.linked.custom) throw new Error('Connect a local/cloud model, Claude or ChatGPT first, or press Skip for now.')
  }
  save(advance(s, from, Date.now()))
  console.log(`[first-run] ${from} done: now ${state!.at}`)
  return changed()
}

// ---- The projects folder step ----

// Places no project may live in: Windows, Program Files, ProgramData, this app's own data.
export function folderRules(env: NodeJS.ProcessEnv = process.env, windows = process.platform === 'win32'): FolderRules {
  const dirs = (...names: string[]) => names.map((n) => env[n]).filter((x): x is string => !!x)
  const userData = (() => {
    try {
      return [app.getPath('userData'), app.getPath('appData') + (windows ? '\\Evani.App' : '/Evani.App'), app.getPath('appData') + (windows ? '\\VibeDeck' : '/VibeDeck')]
    } catch {
      return []
    }
  })()
  return {
    windows,
    protectedFolders: windows
      ? [...dirs('SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'), ...userData, ...(env.LOCALAPPDATA ? [env.LOCALAPPDATA + '\\Evani.App', env.LOCALAPPDATA + '\\Evani.App Beta'] : [])]
      : ['/bin', '/boot', '/dev', '/etc', '/lib', '/proc', '/sbin', '/sys', '/usr', '/var', '/System', '/Library', '/Applications', ...userData],
    notThemselves: windows ? [...dirs('USERPROFILE', 'HOMEDRIVE'), (env.SystemDrive || 'C:') + '\\Users'] : [os.homedir(), '/home', '/Users']
  }
}

// Looks at the chosen folder, makes it if missing and proves it can be written to.
export function prepareProjectsFolder(raw: string, rules: FolderRules = folderRules()): { ok: true; folder: string; created: boolean } | { ok: false; problem: string } {
  const c = checkProjectsFolder(raw, rules)
  if (!c.ok) return c
  const folder = c.folder
  let created = false
  try {
    if (fs.existsSync(folder)) {
      if (!fs.statSync(folder).isDirectory()) return { ok: false, problem: 'That’s a file, not a folder. Pick a folder.' }
    } else {
      fs.mkdirSync(folder, { recursive: true })
      created = true
    }
    const probe = path.join(folder, `.evani-write-test-${process.pid}`)
    fs.writeFileSync(probe, 'ok')
    fs.rmSync(probe, { force: true })
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return {
      ok: false,
      problem: code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'Evani.App can’t save files in that folder. Pick another one, like a folder in Documents.' : `That folder couldn’t be set up (${(e as Error).message}). Pick another one.`
    }
  }
  return { ok: true, folder, created }
}

// "Continue" on the projects step with the folder shown: checked, made, saved in settings, then on.
async function useProjectsFolder(raw: string): Promise<{ ok: boolean; problem?: string; view?: FirstRunView }> {
  const s = load()
  if (!s || s.at !== 'projects') return { ok: false, problem: 'This step is already done.' }
  const r = prepareProjectsFolder(raw)
  if (!r.ok) return { ok: false, problem: r.problem }
  outside?.setProjectsRoot(r.folder)
  save(projectsChosen(s, r.folder, Date.now()))
  console.log(`[first-run] projects folder set${r.created ? ' (made)' : ''}; now ${state!.at}`)
  return { ok: true, view: await changed() }
}

let fakePicks = 0
async function pickProjectsFolder(current: string): Promise<string | null> {
  if (fake) {
    const p = fake.pickFolder
    if (Array.isArray(p)) return p[Math.min(fakePicks++, p.length - 1)] ?? null
    return p ?? null
  }
  return outside ? outside.pickFolder(current || outside.projectsRoot()) : null
}

// ---- The update step ----

let updating: Promise<FirstRunView> | null = null

function fakeUpdater(): Outside['updater'] {
  const mode = fake?.update ?? 'latest'
  let s: UpdaterView = { phase: mode === 'off' ? 'off' : 'idle', current: version() }
  const watchers = new Set<() => void>()
  const tell = () => watchers.forEach((w) => w())
  const set = (n: Partial<UpdaterView>) => {
    s = { ...s, ...n }
    tell()
  }
  return {
    view: () => s,
    watch: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
    check: async () => {
      set({ phase: 'checking' })
      if (mode === 'slow') return new Promise<void>(() => {})
      await new Promise((r) => setTimeout(r, 700))
      if (mode === 'offline') return set({ phase: 'idle', quiet: 'offline' })
      if (mode === 'latest') return set({ phase: 'idle' })
      const to = bump(version())
      set({ phase: 'downloading', version: to, percent: 0 })
      for (let p = 4; p <= 100; p += 4) {
        await new Promise((r) => setTimeout(r, 250))
        set({ percent: p })
      }
      set({ phase: 'ready', version: to, percent: 100 })
    },
    install: async () => {
      if (mode === 'fail-install') throw new Error('the installer couldn’t start')
      fs.writeFileSync(path.join(app.getPath('userData'), 'first-run-fake-installed.json'), JSON.stringify({ to: s.version, at: Date.now() }))
    }
  }
}
const bump = (v: string) => v.replace(/(\d+)$/, (n) => String(Number(n) + 1))

let lastProgress: UpdateProgress | null = null
export const updateProgressNow = () => lastProgress

function runUpdate(): Promise<FirstRunView> {
  if (updating) return updating
  const s = load()
  if (!s || s.at !== 'update') return view()
  const u = fake ? fakeUpdater() : outside?.updater
  if (!u) return view()
  const deps: UpdateStepDeps = {
    view: u.view,
    check: u.check,
    subscribe: u.watch,
    install: u.install,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    now: () => Date.now(),
    ...(fake?.update === 'slow' ? { checkTimeoutMs: 2500 } : {})
  }
  updating = (async () => {
    // The download updater has been started (or found off) first: "not started" isn't "off".
    if (!fake) await Promise.race([updaterReady, new Promise((r) => setTimeout(r, 20_000))])
    // A note from an earlier try goes while this one runs.
    if (state?.update?.note || state?.update?.result) save({ ...state!, update: {} })
    const outcome = await runUpdateStep(deps, (p) => {
      lastProgress = p
      send('firstRun:update', p)
    })
    const now = Date.now()
    if ('installing' in outcome) {
      console.log(`[first-run] installing ${outcome.installing.to}; setup carries on after the restart`)
      save(updateFinished(load()!, { installing: outcome.installing, at: now }, now))
      // Still here a while later: the update didn't take over. Say so, and let setup go on.
      setTimeout(() => {
        const cur = load()
        if (!cur?.update?.installing) return
        save(resumeFirstRun(cur, { existingUser: false, version: version(), now: Date.now(), newer: isNewer }))
        lastProgress = { phase: 'finished', result: 'failed', note: state!.update?.note }
        send('firstRun:update', lastProgress)
        void changed()
      }, fake ? 4000 : 90_000).unref?.()
    } else {
      console.log(`[first-run] update step: ${outcome.result}`)
      save(updateFinished(load()!, outcome, now))
    }
    return changed()
  })().finally(() => {
    updating = null
  })
  return updating
}

// Carry on without the update (after no connection or a failure).
async function skipUpdate(): Promise<FirstRunView> {
  const s = load()
  if (!s || s.at !== 'update' || updating) return view()
  save(advance(s, 'update', Date.now()))
  return changed()
}

// ---- Evani sign-in ----

async function evaniSignIn(createAccount: boolean): Promise<{ ok: boolean; error?: string }> {
  if (fake) {
    await new Promise((r) => setTimeout(r, 800))
    if (fake.signIn === 'fail') return { ok: false, error: 'Sign-in didn’t finish. Try again.' }
    saveFake({ ...fakeWorld(), evaniSignedIn: true })
    void changed()
    return { ok: true }
  }
  if (!outside) return { ok: false, error: 'Not ready yet. Try again in a moment.' }
  const r = await outside.evaniSignIn(createAccount)
  void changed()
  return r
}

// ---- Connecting an AI, and its program ----

const toolRuns = new Map<AiProvider, Promise<ToolStatus>>()
const lastTool = new Map<AiProvider, ToolStatus>()
const fakeLogins = new Map<AiProvider, NodeJS.Timeout>()

function toolUpdate(s: ToolStatus): void {
  lastTool.set(s.provider, s)
  send('firstRun:tool', s)
}

function runProgram(file: string, args: string[], opts: { env?: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void }): Promise<RunResult> {
  return new Promise((resolve) => {
    // An npm-installed program is a .cmd, which runs through cmd.exe.
    const viaCmd = /\.(cmd|bat)$/i.test(file)
    const exe = viaCmd ? process.env.ComSpec || 'cmd.exe' : file
    const argv = viaCmd ? ['/d', '/c', file, ...args] : args
    let output = ''
    let pending = ''
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(exe, argv, { env: { ...process.env, ...(opts.env ?? {}) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: null, output: (e as Error).message })
      return
    }
    const onData = (d: Buffer) => {
      const text = d.toString('utf8')
      output = (output + text).slice(-20_000)
      pending += text
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const l of lines) opts.onLine?.(l)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    const timer = setTimeout(() => {
      timedOut = true
      void killTree(child.pid)
    }, opts.timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, output: `${output}\n${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (pending) opts.onLine?.(pending)
      resolve({ code, output, timedOut })
    })
  })
}

function toolDeps(): ToolDeps {
  if (fake) {
    return {
      find: (p) => (fakeWorld().installed[p] ? `C:\\fake\\${p === 'claude' ? 'claude' : 'codex'}.exe` : null),
      run: async (file, args, opts) => {
        if (args[0] === '--version') return { code: 0, output: file.includes('claude') ? '2.1.40 (Claude Code)' : 'codex-cli 0.52.0' }
        const provider: AiProvider = args.join(' ').includes('claude.ai') ? 'claude' : 'openai'
        const lines = provider === 'claude' ? ['Setting up Claude Code...', 'Installing Claude Code native build latest...', '✔ Claude Code successfully installed!'] : ['Installing Codex CLI', 'Downloading Codex CLI 0.52.0', 'Codex CLI 0.52.0 installed successfully.']
        for (const l of lines) {
          await new Promise((r) => setTimeout(r, 1500))
          opts.onLine?.(l)
        }
        if (fake.tools?.[provider] === 'fail') return { code: 1, output: 'Invoke-RestMethod : Unable to connect to the remote server' }
        saveFake({ ...fakeWorld(), installed: { ...fakeWorld().installed, [provider]: true } })
        return { code: 0, output: lines.join('\n') }
      },
      now: () => Date.now()
    }
  }
  return {
    find: (p) => {
      const o = outside
      const found = p === 'claude' ? o?.claudeProgram() : o?.codexProgram()
      if (found) return found
      return installedLocations(p, process.env).find((f) => fs.existsSync(f)) ?? null
    },
    run: runProgram,
    addToPath: (dir) => {
      const parts = (process.env.PATH || '').split(path.delimiter)
      if (!parts.some((x) => x.toLowerCase() === dir.toLowerCase())) process.env.PATH = [dir, ...parts].join(path.delimiter)
    },
    forget: (p) => {
      if (p === 'openai') outside?.forgetCodex()
      forgetCli(p === 'openai' ? 'codex' : 'claude')
    },
    now: () => Date.now(),
    systemRoot: process.env.SystemRoot
  }
}

function ensure(provider: AiProvider): Promise<ToolStatus> {
  const running = toolRuns.get(provider)
  if (running) return running
  const run = ensureTool(toolDeps(), provider, toolUpdate)
    .then((s) => {
      // Still installing Evani.App: a tool found or just installed that new terminal windows can't
      // find yet gets its folder added to the person's own PATH, with a short note (cliPathSetup.ts).
      // In the background: the tools step never waits for it.
      if (s.phase === 'ready' && firstRunUnderWay()) void runCliPathSetup(`first-time setup found ${provider === 'claude' ? 'Claude Code' : 'Codex'}`)
      return s
    })
    .finally(() => toolRuns.delete(provider))
  toolRuns.set(provider, run)
  return run
}

// Settings › Refresh models on an OpenAI account, when this computer's Codex is out of date: OpenAI's
// own installer again, which puts the newest version beside the old one and switches over at the
// end, so running Codex work keeps going (the owner, 2026-11-25: "updates can be automated";
// codexModelsRefreshCore.ts). One run at a time, shared with first-time setup's.
// `progress`: each plain installer line, for the account's card while it runs.
export function updateCodex(progress?: (line: string) => void): Promise<ToolStatus> {
  const running = toolRuns.get('openai')
  if (running) return running
  const update = (s: ToolStatus): void => {
    toolUpdate(s)
    if (s.phase === 'installing' && s.line) progress?.(s.line)
  }
  const run = installTool(toolDeps(), 'openai', update).finally(() => toolRuns.delete('openai'))
  toolRuns.set('openai', run)
  return run
}

// "Connect" on the AI step: the program first (installed if missing), then the
// provider's own sign-in in the browser. Progress comes as firstRun:tool and the
// usual accounts:login / providers:login (or firstRun:login in the made-up world).
async function connect(provider: AiProvider): Promise<{ ok: boolean; error?: string }> {
  const tool = await ensure(provider)
  if (tool.phase !== 'ready') return { ok: false, error: tool.error }
  if (fake) {
    clearTimeout(fakeLogins.get(provider))
    send('firstRun:login', { provider, phase: 'waiting', message: 'Finish signing in on the page that opened in your browser.' })
    fakeLogins.set(
      provider,
      setTimeout(() => {
        fakeLogins.delete(provider)
        if (fake.signIn === 'fail') {
          send('firstRun:login', { provider, phase: 'failed', message: 'Sign-in didn’t finish. Try again.' })
          return
        }
        saveFake({ ...fakeWorld(), linked: { ...fakeWorld().linked, [provider]: true } })
        send('firstRun:login', { provider, phase: 'done', message: 'Signed in.' })
        void changed()
      }, 1500)
    )
    return { ok: true }
  }
  const o = outside
  if (!o) return { ok: false, error: 'Not ready yet. Try again in a moment.' }
  try {
    if (provider === 'claude') {
      const now = await o.claudeSignedIn().catch(() => ({ signedIn: false }))
      claudeCache = { at: Date.now(), value: now }
      if (now.signedIn) {
        void changed()
        return { ok: true }
      }
      o.claudeSignIn()
    } else {
      if (o.openaiLinked().linked) {
        void changed()
        return { ok: true }
      }
      openaiLogin = o.openaiSignIn()
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}
let openaiLogin: string | null = null

function cancelConnect(provider: AiProvider): void {
  if (fake) {
    clearTimeout(fakeLogins.get(provider))
    fakeLogins.delete(provider)
    send('firstRun:login', { provider, phase: 'cancelled', message: 'Sign-in cancelled.' })
    return
  }
  if (provider === 'claude') outside?.claudeCancel()
  else if (openaiLogin) outside?.openaiCancel(openaiLogin)
}

// The tools step: each connected AI's program, found or installed, and checked.
async function tools(): Promise<ToolStatus[]> {
  const f = await facts(true)
  const out: ToolStatus[] = []
  for (const p of toolsFor(f.linked)) out.push(await ensure(p))
  return out
}

// ---- Wiring ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerFirstRunHandlers(handle: Handle, o: Outside & { userProjects: () => number }): void {
  outside = o
  getUserProjects = o.userProjects
  handle('firstRun:view', (fresh?: boolean) => view(fresh === true))
  handle('firstRun:advance', (from: FirstRunStep) => advanceFrom(from))
  handle('firstRun:runUpdate', () => runUpdate())
  handle('firstRun:updateProgress', () => lastProgress)
  handle('firstRun:skipUpdate', () => skipUpdate())
  handle('firstRun:projectsUse', (folder: string) => useProjectsFolder(String(folder ?? '')))
  handle('firstRun:projectsCheck', (folder: string) => {
    const c = checkProjectsFolder(String(folder ?? ''), folderRules())
    return c.ok ? { ok: true } : { ok: false, problem: c.problem }
  })
  handle('firstRun:projectsPick', (current: string) => pickProjectsFolder(String(current ?? '')))
  handle('firstRun:evaniSignIn', (createAccount?: boolean) => evaniSignIn(createAccount === true))
  handle('firstRun:evaniCancel', () => (fake ? undefined : o.evaniCancel()))
  handle('firstRun:connect', (provider: AiProvider) => connect(provider === 'openai' ? 'openai' : 'claude'))
  handle('firstRun:cancelConnect', (provider: AiProvider) => cancelConnect(provider === 'openai' ? 'openai' : 'claude'))
  handle('firstRun:toolStatus', () => [...lastTool.values()])
  handle('firstRun:tools', () => tools())
  handle('firstRun:skipAi', async () => {
    const s = load()
    if (s) save(skipAi(s, Date.now()))
    return changed()
  })
  handle('firstRun:restart', async () => {
    if (!firstRunOn) throw new Error('First-time setup is off for this copy of Evani.App.')
    save(restartFirstRun(Date.now()))
    lastProgress = null
    lastTool.clear()
    console.log('[first-run] started again from Settings')
    return changed()
  })
}

// Something outside changed (an Evani sign-in, an account connected): tell the window.
export function firstRunFactsChanged(): void {
  if (!firstRunOn || !state || state.at === 'done') return
  claudeCache = null
  void changed()
}

// For the updater wiring in index.ts: the update step waits until the download
// updater has been started (or found off), so it never mistakes "not started yet" for "off".
let markReady: () => void = () => {}
export const updaterReady = new Promise<void>((r) => (markReady = r))
export const firstRunUpdaterDecided = (): void => markReady()
