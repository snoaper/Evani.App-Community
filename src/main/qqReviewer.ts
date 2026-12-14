// QQloop's reviewer, for real (docs/qqloop.md): its Agent SDK session (read-only by allowlist:
// qqLoopCore.ts reviewerOptions) and the collector that gathers what it needs, so it doesn't
// explore: the diff of the changed files, the builder's own build and test runs, screenshots
// and captures, the latest Monitor report. Each round's inputs are written to
// <project>/.vibedeck/qqloop/<builder>/round-<n>/ (the reviewer may Read them).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { query, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { requireModelAllowed } from '../shared/modelToggles'
import { IMAGE_FILE, type QQInputs, type QQRequest } from '../shared/qqLoop'
import { reviewerOptions, turnSession, visualReviewerOptions, type QQBuilder, type QQReviewerSpec, type QQSession } from './qqLoopCore'
import type { QQPacketResult, QQPicture } from '../shared/qqVisual'
import type { QQWantedView } from '../shared/qqVisualViews'
import { collectVisualPacket, pngFacts } from './qqVisualPacketCore'
import { goneFromWorktreeText, goneRoot, mergedSources, worktreeHomes } from './worktreeHomesCore'
import type { QQOwnSteps } from './qqOwnChangesCore'
import { takeVideoFrames, type FrameDeps } from './qqVideoFramesCore'
import { takeBackupPictures, type BackupResult } from './qqBackupCaptureCore'
import { findFfmpeg, runLowPriority } from './kitVideoCore'
import { pictureBlocks, pictureMediaType } from './qqVisualCore'
import { getState } from './store'
import { pauseGate } from './pauseGateCore'
import { claudeEnv } from './claude'
import { accountOf } from './accountDirs'
import { providerSessionFor, providerViews } from './modelProviderTool'
import { applyProviderOptions } from '../shared/modelProviders'
import { helperRefusal, sideSessionProvider } from '../shared/ownModel'
import { withCacheTtl } from './cacheTtl'
import { accountName, ownSession } from './procOwner'
import { lowerNewSessions } from './workPriority'
import { sweepWorkJob } from './processJob'
import { killTree } from './killTree'
import { timeHelperRun } from './timeSplit'
import { capture as browserCapture, pageState } from './browser'
import { askCodex } from './runModel'
import { claudeShapedReply, tierOfClaudeModel, type HelperPlan } from './runModelCore'
import { validateQQReviewer } from './qqReviewerRoute'
import { qqFreshSessionProblem } from '../shared/qqReviewKinds'
import { qqWithLastWords } from '../shared/qqReviewerRetry'

// ---- The session ----

