// "Keep my mouse and apps smooth while helpers work" (Settings › Computer use):
// the pure parts. The CPU cap, disk, memory and GPU priorities live in the
// native owner (rust-shell/procown/src/smooth.rs); here are the launcher flags
// a worker session gets and the build tools' "cores minus 2" in its
// environment, which never overrides a value you or the project already set.
//
// What the tools really read (checked against their sources):
//   - cargo: CARGO_BUILD_JOBS, which beats `.cargo/config.toml` `build.jobs`,
//     so it is left out when any config on the way up (or CARGO_HOME's) sets `jobs`.
//   - make: MAKEFLAGS=-j<n>; CMake: CMAKE_BUILD_PARALLEL_LEVEL; OpenMP/BLAS: OMP_NUM_THREADS.
//   - vitest reads VITEST_MAX_WORKERS, but it overrides the project's own
//     config (and its default is already cores − 1), so it isn't set.
//     Playwright reads no environment variable for its workers (default: half
//     the cores). Both stay inside the work job's CPU cap anyway.

import path from 'node:path'

export const smoothDesktopOnByDefault = true

// "Cores minus 2", at least 1 (procown smooth::build_jobs).
export const buildJobs = (cores: number): number => Math.max(1, Math.trunc(cores) - 2)

// Does a cargo config on the way up from `dir` (or in CARGO_HOME) set `jobs`?
export function cargoConfigSetsJobs(o: { dir: string; cargoHome?: string; readText: (file: string) => string | null; pathImpl?: typeof path }): boolean {
  const p = o.pathImpl ?? path
  const dirs: string[] = []
  let d = p.resolve(o.dir)
  for (let i = 0; i < 64; i++) {
    dirs.push(p.join(d, '.cargo'))
    const up = p.dirname(d)
    if (up === d) break
    d = up
  }
  if (o.cargoHome) dirs.push(o.cargoHome)
  for (const dir of dirs) {
    for (const name of ['config.toml', 'config']) {
      const text = o.readText(p.join(dir, name))
      if (text && /^\s*jobs\s*=/m.test(text)) return true
    }
  }
  return false
}

// Is `key` set in `env` (any case: Windows' environment ignores it)?
export function hasEnv(env: Record<string, string | undefined>, key: string): boolean {
  const k = key.toLowerCase()
  return Object.keys(env).some((e) => e.toLowerCase() === k && env[e] !== undefined)
}

// The build tools' limits for a worker: only those `env` doesn't set already.
export function buildToolEnv(o: { env: Record<string, string | undefined>; cores: number; cargoJobsSet: boolean }): Record<string, string> {
  const n = String(buildJobs(o.cores))
  const want: Record<string, string> = {
    ...(o.cargoJobsSet ? {} : { CARGO_BUILD_JOBS: n }),
    MAKEFLAGS: `-j${n}`,
    CMAKE_BUILD_PARALLEL_LEVEL: n,
    OMP_NUM_THREADS: n
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(want)) if (!hasEnv(o.env, k)) out[k] = v
  return out
}

// `env` with `extra` added where it has no value of its own (a new object; `env` is untouched).
export function mergeEnv(env: Record<string, string | undefined>, extra: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env }
  for (const [k, v] of Object.entries(extra)) if (!hasEnv(env, k)) out[k] = v
  return out
}

// The launcher's flags for a worker session (or a GPU helper): it joins the
// shared work job whenever the owner has one (so turning the switch on later
// caps it too); with the switch on it also starts with very low disk and low
// memory priority. A GPU helper's CPU priority is below normal, as every
// helper's: never idle (18 Nov 2026: an idle thread holding a graphics-driver
// lock waited seconds for a core while the screen froze; procown/src/qos.rs).
// `gpuHelper` is kept for its callers; it adds nothing now.
export function smoothLaunchFlags(o: { workJob: string | null | undefined; on: boolean; gpuHelper?: boolean }): string[] {
  if (!o.workJob) return []
  return ['--work-job', o.workJob, ...(o.on ? ['--quiet'] : [])]
}

// What Electron tells the owner when the switch changes, or the owner (re)starts.
export const smoothCommand = (req: string, on: boolean): string => `smooth ${req} ${on ? 'on' : 'off'}`
