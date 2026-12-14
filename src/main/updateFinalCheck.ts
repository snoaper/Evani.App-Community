// Runs Restart & update's last check (updateFinalCheckCore.ts) on the folder the
// update builds from, after the pause and before Evani.App closes: the type check
// (updatePreflight.ts) and the import check (scripts/import-check.mjs, in the
// folder, with the app's own Node at below-normal priority). Nothing is written
// but its error report.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { runPreflight } from './updatePreflight'
import { runFinalCheck, type FinalCheckResult, type ImportResult } from './updateFinalCheckCore'

const IMPORT_TIMEOUT_MS = 2 * 60_000
const MAX_OUTPUT = 512 * 1024

// What the build is made from (rust-shell/scripts/package.mjs hashes the same
// app inputs), plus the Rust shell's sources and the scripts the build imports.
const DIRS = ['src', 'scripts', 'platform/protocol', 'rust-shell/scripts', 'rust-shell/shell/src', 'rust-shell/bridge']
const FILES = ['package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.json']
const SKIP = /^(node_modules|target|out|dist|\.git|\.tmp.*)$/

// Every file's path, size and modified time, hashed.
export function sourceSnapshot(repo: string): string {
  const hash = crypto.createHash('sha1')
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (SKIP.test(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, `${rel}/${e.name}`)
      else if (e.isFile()) add(full, `${rel}/${e.name}`)
    }
  }
  const add = (full: string, rel: string) => {
    try {
      const s = fs.statSync(full)
      hash.update(`${rel}\0${s.size}\0${s.mtimeMs}\n`)
    } catch {
      hash.update(`${rel}\0gone\n`)
    }
  }
  for (const d of DIRS) walk(path.join(repo, d), d)
  for (const f of FILES) add(path.join(repo, f), f)
  return hash.digest('hex')
}

// scripts/import-check.mjs --json, in the folder.
export function runImportCheck(repo: string): Promise<ImportResult> {
  const started = Date.now()
  const script = path.join(repo, 'scripts', 'import-check.mjs')
  if (!fs.existsSync(script)) return Promise.resolve({ status: 'unknown', ms: 0, errors: [], detail: 'scripts/import-check.mjs is missing' })
  const env: Record<string, string | undefined> = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  for (const key of Object.keys(env)) if (/^(EVANI_SHELL|VIBEDECK_HEALTH_FILE$)/.test(key)) delete env[key]
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const done = (r: ImportResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const child = spawn(process.execPath, [script, '--root', repo, '--json'], { cwd: repo, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority then; it is short.
    }
    const take = (d: Buffer) => {
      if (output.length < MAX_OUTPUT) output += String(d)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    child.once('error', (e) => done({ status: 'unknown', ms: Date.now() - started, errors: [], detail: e.message }))
    child.once('close', (code) => {
      const ms = Date.now() - started
      const line = output.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'))
      try {
        const r = JSON.parse(line ?? '') as { ok?: boolean; couldNotRun?: boolean; error?: string; errors?: { file: string; line: number; text: string }[] }
        if (r.couldNotRun) return done({ status: 'unknown', ms, errors: [], detail: r.error ?? `exit code ${code}` })
        if (r.ok) return done({ status: 'pass', ms, errors: [] })
        if (r.errors?.length) return done({ status: 'fail', ms, errors: r.errors })
      } catch {
        // Not its JSON: say what it printed.
      }
      done({ status: 'unknown', ms, errors: [], detail: (output.trim().split(/\r?\n/).pop() || `exit code ${code}`).slice(0, 200) })
    })
    const timer = setTimeout(() => {
      child.kill()
      done({ status: 'unknown', ms: Date.now() - started, errors: [], detail: 'the check took too long' })
    }, IMPORT_TIMEOUT_MS)
  })
}

export function checkFolderBeforeClosing(repo: string, o: { strictTypes: boolean }): Promise<FinalCheckResult> {
  return runFinalCheck({
    snapshot: () => sourceSnapshot(repo),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    typecheck: () => runPreflight(repo),
    imports: () => runImportCheck(repo),
    strictTypes: o.strictTypes
  })
}
