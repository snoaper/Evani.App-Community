// Updates without a pause (src/main/liveUpdate.ts): the plain logic, with no
// Electron in it, so tests/liveUpdate.test.mjs can run it with fakes.
//
// When only Evani.App's window changed (src/shared/updateKind.ts), Evani.App:
//   1. checks the change is still window-only and typechecks the folder;
//   2. builds it into a temp folder inside the app folder (so the build finds
//      node_modules), never into out/;
//   3. compares the new main and preload bundles with the running ones: they
//      must be byte-for-byte the same (apart from the build's own notes), or
//      the update needs Restart & update after all;
//   4. test-starts the new build hidden (--smoke-test, a throwaway profile);
//   5. adds the window's new files to out/renderer (they have new names; the
//      old ones stay until the reload worked), swaps index.html last, and
//      writes the new build stamp;
//   6. reloads the window (it saves what's on screen first) and waits for it to
//      say it's ready with no errors. If it doesn't, the previous window files
//      come back and it reloads again.
// Nothing else stops: chats, agents, the queue and Claude Code keep running in
// the main process the whole time.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BundleFiles } from '../shared/updateKind'
import type { BuildInfo } from '../shared/types'

// ---- The running build's notes: manifest and bundle file lists ----

export interface Manifest {
  fingerprint: string
  files: Record<string, string> // build file -> its hash
}

// A manifest file ({ version, fingerprint, files }), only if it's for
// `fingerprint` and its files really add up to it (`fingerprintOf`).
export function readManifest(file: string, fingerprint: string | null, fingerprintOf: (files: Record<string, string>) => string): Manifest | null {
  if (!fingerprint) return null
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as { fingerprint?: string; files?: Record<string, string> }
    if (m?.fingerprint !== fingerprint || !m.files || typeof m.files !== 'object') return null
    return fingerprintOf(m.files) === fingerprint ? { fingerprint, files: m.files } : null
  } catch {
    return null
  }
}

export function manifestJson(m: Manifest, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, fingerprint: m.fingerprint, ...extra, files: m.files }, null, 1)
}

// The source files of each bundle in an out/ folder (null if any list is missing).
export function readBundleFiles(outDir: string, listName: string): BundleFiles | null {
  const read = (bundle: string): Set<string> | null => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(outDir, bundle, listName), 'utf8')) as { files?: unknown }
      return Array.isArray(j?.files) ? new Set(j.files.map(String)) : null
    } catch {
      return null
    }
  }
  const main = read('main')
  const preload = read('preload')
  const renderer = read('renderer')
  return main && preload && renderer ? { main, preload, renderer } : null
}

// ---- Comparing builds ----

// Every file under `dir`, as posix paths relative to it.
export function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(child)
      else if (e.isFile()) out.push(child)
    }
  }
  walk('')
  return out.sort()
}

function sameFile(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a)
    const sb = fs.statSync(b)
    if (sa.size !== sb.size) return false
    const hash = (f: string) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex')
    return hash(a) === hash(b)
  } catch {
    return false
  }
}

// Files that differ between two folders (changed, or in only one), leaving out `ignore`.
export function diffDirs(a: string, b: string, ignore: ReadonlySet<string> = new Set()): string[] {
  const left = new Set(listFiles(a).filter((f) => !ignore.has(f)))
  const right = new Set(listFiles(b).filter((f) => !ignore.has(f)))
  const out: string[] = []
  for (const f of left) if (!right.has(f) || !sameFile(path.join(a, f), path.join(b, f))) out.push(f)
  for (const f of right) if (!left.has(f)) out.push(f)
  return out.sort()
}

// The parts of a build that only describe it (written by the updater, the
// build's file lists): left out when comparing bundles.
export function buildNotes(manifestName: string, listName: string): Set<string> {
  return new Set(['vibedeck-build.json', manifestName, listName])
}

// The new build's main and preload bundles against the running ones.
export function backgroundDiff(newOut: string, runningOut: string, notes: ReadonlySet<string>): string[] {
  return ['main', 'preload'].flatMap((b) => diffDirs(path.join(newOut, b), path.join(runningOut, b), notes).map((f) => `${b}/${f}`))
}

// ---- Swapping the window's files ----

export interface RendererPlan {
  add: string[] // new files (hashed names): copied in before the reload
  replace: string[] // files in both that differ (index.html, the file list): swapped, backed up
  stale: string[] // old files the new window doesn't use: removed once the reload worked
  unchanged: boolean // nothing the window loads differs (only its notes, if anything)
}