// `visual`: Visual review. No tools and an empty folder, on either engine, with its pictures attached to its turn.
export function openReviewer(o: { project: Pick<Project, 'id' | 'path' | 'name'>; builderId: string; account: string; spec: QQReviewerSpec; system: string; cwd: string; visual?: boolean }): QQSession {
  const validate = () => { if (o.spec.engine && o.spec.account) validateQQReviewer({ ...o.spec, engine: o.spec.engine, account: o.spec.account }) }
  validate()
  const claudePath = getState().settings.claudePath?.trim() ?? ''
  // A project (or builder) on a model of the user's own reviews on that model, never on Claude
  // (src/shared/ownModel.ts). Can't use it: a plain error, which qqLoopCore turns into "review skipped".
  const full = getState().projects.find((p) => p.id === o.project.id)
  const own = sideSessionProvider(full, o.account)
  let provider: { env: Record<string, string>; model: string } | null = null
  if (own) {
    const s = providerSessionFor(own.id, own.model)
    const name = providerViews().find((v) => v.id === own.id)?.name ?? 'your own model'
    if ('error' in s) throw new Error(helperRefusal(name, s.error))
    provider = s
  } else {
    // No Claude account and a ChatGPT sign-in: it reviews on Codex (runModel.ts). Nothing that can
    // run it: a plain reason, which qqLoopCore turns into "review skipped".
    if (o.spec.engine === 'codex' && o.spec.account) return codexReviewer(o, { account: o.spec.account, label: o.spec.label }, validate)
    if (o.spec.engine !== 'claude' || !o.spec.account) throw new Error('No eligible reviewer account was selected. Review skipped.')
  }
  // On a provider, the Claude account folder is the project's (where the transcript goes), as for its workers.
  const account = provider && full ? accountOf(full) : o.account
  const work = o.visual ? 'QQloop visual review' : 'QQloop review'
  const who = o.visual ? 'QQloop visual reviewer' : 'QQloop reviewer'
  // Nothing of the project is in reach of a Visual reviewer: its folder is empty, and goes when it closes.
  const empty = o.visual ? fs.mkdtempSync(path.join(os.tmpdir(), 'evani-visual-review-')) : ''
  const clearEmpty = () => { if (empty) try { fs.rmSync(empty, { recursive: true, force: true }) } catch { /* a temp folder; cleared with the rest */ } }
  const abort = new AbortController()
  const env = withCacheTtl({ ...claudeEnv(account), VIBEDECK_PROJECT_ID: o.project.id }, account)
  // Restart & update: its next step is refused (pauseGateCore.ts), so it ends its turn there, nothing cut off.
  const gate = () => pauseGate.preTool(o.project.id)
  const built = (o.visual ? visualReviewerOptions : reviewerOptions)({ cwd: empty || o.cwd, model: o.spec.model, effort: o.spec.effort, system: o.system, env, abort, gate, ...(claudePath ? { claudePath } : {}) }) as Options
  const options = provider ? applyProviderOptions(built, provider.env, provider.model) : built
  // A second opinion is a fresh conversation (QQ-10): never one that resumes, continues or forks the helper's.
  const reused = qqFreshSessionProblem(options as Record<string, unknown>)
  if (reused) { clearEmpty(); throw new Error(reused) }
  // The reviewer program's last words (stderr), kept for its current turn: a crash then says why (qqWithLastWords).
  let lastWords = ''
  options.stderr = (data: string) => { lastWords = (lastWords + data).slice(-4000) }
  // The owner's own pick may be a model set to Manual; never one switched off.
  if (options.model) requireModelAllowed(options.model, !!o.spec.picked)
  // Inside Evani.App's own jobs (listed, stoppable, ended with Evani.App) at "below normal" priority.
  const owned = ownSession(options, { name: `${o.project.name} · ${who}`, account: accountName(o.account), project: o.project.path, projectId: o.project.id, kind: 'review' }, { belowNormal: true })
  let q: ReturnType<typeof query> | null = null
  const session = turnSession(
    (turns) =>
      (async function* () {
        try {
          q = query({ prompt: turns as AsyncIterable<any>, options })
          lowerNewSessions()
          sweepWorkJob()
          yield* q
        } finally {
          owned.end()
        }
      })(),
    () => {
      abort.abort()
      try {
        q?.close()
      } catch {
        // Already gone.
      }
      owned.end()
    },
    (m) => {
      owned.output(m)
      // Each review turn is a job in "Where time goes" (timeSplit.ts): its time, model time and cache use.
      if (m?.type === 'result') timeHelperRun(o.project.id, work, m, { reviewer: true })
    },
    // Each picture once, with its label before it: the session already holds what it was shown.
    o.visual ? attachOnce() : undefined
  )
  // Stop in the processes list closes it the usual way.
  owned.onStop(() => session.close())
  // Each turn counts as a side session working, so the update pause waits for its end.
  const label = `${o.project.name} · ${who}`
  return {
    ask(text, signal, pictures) {
      validate()
      if (options.model) requireModelAllowed(options.model, !!o.spec.picked)
      const busy = pauseGate.track('reviewer', label, o.project.id)
      lastWords = ''
      return session.ask(text, signal, pictures)
        .catch((e: unknown) => { throw new Error(qqWithLastWords((e as Error)?.message || String(e), lastWords)) })
        .finally(() => busy.end())
    },
    close: () => {
      session.close()
      clearEmpty()
    },
    get closed() {
      return session.closed
    }
  }
}

// A Visual reviewer's turn: its pictures, as the Agent SDK takes them. Exported for the stand-in reviewer's proof.
export function attachOnce(read: (file: string) => Buffer = (f) => fs.readFileSync(f)): (text: string, pictures: readonly QQPicture[]) => string | readonly unknown[] {
  const sent = new Set<string>()
  return (text, pictures) => {
    const fresh = pictures.filter((p) => !sent.has(p.file))
    for (const p of fresh) sent.add(p.file)
    return fresh.length ? pictureBlocks(text, fresh, read) : text
  }
}

// ---- On a ChatGPT sign-in ----

// A picture bigger than this isn't attached (it stays named in the words). Visual review's are checked smaller already.
const MAX_ATTACHED_BYTES = 12_000_000

