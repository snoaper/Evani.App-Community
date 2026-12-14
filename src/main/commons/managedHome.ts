// Evani.commons: the blocks' code kept by Evani.App itself, for every project whose own folder doesn't hold it (the
// owner, 28 Nov 2026; where its files are kept: "In a separate space the app looks after: your project's own files stay
// untouched"). See REPO-43; docs/evani-commons.md 5.46.
//
// One copy per PC user: a git clone of the official engine (the public GitHub home Evani.App already downloads the
// engine from, src/shared/engineSource.ts ENGINE_SOURCE), in Evani.App's own work folder outside every project and
// outside its private data folder (scripts/devWork.mjs devWorkBase: `%LOCALAPPDATA%\Evani.App-dev\commons-home\engine`),
// so the Workshop's helpers read and write it as they do any engine checkout. A project whose folder holds the code
// (Evani.Dev) keeps working in its own folder; nothing here touches a project's folder.
//
//   ensure()   the copy, fetched first when it isn't here (read only from the app's side: clone, no tags, no prompts,
//              no credential helper, and a push address that can never push). One fetch at a time; a caller waits up to
//              `waitMs`, then hears it is still being fetched. A failure leaves nothing half-made and says so plainly.
//   refresh()  at most once a day: fetch the origin and fast-forward the main branch, only while nothing works in it
//              and it has nothing of its own (a fold made here stays; the website's versions come in through the flow).
//
// No Electron here; tests give a stand-in for git (tests/commonsFlow/anywhere.test.mjs).

import fs from 'node:fs'
import path from 'node:path'

export type ManagedGit = (cwd: string, args: string[], timeoutMs: number) => Promise<{ code: number; out: string; err: string }>
export interface ManagedHomeOptions {
  dir: string
  origin: { url: string; branch: string }
  git: ManagedGit
  now: () => number
  waitMs?: number
}
export type ManagedAnswer = { ok: true; dir: string } | { ok: false; code: 'fetch-failed' | 'fetching'; words: string }
export interface ManagedHome {
  readonly dir: string
  ready(): boolean
  fetching(): boolean
  ensure(): Promise<ManagedAnswer>
  // `minAgeMs`: fetch again once the last fetch is this old (default a day; a copy whose engine is too old asks sooner).
  refresh(idle: () => boolean, o?: { minAgeMs?: number }): Promise<'fresh' | 'moved' | 'kept' | 'failed'>
  // Why this copy's engine can't run the tab's commands yet, in plain words; null when it can (or there is no copy yet).
  engineProblem(): string | null
}

// The folder's name in the work folder, and the record kept inside its .git (git never tracks it).
export const MANAGED_HOME_FOLDER = 'commons-home'
export const MANAGED_RECORD = 'evani-commons-home.json'
export const managedHomeDir = (workBase: string): string => path.join(workBase, MANAGED_HOME_FOLDER, 'engine')
// A push address that is not one: nothing in this copy is ever pushed anywhere (no publish outside the existing flow).
export const NO_PUSH = 'evani-app-never-pushes-this-copy'
const CLONE_MS = 15 * 60_000
const READ_MS = 5 * 60_000
const DAY_MS = 24 * 3_600_000
export const FETCH_FAILED_WORDS = 'Evani.App couldn’t get the blocks’ files from Evani’s public engine on GitHub (is this PC online?). Nothing was added: press Try again'
// The engine files the tab's commands need (Evani.Dev tools/xtask: the one-answer format, fold and pack, added 23 Nov 2026).
// The engine's public home lags Evani.Dev's own checkout until Evani.Dev publishes it; a copy without them would stop a
// round at its first engine command, so nothing starts there and the column says why instead.
export const ENGINE_NEEDS: readonly string[] = ['tools/xtask/src/commons_outcome.rs', 'tools/xtask/src/commons_fold.rs', 'tools/xtask/src/commons_pack.rs']
export const ENGINE_TOO_OLD_WORDS = 'The blocks’ engine in Evani.App’s own copy on this PC is older than Evani.commons needs (it can’t fold or pack a round yet), so nothing was started. It is fixed when Evani.Dev publishes its current engine to its public home: Evani.App then picks it up by itself, and Go works'
export const ENGINE_RECHECK_MS = 10 * 60_000
export const FETCHING_WORDS = 'Evani.App is still getting the blocks’ files (only the first time, about 20 MB). Nothing was added yet: press Try again in a moment'