export function planRendererSwap(runningRenderer: string, newRenderer: string, notes: ReadonlySet<string>): RendererPlan {
  const old = new Set(listFiles(runningRenderer))
  const next = listFiles(newRenderer)
  const add: string[] = []
  const replace: string[] = []
  for (const f of next) {
    if (!old.has(f)) add.push(f)
    else if (!sameFile(path.join(runningRenderer, f), path.join(newRenderer, f))) replace.push(f)
  }
  const nextSet = new Set(next)
  const stale = [...old].filter((f) => !nextSet.has(f)).sort()
  // index.html last: until it's swapped the window's old page finds all its old files.
  replace.sort((a, b) => (a === 'index.html' ? 1 : b === 'index.html' ? -1 : a.localeCompare(b)))
  const unchanged = add.length === 0 && stale.length === 0 && replace.every((f) => notes.has(f))
  return { add, replace, stale, unchanged }
}

// Files written into a folder, kept so they can be put back.
export interface FileChanges {
  root: string
  backupDir: string
  created: string[] // didn't exist before: removed on rollback
  replaced: string[] // backed up to backupDir first: restored on rollback
}

function writeAtomic(target: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.vd-new`
  fs.writeFileSync(temp, data)
  try {
    fs.renameSync(temp, target)
  } catch {
    // Something has the file open without sharing (rare on Windows): overwrite it in place.
    fs.copyFileSync(temp, target)
    fs.rmSync(temp, { force: true })
  }
}

// Write each file (relative path -> source file or content) into `root`;
// anything it replaces is copied to `backupDir` first. On an error part-way,
// what was written is put back before the error is passed on.
export function writeFiles(root: string, files: [string, { from: string } | { data: string }][], backupDir: string): FileChanges {
  const changes: FileChanges = { root, backupDir, created: [], replaced: [] }
  try {
    for (const [rel, src] of files) {
      const target = path.join(root, rel)
      const data = 'from' in src ? fs.readFileSync(src.from) : src.data
      if (fs.existsSync(target)) {
        const backup = path.join(backupDir, rel)
        fs.mkdirSync(path.dirname(backup), { recursive: true })
        fs.copyFileSync(target, backup)
        changes.replaced.push(rel)
      } else changes.created.push(rel)
      writeAtomic(target, data)
    }
  } catch (e) {
    undoFiles(changes)
    throw e
  }
  return changes
}

// Put back what writeFiles changed. Returns what couldn't be put back.
export function undoFiles(changes: FileChanges): string[] {
  const problems: string[] = []
  // Restored in reverse, so index.html (written last) is put back first.
  for (const rel of [...changes.replaced].reverse()) {
    try {
      writeAtomic(path.join(changes.root, rel), fs.readFileSync(path.join(changes.backupDir, rel)))
    } catch (e) {
      problems.push(`${rel}: ${(e as Error).message}`)
    }
  }
  for (const rel of changes.created) {
    try {
      fs.rmSync(path.join(changes.root, rel), { force: true })
    } catch (e) {
      problems.push(`${rel}: ${(e as Error).message}`)
    }
  }
  return problems
}

// Old window files nobody loads any more (after the reload worked).
export function removeFiles(root: string, files: string[]): number {
  let removed = 0
  for (const rel of files) {
    try {
      fs.rmSync(path.join(root, rel), { force: true })
      removed++
    } catch {
      // Left for the next full update, which rebuilds out/ from scratch.
    }
  }
  return removed
}

// ---- The whole update ----

export interface CommandOutcome {
  ok: boolean
  summary: string // e.g. "exit code 0 in 4.1s"
  output: string // the end of its output, for the report
}

export interface CurrentTree {
  fingerprint: string
  files: Record<string, string>
}

export interface LiveCheck {
  pending: boolean
  live: boolean
  reason: string
  current: CurrentTree | null // the folder now (what gets built)
}

// The running build's kind ('self', 'release', ...) from its stamp: the one thing a window update keeps.
function keptKind(outDir: string): string | undefined {
  try {
    const k = (JSON.parse(fs.readFileSync(path.join(outDir, 'main', 'vibedeck-build.json'), 'utf8')) as { kind?: unknown }).kind
    return typeof k === 'string' ? k : undefined
  } catch {
    return undefined
  }
}

export interface Source {
  commit: string
  short: string
  dirty: boolean
  changedFiles: number
  subject: string
  // The window's version label (src/shared/buildLabel.ts): commits up to the commit (null: Git couldn't say) and
  // whether the tree differs from it. Left out, the label says its revision is unknown, never an old number.
  count?: number | null
  unsaved?: boolean
}

export interface LiveDeps {
  outDir: string // the running build (out/)
  workDir: string // this update's temp folder (inside the app folder)
  backupDir: string // where replaced files are kept
  manifestName: string
  listName: string
  log: (line: string) => void
  progress: (text: string) => void
  check: () => Promise<LiveCheck>
  source: () => Source | Promise<Source> // read with git, off the main thread
  typecheck: () => Promise<CommandOutcome>
  build: (outDir: string) => Promise<CommandOutcome>
  smoke: (outDir: string) => Promise<CommandOutcome>
  // Just before the files change: keep "What's in this update", ask the window
  // to save what's on screen, hide the pages drawn over it.
  beforeSwap: (reload: boolean) => Promise<void>
  // The running build's notes changed: tell the update check (src/main/updatePending.ts).
  adopt: (stamp: BuildInfo, manifest: Manifest, bundles: BundleFiles | null) => void
  restoreAdopted: () => void
  reload: () => Promise<{ ok: boolean; why?: string }>
  // The build showed the update isn't window-only after all.
  markNotLive: (fingerprint: string, reason: string) => void
  now: () => number
}

export interface LiveStep {
  name: string
  status: 'ok' | 'failed' | 'skipped'
  detail: string
  ms: number
}

export interface LiveOutcome {
  result: 'success' | 'failed' | 'refused'
  reason: string // plain words
  step?: string // the step that failed
  steps: LiveStep[]
  reloaded: boolean // the window was reloaded with the new files
  rolledBack: boolean // the new files went in and were taken out again
  build?: BuildInfo
  outputs: { name: string; output: string }[]
}

class Stop extends Error {
  readonly kind: 'failed' | 'refused'
  constructor(kind: 'failed' | 'refused', message: string) {
    super(message)
    this.kind = kind
  }
}

export async function runLiveUpdate(d: LiveDeps): Promise<LiveOutcome> {
  const steps: LiveStep[] = []
  const outputs: { name: string; output: string }[] = []
  let reloaded = false
  let rolledBack = false
  let build: BuildInfo | undefined
  const notes = buildNotes(d.manifestName, d.listName)

  const step = async <T>(name: string, text: string, fn: () => Promise<T>): Promise<T> => {
    d.progress(text)
    d.log(`-- ${name}`)
    const started = d.now()
    const s: LiveStep = { name, status: 'ok', detail: '', ms: 0 }
    steps.push(s)
    try {
      const value = await fn()
      s.ms = d.now() - started
      d.log(`   ${name}: ok in ${(s.ms / 1000).toFixed(1)}s`)
      return value
    } catch (e) {
      s.status = 'failed'
      s.detail = (e as Error).message
      s.ms = d.now() - started
      d.log(`   ${name}: ${e instanceof Stop && e.kind === 'refused' ? 'not a window-only update' : 'FAILED'}: ${s.detail}`)
      throw e
    }
  }
  const command = async (name: string, run: () => Promise<CommandOutcome>, fail: (c: CommandOutcome) => string) => {
    const c = await run()
    outputs.push({ name, output: c.output })
    d.log(`   ${name}: ${c.summary}`)
    if (!c.ok) throw new Stop('failed', fail(c))
    return c
  }

  try {
    const tree = await step('Check what changed', 'Checking what changed…', async () => {
      const c = await d.check()
      if (!c.pending) throw new Stop('refused', 'There is nothing new to install.')
      if (!c.live || !c.current) throw new Stop('refused', c.reason)
      return c.current
    })
    const source = await d.source()

    await step('Typecheck', 'Checking the new code…', () => command('Typecheck', d.typecheck, (c) => `TypeScript found errors (${c.summary}).`))

    const newOut = path.join(d.workDir, 'out')
    await step('Build', 'Building the new window (about a minute)…', () => command('Build', () => d.build(newOut), (c) => `The build failed (${c.summary}).`))

    await step('Check only the window changed', 'Making sure only the window changed…', async () => {
      const differ = backgroundDiff(newOut, d.outDir, notes)
      if (differ.length) {
        const reason =
          `Building it showed this update also changes Evani.App's background process (${differ.slice(0, 3).join(', ')}` +
          `${differ.length > 3 ? `, and ${differ.length - 3} more` : ''}), so it needs Restart & update.`
        d.markNotLive(tree.fingerprint, reason)
        throw new Stop('refused', reason)
      }
    })

    await step('Smoke test', 'Test-starting the new version…', () => command('Smoke test', () => d.smoke(newOut), (c) => `The new version didn't start cleanly (${c.summary}).`))

    const plan = planRendererSwap(path.join(d.outDir, 'renderer'), path.join(newOut, 'renderer'), notes)
    const newBundles = readBundleFiles(newOut, d.listName)
    // What kind of build this is stays (a release stays a release); every git fact is this update's own.
    build = { ...source, ...(keptKind(d.outDir) ? { kind: keptKind(d.outDir) } : {}), builtAt: new Date(d.now()).toISOString(), fingerprint: tree.fingerprint, live: true }
    const manifest: Manifest = { fingerprint: tree.fingerprint, files: tree.files }

    await step('Update the window', plan.unchanged ? 'Finishing the update…' : 'Updating the window…', async () => {
      await d.beforeSwap(!plan.unchanged)
      const rendererRoot = path.join(d.outDir, 'renderer')
      // Unchanged: only the window's notes (its file list) can differ; they're written without a reload.
      const windowFiles = writeFiles(
        rendererRoot,
        [...plan.add, ...plan.replace].map((f) => [f, { from: path.join(newOut, 'renderer', f) }]),
        path.join(d.backupDir, 'renderer')
      )
      let stampFiles: FileChanges
      try {
        stampFiles = writeFiles(
          d.outDir,
          [
            ['main/vibedeck-build.json', { data: JSON.stringify(build, null, 2) }],
            [`main/${d.manifestName}`, { data: manifestJson(manifest) }],
            ...(['main', 'preload'] as const)
              .filter((b) => fs.existsSync(path.join(newOut, b, d.listName)))
              .map((b): [string, { from: string }] => [`${b}/${d.listName}`, { from: path.join(newOut, b, d.listName) }])
          ],
          d.backupDir
        )
      } catch (e) {
        undoFiles(windowFiles)
        throw e
      }
      // Straight after writing the stamp, so a check never sees one without the other.
      d.adopt(build!, manifest, newBundles)
      if (plan.unchanged) return
      reloaded = true
      const r = await d.reload()
      if (r.ok) {
        const removed = removeFiles(rendererRoot, plan.stale)
        d.log(`   window reloaded; ${plan.add.length} file(s) added, ${plan.replace.length} replaced, ${removed} old file(s) removed`)
        return
      }
      // The new window didn't come up cleanly: the previous one comes back.
      rolledBack = true
      const problems = [...undoFiles(windowFiles), ...undoFiles(stampFiles)]
      d.restoreAdopted()
      const again = await d.reload()
      throw new Stop(
        'failed',
        `The new window didn't start cleanly (${r.why ?? 'unknown'}), so the previous one was put back` +
          `${again.ok ? '' : ` (it reloaded with a problem too: ${again.why ?? 'unknown'})`}` +
          `${problems.length ? `; some files couldn't be put back: ${problems.join('; ')}` : ''}.`
      )
    })
    return { result: 'success', reason: plan.unchanged ? 'Installed: nothing in the window changed, so it wasn\'t reloaded.' : "Evani.App's window was updated. Work kept running.", steps, reloaded, rolledBack, build, outputs }
  } catch (e) {
    const failed = steps.find((s) => s.status === 'failed')
    const kind = e instanceof Stop ? e.kind : 'failed'
    return { result: kind, reason: (e as Error).message, step: failed?.name, steps, reloaded, rolledBack, build, outputs }
  }
}

