// Google's Antigravity CLI (agy) in the main process: the setup screen's and Settings' Google row
// (components/GoogleSetup.tsx). The rules: src/shared/googleAgy.ts; the work: googleAgyCore.ts.
//
// Channels: google:status (the last check, or a first one), google:check, google:install (Google's
// installer: only from the person's own Install click, after the row has said what it downloads and
// from where), google:signIn / google:cancelSignIn (agy's own browser sign-in), google:signInWindow
// (the fallback: agy's own screen in a window, for the person to sign in there), google:openLoginPage
// (the Google sign-in page agy itself printed, during a sign-in: never an address from the window).
// Each change goes to the window as google:changed. Every start of agy passes verifiedAgy first.
//
// A headless test copy can be given a fake agy with EVANI_AGY_FAKE (a .mjs file, run by Node); a
// real start never takes another program (SAFE-53).

import { shell } from 'electron'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow } from 'electron'
import type { AgyStatus, AgyRun } from '../shared/googleAgy'
import { checkAgy, installAgy, signInAgy, agyTerminalSignIn, verifiedAgy, agyEnv, windowsIdentity, macIdentity, type AgyDeps, type AgyIdentity, type AgyLogin, type AgyLoginDeps } from './googleAgyCore'
import { headless } from './health'
import { killTree } from './killTree'
import { findProject, updateState } from './store'

const fakeAgy = headless && process.env.EVANI_AGY_FAKE ? path.resolve(process.env.EVANI_AGY_FAKE) : null
const viaNode = (file: string) => !!fakeAgy && file === fakeAgy

// How a verified agy is started: itself, or (a headless test copy's stand-in) the .mjs run by Node.
export function agyLaunch(file: string, args: string[], env: Record<string, string>): { exe: string; argv: string[]; env: Record<string, string> } {
  return viaNode(file) ? { exe: process.execPath, argv: [file, ...args], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } } : { exe: file, argv: args, env }
}

function run(file: string, args: string[], opts: { env: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void; cwd?: string; signal?: AbortSignal }): Promise<AgyRun> {
  return new Promise((resolve) => {
    const { exe, argv, env } = agyLaunch(file, args, opts.env)
    let stdout = ''
    let stderr = ''
    let pending = ''
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      // stdin closed (agy issue #76: an idle stdin pipe could hang it); never a shell.
      child = spawn(exe, argv, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(opts.cwd ? { cwd: opts.cwd } : {}) })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: (e as Error).message })
      return
    }
    child.stdout?.on('data', (d: Buffer) => {
      const t = d.toString('utf8')
      stdout = (stdout + t).slice(-200_000)
      pending += t
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const l of lines) opts.onLine?.(l)
    })
    child.stderr?.on('data', (d: Buffer) => {
      const t = d.toString('utf8')
      stderr = (stderr + t).slice(-20_000)
      for (const l of t.split(/\r?\n/)) if (l.trim()) opts.onLine?.(l)
    })
    const timer = setTimeout(() => {
      timedOut = true
      void killTree(child.pid)
    }, opts.timeoutMs)
    opts.signal?.addEventListener('abort', () => void killTree(child.pid), { once: true })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}\n${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (pending) opts.onLine?.(pending)
      resolve({ code: timedOut ? null : code, stdout, stderr, timedOut })
    })
  })
}

// Who signed agy, read by the computer itself: Windows (Get-AuthenticodeSignature: its status and the
// signer) or macOS (codesign: verified, and Google's team). Only 'google' runs (verifiedAgy).
async function identity(file: string): Promise<AgyIdentity> {
  if (viaNode(file)) return 'unknown'
  // Windows PowerShell's own check, with no profile or module of the person's (googleAgyCore.ts windowsSignatureRun).
  if (process.platform === 'win32') return windowsIdentity(run, process.env.SystemRoot || 'C:\\Windows', file)
  // macOS checks it against Google's Developer ID requirement (googleAgyCore.ts macVerifyArgs).
  if (process.platform === 'darwin') return macIdentity(run, file)
  return 'unknown'
}

// The program's content, every byte read (googleAgyCore.ts agyIdentity keys the remembered check by it).
function fingerprint(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    const h = createHash('sha256')
    let size = 0
    const s = fs.createReadStream(file)
    s.on('data', (b: Buffer | string) => {
      size += b.length
      h.update(b)
    })
    s.on('error', () => resolve(null))
    s.on('end', () => resolve(`${size}:${h.digest('hex')}`))
  })
}

export function agyDeps(): AgyDeps {
  return {
    platform: process.platform,
    env: process.env,
    exists: (f) => {
      try {
        return fs.statSync(f).isFile()
      } catch {
        return false
      }
    },
    run,
    identity,
    fingerprint,
    addToPath: (dir) => {
      const parts = (process.env.PATH || '').split(path.delimiter)
      if (!parts.some((x) => x.toLowerCase() === dir.toLowerCase())) process.env.PATH = [dir, ...parts].join(path.delimiter)
    },
    now: () => Date.now(),
    systemRoot: process.env.SystemRoot,
    ...(headless ? { fixed: fakeAgy } : {})
  }
}

// ---- State, told to the window ----

let last: AgyStatus | null = null
let busy: Promise<AgyStatus> | null = null
let login: AgyLogin | null = null
const watchers = new Set<(s: AgyStatus) => void>()

function tell(s: AgyStatus): void {
  last = s
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('google:changed', s)
  for (const fn of watchers) {
    try {
      fn(s)
    } catch {
      // A watcher's own trouble.
    }
  }
}

// For the Gemini workers and the usage panel (googleAgyWorker.ts): the last check, and changes.
export const googleAgyStatus = (): AgyStatus | null => last
export function watchGoogleAgy(fn: (s: AgyStatus) => void): () => void {
  watchers.add(fn)
  return () => watchers.delete(fn)
}