// What askCodex attaches with `-i` (runModelCore.ts askCodexNow writes them to its empty folder). One that can't
// be read is left out and said in the log, never a failed review.
export function codexPictures(pictures: readonly QQPicture[] | undefined, read: (file: string) => Buffer = (f) => fs.readFileSync(f)): HelperPlan['images'] {
  return (pictures ?? []).flatMap((p) => {
    try {
      const data = read(p.file)
      return data.length && data.length <= MAX_ATTACHED_BYTES ? [{ mediaType: pictureMediaType(p.file), data: data.toString('base64') }] : []
    } catch {
      return []
    }
  })
}

// A turn may take as long as the review's own deadline allows (qqLoopCore ends it there).
const CODEX_TURN_MS = 30 * 60_000
const EARLIER_TURNS = 2
const clipTurn = (s: string, n = 6_000) => (s.length > n ? `${s.slice(0, n)}\n… (clipped)` : s)

// Each turn is one read-only Codex run (runModel.ts askCodex: the Codex workers' guards, nothing
// written), with the turns before it (clipped) in its request, so a follow-up ("reply again as
// JSON", "review these aspects too") reads as one. Where Codex's sandbox can't read files here,
// it reviews from the brief alone (the diff and checks are in it) and says so. Its pictures are always
// attached: before, it was only given their paths, and had none at all where read mode couldn't run.
// `visual`: no tools and an empty folder (askCodex's text mode), so its pictures and numbers are all it has.
function codexReviewer(o: { project: Pick<Project, 'id' | 'path' | 'name'>; spec: QQReviewerSpec; system: string; cwd: string; visual?: boolean }, on: { account: string; label: string }, validate: () => void): QQSession {
  const earlier: { ask: string; reply: string }[] = []
  let closed = false
  let busy = false
  const stop = new AbortController()
  return {
    async ask(text, signal, pictures) {
      if (closed) throw new Error('the reviewer session has ended')
      if (busy) throw new Error('the reviewer is still answering')
      busy = true
      const both = new AbortController()
      const abort = () => both.abort()
      signal?.addEventListener('abort', abort, { once: true })
      stop.signal.addEventListener('abort', abort, { once: true })
      try {
        const before = earlier
          .slice(-EARLIER_TURNS)
          .map((t) => `<earlier-turn>\n<you-were-asked>\n${clipTurn(t.ask)}\n</you-were-asked>\n<you-replied>\n${clipTurn(t.reply)}\n</you-replied>\n</earlier-turn>`)
          .join('\n\n')
        const plan: HelperPlan = {
          model: o.spec.model,
          system: o.system,
          prompt: `${before ? `${before}\n\n` : ''}${text}${o.visual && pictures?.length ? `\n\nThe attached pictures, in order:\n${pictures.map((p) => p.label).join('\n')}` : ''}`,
          images: codexPictures(pictures),
          schema: null,
          tier: tierOfClaudeModel(o.spec.model),
          effort: o.spec.effort ?? null,
          output: 'text',
          tools: o.visual ? 'none' : 'read'
        }
        // The owner's own pick (Settings or the brief card) may be a model set to Manual, as on Claude (requireModelAllowed
        // above): its model is the trusted choice here, so Codex doesn't refuse it as "not offered". Never one switched off.
        const r = await askCodex({ kind: o.visual ? 'QQloop visual review' : 'QQloop review', cwd: o.cwd, projectId: o.project.id, timeoutMs: CODEX_TURN_MS, readFallback: 'text', signal: both.signal, validate, credits: 'owner', ...(o.spec.picked ? { userModel: o.spec.model } : {}) }, plan, on)
        earlier.push({ ask: text, reply: r.text })
        // A job in "Where time goes" (timeSplit.ts), as the Claude reviewer's turns are.
        timeHelperRun(o.project.id, o.visual ? 'QQloop visual review' : 'QQloop review', JSON.parse(claudeShapedReply({ output: 'json', schema: null }, r)), { reviewer: true })
        return r.text
      } finally {
        busy = false
        signal?.removeEventListener('abort', abort)
        stop.signal.removeEventListener('abort', abort)
      }
    },
    close() {
      closed = true
      stop.abort()
    },
    get closed() {
      return closed
    }
  }
}

// ---- The collector ----

const MAX_DIFF_IN_BRIEF = 12_000
const MAX_DIFF_FILE = 2_000_000
const MONITOR_FRESH_MS = 3 * 60 * 60_000

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 30_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }))
  })
}