export function openManagedHome(o: ManagedHomeOptions): ManagedHome {
  const dir = path.resolve(o.dir)
  const waitMs = o.waitMs ?? 90_000
  const record = path.join(dir, '.git', MANAGED_RECORD)
  let inFlight: Promise<ManagedAnswer> | null = null
  let refreshing: Promise<'fresh' | 'moved' | 'kept' | 'failed'> | null = null
  const ready = (): boolean => fs.existsSync(path.join(dir, '.git')) && fs.existsSync(path.join(dir, 'catalog', 'procedural')) && fs.existsSync(record)
  const readRecord = (): { fetched?: number } => {
    try {
      return JSON.parse(fs.readFileSync(record, 'utf8')) as { fetched?: number }
    } catch {
      return {}
    }
  }
  const writeRecord = (at: string, extra: Record<string, unknown>): void => {
    fs.writeFileSync(path.join(at, '.git', MANAGED_RECORD), JSON.stringify({ v: 1, origin: o.origin.url, branch: o.origin.branch, fetched: o.now(), ...extra }, null, 2))
  }
  const remove = (p: string): void => {
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // left for a later try; never in a project's folder
    }
  }

  async function fetchNow(): Promise<ManagedAnswer> {
    const parent = path.dirname(dir)
    const incoming = path.join(parent, `${path.basename(dir)}.incoming-${o.now()}`)
    try {
      fs.mkdirSync(parent, { recursive: true })
      // A copy left half-made (no record, or no catalogue) is ours: it is put aside, never built on.
      if (fs.existsSync(dir)) fs.renameSync(dir, path.join(parent, `${path.basename(dir)}.unfinished-${o.now()}`))
      const clone = await o.git(parent, ['-c', 'credential.helper=', '-c', 'core.longpaths=true', 'clone', '--quiet', '--single-branch', '--branch', o.origin.branch, '--no-tags', o.origin.url, path.basename(incoming)], CLONE_MS)
      if (clone.code !== 0 || !fs.existsSync(path.join(incoming, 'catalog', 'procedural'))) {
        console.warn(`[commons] the blocks’ files could not be fetched: ${(clone.err || clone.out || `exit ${clone.code}`).trim().slice(0, 300)}`)
        remove(incoming)
        return { ok: false, code: 'fetch-failed', words: FETCH_FAILED_WORDS }
      }
      await o.git(incoming, ['config', 'remote.origin.pushurl', NO_PUSH], READ_MS)
      const head = (await o.git(incoming, ['rev-parse', 'HEAD'], READ_MS)).out.trim()
      writeRecord(incoming, { commit: /^[0-9a-f]{40}$/.test(head) ? head : null })
      fs.renameSync(incoming, dir)
      return { ok: true, dir }
    } catch (error) {
      console.warn(`[commons] the blocks’ files could not be put in place: ${(error as Error)?.message ?? error}`)
      remove(incoming)
      return { ok: false, code: 'fetch-failed', words: FETCH_FAILED_WORDS }
    }
  }

  return {
    dir,
    ready,
    fetching: () => inFlight !== null,
    async ensure() {
      if (ready()) return { ok: true, dir }
      if (inFlight === null) {
        const run = fetchNow()
        inFlight = run
        void run.finally(() => {
          if (inFlight === run) inFlight = null
        })
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<ManagedAnswer>((done) => {
        timer = setTimeout(() => done({ ok: false, code: 'fetching', words: FETCHING_WORDS }), waitMs)
      })
      return Promise.race([inFlight, late]).finally(() => clearTimeout(timer))
    },
    engineProblem() {
      if (!ready()) return null
      return ENGINE_NEEDS.every((f) => fs.existsSync(path.join(dir, ...f.split('/')))) ? null : ENGINE_TOO_OLD_WORDS
    },
    refresh(idle, r = {}) {
      if (refreshing) return refreshing
      const run = (async (): Promise<'fresh' | 'moved' | 'kept' | 'failed'> => {
        if (!ready()) return 'failed'
        const at = readRecord().fetched ?? 0
        if (o.now() - at < Math.max(ENGINE_RECHECK_MS, r.minAgeMs ?? DAY_MS)) return 'fresh'
        const f = await o.git(dir, ['-c', 'credential.helper=', 'fetch', '--quiet', '--no-tags', 'origin', o.origin.branch], CLONE_MS)
        if (f.code !== 0) return 'failed'
        writeRecord(dir, {})
        // Only a plain fast-forward of the main branch, while nothing works in the copy and it is clean.
        const branch = (await o.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], READ_MS)).out.trim()
        const dirty = (await o.git(dir, ['status', '--porcelain', '--untracked-files=no'], READ_MS)).out.trim() !== ''
        if (!idle() || branch !== o.origin.branch || dirty) return 'kept'
        const m = await o.git(dir, ['merge', '--ff-only', '--quiet', `origin/${o.origin.branch}`], READ_MS)
        return m.code === 0 ? 'moved' : 'kept'
      })().catch(() => 'failed' as const)
      refreshing = run
      void run.finally(() => {
        if (refreshing === run) refreshing = null
      })
      return run
    }
  }
}