// ---- The report, when it failed ----

const fence = (text: string) => {
  const body = String(text || '').trimEnd() || '(empty)'
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((m) => m.length))
  const marks = '`'.repeat(longest + 1)
  return `${marks}\n${body}\n${marks}`
}

export function liveReport(o: { id: string; when: string; outcome: LiveOutcome; folder: string }): string {
  const { outcome } = o
  const lines = [
    "# Evani.App's window update didn't work",
    '',
    `- **When:** ${o.when} (update ${o.id})`,
    `- **Failed at:** ${outcome.step ?? 'unknown'}`,
    `- **Why:** ${outcome.reason}`,
    `- **Folder:** \`${o.folder}\``,
    '',
    outcome.rolledBack
      ? 'The new window files were put back to the previous ones, and the window reloaded.'
      : 'Nothing in the running Evani.App was changed.',
    'No work was paused: chats and agents kept running the whole time. Your source files were not touched, so you can fix the problem and update again, or use Restart & update.',
    '',
    '## Steps',
    '',
    '| Step | Result | Time | Detail |',
    '|---|---|---|---|',
    ...outcome.steps.map((s) => `| ${s.name} | ${s.status} | ${(s.ms / 1000).toFixed(1)}s | ${s.detail.split('\n')[0].replace(/\|/g, '\\|').slice(0, 300)} |`),
    ''
  ]
  for (const out of outcome.outputs) lines.push(`## ${out.name}`, '', fence(out.output), '')
  return lines.join('\n')
}

// The end of a command's output (the report keeps it short).
export function tailText(text: string, maxLines = 120, maxChars = 16_000): string {
  let t = String(text || '').replace(/\r\n/g, '\n').trimEnd()
  const all = t.split('\n')
  if (all.length > maxLines) t = `… (${all.length - maxLines} earlier lines)\n${all.slice(-maxLines).join('\n')}`
  if (t.length > maxChars) t = `…${t.slice(-maxChars)}`
  return t
}