const inside = (root: string, file: string): boolean => {
  const rel = path.relative(root, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'builder'

function sameAddress(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return x.host === y.host && (y.pathname.startsWith(x.pathname) || x.pathname.startsWith(y.pathname))
  } catch {
    return false
  }
}

// The checkouts (a folder holding .git: the project or a worktree) the given files and folders sit in, each once; a path in
// none stands for its own folder. A child of a helper's command saves inside the checkout it runs in.
export function workRoots(paths: readonly string[]): string[] {
  const out = new Set<string>()
  const seen = new Map<string, string>()
  for (const raw of paths) {
    if (!raw) continue
    const start = path.resolve(raw)
    let dir = start
    try { if (!fs.statSync(start).isDirectory()) dir = path.dirname(start) } catch { dir = path.extname(start) ? path.dirname(start) : start }
    const from = dir
    let found: string | undefined
    for (let i = 0; i < 40 && !found; i++) {
      const known = seen.get(dir)
      if (known) { found = known; break }
      if (fs.existsSync(path.join(dir, '.git'))) found = dir
      const up = path.dirname(dir)
      if (up === dir) break
      if (!found) dir = up
    }
    const root = found ?? from
    seen.set(from, root)
    out.add(root)
  }
  return [...out]
}

// Visual review's packet for one round: only what the helper listed, checked, and kept with the round. `own`: the
// helper's own steps (qqOwnChanges.ts), so only its own changes can make its pictures old. `endedAt`: its run is over,
// so nothing saved since is its change (a shared review Evani.App re-runs by itself after the helper ended).
// `shared`: a request's shared review, rebuilt from its deliveries: the visual-review.json files the run holding the work
// wrote or listed itself are looked at too, and the newest wins (QQ-15: the website redesign's built pages, not an older
// helper's concept page). Frames a view asks of a video ("video", "at") are taken by Evani.App first (qqVideoFramesCore.ts).
// `others`: the files other helpers edited while it ran (their saves are never its change: qqOwnChangesCore.ts lastOwnChange).
export async function collectPacket(o: { project: Pick<Project, 'path'>; own?: QQOwnSteps; endedAt?: number; others?: readonly string[]; builderId: string; request: QQRequest; submission: number; builder: QQBuilder; shared?: boolean; frameDeps?: FrameDeps; expected?: readonly QQWantedView[] }): Promise<QQPacketResult> {
  const dir = path.join(o.project.path, '.vibedeck', 'qqloop', safeName(o.builderId), `round-${o.submission}`)
  const scope = o.request.scope
  try {
    fs.mkdirSync(dir, { recursive: true })
    const ignore = path.join(o.project.path, '.vibedeck', 'qqloop', '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Evani.App QQloop review inputs\n*\n')
  } catch {
    // collectVisualPacket says plainly if the pictures can't be kept.
  }
  const own = o.own
  // A helper's worktree removed after its merge: its listed files are read as their copies in the project folder, and one
  // in neither place is named plainly (worktreeHomesCore.ts mergedSources).
  const { sources, root, gone } = mergedSources(worktreeHomes, o.project.path, [...(scope.captures ?? []), ...(o.shared ? own?.manifests ?? [] : []), ...(scope.files ?? []), ...o.builder.files], o.builder.cwd || o.project.path)
  const frames = await takeVideoFrames({ sources, root, outDir: dir, deps: o.frameDeps ?? { findFfmpeg, run: runLowPriority } }).catch(() => undefined)
  // Its own work folders: the checkout its session runs in and those of the files it edited or wrote itself.
  const roots = own ? workRoots([o.builder.cwd || o.project.path, ...o.builder.files, ...own.writes.filter((w) => !w.failed).map((w) => w.path)]) : []
  const result = collectVisualPacket({ sources, root, changed: [...(scope.files ?? []), ...o.builder.files], edited: o.builder.files, outDir: dir, ...(own ? { own } : {}), ...(o.endedAt !== undefined ? { endedAt: o.endedAt } : {}), ...(o.others?.length ? { others: o.others } : {}), ...(roots.length ? { roots } : {}), ...(frames?.size ? { frames } : {}), ...(o.expected?.length ? { want: o.expected } : {}) })
  const missing = !result.ok && result.sig?.startsWith('missing:') ? result.sig.slice('missing:'.length) : undefined
  const was = missing ? goneRoot(gone, missing) : undefined
  return was && missing && !result.ok ? { ...result, why: goneFromWorktreeText(missing, was) } : result
}

// A fixed view of an earlier round that is in no form this round (qqVisualViews.ts): Evani.App opens its page at its
// width in its own hidden, muted, isolated capture window (htmlPreviewHost.ts) and keeps the screenshot with the round.
// Any failure comes back as a plain reason: the helper is asked for it, and only then the owner (qqVisualNoPacket).
export async function recaptureView(o: { project: Pick<Project, 'path'>; builderId: string; submission: number; name: string; url: string; width: number }): Promise<{ ok: true; file: string } | { ok: false; why: string }> {
  try {
    // Loaded only when a view is taken again, so this module still loads where Electron's windows don't (its tests).
    const { captureHtmlPreview } = await import('./htmlPreviewHost')
    const shot = await captureHtmlPreview(o.url, AbortSignal.timeout(30_000), { width: o.width, height: Math.round(Math.min(2400, Math.max(600, o.width * 0.625))) }, { sameOrigin: true })
    const data = Buffer.from(shot.png, 'base64')
    const facts = pngFacts(data)
    if (!facts) return { ok: false, why: 'the screenshot came back unreadable' }
    if (facts.blank) return { ok: false, why: 'the page came out blank (it may not have loaded)' }
    const dir = path.join(o.project.path, '.vibedeck', 'qqloop', safeName(o.builderId), `round-${o.submission}`)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `retaken-${safeName(o.name)}.png`)
    fs.writeFileSync(file, data)
    return { ok: true, file }
  } catch (e) {
    return { ok: false, why: ((e as Error)?.message || String(e)).slice(0, 200) }
  }
}

