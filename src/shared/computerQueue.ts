// The computer queue (owner's request, 2026-10-30: "not all helpers can start tasks up using computer resources all at
// once, some sort of usage que and priority system something you can see and set and change"). Only heavy jobs wait:
// test runs, builds, type checks, spec checks and dev servers that helpers start with Bash or PowerShell. Everything
// else (thinking, reading, editing, the owner's own messages, question cards, orchestrator replies) never waits.
//
// This file: which commands are heavy, the priorities, the default limit and every line the queue shows. Pure: no
// Electron, no fs (tests/computerQueue.test.mjs). The scheduler is src/main/computerQueueCore.ts; its wiring
// src/main/computerQueue.ts; the panel src/renderer/src/components/ComputerQueuePanel.tsx.
//
// It is fully separate from usage waits and account moves (src/main/usagePause*, workerAccount*): its own state, its
// own words ("Waiting for computer"), its own records.

import { BOOST_LINE, type BoostView } from './requestBoost'
import type { ProcKind } from './procs'

export type QueuePriority = 'owner' | 'followup' | 'tidy'
export const PRIORITIES: readonly QueuePriority[] = ['owner', 'followup', 'tidy']
export const PRIORITY_RANK: Record<QueuePriority, number> = { owner: 0, followup: 1, tidy: 2 }
export const PRIORITY_LABEL: Record<QueuePriority, string> = { owner: 'Your request', followup: 'Follow-up', tidy: 'Tidy-up' }
export const isPriority = (v: unknown): v is QueuePriority => typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v)

export const LIMIT_MIN = 1
export const LIMIT_MAX = 8
/** The starting limit, from the computer's size: a quarter of its cores, 1 to 4 (4 on a 16-core PC). */
// From the cores; a computer with 8 GB of memory or less runs one heavy job at a time (2026-11-06:
// an 8 GB, 6-core Mac running helpers' test runs and git closed unexpectedly three times in a night).
export const SMALL_MEMORY_BYTES = 8.5 * 1024 ** 3
export const defaultLimit = (cores: number, memBytes?: number): number =>
  typeof memBytes === 'number' && memBytes > 0 && memBytes <= SMALL_MEMORY_BYTES ? 1 : Math.min(4, Math.max(1, Math.round((Number.isFinite(cores) ? cores : 4) / 4)))
export const clampLimit = (n: unknown, fallback: number): number => {
  const v = Math.round(Number(n))
  return Number.isFinite(v) ? Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, v)) : fallback
}

/**
 * The queue's waiting switch. It was OFF for an emergency (2026-10-30): a heavy command's slot wasn't given back when
 * the command ended (helpers' step ends never reached the queue, and background ends came as a turn it didn't read), so
 * every helper jammed after its first heavy command. ON again with the fix (src/main/computerQueueCore.ts): slots come
 * back at the step's end, its next shell step, its background task's end, its programs' exit or its own time limit; a
 * helper never waits behind its own slot; paused or ended helpers and paused projects hold none. While off, the step
 * checks (computerQueueHook, computerQueueCodexStep in src/main/computerQueue.ts) let every heavy command run at once.
 */
export const COMPUTER_QUEUE_WAITING: boolean = true

// ---- By task or by project (owner's request, 2026-11-01) ----
// "By task" (the default, the queue as it always was): one line, first come first served. "By project": the owner puts
// the projects (those with a heavy job now, active in the last 24 hours, or ranked by him) in the order he wants; a waiting job of a higher project starts before one of a lower
// project, and within a project jobs keep the line's order. Real CPU room, the one that always runs, the limit and Pause
// apply as before (src/main/computerQueueCore.ts).
export type QueueMode = 'task' | 'project'
export const isQueueMode = (v: unknown): v is QueueMode => v === 'task' || v === 'project'
export const MODE_LABEL: Record<QueueMode, string> = { task: 'By task', project: 'By project' }
export const MODE_SWITCH_LABEL = 'Order the queue'
export const MODE_HELP: Record<QueueMode, string> = {
  task: 'By task: heavy jobs start in the order they asked. Move a waiting job up or down.',
  project: 'By project: projects higher in the list start their waiting jobs first. Inside a project the jobs keep their order.'
}
export const PROJECTS_HEAD = 'Projects, first to go first'
export const PROJECTS_NOTE = 'Shows projects with a heavy job now, projects active in the last 24 hours and projects you ranked. Move one up or down to decide who starts first; the cross takes it off the ranking until it is active again.'
export const PROJECT_REMOVE_TITLE = 'Take off the ranking (it comes back, at the bottom, when it is active again)'
export const PROJECT_ORDER_KEEP = 200

/** One project in the By project list: its counts (0 running included) and its place. */
export interface QueueProjectView {
  projectId: string
  name: string
  running: number
  waiting: number
  active: boolean // it has a running or waiting heavy job now
  rank: number // 1-based place in the list
  steppingAside?: number // its running jobs that step aside for a higher project at their next safe point
  pausedTurn?: number // its waiting jobs that stepped aside (paused work): they carry on first when its turn comes
  boosted?: boolean // a request of it has the lightning on (top priority) and a job here
  outside?: number // heavy programs its helpers started outside the queue (counted toward the limit)
}

/**
 * A row's count line: "0 running", "1 running · 2 waiting". Stepping aside goes first, so a narrow panel never cuts it
 * off: "Steps aside at a safe point (2) · 3 running", "Paused, waiting its turn · 0 running · 1 waiting".
 */
export const projectCounts = (p: Pick<QueueProjectView, 'running' | 'waiting'> & Partial<Pick<QueueProjectView, 'steppingAside' | 'pausedTurn' | 'outside'>>): string => {
  const counts = `${p.running} running${p.outside ? ` · ${p.outside} started outside the queue` : ''}${p.waiting ? ` · ${p.waiting} waiting` : ''}`
  if (p.steppingAside) return `Steps aside at a safe point${p.steppingAside > 1 ? ` (${p.steppingAside})` : ''} · ${counts}`
  if (p.pausedTurn) return `Paused, waiting its turn · ${counts}`
  return counts
}

// ---- Stepping aside at a safe point (By project only; owner's request, 2026-11-01) ----
// When a higher-ranked project has heavy jobs waiting and none can start, lower-ranked work steps aside at its next safe
// point, never midway: nothing is stopped, cut off or run again (src/main/computerQueueCore.ts stepAside). A job's safe
// point, by kind:
//   - a test run, build, type check or spec check (in the foreground or the background): when its command finishes. Its
//     place goes to the higher project's job, and its helper's next heavy step waits in line (in its step check, the same
//     safe point the pause for Restart & update uses: the step it is on finishes) ahead of its project's other waiting
//     work, then carries on from exactly where it stopped. The runners can't resume part-way, so a run is never split.
//   - a helper that already holds a place (a background run, a program it started): its next heavy step no longer skips
//     the line while a higher project waits; it waits first in its project instead.
//   - a dev server, or a heavy program started without queueing (it never asked, so it can't be asked to wait): no safe
//     point. It runs to its end untouched.
// By task, nothing steps aside, except for a request with the lightning on (src/shared/requestBoost.ts): its waiting jobs
// outrank every other job in both modes, so other running work steps aside for them the same way.
export const SAFE_POINT_KINDS: ReadonlySet<HeavyKind> = new Set<HeavyKind>(['tests', 'build', 'typecheck', 'check'])
export const STEP_ASIDE_LINE = 'will step aside at its next safe point'
export const SET_ASIDE_LINE = 'set aside: its helper moved on to a newer step'
export const PAUSED_TURN_LINE = 'stepped aside for a higher project, carries on first when its turn comes'
export const STEP_ASIDE_HELP = 'A higher project’s job is waiting: this job finishes what it is doing, then gives up its place. Nothing is stopped or redone.'