function once(work: () => Promise<AgyStatus>): Promise<AgyStatus> {
  if (busy) return busy
  busy = work().finally(() => {
    busy = null
  })
  return busy
}

export function checkGoogle(): Promise<AgyStatus> {
  return once(async () => {
    if (!last || last.phase === 'missing' || last.phase === 'failed') tell({ ...(last ?? {}), phase: 'checking', error: undefined })
    const s = await checkAgy(agyDeps())
    tell(s)
    return s
  })
}

// Only the window's own Install button calls this (google:install, after the person's click).
function installGoogle(): Promise<AgyStatus> {
  return once(async () => {
    // A headless test copy never runs Google's real installer: only its stand-in "installs" (review M2).
    if (headless && !fakeAgy) {
      const s: AgyStatus = { phase: 'failed', error: 'A test copy of Evani.App never installs Google’s tool.' }
      tell(s)
      return s
    }
    const d = agyDeps()
    const present = await verifiedAgy(d)
    if (present.ok || present.status.phase !== 'missing') {
      const s = await checkAgy(d)
      tell(s)
      return s
    }
    console.log('[google] installing Google’s Antigravity CLI with Google’s installer (the person pressed Install)')
    const s = await installAgy(fakeAgy ? { ...d, run: fakeInstallRun } : d, tell)
    console.log(`[google] install: ${s.phase}${s.version ? ` ${s.version}` : ''}`)
    return s
  })
}

// A headless test copy never runs Google's installer: the fake "installs" by being found afterwards.
async function fakeInstallRun(_file: string, _args: string[], opts: { onLine?: (line: string) => void }): Promise<AgyRun> {
  opts.onLine?.('Downloading agy (fake)…')
  return { code: 0, stdout: 'installed (fake)', stderr: '' }
}

function signInGoogle(): Promise<AgyStatus> {
  if (login) return busy ?? Promise.resolve(last ?? { phase: 'checking' })
  const d = agyDeps()
  const deps: AgyLoginDeps = {
    ...d,
    startLogin: (file, args, env, onText) => {
      const exe = viaNode(file) ? process.execPath : file
      const argv = viaNode(file) ? [file, ...args] : args
      // Hidden: agy opens Google's sign-in page in the browser itself; stdin closed.
      const child = spawn(exe, argv, { env: viaNode(file) ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout?.on('data', (t: Buffer) => onText(t.toString('utf8')))
      child.stderr?.on('data', (t: Buffer) => onText(t.toString('utf8')))
      const ended = new Promise<number | null>((r) => {
        child.on('close', (c) => r(c))
        child.on('error', () => r(null))
      })
      return { stop: () => void killTree(child.pid), ended }
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout)
  }
  login = signInAgy(deps, tell)
  const l = login
  console.log('[google] sign-in started (agy’s own browser sign-in)')
  return l.done.finally(() => {
    if (login === l) login = null
    console.log(`[google] sign-in ended: ${last?.phase}`)
  })
}

async function signInWindow(): Promise<{ ok: boolean; error?: string }> {
  // The same gate as every start: never a window for a program that isn't Google's own (review M1).
  const v = await verifiedAgy(agyDeps())
  if (!v.ok) return { ok: false, error: v.status.phase === 'missing' ? 'Install Google’s tool first.' : v.status.error }
  if (fakeAgy) return { ok: true } // never a window in a headless test copy
  const c = agyTerminalSignIn(v.file, process.platform)
  try {
    // Visible on purpose: agy's own screen, for the person's own sign-in, started by their own click.
    // Windows: agy itself in a console of its own (detached), no cmd.exe in between (review L4).
    const child = spawn(c.file, c.args, { env: agyEnv(process.env), windowsHide: !c.ownConsole, detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    // Afterwards, check again on its own (the person may close the window any time).
    return { ok: true }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

// The project's Gemini switch, from Settings only. A model must be one `agy models` listed.
function setProjectGemini(projectId: string, on: boolean, model?: string): { ok: boolean; error?: string } {
  const listed = last?.models?.map((m) => m.id) ?? []
  if (model && !listed.includes(model)) return { ok: false, error: 'Google doesn’t list that model on this computer. Press Check again, then pick one of its models.' }
  try {
    updateState(() => {
      const p = findProject(projectId)
      p.geminiWorkers = on ? { on: true, since: p.geminiWorkers?.on ? p.geminiWorkers.since : Date.now(), ...(model ? { model } : {}) } : undefined
    })
    console.log(`[google] Gemini helpers ${on ? `switched on${model ? ` (${model})` : ''}` : 'switched off'} for ${projectId} (the person, in Settings)`)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerGoogleAgyHandlers(handle: Handle): void {
  handle('google:status', () => (last && last.phase !== 'checking' ? last : checkGoogle()))
  handle('google:check', () => checkGoogle())
  handle('google:install', () => installGoogle())
  handle('google:signIn', () => signInGoogle())
  handle('google:cancelSignIn', () => {
    login?.cancel()
    return true
  })
  handle('google:signInWindow', () => signInWindow())
  // "Helpers in this project use Gemini": the person's own switch in Settings (never an agent's).
  handle('google:setProjectGemini', (projectId: unknown, on: unknown, model: unknown) => setProjectGemini(String(projectId ?? ''), on === true, typeof model === 'string' ? model : undefined))
  // Opens only the page agy itself printed during the sign-in now running: whatever the window sends
  // is ignored, so no other accounts.google.com address can be opened this way (review L3).
  handle('google:openLoginPage', () => {
    const u = last?.phase === 'signing-in' ? last.loginUrl : undefined
    if (u && !headless) void shell.openExternal(u)
    return !!u
  })
}