// A project's own capture command (qqBackupCaptureCore.ts): no shell, no window, below-normal priority, told to stay hidden
// and muted; at its time limit it and its children are stopped by its own process id, never by name.
function runCaptureCommand(command: string, args: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    let done = false
    let child: ReturnType<typeof spawn>
    const finish = (code: number | null) => { if (!done) { done = true; clearTimeout(timer); resolve({ code }) } }
    try {
      child = spawn(command, args, { cwd: o.cwd, env: { ...process.env, ...o.env, EVANI_CAPTURE_HIDDEN: '1', EVANI_CAPTURE_MUTED: '1' }, windowsHide: true, stdio: 'ignore', shell: false, detached: process.platform !== 'win32' })
    } catch {
      return resolve({ code: null })
    }
    const timer = setTimeout(() => {
      const pid = child.pid
      if (pid !== undefined) {
        // The whole tree (Windows) or its process group (Mac, Linux), time-limited: killTree.ts.
        void killTree(pid)
      }
      finish(null)
    }, o.timeoutMs)
    if (child.pid !== undefined) { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* it still runs */ } }
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })
}

// Visual review's backup (see QQ-17; the ways are in qqBackupCaptureCore.ts): the helper's pictures are missing or
// refused, so Evani.App takes pictures of the work itself, kept in the round's folder. Never throws; a failure comes
// back with what was tried.
export async function backupPictures(o: { project: Pick<Project, 'path'>; builderId: string; request: QQRequest; submission: number; builder: QQBuilder; why: string }): Promise<BackupResult> {
  const dir = path.join(o.project.path, '.vibedeck', 'qqloop', safeName(o.builderId), `round-${o.submission}`)
  const scope = o.request.scope
  const root = o.builder.cwd || o.project.path
  return takeBackupPictures({
    sources: [...(scope.captures ?? []), ...(scope.files ?? []), ...o.builder.files],
    urls: scope.urls ?? [],
    root,
    projectRoot: o.project.path,
    outDir: dir,
    why: o.why,
    deps: {
      recapture: (r) => recaptureView({ project: o.project, builderId: o.builderId, submission: o.submission, ...r }),
      findFfmpeg,
      run: runLowPriority,
      runCommand: runCaptureCommand
    }
  })
}