/** Move one project up (-1) or down (+1) in the list the panel shows; null: it can't move that way. */
export function moveInList(ids: readonly string[], id: string, dir: -1 | 1): string[] | null {
  const i = ids.indexOf(id)
  const k = i + dir
  if (i < 0 || k < 0 || k >= ids.length) return null
  const out = [...ids]
  ;[out[i], out[k]] = [out[k], out[i]]
  return out
}

export const QUEUE_LABEL = 'Waiting for computer'
export const QUEUE_HELP = 'Heavy jobs take turns so the computer stays quick. The rest wait in line and start by themselves when a place frees up.'
export const PAUSED_NOTE = 'Queue paused: jobs already running finish; nothing new starts until you resume.'
// The owner's on/off switch (Settings › Computer & browser and the panel's header).
export const HOLD_LABEL = 'Hold heavy jobs in the queue'
export const HOLD_HELP = 'On: heavy jobs take turns. Off: every heavy job runs straight away; the queue still shows what runs.'
export const HOLD_OFF_NOTE = 'Holding is off: every heavy job starts straight away. Turn it on to make them take turns again.'

// ---- Which commands are heavy ----

// 'program': a helper's command the list below doesn't name (a render, python, blender, ffmpeg, a node script) that
// turned out heavy while it ran: it joins its helper's row in the queue (adopted, src/main/computerQueueCore.ts).
// 'export': an Evani.Motion export the owner started (src/main/motion.ts), made in the app's own window: it waits for
// a place like any job, counts its sections' cores, and the owner can start it at once (startNow) or stop it.
// 'sound': an Evani.Motion motion's sound being made for Play (music composed, tracks mixed), in a background worker
// of the app's window; a long motion's takes a few seconds of one core, so it waits for a place like an export.
// 'render': a headless test browser a helper starts itself (it draws on the graphics card: SAFE-17).
export type HeavyKind = 'tests' | 'build' | 'typecheck' | 'check' | 'devServer' | 'program' | 'export' | 'sound' | 'render'
export interface HeavyCommand {
  kind: HeavyKind
  label: string // what the panel calls it: "Test run"
  verb: string // what the row says while it runs: "Running tests"
}
const KIND: Record<HeavyKind, { label: string; verb: string }> = {
  tests: { label: 'Test run', verb: 'Running tests' },
  build: { label: 'Build', verb: 'Building' },
  typecheck: { label: 'Type check', verb: 'Checking types' },
  check: { label: 'Spec check', verb: 'Running checks' },
  devServer: { label: 'Dev server', verb: 'Running dev server' },
  program: { label: 'Heavy program', verb: 'Running a heavy program' },
  export: { label: 'Evani.Motion export', verb: 'Exporting a video' },
  sound: { label: 'Evani.Motion sound', verb: 'Making a video’s sound' },
  render: { label: 'Test browser render', verb: 'Rendering in a test browser' }
}
export const heavyOfKind = (kind: HeavyKind): HeavyCommand => ({ kind, ...KIND[kind] })
const heavy = heavyOfKind

/**
 * About how many cores a job of each kind keeps busy while it runs (a test run is four test files at once, scripts/test.mjs),
 * for admitting by real headroom: a job starts while the PC's CPU plus its share stays within the budget.
 */
export const KIND_CORES: Record<HeavyKind, number> = { tests: 4, build: 4, typecheck: 1, check: 2, devServer: 1, program: 2, export: 2, sound: 1, render: 2 }

// ---- What a job costs: its class and cores (owner's request, 2026-11-17: "Schedule according to each command's actual
// resource needs … a small single-worker test can need much less"; the throughput programme's job 01) ----
// Cost = min(its kind's cores, the test files it names or selects, its declared concurrency), at least 1. Each heavy job
// gets a class the admission log names ("small test, 1 core"). The PC's live CPU and memory reading against the owner's
// budget stays the final gate (src/main/computerQueueCore.ts roomFor): a lower estimate never lets the PC past it.
// Ideas only, no code copied: Bazel's test sizes with one guaranteed core and a `cpu:N` tag for more
// (https://bazel.build/reference/test-encyclopedia, Apache-2.0), with the live reading kept as the gate because Bazel
// assumes it owns the machine (https://jmmv.dev/2019/12/bazel-local-resources.html); Ninja's pools for the graphics card's
// one-at-a-time bound (https://ninja-build.org/manual.html, Apache-2.0).
export type CostClass = 'small-test' | 'quick-check' | 'suite' | 'tests' | 'build' | 'typecheck' | 'check' | 'gpu' | 'other'
export const COST_CLASS_LABEL: Record<CostClass, string> = {
  'small-test': 'small test',
  'quick-check': 'quick check',
  suite: 'full test suite',
  tests: 'test run',
  build: 'build',
  typecheck: 'type check',
  check: 'spec check',
  gpu: 'graphics-card job',
  other: 'heavy job'
}
/**
 * `npm run test:quick`'s declared cores until a measured value replaces it (the programme's job 08 learns it): its type-check
 * keeps about one core busy, then its bounded set of nearest tests runs up to four files at once.
 */
export const QUICK_CHECK_CORES = 2
/** The whole suite (`npm test` with nothing narrowing it, `release:gate`): four test files at once (scripts/test.mjs). */
export const FULL_SUITE_CORES = 4
export interface JobCost { cls: CostClass; cores: number }

// A word without its quotes.
const unquote = (w: string): string => w.replace(/^["']+|["']+$/g, '')
// A test file named on the command line (not a glob: a glob selects an unknown number).
const TEST_FILE = /\.(?:[cm]?[jt]s|tsx?|jsx?)$/i
// Flags of `node` whose value is the next word.
const NODE_VALUED = /^--(?:import|require|loader|experimental-loader|test-reporter|test-reporter-destination|test-name-pattern|test-skip-pattern|test-timeout|test-concurrency|test-shard|env-file|conditions|input-type)$|^-[rC]$/

/**
 * What a test command says about how much it runs: the test files it names (`node --test a.test.mjs`, `--files a,b`), the
 * names it selects (`--only a,b`), the concurrency it declares (`--test-concurrency=N`, an `EVANI_TEST_CONCURRENCY=N`
 * prefix, `--maxWorkers=N`, `--runInBand`, `--test-threads=N`), and whether it is `test:quick` or the whole suite.
 */
export function testShape(command: unknown): { files?: number; concurrency?: number; quick?: boolean; whole?: boolean } {
  const text = typeof command === 'string' ? withoutHereText(command) : ''
  if (!text.trim()) return {}
  const out: { files?: number; concurrency?: number; quick?: boolean; whole?: boolean } = {}
  const lower = (n: number | undefined, v: number): number => (n === undefined ? v : Math.min(n, v))
  // An EVANI_TEST_CONCURRENCY=N anywhere before it (FOO=N cmd, export FOO=N;, $env:FOO='N';, set FOO=N&&).
  const env = /(?:^|[\s;&|(])(?:export\s+|set\s+|\$env:)?EVANI_TEST_CONCURRENCY\s*=\s*["']?(\d+)/i.exec(text)
  if (env && Number(env[1]) >= 1) out.concurrency = Number(env[1])
  const seg = heavyPart(text) ?? text
  const words = unwrap(seg).split(/\s+/).filter(Boolean).map(unquote)
  const tool = (words[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.(?:cmd|exe|ps1)$/i, '').toLowerCase()
  // Declared concurrency, by flag.
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const m = /^--(?:test-concurrency|maxWorkers|max-workers|test-threads|jobs)(?:=(\S+))?$/i.exec(w)
    if (m) {
      const v = Number(m[1] ?? words[i + 1])
      if (Number.isInteger(v) && v >= 1) out.concurrency = lower(out.concurrency, v)
    } else if (/^--(?:runInBand|run-in-band)$/i.test(w)) out.concurrency = 1
  }
  const listed = (flag: string): number | undefined => {
    const at = words.findIndex((w) => w === flag || w.startsWith(`${flag}=`))
    if (at < 0) return undefined
    const v = words[at].includes('=') ? words[at].slice(flag.length + 1) : words[at + 1] ?? ''
    const n = v.split(',').map((x) => x.trim()).filter((x) => x && !x.startsWith('-')).length
    return n >= 1 ? n : undefined
  }
  if (words.some((w) => /^test:quick$/i.test(w) || /(?:^|[\\/])scripts[\\/]test-quick\.mjs$/i.test(w))) out.quick = true
  const isRunner = words.some((w) => /(?:^|[\\/])scripts[\\/]test\.mjs$/i.test(w))
  const isNpmTest = ['npm', 'pnpm', 'yarn', 'bun'].includes(tool) && words.slice(1).some((w) => /^(?:test|t|tst)$/i.test(w))
  const isGate = words.some((w) => /^release:gate$/i.test(w) || /(?:^|[\\/])scripts[\\/]release[\\/]gate\.mjs$/i.test(w))
  if (tool === 'node' && words.includes('--test')) {
    // node --test [flags] files…: the files it names (none, or a glob: every test file it finds, not narrowed).
    let n = 0
    let glob = false
    for (let i = words.indexOf('--test') + 1; i < words.length; i++) {
      const w = words[i]
      if (NODE_VALUED.test(w)) { i++; continue }
      if (w.startsWith('-')) continue
      if (/[*?{]/.test(w)) glob = true
      else if (TEST_FILE.test(w)) n++
    }
    if (n && !glob) out.files = n
  } else if (out.quick || isRunner || isNpmTest || isGate) {
    const only = listed('--only')
    const files = listed('--files')
    if (only !== undefined || files !== undefined) out.files = Math.min(only ?? Infinity, files ?? Infinity)
    else if (!out.quick && (isGate || !words.some((w) => /^--(?:affected|files-from|bounded)$/.test(w)))) out.whole = true
  }
  return out
}

/**
 * A heavy job's class and cores. `cores`: a share the caller set itself (a Motion export's sections), kept as it is.
 * `gpu`: a heavy graphics-card job (one at a time, SAFE-17): its own class.
 */
export function jobCost(command: unknown, kind: HeavyKind, o: { gpu?: boolean; cores?: number } = {}): JobCost {
  const cls = (base: CostClass): CostClass => (o.gpu ? 'gpu' : base)
  if (o.cores !== undefined && Number.isFinite(o.cores) && o.cores > 0) return { cls: cls(kindClass(kind)), cores: o.cores }
  if (kind !== 'tests') return { cls: cls(kindClass(kind)), cores: KIND_CORES[kind] }
  const s = testShape(command)
  const base = s.quick ? QUICK_CHECK_CORES : s.whole ? FULL_SUITE_CORES : KIND_CORES.tests
  const cores = Math.max(1, Math.min(base, s.files ?? Infinity, s.concurrency ?? Infinity))
  return { cls: cls(s.quick ? 'quick-check' : s.whole ? 'suite' : cores < KIND_CORES.tests ? 'small-test' : 'tests'), cores }
}
function kindClass(kind: HeavyKind): CostClass {
  return kind === 'build' || kind === 'typecheck' || kind === 'check' || kind === 'tests' ? kind : kind === 'render' ? 'gpu' : 'other'
}
/** A cost in words, for the admission log: "small test, 1 core", "build, 4 cores". */
export const costWords = (c: JobCost, kind?: HeavyKind): string =>
  `${c.cls === 'other' && kind ? KIND[kind].label.toLowerCase() : COST_CLASS_LABEL[c.cls]}, ${Math.round(c.cores * 10) / 10} core${c.cores === 1 ? '' : 's'}`

/**
 * A helper's merge-gate check: the last step before its task completes (`npm run test:quick`, with `-- --rebased` after a
 * rebase, and `npm run typecheck`; TEST-01, REPO-14). Waiting work that blocks a task's completion goes first in the line,
 * after a request with the lightning on (src/shared/requestBoost.ts), the owner's own selection.
 */
export function isMergeGateCheck(command: unknown): boolean {
  const part = typeof command === 'string' ? heavyPart(command) : null
  if (!part) return false
  const words = unwrap(part).split(/\s+/).map(unquote)
  return words.some((w) => /^(?:test:quick|typecheck)$/i.test(w) || /(?:^|[\\/])scripts[\\/]test-quick\.mjs$/i.test(w))
}

// A Motion export's queue entry: its id and helper id say it is one (it has no helper session behind it).
export const MOTION_EXPORT_PREFIX = 'motion-export:'
export const isMotionExportJob = (id: string | undefined | null): boolean => typeof id === 'string' && id.startsWith(MOTION_EXPORT_PREFIX)
// A Motion motion's sound for Play (src/renderer/src/motion/audioMix.ts): "Evani.Motion sound: Eight Styles".
export const MOTION_SOUND_PREFIX = 'motion-sound:'
export const isMotionSoundJob = (id: string | undefined | null): boolean => typeof id === 'string' && id.startsWith(MOTION_SOUND_PREFIX)
export const motionSoundTitle = (title: string): string => `Evani.Motion sound: ${title.trim() || 'a motion'}`
// Jobs Evani.App runs in its own window (no helper session behind them): they say when they end, so no time cap,
// and the owner can start a waiting one at once.
export const isAppWindowKind = (kind: HeavyKind): boolean => kind === 'export' || kind === 'sound'

// "Evani.Motion export: Eight Styles (MP4, 6 sections)".
export function motionExportTitle(title: string, format: string, sections: number): string {
  const name = title.trim() || 'a motion'
  const parts = sections > 1 ? `${format}, ${sections} sections` : format
  return `Evani.Motion export: ${name} (${parts})`
}

// Asking a tool for its version or help is never heavy.
const ONLY_INFO = /(?:^|\s)(?:--version|-v|--help|-h|help)\s*$/i
// A project's test script asked only which tests it would run (`npm run test:quick -- --list`, `node scripts/test.mjs
// --list`): it prints a list in a second or two and runs nothing (2026-11-13: one waited 6 minutes behind test runs).
// Not cargo's `-- --list`: cargo compiles before it lists.
const LIST_ONLY = (words: readonly string[]): boolean => words.some((w) => /^["']?--(?:list|dry-run)["']?$/i.test(w))

// Wrappers a command may sit behind: env assignments, the low-priority runner, cmd /c, start /b /wait, npx and friends.
function unwrap(seg: string): string {
  let s = seg.trim()
  for (let i = 0; i < 6; i++) {
    const before = s
    s = s
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '') // FOO=1 BAR=2 cmd
      .replace(/^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|\S+)\s*/i, '')
      // PowerShell keeps what a command returns: "$p = Start-Process …" is that command (2026-11-01: an Evani.Dev helper's
      // cargo test and build went round the queue this way).
      .replace(/^\$[A-Za-z_]\w*\s*=\s*(?=[A-Za-z&"'.])/, '')
      .replace(/^\(+\s*/, '') // a sub-shell: ( cargo test > log 2>&1 ) &
      .replace(/^[\w*|.-]+\)\s+/, '') // a case branch: a1) run test …
      .replace(/^&\s*/, '') // PowerShell call operator
      .replace(/^(?:time|nice(?:\s+-n\s*-?\d+)?|exec|call)\s+/i, '')
      .replace(/^timeout(?:\.exe)?\s+(?:-[skSK]\s+\S+\s+|-{1,2}[A-Za-z][\w-]*(?:=\S+)?\s+)*\d+(?:\.\d+)?[smhd]?\s+/i, '') // timeout [--signal=…] 120 <command>: a time limit only
      .replace(/^cmd(?:\.exe)?\s+\/[cCkK]\s+/, '')
      .replace(/^["']?[^"'\s]*(?:powershell|pwsh|bash|sh)(?:\.exe)?["']?\s+(?:-{1,2}[A-Za-z]+\s+)*/i, '') // an OpenAI helper's shell
      .replace(/^start\s+(?:""\s+)?(?:\/\w+\s+)*/i, '')
      .replace(/^["']?[^"'\s]*node(?:\.exe)?["']?\s+["']?[^"'\s]*run-low\.mjs["']?\s+/i, '') // node .../run-low.mjs <command>
      // The runner kept in a shell variable (L="node …/run-low.mjs"; $L cargo test): read the command after it. Before
      // 2026-11-01 such a test run or build skipped the queue and was only counted once seen busy ("started without queueing").
      .replace(/^"?\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)"?\s+(?=[A-Za-z"'./\\$])/, '')
      .replace(/^(?:npx|pnpx|bunx)\s+(?:(?:--yes|-y|--no-install|--quiet|-q)\s+|(?:-p|--package)(?:=|\s+)\S+\s+)*/i, '') // npx -p typescript tsc
      .replace(/^(?:npm\s+exec|pnpm\s+(?:exec|dlx)|yarn\s+dlx)\s+(?:(?:--yes|-y|--no-install|--quiet|-q)\s+|(?:-p|--package)(?:=|\s+)\S+\s+)*(?:--\s+)?/i, '')
      .replace(/^["']|["']$/g, '')
    if (s === before) break
  }
  return s.trim()
}

// npm / pnpm / yarn / bun script names, by kind (the script name, then any suffix: test:unit, build:win ...).
const SCRIPT_KINDS: [RegExp, HeavyKind][] = [
  [/^(?:test|tests|t|e2e|coverage)(?:[:\-_.].*)?$/i, 'tests'],
  [/^release:gate$/i, 'tests'], // the release's full suite and its checks (docs/release.md): the whole suite's cost
  [/^(?:typecheck|type-check|types|tsc|check-types)(?:[:\-_.].*)?$/i, 'typecheck'],
  [/^spec(?:[:\-_.].*)?$/i, 'check'],
  [/^(?:build|dist|package|compile|bundle)(?:[:\-_.].*)?$/i, 'build'],
  [/^(?:dev|serve|start|preview|watch)(?:[:\-_.].*)?$/i, 'devServer']
]
function scriptKind(name: string): HeavyKind | null {
  for (const [re, kind] of SCRIPT_KINDS) if (re.test(name)) return kind
  return null
}

// ---- Wrappers a helper writes itself (2026-11-01: the Evani.Dev helpers' cargo builds and test browsers that never
// waited; tests/computerQueueCaptures.test.mjs) ----

/**
 * The shell functions a command or script defines (`LOW() { node …/run-low.mjs "$@"; }`, `function run { … }`), by name:
 * their bodies. A call to one is read as its body with the call's words in place of "$@" (one level per call, at most 4).
 */
export function shellFunctions(text: string): Map<string, string> {
  const out = new Map<string, string>()
  const re = /(?:^|[\s;&|(])(?:function\s+([A-Za-z_][\w-]*)\s*(?:\(\s*\))?|([A-Za-z_][\w-]*)\s*\(\s*\))\s*\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const name = m[1] ?? m[2]
    let depth = 1
    let q: string | null = null
    let i = m.index + m[0].length
    for (; i < text.length && depth > 0; i++) {
      const c = text[i]
      if (q) {
        if (c === q) q = null
        continue
      }
      if (c === "'") q = c
      else if (c === '{') depth++
      else if (c === '}') depth--
    }
    if (depth === 0 && !out.has(name)) out.set(name, text.slice(m.index + m[0].length, i - 1))
  }
  return out
}

/** PowerShell's Start-Process as the command it starts: -FilePath (or the first word) and -ArgumentList (or the second). */
export function startProcessCommand(seg: string): string | null {
  const words = seg.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []
  if (!/^(?:start-process|saps)$/i.test(words[0] ?? '')) return null
  const unq = (w: string) => w.replace(/^'([^']*)'$/, '$1').replace(/^"([^"]*)"$/, '$1')
  const VALUED = /^-(?:windowstyle|redirectstandard(?:output|error|input)|workingdirectory|verb|credential)$/i
  let file = ''
  const args: string[] = []
  const positional: string[] = []
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    if (/^-filepath$/i.test(w)) file = words[++i] ?? ''
    else if (/^-(?:argumentlist|args)$/i.test(w)) {
      let list = words[++i] ?? ''
      while (i + 1 < words.length && (list.endsWith(',') || words[i + 1].startsWith(','))) list += words[++i]
      args.push(list)
    } else if (VALUED.test(w)) i++
    else if (w.startsWith('-')) continue
    else positional.push(w)
  }
  if (!file) file = positional.shift() ?? ''
  if (!args.length && positional.length) args.push(positional.shift()!)
  if (!file) return null
  // 'a','b' → a b; one string 'test -p x' stays as written.
  const items = args.flatMap((a) => (a.match(/(?:"[^"]*"|'[^']*'|[^,])+/g) ?? []).map((x) => unq(x.trim())))
  return [unq(file), ...items].join(' ')
}

// Screenshot, capture and benchmark runners a helper starts with node (each drives a headless browser): proc-shots.mjs,
// live-check/capture.mjs, bench-runner/chrome.mjs, Evani.Dev's tools/studio/asset-shoot.mjs and a round's shoot.mjs ("shoot" as
// a whole part of the name: not troubleshoot.mjs). A progress-shot.mjs (one copied picture) is not one.
const RUNNER_SCRIPT = /(?:^|[\\/])(?:[\w.-]*(?:shots|capture|screenshots?|bench)[\w.-]*\.m?js|(?:[\w.-]*[-_.])?shoot(?:s|er|ing)?(?:[-_.][\w.-]*)?\.m?js|[\w.-]*(?:shots|capture|screenshots?|bench)[\w.-]*[\\/][\w.-]+\.m?js)$/i

// An unknown upper-case word in front of a command is a wrapper of the helper's own (a function or alias such as
// LOW() { node …/run-low.mjs "$@"; } from a sourced file): the command after it is the one that runs. cmd's own words aren't.
const CMD_WORDS = new Set(['ECHO', 'REM', 'SET', 'TYPE', 'IF', 'FOR', 'CD', 'DIR', 'DEL', 'COPY', 'MOVE', 'TITLE', 'PAUSE', 'EXIT', 'GOTO', 'MD', 'RD', 'REN'])

function segmentKind(seg: string, fns?: ReadonlyMap<string, string>, depth = 0): HeavyKind | null {
  const s = unwrap(seg)
  if (!s || ONLY_INFO.test(s)) return null
  // A program named by its full path with spaces ("C:/Program Files/Google/Chrome/Application/chrome.exe" --headless …;
  // unwrap has already taken its opening quote): that path is the first word.
  const spaced = /^["']?([A-Za-z]:[\\/][^"'\n]*?\s[^"'\n]*?\.(?:exe|cmd|bat))["']?(?=\s|$)/i.exec(s)
  const words = spaced ? [spaced[1], ...s.slice(spaced[0].length).trim().split(/\s+/).filter(Boolean)] : s.split(/\s+/)
  // A function this text defines: its body, with this call's words.
  const fn = fns?.get(words[0])
  if (fn !== undefined && depth < 4) {
    const args = words.slice(1).join(' ')
    return heavyCommand(fn.replace(/"\$@"|\$@|"\$\*"|\$\*/g, args), depth + 1, fns)?.kind ?? null
  }
  if (depth < 4) {
    const started = startProcessCommand(s)
    if (started) return segmentKind(started, fns, depth + 1)
    if (/^[A-Z][A-Z0-9_]{1,15}$/.test(words[0]) && !CMD_WORDS.has(words[0]) && words.length > 1) {
      const k = segmentKind(words.slice(1).join(' '), fns, depth + 1)
      if (k) return k
    }
  }
  const tool = words[0].replace(/^.*[\\/]/, '').replace(/\.(?:cmd|exe|ps1)$/i, '').toLowerCase()
  const rest = words.slice(1)
  const sub = (rest.find((w) => !w.startsWith('-')) ?? '').toLowerCase()
  switch (tool) {
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun': {
      if (sub === 'test' || sub === 't' || sub === 'tst') return LIST_ONLY(rest) ? null : 'tests'
      if (sub === 'start') return 'devServer'
      // npm run <script>, npm run-script <script>; yarn and pnpm also run a script by name.
      const runAt = rest.findIndex((w) => w === 'run' || w === 'run-script')
      const script = runAt >= 0 ? rest.slice(runAt + 1).find((w) => !w.startsWith('-')) : tool !== 'npm' ? sub : undefined
      const kind = script ? scriptKind(script) : null
      return kind === 'tests' && LIST_ONLY(rest) ? null : kind
    }
    case 'node': {
      if (rest.includes('--test')) return 'tests'
      const at = rest.findIndex((w) => !w.startsWith('-'))
      const file = (at >= 0 ? rest[at] : '').replace(/^["']|["']$/g, '')
      if (/(?:^|[\\/])(?:viewport-matrix|[\w.-]+-check)\.m?js$/i.test(file)) return 'check'
      if (RUNNER_SCRIPT.test(file)) return 'check'
      if (/(?:^|[\\/])scripts[\\/](?:test|test-quick)\.mjs$/i.test(file)) return LIST_ONLY(rest) ? null : 'tests' // node scripts/test.mjs is npm test
      if (/(?:^|[\\/])scripts[\\/]release[\\/]gate\.mjs$/i.test(file)) return 'tests' // node scripts/release/gate.mjs is release:gate
      if (/(?:^|[\\/])(?:package|appBuild|cargo-slot)\.mjs$/i.test(file)) return 'build' // node rust-shell/scripts/package.mjs: test builds
      // A tool's own script run with node (node node_modules/typescript/bin/tsc ...): read as that tool.
      const bin = /(?:^|[\\/])(tsc|vue-tsc|vite|electron-vite|jest|vitest|mocha|playwright|webpack|electron-builder)(?:\.[cm]?js)?$/i.exec(file)
      if (bin) return segmentKind([bin[1], ...rest.slice(at + 1)].join(' '), fns, depth + 1)
      // A wrapper script that runs the command after it (node watch-run.mjs node …/run-low.mjs cargo test): that command.
      return at >= 0 && /\.[cm]?js$/i.test(file) && rest.length > at + 1 && depth < 6 ? segmentKind(rest.slice(at + 1).join(' '), fns, depth + 1) : null
    }
    case 'tsc':
    case 'vue-tsc':
      return 'typecheck'
    case 'chrome':
    case 'msedge':
    case 'chromium':
    case 'chrome-headless-shell':
    case 'headless_shell':
      // A headless test browser the helper starts itself (screenshots, renders): one heavy job (SAFE-17).
      return rest.some((w) => /^["']?--headless/.test(w)) && !rest.some((w) => /^["']?--(?:dump-dom|print-to-pdf)/.test(w)) ? 'render' : null
    case 'vite':
      return sub === 'build' ? 'build' : 'devServer'
    case 'electron-vite':
    case 'next':
    case 'nuxt':
    case 'astro':
      return sub === 'build' ? 'build' : sub === 'dev' || sub === 'preview' || sub === 'start' || !sub ? 'devServer' : null
    case 'webpack':
    case 'rollup':
    case 'esbuild':
    case 'electron-builder':
      return 'build'
    case 'cargo':
      if (['test', 'nextest'].includes(sub)) return 'tests'
      if (['build', 'check', 'clippy', 'run', 'bench'].includes(sub)) return 'build'
      // A project's own task runner (cargo xtask check, cargo xtask test …): it builds itself, then runs the task.
      if (sub === 'xtask') {
        const task = (rest.slice(rest.indexOf('xtask') + 1).find((w) => !w.startsWith('-')) ?? '').toLowerCase()
        return /test/.test(task) ? 'tests' : /^(?:build|dist|package|ship|release)/.test(task) ? 'build' : 'check'
      }
      return null
    case 'go':
      return sub === 'test' ? 'tests' : sub === 'build' ? 'build' : null
    case 'dotnet':
      return sub === 'test' ? 'tests' : ['build', 'publish', 'run'].includes(sub) ? 'build' : null
    case 'gradle':
    case 'gradlew':
    case 'mvn':
    case 'mvnw':
    case 'msbuild':
      return /test/.test(sub) ? 'tests' : 'build'
    case 'playwright':
      return sub === 'test' || !sub ? 'tests' : null
    case 'jest':
    case 'vitest':
    case 'mocha':
    case 'pytest':
    case 'ava':
    case 'tap':
      return 'tests'
    case 'python':
    case 'python3':
    case 'py':
      return rest.join(' ').match(/(?:^|\s)-m\s+(?:pytest|unittest)\b/) ? 'tests' : null
    default:
      return null
  }
}

/**
 * Text a command only writes is never a command: a heredoc's body (bash `<<EOF` … `EOF`, `<<-'EOF'`) and a PowerShell
 * here-string's (`@'` … `'@`, `@"` … `"@`) are dropped, their opening line kept.
 */
export function withoutHereText(text: string): string {
  const out: string[] = []
  let end: RegExp | null = null
  for (const line of text.split('\n')) {
    if (end) {
      if (end.test(line)) end = null
      continue
    }
    out.push(line)
    const doc = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/.exec(line)
    if (doc) end = new RegExp(`^\\s*${doc[2].replace(/[.-]/g, '\\$&')}\\s*$`)
    else {
      const here = /@(['"])\s*$/.exec(line)
      if (here) end = new RegExp(`^${here[1]}@`)
    }
  }
  return out.join('\n')
}

/** A command's parts joined with &&, ||, ;, | or new lines, outside quotes (a quoted "a; npm test" is one word). */
export function commandParts(text: string): string[] {
  const parts: string[] = []
  let cur = ''
  let q: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < text.length) {
        cur += c + text[++i]
        continue
      }
      if (c === q) q = null
      cur += c
      continue
    }
    if (c === '"' || c === "'") {
      q = c
      cur += c
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '&&' || two === '||') {
      parts.push(cur)
      cur = ''
      i++
      continue
    }
    if (c === ';' || c === '|' || c === '\n') {
      parts.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  parts.push(cur)
  return parts.filter((p) => p.trim())
}

/**
 * A helper's shell command, read as a heavy job (the first heavy part of it), or null when nothing in it is heavy.
 * Parts joined with &&, ||, ;, | or new lines are read one by one ("cd x && npm test" is a test run); a wrapper's quoted
 * command (`cmd /c "cd x && npm test"`, `bash -c '…'`) is read the same way. Quoted words, heredoc bodies and
 * here-strings are text, never commands (a file written with "npm test" in it is not a test run).
 */
export function heavyCommand(command: unknown, depth = 0, fns?: ReadonlyMap<string, string>): HeavyCommand | null {
  const text = typeof command === 'string' ? command : Array.isArray(command) ? command.map(String).join(' ') : ''
  if (!text.trim()) return null
  const body = withoutHereText(text)
  // The functions it defines (a script's own `run() { LOW cargo "$@"; }`), with any its caller knew.
  let known = fns
  if (depth < 4 && /\(\s*\)\s*\{|\bfunction\s+[A-Za-z_]/.test(body)) {
    const own = shellFunctions(body)
    if (own.size) known = new Map([...(fns ?? []), ...own])
  }
  for (const seg of commandParts(body)) {
    const kind = segmentKind(seg, known, depth)
    if (kind) return heavy(kind)
    // A wrapper around a quoted command line: that line's own parts.
    const inner = unwrap(seg)
    if (depth < 3 && inner !== seg.trim() && commandParts(inner).length > 1) {
      const k = heavyCommand(inner, depth + 1, known)
      if (k) return k
    }
  }
  return null
}

/**
 * The part of a command line that makes it heavy ("node .evani/tmp/smoke2/shots.mjs before …"), or null when no part is.
 * A line waits as a whole, but what it starts with can be small (`rm -rf …; node shots.mjs …`, `cat x; npm test`): shown
 * by its first words alone it read as "a small command waiting 40 minutes" (2026-11-13), so the queue shows this part.
 */
export function heavyPart(command: unknown): string | null {
  const text = typeof command === 'string' ? command : ''
  if (!text.trim()) return null
  const body = withoutHereText(text)
  const fns = /\(\s*\)\s*\{|\bfunction\s+[A-Za-z_]/.test(body) ? shellFunctions(body) : undefined
  for (const seg of commandParts(body)) if (heavyCommand(seg, 0, fns)) return seg.replace(/\s+/g, ' ').trim()
  return null
}

/**
 * A queued command as the queue's rows and log show it: its heavy part first, then the line's own start when that
 * differs ("node shots.mjs … · in a line that starts: rm -rf .evani/tmp/…"). A line that starts with its heavy part, or
 * has none to find, is shown as written.
 */
export function shownCommand(command: string, max = 200): string {
  const flat = command.replace(/\s+/g, ' ').trim()
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s)
  const part = heavyPart(command)
  if (!part || flat.startsWith(part)) return cut(flat, max)
  const head = cut(part, Math.max(40, Math.floor(max * 0.6)))
  return cut(`${head} · in a line that starts: ${flat}`, max)
}

/**
 * The script files a command runs or sources (bash part.sh a1, source env.sh, . ./env.sh, pwsh -File x.ps1, & .\x.ps1),
 * as written: the step check reads them (small ones only), so a heavy command inside a helper's own script waits too.
 */
export function scriptFilesIn(command: unknown): { runs: string[]; sources: string[] } {
  const runs: string[] = []
  const sources: string[] = []
  const text = typeof command === 'string' ? withoutHereText(command) : ''
  const unq = (w: string) => w.replace(/^["']|["']$/g, '')
  for (const part of commandParts(text)) {
    const s = part.trim().replace(/^\(+\s*/, '')
    let m = /^(?:source|\.)\s+("[^"]+"|'[^']+'|\S+)/.exec(s)
    if (m) {
      sources.push(unq(m[1]))
      continue
    }
    m =
      /^(?:[^\s"']*[\\/])?(?:bash|sh|zsh|dash)(?:\.exe)?\s+(?:-[a-z]+\s+)*("[^"]+\.sh"|'[^']+\.sh'|[^\s"';|&]+\.sh)(?:\s|$)/i.exec(s) ??
      /^(?:[^\s"']*[\\/])?(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+(?:\w+\s+)?)*?-File\s+("[^"]+"|'[^']+'|\S+\.ps1)/i.exec(s) ??
      /^&?\s*("[^"]+\.(?:ps1|sh)"|'[^']+\.(?:ps1|sh)'|\.{0,2}[\\/]?[^\s"';|&]+\.(?:ps1|sh))(?:\s|$)/i.exec(s)
    if (m) runs.push(unq(m[1]))
  }
  return { runs, sources }
}

/**
 * A command read with the scripts it runs or sources (`read` gives a file's text, or null: missing or too big). The files
 * it sources lend their functions (LOW, run); a script it runs is read as its own command, with the functions its own
 * sourced files define. Pure: the reading is the caller's (src/main/computerQueue.ts, the step check).
 */
export function heavyWithScripts(command: unknown, read: (file: string) => string | null): HeavyCommand | null {
  const direct = heavyCommand(command)
  if (direct) return direct
  const { runs, sources } = scriptFilesIn(command)
  if (!runs.length && !sources.length) return null
  const seen = new Set<string>()
  const load = (f: string): string | null => {
    if (seen.has(f) || seen.size >= 8) return null
    seen.add(f)
    try { return read(f) } catch { return null }
  }
  const libOf = (files: readonly string[]): string[] => {
    const out: string[] = []
    for (const f of files) {
      const t = load(f)
      if (t === null) continue
      out.push(t)
      for (const g of scriptFilesIn(t).sources) {
        const u = load(g)
        if (u !== null) out.push(u)
      }
    }
    return out
  }
  const fns = shellFunctions(libOf(sources).join('\n'))
  if (fns.size) {
    const k = heavyCommand(command, 0, fns)
    if (k) return k
  }
  for (const r of runs) {
    const t = load(r)
    if (t === null) continue
    const own = shellFunctions(libOf(scriptFilesIn(t).sources).join('\n'))
    const k = heavyCommand(t, 0, new Map([...fns, ...own]))
    if (k) return k
  }
  return null
}

/** The shell tools whose commands the queue reads (Claude Code's and an OpenAI helper's, which is "Bash" too). */
export const QUEUE_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell'])
export const QUEUE_MATCHER = 'Bash|PowerShell'

/**
 * Whether a step waits in the queue at all: only a helper's (it has an agent id) Bash or PowerShell command that is
 * heavy. The orchestrator's own steps, question cards, orchestrator replies, messages and every other tool: never.
 */
export function heavyStepOf(input: { tool_name?: unknown; tool_input?: unknown; agent_id?: unknown } | null | undefined): HeavyCommand | null {
  if (!input || typeof input.agent_id !== 'string' || !input.agent_id) return null
  if (!QUEUE_TOOLS.has(String(input.tool_name ?? ''))) return null
  return heavyCommand((input.tool_input as { command?: unknown } | undefined)?.command)
}

// ---- Who goes first ----

const TIDY_WORDS = /\b(?:tidy|tidy-up|clean[- ]?up|housekeep\w*|prune|compress|archive old|refresh (?:the )?project map|sweep)\b/i
/**
 * A job's priority from its helper: the owner's own request first, then follow-up jobs, then background tidy-up.
 * `submittedRequest`: the owner's request it was filed under (src/shared/submittedRequest.ts), set by Evani.App only.
 */
export function priorityFor(run: { task?: string; submittedRequest?: unknown } | undefined | null): QueuePriority {
  if (!run) return 'followup'
  if (run.submittedRequest && typeof run.submittedRequest === 'object') return 'owner'
  if (TIDY_WORDS.test(String(run.task ?? ''))) return 'tidy'
  return 'followup'
}

// ---- What the screens show ----

export interface QueueEntryView {
  id: string
  projectId: string
  projectName: string
  runId: string
  thread: string // its helper's task, as the Threads row names it
  command: string // clipped, for the tooltip
  kind: HeavyKind
  label: string
  verb: string
  priority: QueuePriority
  state: 'running' | 'waiting'
  number: number // its place in the one numbered list: running 1…R, waiting R+1…
  queuedAt: number
  startedAt?: number
  slot?: number // 1-based, while running
  position?: number // 1-based, while waiting
  over?: boolean // running above a limit the owner lowered: it finishes normally
  background?: boolean // it runs on in the background (a dev server, a long test run)
  adopted?: boolean // it never asked: a heavy program its helper started, counted on its helper's row
  leftover?: boolean // its helper has ended; it stays on the row (and can be stopped) until its programs end
  stepAside?: boolean // running, By project: a higher project waits, so it gives up its place at its next safe point
  pausedTurn?: boolean // waiting, By project: work that stepped aside for a higher project; first in its project
  boosted?: boolean // its request has the lightning on (top priority): it goes before every other job (src/shared/requestBoost.ts)
  sections?: number // a Motion export made in sections at the same time
  cores?: number // the cores it counts for (when not its kind's usual share)
  gpu?: boolean // a heavy graphics-card job: at most GPU_JOB_LIMIT run at once (src/shared/gpuBrowserFlags.ts, SAFE-17)
  startNow?: boolean // waiting, and the owner may start it at once (a Motion export: "Start now")
  // Waiting for memory room: what it needs and what is free within the budget ("needs 9.5 GB of memory, 4.1 GB free
  // within the 80% budget"). Checked always for a job that says its memory, even with holding switched off.
  memWait?: string
  // Its helper has moved on to a newer step, so nothing waits on this one any more: listed last, it never starts, holds a
  // place or blocks the line, and goes when its helper ends (src/main/computerQueueCore.ts, "Starting by estimate").
  setAside?: boolean
}

/**
 * A heavy program a helper started outside the queue (a headless test browser, a Start-Process build, a dev server):
 * found by the processes panel (src/main/computerQueueOutsideCore.ts). It counts toward the limit and is shown under
 * "Running now"; it can't be made to wait, and the queue never stops it.
 */
export interface QueueOutsideView {
  id: string // "outside:<pid>:<start>"
  pid: number
  projectId: string
  projectName: string
  label: string // the processes panel's words: "Test browser: headless Chrome", "Rust compiler (rustc)"
  kind: ProcKind
  command?: string // its command line, shortened (the processes panel's detail), so resource_check can name it
  startedAt: number
  runId?: string // the helper (or 'orchestrator') that started it, when Evani.App can tell
  thread?: string // that helper's task, as Threads names it
  sure?: boolean // false: "Likely" (its command matches a step the helper ran; nothing proves it)
  cpu?: number // % of the whole computer, it and what it started (the processes panel's last look)
  memory?: number // bytes
  ram?: number // memory as % of the computer's
  fromBefore?: boolean // left running from before Evani.App restarted
  gpu?: boolean // a test browser that renders on the graphics card (counts toward the graphics-card bound, SAFE-17)
}

export const OUTSIDE_LINE = 'started outside the queue'
export const OUTSIDE_HELP = 'A heavy program a helper started without going through the queue. It counts toward the limit, so queued jobs wait while it uses the room; it can’t be made to wait, and the queue never stops it. Close it from the processes list if you need to.'

/** An outside program's second line, its key words first so a narrow panel never cuts them: "Started outside the queue · Evani.Dev · Likely: Ocean upgrade". */
export const outsideSub = (o: QueueOutsideView): string =>
  `${OUTSIDE_LINE[0].toUpperCase()}${OUTSIDE_LINE.slice(1)} · ${o.projectName || 'A project'}${o.thread ? ` · ${o.sure === false ? 'Likely: ' : ''}${o.thread}` : o.runId === 'orchestrator' ? ' · Orchestrator' : ''}${o.fromBefore ? ' · from before a restart' : ''}`

/** How many slots are in use: the queue's own running jobs and the heavy programs started outside it. */
export const slotsInUse = (view: Pick<QueueView, 'running'> & Partial<Pick<QueueView, 'outside'>>): number => view.running.length + (view.outside?.length ?? 0)

export interface QueueView {
  limit: number
  defaultLimit: number
  cores: number
  paused: boolean
  holding: boolean // the owner's "Hold heavy jobs in the queue" (on by default): off, nothing waits
  running: QueueEntryView[]
  waiting: QueueEntryView[]
  // The PC's own CPU use when the next job in line waits for room rather than for a free slot (null: not known).
  busyCpu?: CpuHold | null
  // The PC's memory in use when the next job in line waits because memory is over the budget (2026-11-08).
  busyMemory?: { percent: number; budget: number } | null
  // "By task" (the default) or "By project": which order admits the waiting jobs (an older answer has none: by task).
  mode?: QueueMode
  // The ranked projects, in the order the queue serves them (By project only).
  projects?: QueueProjectView[]
  // The one request with the lightning on (top priority; at most one, across all projects: the Threads tab's switch reads it).
  boosts?: BoostView[]
  // The owner chose "Don't show this again" on the card shown before the lightning goes on (saved with the queue's settings).
  boostNoCard?: boolean
  // Heavy programs helpers started outside the queue: counted toward the limit, shown under Running now (oldest first).
  outside?: QueueOutsideView[]
  // The computer's memory in GB (the default is 1 at 8 GB or less: defaultLimit).
  memGb?: number
  // Why only one heavy job runs at a time just now, whatever the limit (memory is short, or a careful start), in plain words.
  oneAtATime?: string
  // The owner hasn't set a number: past `limit` (the default), more jobs start while the PC's measured CPU and memory leave
  // room under his budget, up to LIMIT_MAX (2026-11-13). The screens show the places in use then (slotsShown).
  growsWithRoom?: boolean
  // The owner set the number himself (the stepper or Settings): it is fixed and never grows with the room.
  ownLimit?: boolean
  // Why waiting jobs are held on purpose while places are free (the computer is busy, room kept for the first in line,
  // memory, the graphics card), in plain words; shown above the Waiting list. Unset when nothing is held on purpose.
  heldNote?: string
}

/**
 * Why the next job waits on the CPU: the PC's CPU now (rounded), the owner's budget, the share the job itself would add
 * (`need`, % of the PC) and `settling` while the reading doesn't show the last start yet (a few seconds). Only the CPU:
 * a busy graphics card holds only another graphics-card job (SAFE-17), never a CPU-only one.
 */
export interface CpuHold { percent: number; budget: number; need?: number; settling?: true }
export function cpuHoldWords(h: CpuHold): string {
  if (h.settling) return `waiting a few seconds for the CPU reading to show the last start (CPU ${h.percent}%)`
  return h.need ? `CPU ${h.percent}% + ${h.need}% for the next job is over the ${h.budget}% budget` : `CPU ${h.percent}% (budget ${h.budget}%)`
}
/** The most places that can be in use: the owner's number, or LIMIT_MAX while it grows with the room. */
export const slotsTop = (view: Pick<QueueView, 'limit'> & Partial<Pick<QueueView, 'growsWithRoom'>>): number => (view.growsWithRoom ? LIMIT_MAX : view.limit)

/** The places the screens count against: the limit, or (growing with the room) the places in use when that is more. */
export const slotsShown = (view: Pick<QueueView, 'limit' | 'running'> & Partial<Pick<QueueView, 'outside' | 'growsWithRoom'>>): number =>
  view.growsWithRoom ? Math.min(LIMIT_MAX, Math.max(view.limit, slotsInUse(view))) : view.limit

export const emptyQueueView = (cores = 4): QueueView => ({ limit: defaultLimit(cores), defaultLimit: defaultLimit(cores), cores, paused: false, holding: true, mode: 'task', projects: [], running: [], waiting: [] })

export function ordinal(n: number): string {
  const t = n % 100
  if (t >= 11 && t <= 13) return `${n}th`
  return `${n}${n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'}`
}
export const minutesOf = (ms: number): string => (ms < 60_000 ? 'just now' : `${Math.round(ms / 60_000)} min`)

/** The line a helper's Threads row shows for its heavy job: "Running tests · slot 1 of 4 · 6 min", "Waiting for computer · 1st in line · 3 min". */
export function rowLine(e: QueueEntryView, view: Pick<QueueView, 'limit' | 'paused'> & Partial<Pick<QueueView, 'busyCpu' | 'busyMemory' | 'running' | 'outside' | 'growsWithRoom'>>, now: number): string {
  if (e.state === 'running') {
    const top = view.running ? slotsShown({ ...view, running: view.running }) : view.limit
    const slot = e.over ? 'over the new limit' : `slot ${e.slot} of ${Math.max(top, e.slot ?? 0)}`
    return `${e.verb}${e.leftover ? ' (left from its ended helper)' : ''}${e.boosted ? ` · ${BOOST_LINE}` : ''} · ${slot}${e.stepAside ? ` · ${STEP_ASIDE_LINE}` : ''} · ${minutesOf(now - (e.startedAt ?? now))}`
  }
  const place = `${ordinal(e.position ?? 1)} in line`
  if (view.paused) return `${QUEUE_LABEL} · queue paused · ${place}`
  if (e.setAside) return `${QUEUE_LABEL} · ${SET_ASIDE_LINE} · ${minutesOf(now - e.queuedAt)}`
  if (e.memWait) return `${QUEUE_LABEL} · waiting for memory room (${e.memWait}) · ${place} · ${minutesOf(now - e.queuedAt)}`
  const busy = e.position === 1 && view.busyMemory ? ` · memory full (${view.busyMemory.percent}%)` : e.position === 1 && view.busyCpu ? (view.busyCpu.settling ? ' · checking the CPU' : ` · PC busy (${view.busyCpu.percent}% CPU)`) : ''
  return `${QUEUE_LABEL}${e.boosted ? ` · ${BOOST_LINE}` : ''}${e.pausedTurn ? ' · stepped aside for a higher project' : ''} · ${place}${busy} · ${minutesOf(now - e.queuedAt)}`
}

/** The Threads list's button: "Computer queue · 4 of 4 · 5 waiting". */
export function buttonText(view: QueueView): string {
  const w = view.waiting.length
  const n = slotsInUse(view)
  if (view.holding === false) return `Computer queue · off · ${n} running`
  return view.paused ? `Computer queue · paused · ${w} waiting` : `Computer queue · ${n} of ${slotsShown(view)} · ${w} waiting`
}

/** The default's note: "Default: 4, set from this computer's 16 cores. Range 1–8." */
export const GROWS_NOTE = `While you haven’t set a number, more start (up to ${LIMIT_MAX}) when the computer’s CPU and memory have room under your budget.`
export const defaultNote = (view: Pick<QueueView, 'defaultLimit' | 'cores'> & Partial<Pick<QueueView, 'memGb' | 'oneAtATime' | 'growsWithRoom'>>): string =>
  `${
    view.memGb && view.memGb * 1024 ** 3 <= SMALL_MEMORY_BYTES && view.defaultLimit === 1
      ? `Default: 1, set from this computer’s ${Math.round(view.memGb)} GB of memory.`
      : `Default: ${view.defaultLimit}, set from this computer’s ${view.cores} cores.`
  }${view.growsWithRoom ? ` ${GROWS_NOTE}` : ''} Range ${LIMIT_MIN}–${LIMIT_MAX}.${view.oneAtATime ? ` One at a time for now: ${view.oneAtATime}.` : ''}`

/** A running entry's second line in the panel. */
export const entrySub = (e: QueueEntryView): string =>
  `${e.projectName} · ${e.label}${e.sections && e.sections > 1 ? ` · ${e.sections} sections at once` : ''}${e.boosted ? ` · ${BOOST_LINE}` : ''}${e.background ? ' · in the background' : ''}${e.adopted ? ' · started without queueing, counted here' : ''}${e.leftover ? ' · its helper ended' : ''}${e.over ? ' · over the new limit, finishes normally' : ''}${e.stepAside ? ` · ${STEP_ASIDE_LINE}` : ''}${e.pausedTurn ? ` · ${PAUSED_TURN_LINE}` : ''}${e.setAside ? ` · ${SET_ASIDE_LINE}` : ''}`

/** What a helper whose heavy step waited is told when it starts (one line, added to its step). */
export const startedAfterWait = (ms: number): string =>
  `Evani.App: this heavy step waited ${minutesOf(ms)} in the computer queue (other helpers were running tests or builds) and has now started. Nothing is wrong; carry on.`

/**
 * The background commands that ended, from the <task-notification> turn Claude Code gives a session when one ends (how
 * a helper hears of it: no system task_notification comes for those). Only ends (completed, failed, killed, stopped).
 */
export function taskEndsIn(text: unknown): { taskId: string; toolUseId?: string; status: string }[] {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return []
  const out: { taskId: string; toolUseId?: string; status: string }[] = []
  for (const block of text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
    const tag = (name: string) => block.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`))?.[1] ?? ''
    const taskId = tag('task-id')
    const status = tag('status').toLowerCase()
    if (!taskId || !['completed', 'failed', 'killed', 'stopped'].includes(status)) continue
    const toolUseId = tag('tool-use-id')
    out.push({ taskId, ...(toolUseId ? { toolUseId } : {}), status })
  }
  return out
}

/** The plain record a stall check leaves while a helper waits in the queue. */
export const stallCheckLine = (e: Pick<QueueEntryView, 'position'> | undefined, paused: boolean): string =>
  `It is waiting for the computer${e?.position ? ` (${ordinal(e.position)} in line)` : ''}${paused ? ', and the queue is paused' : ''}: not stuck`