export async function collectInputs(o: {
  project: Pick<Project, 'id' | 'path'>
  builderId: string
  request: QQRequest
  submission: number
  builder: QQBuilder
  checks: QQInputs['checks']
  part?: number // one part of a review split by size (qqBatch.ts): its own folder, its own diff
}): Promise<QQInputs> {
  const root = o.builder.cwd || o.project.path
  const notes: string[] = []
  const dir = path.join(o.project.path, '.vibedeck', 'qqloop', safeName(o.builderId), `round-${o.submission}${o.part ? `-part-${o.part}` : ''}`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const ignore = path.join(o.project.path, '.vibedeck', 'qqloop', '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Evani.App QQloop review inputs\n*\n')
  } catch {
    // The reviewer still gets everything in its brief.
  }
  const resolve = (f: string) => (path.isAbsolute(f) ? path.normalize(f) : path.resolve(root, f))
  const changed = [...new Set([...o.builder.files, ...(o.request.scope.files ?? [])].map(resolve))].slice(0, 80)

  // The diff of the changed files (tracked ones against the last commit; new files listed).
  let diff: string | undefined
  let diffFile: string | undefined
  const repo = await git(root, ['rev-parse', '--show-toplevel'])
  if (repo.ok && changed.length) {
    const top = path.normalize(repo.out.trim())
    const inRepo = changed.filter((f) => inside(top, f)).map((f) => path.relative(top, f))
    if (inRepo.length) {
      const d = await git(top, ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', 'HEAD', '--', ...inRepo])
      const fresh = await git(top, ['ls-files', '--others', '--exclude-standard', '--', ...inRepo])
      const added = fresh.out.split(/\r?\n/).filter(Boolean)
      const text = `${d.out}${added.length ? `\n# New files (not in git yet; Read them):\n${added.map((f) => `#   ${path.join(top, f)}`).join('\n')}\n` : ''}`
      if (text.trim()) {
        try {
          diffFile = path.join(dir, 'diff.patch')
          fs.writeFileSync(diffFile, text.slice(0, MAX_DIFF_FILE))
        } catch {
          diffFile = undefined
        }
        diff = text.length > MAX_DIFF_IN_BRIEF ? `${text.slice(0, MAX_DIFF_IN_BRIEF)}\n… (clipped; the full diff is in ${diffFile ?? 'the changed files'})` : text
      }
    }
  } else if (!repo.ok) notes.push('This project folder has no git history, so there is no diff: read the changed files.')

  // Pictures: the captures the builder listed, images it changed, a Browser capture, the Monitor's.
  const images: string[] = []
  const addImage = (f: string) => {
    if (images.length < 16 && IMAGE_FILE.test(f) && !images.includes(f) && fs.existsSync(f)) images.push(f)
  }
  for (const f of o.request.scope.captures ?? []) addImage(resolve(f))
  for (const f of changed) addImage(f)
  const missing = (o.request.scope.captures ?? []).map(resolve).filter((f) => !fs.existsSync(f))
  if (missing.length) notes.push(`These captures weren't found: ${missing.slice(0, 6).join('; ')}`)

  const urls = o.request.scope.urls ?? []
  if (urls.length) {
    try {
      const shown = pageState(o.project.id)?.url ?? ''
      if (shown && urls.some((u) => sameAddress(u, shown))) {
        const shot = await browserCapture(o.project.id)
        if (shot?.png) {
          const file = path.join(dir, 'browser.png')
          fs.writeFileSync(file, Buffer.from(shot.png, 'base64'))
          images.unshift(file)
          notes.push(`browser.png is the Browser tab showing ${shown}.`)
        }
      } else notes.push(`The pages under review (${urls.slice(0, 4).join(', ')}) weren't open in the Browser tab: judge them from the captures the builder sent.`)
    } catch {
      notes.push("The Browser tab's page couldn't be captured.")
    }
  }

  try {
    const monitorRoot = path.join(o.project.path, '.vibedeck', 'monitor')
    const latest = fs.readFileSync(path.join(monitorRoot, 'latest'), 'utf8').split(/\r?\n/)[0]?.trim()
    const packet = latest ? path.join(monitorRoot, latest) : ''
    if (packet && fs.existsSync(packet) && Date.now() - fs.statSync(packet).mtimeMs < MONITOR_FRESH_MS) {
      notes.push(`The latest Monitor report (how the page ran: frame rate, errors, memory): ${path.join(packet, 'summary.md')}`)
      const shots = path.join(packet, 'screenshots')
      if (fs.existsSync(shots)) for (const f of fs.readdirSync(shots).slice(-3)) addImage(path.join(shots, f))
    }
  } catch {
    // No Monitor report.
  }

  try {
    fs.writeFileSync(
      path.join(dir, 'request.json'),
      JSON.stringify({ submission: o.submission, builder: o.builderId, summary: o.request.summary, scope: o.request.scope, partial: o.request.partial, changed, checks: o.checks.map((c) => ({ command: c.command, ok: c.ok })), images, notes }, null, 2)
    )
  } catch {
    // Kept in the brief only.
  }
  return { dir, changed, ...(diff ? { diff } : {}), ...(diffFile ? { diffFile } : {}), checks: o.checks, images, notes }
}
