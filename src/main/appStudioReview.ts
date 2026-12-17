// App Studio as the review-before-release stage for EXISTING apps (see
// src/shared/appStudioApps.ts). The main-process side; the parts without
// Electron are:
//
//   appStudioDetect.ts      which apps a project has (read-only)
//   appStudioTree.ts        git: refs, fingerprints, what changed, "before" trees
//   appStudioServe.ts       the previews' servers
//   appStudioReviewCore.ts  the store, the studio_review tool, ship tickets
//   appStudioPanes.ts       the two device frames (isolated web views)
//
// Here: attaching apps (kept in userData/app-studio/existing-apps.json; the
// project's files are never changed), starting and stopping each review's
// previews (the "after" in the app's own folder, the "before" from a git ref
// in a tree under userData/app-studio/review-trees, or the live site in its
// own view), "What changed" (one cheap Claude call, cached by before and
// after), decisions per after-version ("Request changes" goes to the
// project's orchestrator through the queue), shipping per target (the
// project's own publish command or Android build, never run by itself: a plan,
// then a second explicit confirmation with a ticket, and only when this
// version is approved or you confirmed shipping without approval), and the
// orchestrator's studio_review tool with its "Ready to review" card.

import { app as electronApp, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  CHANGES_JSON_SCHEMA,
  CHANGES_SYSTEM,
  androidShipPlan,
  appForFiles,
  isNotALiveSite,
  isReleaseReviewApp,
  applyAppEdit,
  beforeLabel,
  afterLabel,
  parseAfter,
  parseBefore,
  resolveBefore,
  reviewCall,
  shipGate,
  studioReviewItemId,
  summarizeChanges,
  webShipPlan,
  type AfterSpec,
  type AppCandidate,
  type AppEdit,
  type AppReview,
  type AppShipState,
  type AppShipView,
  type BeforeFacts,
  type BeforeOptions,
  type BeforeRequest,
  type ChangeSummary,
  type ReleaseTarget,
  type ReviewChanges,
  type ReviewProgress,
  type ReviewRun,
  type ReviewStatus,
  type ReviewThread,
  type ReviewCardHow,
  type StudioApp,
  type StudioAppView,
  type StudioReviewCard
} from '../shared/appStudioApps'
import { summariseBuildFailure } from '../shared/appStudio'
import type { Project, ThreadReview } from '../shared/types'
import { accountOf } from './accountDirs'
import { getActivity } from './activity'
import { getToolchain } from './appStudio'
import { raiseBuild, settleBuildFailures } from './attentionSpots'
import { runCapacitor, runNpm, runTool, toolEnv, type DevServer, type RunResult } from './appStudioDev'
import { detectApps } from './appStudioDetect'
import { cardBackOnOpen, cardOf, createAppStore, createStudioReviewTool, createTickets, requestChangesText, type StoreData } from './appStudioReviewCore'
import { setStudioReviewHandler } from './appStudioReviewTool'
import { portAnswers, runningServer, startAppServer } from './appStudioServe'
import {
  PREVIEW_MANIFEST_FILE,
  beforeForPreview,
  comparisonsFor,
  parsePreviewManifest,
  previewWithStart,
  type Comparisons,
  type PreviewManifest
} from '../shared/previewManifest'
import * as tree from './appStudioTree'
import * as chat from './chat'
import { claudeRunsThroughShell } from './claude'
import { runModel } from './runModel'
import { queue } from './queueControl'
import { checkImages, picturesLabel } from '../shared/imageAttach'
import { findProject } from './store'
import { getThreadReviews } from './threadReview'
import { projectKeyEnv } from './keyVault'

const isWindows = process.platform === 'win32'

let ui: WebContents | null = null

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

export function setReviewUi(webContents: WebContents): void {
  ui = webContents
  webContents.once('destroyed', () => void stopAllReviews())
}

const dataDir = (...parts: string[]) => path.join(electronApp.getPath('userData'), 'app-studio', ...parts)
const treesRoot = () => dataDir('review-trees')

// ---- The store ----

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}

const store = createAppStore({
  load: () => {
    try {
      return JSON.parse(fs.readFileSync(dataDir('existing-apps.json'), 'utf8')) as StoreData
    } catch {
      return null
    }
  },
  save: (data) => writeJson(dataDir('existing-apps.json'), data),
  now: Date.now,
  newId: () => crypto.randomUUID()
})

const tickets = createTickets({ now: Date.now, newId: () => crypto.randomUUID() })

const changed = (projectId: string) => send('studio:appsChanged', projectId)

// ---- Apps ----

function appDir(project: Project, app: Pick<StudioApp, 'rel'>): string {
  return app.rel ? path.join(project.path, ...app.rel.split('/')) : project.path
}

function appOf(projectId: string, appId: string): { project: Project; app: StudioApp; dir: string } {
  const project = findProject(projectId)
  const app = store.app(projectId, String(appId))
  if (!app) throw new Error('That app isn’t in App Studio any more.')
  return { project, app, dir: appDir(project, app) }
}

function reviewOf(projectId: string, reviewId: string): { project: Project; app: StudioApp; dir: string; review: AppReview } {
  const review = store.review(String(reviewId))
  if (!review || review.projectId !== projectId) throw new Error('That review is gone.')
  return { ...appOf(projectId, review.appId), review }
}

async function gitOf(dir: string): Promise<{ root: string; spec: string } | null> {
  const root = await tree.gitRoot(dir)
  if (!root) return null
  return { root, spec: tree.specOf(root, dir) }
}

async function fingerprint(dir: string, after: AfterSpec): Promise<string | null> {
  if (!fs.existsSync(dir)) return null
  const g = await gitOf(dir).catch(() => null)
  if (!g) return tree.folderFingerprint(dir)
  if (after.kind === 'ref') {
    const commit = await tree.commitOf(g.root, after.ref)
    return commit ? tree.refFingerprint(commit) : null
  }
  return tree.workingFingerprint(g.root, g.spec).catch(() => null)
}

function readScripts(dir: string): Record<string, string> {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    return p?.scripts && typeof p.scripts === 'object' ? p.scripts : {}
  } catch {
    return {}
  }
}

export async function listApps(projectId: string): Promise<StudioAppView[]> {
  const project = findProject(projectId)
  const out: StudioAppView[] = []
  for (const app of store.apps(projectId)) {
    const dir = appDir(project, app)
    const review = store.openReviewOf(projectId, app.id)
    const fp = await fingerprint(dir, review?.after ?? { kind: 'working' }).catch(() => null)
    out.push({ ...app, state: store.state(projectId, app.id, fp), fingerprint: fp, ...(review ? { review } : {}), path: dir, ...(fs.existsSync(dir) ? {} : { missing: true }) })
  }
  return out
}

// Apps found in the project that aren't attached (and that you didn't say no to).
export function suggestApps(projectId: string, all = false): AppCandidate[] {
  const project = findProject(projectId)
  const attached = new Set(store.apps(projectId).map((a) => a.rel))
  const dismissed = new Set(store.dismissed(projectId))
  return detectApps(project.path, { projectName: project.name }).filter((c) => !attached.has(c.rel) && (all || !dismissed.has(c.rel)))
}

export function attachApp(projectId: string, rel: string, edit?: AppEdit): StudioApp {
  const project = findProject(projectId)
  const wanted = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  let candidate = detectApps(project.path, { projectName: project.name }).find((c) => c.rel === wanted)
  if (!candidate && wanted) {
    // A folder you picked that the scan doesn't reach: look at it on its own.
    const dir = path.join(project.path, ...wanted.split('/'))
    const inside = path.relative(project.path, dir)
    if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('The app has to be inside the project folder.')
    const own = detectApps(dir, { maxDepth: 0, projectName: path.basename(dir) })[0]
    if (own) candidate = { ...own, rel: wanted }
  }
  if (!candidate) throw new Error('No web app, HTML site or mobile app project was found there.')
  let app = store.attach(projectId, candidate, 'user')
  if (edit) app = store.update(projectId, applyAppEdit(app, edit))
  changed(projectId)
  return app
}

export function updateApp(projectId: string, appId: string, edit: AppEdit): StudioApp {
  const { app, dir } = appOf(projectId, appId)
  const next = applyAppEdit(app, edit ?? {})
  if (next.deployScript) next.deployCommand = readScripts(dir)[next.deployScript]
  const saved = store.update(projectId, next)
  changed(projectId)
  return saved
}

export async function removeApp(projectId: string, appId: string): Promise<void> {
  for (const r of store.reviews(projectId).filter((x) => x.appId === appId && x.open)) await closeReview(projectId, r.id)
  store.remove(projectId, appId)
  changed(projectId)
}

export function dismissSuggestion(projectId: string, rel: string): void {
  findProject(projectId)
  store.dismiss(projectId, String(rel ?? ''))
}

// ---- The side-by-sides (the app's .vibedeck/preview.json, src/shared/previewManifest.ts) ----

interface ManifestRead {
  manifest: PreviewManifest | null
  file?: string
  error?: string
  warnings: string[]
}

// The app's own preview settings file (its folder first, then the project's), from the working copy.
function readManifest(project: Project, dir: string): ManifestRead {
  const places = [path.join(dir, ...PREVIEW_MANIFEST_FILE.split('/'))]
  if (path.resolve(dir) !== path.resolve(project.path)) places.push(path.join(project.path, ...PREVIEW_MANIFEST_FILE.split('/')))
  for (const file of places) {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parsePreviewManifest(text)
    if (!parsed.ok) return { manifest: null, file, error: parsed.error, warnings: [] }
    return { manifest: parsed.manifest, file, warnings: parsed.warnings }
  }
  return { manifest: null, warnings: [] }
}

// The screens and devices the picker lists for an app.
export function comparisons(projectId: string, appId: string): Comparisons {
  const { project, app, dir } = appOf(projectId, appId)
  const m = readManifest(project, dir)
  return comparisonsFor(m.manifest, app.preview.path, {
    ...(m.file ? { file: m.file } : {}),
    ...(m.error ? { error: m.error } : {}),
    warnings: m.warnings,
    android: !!app.android?.folder || app.targets.includes('android')
  })
}

// For the Android phones (appStudioAndroid.ts): a review's app, its preview
// settings, its side-by-sides, and the working copy's dev server (started when needed).
export function reviewContext(projectId: string, reviewId: string) {
  const { project, app, dir, review } = reviewOf(projectId, reviewId)
  if (!fs.existsSync(dir)) throw new Error(`The app’s folder (${app.rel || project.path}) isn’t there any more.`)
  const m = readManifest(project, dir)
  return {
    project,
    app,
    dir,
    review,
    manifest: m.manifest,
    comparisons: comparisons(projectId, app.id),
    // The working copy's preview server (shared with the web frames' "after").
    afterServer: async (): Promise<string> => {
      const afterApp: StudioApp = { ...app, preview: previewWithStart(app.preview, m.manifest) }
      const reuse = review.after.kind === 'working' ? m.manifest?.start?.port : undefined
      return (await startSide(project, afterApp, dir, { ...review, after: { kind: 'working' } }, 'after', { kind: 'working' }, reuse)).url
    },
    progress: (side: 'before' | 'after', line: string) => progress(project.id, review.id, { side, line: line.slice(0, 300) })
  }
}

// ---- Before and after ----

const NO_FACTS: BeforeFacts = { head: null, releaseTag: null, mainRef: null, refExists: () => false }

async function resolveFor(project: Project, dir: string, app: StudioApp, asked: BeforeRequest | null) {
  const g = await gitOf(dir).catch(() => null)
  const facts = g ? await tree.beforeFacts(g.root, asked?.kind === 'ref' ? asked.ref : undefined) : NO_FACTS
  const wantsThread = (asked?.kind === 'keyword' && asked.which === 'thread') || (!asked && app.beforeDefault === 'thread')
  if (g && wantsThread) facts.threadBase = await threadBase(project, g.root, g.spec)
  return resolveBefore(asked, app, facts)
}

const THREAD_RECENT_MS = 3 * 24 * 3600_000

// "Before this thread's changes": the last commit before the recent threads
// that changed this app started (finished in the last few days, not closed).
async function threadBase(project: Project, gitRootDir: string, spec: string): Promise<{ commit: string; task: string } | null> {
  const { reviews } = await getThreadReviews(project).catch(() => ({ reviews: {} as Record<string, ThreadReview> }))
  const prefix = spec === '.' ? '' : `${spec}/`.toLowerCase()
  const now = Date.now()
  const runs = getActivity(project.id).runs.filter((run) => {
    const r = reviews[run.id]
    if (!run.endedAt || !r || now - run.endedAt > THREAD_RECENT_MS || r.state === 'resolved' || r.state === 'done') return false
    return [...r.uncommitted, ...r.committed].some((f) => !prefix || f.split('\\').join('/').toLowerCase().startsWith(prefix))
  })
  if (!runs.length) return null
  const first = runs.reduce((a, b) => (a.startedAt <= b.startedAt ? a : b))
  const out = await tree.git(gitRootDir, ['rev-list', '-1', `--before=${new Date(first.startedAt).toISOString()}`, 'HEAD']).catch(() => '')
  const commit = out.trim()
  return /^[0-9a-f]{40,64}$/.test(commit) ? { commit, task: first.task } : null
}

async function checkAfter(dir: string, after: AfterSpec): Promise<string | null> {
  if (after.kind === 'working') return null
  const g = await gitOf(dir)
  if (!g) return 'This app isn’t in a git repository, so only its working copy can be shown.'
  return (await tree.commitOf(g.root, after.ref)) ? null : `There is no git ref "${after.ref}" in this repository.`
}

export async function beforeOptions(projectId: string, appId: string): Promise<BeforeOptions> {
  const { app, dir } = appOf(projectId, appId)
  const project = findProject(projectId)
  const g = await gitOf(dir).catch(() => null)
  const facts = g ? await tree.beforeFacts(g.root) : NO_FACTS
  const thread = g ? await threadBase(project, g.root, g.spec) : null
  return {
    ...(app.live.url && !isNotALiveSite(app.live.url) ? { live: app.live.url } : {}),
    ...(thread ? { thread: thread.task } : {}),
    ...(facts.head ? { head: facts.head.slice(0, 7) } : {}),
    ...(facts.releaseTag ? { release: facts.releaseTag } : {}),
    ...(facts.mainRef ? { main: facts.mainRef } : {})
  }
}

// Open (or show again) the review of an app. before/after as the tool takes them.
export async function openReview(projectId: string, appId: string, o: { before?: string; after?: string; requestedBy?: AppReview['requestedBy'] } = {}): Promise<AppReview> {
  const { app, dir } = appOf(projectId, appId)
  const existing = store.openReviewOf(projectId, appId)
  if (existing && o.before === undefined && o.after === undefined) return existing
  const asked = o.before ? parseBefore(o.before) : null
  if (o.before && !asked) throw new Error(`“${o.before}” isn’t something to compare against.`)
  const before = await resolveFor(findProject(projectId), dir, app, asked)
  if (!before.ok) throw new Error(before.error)
  const after = parseAfter(o.after) ?? { kind: 'working' as const }
  const afterError = await checkAfter(dir, after)
  if (afterError) throw new Error(afterError)
  if (existing) await stopReview(projectId, existing.id)
  const { review } = store.openReview({ projectId, appId, before: before.before, after, requestedBy: o.requestedBy ?? 'user' })
  changed(projectId)
  return review
}

// ---- Running a review: the servers and trees ----

interface Running {
  server: DevServer
  treeDir?: string
  key: string // reviewId:side
  spec: string // what it was started for (the side's source and the app's preview settings)
}

const running = new Map<string, Running>()
const starting = new Map<string, Promise<{ url: string; commit?: string }>>()
const preparing = new Map<string, Promise<{ dir: string; repo: string; nodeModules?: string }>>()

const progress = (projectId: string, reviewId: string, p: ReviewProgress) => send('studio:reviewProgress', projectId, reviewId, p)

function hashText(text: string): string {
  return crypto.createHash('sha1').update(text.toLowerCase()).digest('hex').slice(0, 8)
}

// A "before" (or a ref "after") tree: exported once per commit, reused while it's kept.
async function prepareTree(project: Project, app: StudioApp, dir: string, ref: string, onLine: (l: string) => void): Promise<{ dir: string; repo: string; treeApp: string; nodeModules?: string; commit: string }> {
  const g = await gitOf(dir)
  if (!g) throw new Error('This app isn’t in a git repository, so there’s no earlier version to show. Compare it with the live site instead.')
  const commit = await tree.commitOf(g.root, ref)
  if (!commit) throw new Error(`There is no git ref "${ref}" in this repository.`)
  const key = `${hashText(g.root)}-${commit.slice(0, 12)}${app.preview.mode === 'vite' ? '' : '-s'}`
  const treeDir = path.join(treesRoot(), key)
  let job = preparing.get(treeDir)
  if (!job) {
    job = (async () => {
      const meta = tree.readTreeMeta(treeDir)
      const repo = path.join(treeDir, 'repo')
      if (meta && fs.existsSync(repo)) {
        tree.writeTreeMeta(treeDir, { ...meta, usedAt: Date.now() })
        const nm = path.join(repo, ...(g.spec === '.' ? [] : g.spec.split('/')), 'node_modules')
        return { dir: treeDir, repo, ...(fs.existsSync(nm) ? { nodeModules: fs.realpathSync.native(nm) } : {}) }
      }
      if (fs.existsSync(treeDir)) tree.removeTree(treeDir)
      fs.mkdirSync(treeDir, { recursive: true })
      // Room first: the trees together stay under the cap.
      tree.pruneTrees(treesRoot(), { keep: treesInUse(treeDir) })
      onLine(`Exporting ${ref === 'HEAD' ? 'the last commit' : ref} (${commit.slice(0, 7)}) with git archive…`)
      const exported = await tree.exportTree({ gitRootDir: g.root, commit, dir: treeDir })
      const treeApp = path.join(exported.repo, ...(g.spec === '.' ? [] : g.spec.split('/')))
      // Vite's cache is moved out by the wrapper config, so the project's own
      // node_modules can be shared; other tools may write into node_modules,
      // so they get a cached install of their own.
      const deps =
        app.preview.mode === 'vite'
          ? await tree.provideDeps({ treeAppDir: treeApp, sourceAppDir: dir, cacheRoot: dataDir('review-deps'), onLine })
          : await tree.provideDeps({ treeAppDir: treeApp, sourceAppDir: path.join(treeDir, 'no-source'), cacheRoot: dataDir('review-deps'), onLine })
      tree.writeTreeMeta(treeDir, { commit, gitRoot: g.root, createdAt: Date.now(), usedAt: Date.now(), bytes: exported.bytes, links: deps.links, deps: deps.how })
      onLine(deps.how === 'linked' ? 'Using the project’s own building blocks (same dependencies).' : deps.how === 'cached' ? 'Using that version’s own building blocks.' : 'No building blocks needed.')
      return { dir: treeDir, repo: exported.repo, ...(deps.nodeModules ? { nodeModules: fs.realpathSync.native(deps.nodeModules) } : {}) }
    })().finally(() => preparing.delete(treeDir))
    preparing.set(treeDir, job)
  }
  const made = await job
  return { ...made, treeApp: path.join(made.repo, ...(g.spec === '.' ? [] : g.spec.split('/'))), commit }
}

function treesInUse(also?: string): Set<string> {
  const keep = new Set<string>()
  for (const r of running.values()) if (r.treeDir) keep.add(r.treeDir)
  for (const dir of preparing.keys()) keep.add(dir)
  if (also) keep.add(also)
  return keep
}

const runDir = (projectId: string, appId: string, side: string) => dataDir('review-run', `${projectId.slice(0, 8)}-${appId}-${side}`)

// app: with its preview settings as they apply (the manifest's start-up folded in);
// source: what this side shows, when it isn't the review's own (the live site run here).
async function startSide(
  project: Project,
  app: StudioApp,
  dir: string,
  review: AppReview,
  side: 'before' | 'after',
  source?: AppReview['before'] | AppReview['after'],
  reuse?: number // a port where the app may already be running (the working copy only)
): Promise<{ url: string; commit?: string }> {
  const key = `${review.id}:${side}`
  const spec0 = source ?? (side === 'before' ? review.before : review.after)
  const wanted = JSON.stringify([spec0, app.preview, app.framework])
  const live = running.get(key)
  if (live && !live.server.exited && live.spec === wanted) return { url: live.server.url }
  if (live) {
    // Started for something else (the review now compares another version, or the settings changed).
    running.delete(key)
    await live.server.stop().catch(() => {})
  }
  let job = starting.get(`${key}|${wanted}`)
  if (job) return job
  const onLine = (line: string) => progress(project.id, review.id, { side, line: line.slice(0, 300) })
  job = (async () => {
    const spec = spec0
    let server: DevServer
    let treeDir: string | undefined
    let commit: string | undefined
    if (spec.kind === 'working' && reuse && (await portAnswers(reuse))) {
      onLine(`${app.name} is already running on port ${reuse}; using it.`)
      server = runningServer(dir, reuse)
    } else if (spec.kind === 'working') {
      onLine(`Starting ${app.name}’s preview from your working copy…`)
      server = await startAppServer({
        appDir: dir,
        preview: app.preview,
        framework: app.framework,
        runDir: runDir(project.id, app.id, 'working'),
        allow: [(await gitOf(dir).catch(() => null))?.root ?? dir],
        onLine,
        extraEnv: projectKeyEnv(project.id) // the project's keys (Settings > Keys)
      })
    } else if (spec.kind === 'ref') {
      const t = await prepareTree(project, app, dir, spec.ref, onLine)
      treeDir = t.dir
      commit = t.commit
      onLine(`Starting the preview of ${spec.ref === 'HEAD' ? 'the last commit' : spec.ref}…`)
      server = await startAppServer({
        appDir: t.treeApp,
        preview: app.preview,
        framework: app.framework,
        runDir: path.join(t.dir, 'run'),
        allow: [t.repo, ...(t.nodeModules ? [t.nodeModules] : [])],
        onLine,
        noPlainFallback: true,
        extraEnv: projectKeyEnv(project.id)
      })
    } else throw new Error('Nothing to start.')
    running.set(key, { server, key, spec: wanted, ...(treeDir ? { treeDir } : {}) })
    server.onExit(() => {
      if (running.get(key)?.server === server) running.delete(key)
      send('studio:reviewServer', project.id, review.id, side, { running: false, log: server.log.slice(-6) })
    })
    return { url: server.url, ...(commit ? { commit } : {}) }
  })().finally(() => starting.delete(`${key}|${wanted}`))
  starting.set(`${key}|${wanted}`, job)
  return job
}

const withPath = (base: string, page?: string) => {
  try {
    return new URL(page || '/', base).toString()
  } catch {
    return base
  }
}

export async function startReview(projectId: string, reviewId: string): Promise<ReviewRun> {
  const { project, app, dir, review } = reviewOf(projectId, reviewId)
  if (!fs.existsSync(dir)) throw new Error(`The app’s folder (${app.rel || project.path}) isn’t there any more.`)
  const { manifest } = readManifest(project, dir)
  // The manifest's start-up: its port is for your working copy (the "before" takes a free one).
  const afterApp: StudioApp = { ...app, preview: previewWithStart(app.preview, manifest) }
  const beforeApp: StudioApp = manifest?.start?.port ? { ...app, preview: previewWithStart(app.preview, { ...manifest, start: { ...manifest.start, port: undefined } }) } : afterApp
  const page = afterApp.preview.path || '/'
  const notes: string[] = []
  const shown = beforeForPreview(review.before, manifest, app.live)
  if (shown.note) notes.push(shown.note)
  const reuse = review.after.kind === 'working' ? manifest?.start?.port : undefined
  const [before, after, fp] = await Promise.all([
    shown.before.kind === 'url' ? Promise.resolve({ url: shown.before.url } as { url: string; commit?: string }) : startSide(project, beforeApp, dir, review, 'before', shown.before),
    startSide(project, afterApp, dir, review, 'after', undefined, reuse),
    fingerprint(dir, review.after)
  ])
  if (shown.before.kind === 'url') notes.push('The live site opens in its own isolated view. If it asks you to sign in, that sign-in stays in App Studio’s preview only.')
  return {
    reviewId: review.id,
    before: { url: shown.before.kind === 'url' ? shown.before.url : withPath(before.url, page), kind: shown.before.kind, label: beforeLabel(shown.before), ...(before.commit ? { commit: before.commit } : {}) },
    after: { url: withPath(after.url, page), kind: review.after.kind, label: afterLabel(review.after), ...(after.commit ? { commit: after.commit } : {}) },
    fingerprint: fp,
    notes
  }
}

// Just the "after" page (the working copy, or the version it's set to), for the card's
// Open in Browser: starts its preview if it isn't running, and gives the address.
export async function reviewAfterUrl(projectId: string, reviewId: string): Promise<string> {
  const { project, app, dir, review } = reviewOf(projectId, reviewId)
  if (!fs.existsSync(dir)) throw new Error(`The app’s folder (${app.rel || project.path}) isn’t there any more.`)
  const { manifest } = readManifest(project, dir)
  const afterApp: StudioApp = { ...app, preview: previewWithStart(app.preview, manifest) }
  const after = await startSide(project, afterApp, dir, review, 'after', undefined, review.after.kind === 'working' ? manifest?.start?.port : undefined)
  return withPath(after.url, afterApp.preview.path || '/')
}

export async function stopReview(projectId: string, reviewId: string): Promise<void> {
  const jobs: Promise<void>[] = []
  for (const side of ['before', 'after']) {
    const key = `${reviewId}:${side}`
    const r = running.get(key)
    running.delete(key)
    if (r) jobs.push(r.server.stop().catch(() => {}))
  }
  await Promise.all(jobs)
  void projectId
}

// Closing a review stops its previews and deletes its trees (unless another review uses them).
export async function closeReview(projectId: string, reviewId: string): Promise<void> {
  const used = new Set([...running.values()].filter((r) => r.key.startsWith(`${reviewId}:`) && r.treeDir).map((r) => r.treeDir!))
  // Its previews may have stopped already (the tab was hidden): its repository's trees go too
  // (another review of the same project exports again when it needs one, in seconds).
  const review = store.review(reviewId)
  if (review?.projectId === projectId) {
    try {
      const g = await gitOf(appOf(projectId, review.appId).dir)
      const prefix = g ? `${hashText(g.root)}-` : null
      if (prefix && fs.existsSync(treesRoot())) for (const name of fs.readdirSync(treesRoot())) if (name.startsWith(prefix)) used.add(path.join(treesRoot(), name))
    } catch {
      // the app is gone; only the running ones
    }
  }
  await stopReview(projectId, reviewId)
  store.closeReview(reviewId)
  if (review?.projectId === projectId)
    for (const l of closedListeners) {
      try {
        l({ projectId, reviewId, appId: review.appId })
      } catch {
        // A listener's problem mustn't stop the close.
      }
    }
  await new Promise((r) => setTimeout(r, 300)) // let Windows release the files
  const keep = treesInUse()
  for (const dir of used) {
    if (keep.has(dir)) continue
    try {
      tree.removeTree(dir)
    } catch (e) {
      console.warn(`[app-studio] couldn't remove ${dir}: ${(e as Error).message}`)
    }
  }
  changed(projectId)
}

export async function setReviewSource(projectId: string, reviewId: string, o: { before?: string; after?: string }): Promise<AppReview> {
  const { app, dir, review } = reviewOf(projectId, reviewId)
  const change: Partial<Pick<AppReview, 'before' | 'after'>> = {}
  if (o.before !== undefined) {
    const asked = parseBefore(o.before)
    if (!asked) throw new Error(`“${o.before}” isn’t something to compare against.`)
    const r = await resolveFor(findProject(projectId), dir, app, asked)
    if (!r.ok) throw new Error(r.error)
    change.before = r.before
  }
  if (o.after !== undefined) {
    const after = parseAfter(o.after)
    if (!after) throw new Error(`“${o.after}” isn’t a version to show.`)
    const err = await checkAfter(dir, after)
    if (err) throw new Error(err)
    change.after = after
  }
  await stopReview(projectId, review.id)
  const saved = store.setReview(review.id, change)
  changed(projectId)
  return saved
}

export async function stopAllReviews(): Promise<void> {
  const all = [...running.values()]
  running.clear()
  for (const s of ships.values()) s.abort.abort()
  await Promise.all(all.map((r) => r.server.stop().catch(() => {})))
}

// ---- What changed ----

const SUMMARY_MODEL = 'haiku'

function summarySettings(): string {
  const file = dataDir('review-summary-settings.json')
  if (!fs.existsSync(file)) writeJson(file, { alwaysThinkingEnabled: false })
  return file
}

let summaryCache: Record<string, ChangeSummary> | null = null
const summaryFile = () => dataDir('review-summaries.json')

function cachedSummary(key: string): ChangeSummary | null {
  if (!summaryCache) {
    try {
      summaryCache = JSON.parse(fs.readFileSync(summaryFile(), 'utf8'))
    } catch {
      summaryCache = {}
    }
  }
  return summaryCache![key] ?? null
}

function keepSummary(s: ChangeSummary): void {
  cachedSummary(s.key)
  const entries = Object.entries({ ...summaryCache, [s.key]: s }).sort((a, b) => b[1].at - a[1].at).slice(0, 60)
  summaryCache = Object.fromEntries(entries)
  try {
    writeJson(summaryFile(), summaryCache)
  } catch {
    // kept in memory
  }
}

const summaryRuns = new Map<string, Promise<ChangeSummary>>()

async function threadsFor(project: Project, gitRootDir: string, spec: string, files: Set<string>): Promise<ReviewThread[]> {
  const { reviews } = await getThreadReviews(project).catch(() => ({ reviews: {} as Record<string, ThreadReview> }))
  const prefix = spec === '.' ? '' : `${spec}/`
  void gitRootDir
  const out: ReviewThread[] = []
  for (const run of getActivity(project.id).runs) {
    const r = reviews[run.id]
    if (!run.endedAt || !r || r.state === 'resolved') continue
    const touched = [...r.uncommitted, ...r.committed]
      .map((f) => f.replace(/\\/g, '/'))
      .filter((f) => !prefix || f.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((f) => (prefix ? f.slice(prefix.length) : f))
    const hit = touched.filter((f) => files.has(f))
    if (hit.length) out.push({ agentId: run.id, task: run.task, state: r.state, files: hit.length, endedAt: run.endedAt })
  }
  return out.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 12)
}

export async function reviewChanges(projectId: string, reviewId: string, make = true): Promise<ReviewChanges> {
  const { project, app, dir, review } = reviewOf(projectId, reviewId)
  const g = await gitOf(dir).catch(() => null)
  const fp = await fingerprint(dir, review.after)
  if (!g) return { summary: null, files: [], threads: [], base: 'not known (the app isn’t in git)', fingerprint: fp, noGit: true }
  let base: string | null
  let baseLabel: string
  if (review.before.kind === 'ref') {
    base = await tree.commitOf(g.root, review.before.ref)
    baseLabel = beforeLabel(review.before).toLowerCase()
  } else if (app.live.ref && (await tree.commitOf(g.root, app.live.ref))) {
    base = await tree.commitOf(g.root, app.live.ref)
    baseLabel = `the live version (${app.live.ref})`
  } else {
    // Which commit the live site was built from isn't known: count from before the
    // recent threads' changes to the app, else from the last commit.
    const t = await threadBase(project, g.root, g.spec)
    base = t?.commit ?? (await tree.commitOf(g.root, 'HEAD'))
    baseLabel = t
      ? `before “${t.task.slice(0, 80)}” (the commit the live site was built from isn’t known; set it in the app’s settings)`
      : 'the last commit (which commit the live site was built from isn’t known; set it in the app’s settings)'
  }
  if (!base) return { summary: null, files: [], threads: [], base: baseLabel, fingerprint: fp }
  const afterArg = review.after.kind === 'working' ? 'working' : ((await tree.commitOf(g.root, review.after.ref)) ?? 'HEAD')
  const facts = await tree.changeFacts({ gitRootDir: g.root, spec: g.spec, base, baseLabel, after: afterArg })
  const key = crypto.createHash('sha1').update(`${base}|${fp}|${g.spec}`).digest('hex').slice(0, 20)
  let summary = cachedSummary(key)
  if (!summary && make) {
    let job = summaryRuns.get(key)
    if (!job) {
      job = summarizeChanges(app, facts, key, (prompt) => askSummary(project, prompt)).then((s) => {
        if (s.source !== 'fallback') keepSummary(s)
        return s
      })
      summaryRuns.set(key, job)
      job.finally(() => summaryRuns.delete(key)).catch(() => {})
    }
    summary = await job
  }
  const threads = await threadsFor(project, g.root, g.spec, new Set(facts.files.map((f) => f.path)))
  return { summary, files: facts.files.slice(0, 300), threads, base: baseLabel, fingerprint: fp }
}

function askSummary(project: Project, prompt: string): Promise<string> {
  const args = [
    '-p',
    '--safe-mode',
    '--model',
    SUMMARY_MODEL,
    '--settings',
    summarySettings(),
    '--system-prompt',
    CHANGES_SYSTEM,
    '--tools',
    '',
    '--no-session-persistence',
    '--output-format',
    'json',
    ...(claudeRunsThroughShell() ? [] : ['--json-schema', JSON.stringify(CHANGES_JSON_SCHEMA)])
  ]
  return runModel({ kind: 'App Studio summary', args, cwd: project.path, timeoutMs: 90_000, input: prompt, account: accountOf(project), projectId: project.id })
}

// ---- Decisions ----

// Told when a decision is made here (attention.ts: the app's waiting 'ready to check' cards take it as
// theirs, approvalLinkCore.ts), so approving or asking for changes once is enough.
type DecidedListener = (e: { projectId: string; appId: string; status: Exclude<ReviewStatus, 'pending'>; comment?: string }) => void | Promise<void>
const decidedListeners: DecidedListener[] = []
export function onStudioDecided(l: DecidedListener): void {
  decidedListeners.push(l)
}

// A decision made on a thread's 'ready to check' card for this app, recorded on its open review (the
// card already sent the thread its words, so nothing is sent here). Not when there's no open review, or
// this version was already decided here.
export async function recordDecisionFromCard(projectId: string, appId: string, decision: { status: 'approved' | 'changes'; comment?: string }): Promise<boolean> {
  const review = store.openReviewOf(projectId, appId)
  if (!review) return false
  const { app, dir } = appOf(projectId, appId)
  const fp = await fingerprint(dir, review.after)
  if (!fp || store.state(projectId, app.id, fp).status !== 'pending') return false
  store.decide(projectId, app.id, { status: decision.status, fingerprint: fp, ...(decision.comment ? { comment: decision.comment } : {}), reviewId: review.id })
  changed(projectId)
  return true
}

export async function decide(
  projectId: string,
  reviewId: string,
  input: { status: Exclude<ReviewStatus, 'pending'>; comment?: string; screenshot?: string; send?: boolean; page?: string; images?: unknown }
): Promise<{ state: ReturnType<typeof store.state>; sent: boolean; queued: boolean }> {
  const { project, app, dir, review } = reviewOf(projectId, reviewId)
  const status = input?.status
  if (status !== 'approved' && status !== 'changes' && status !== 'rejected') throw new Error('Approve, request changes or reject.')
  const comment = String(input.comment ?? '').trim().slice(0, 4000)
  if (status === 'changes' && !comment) throw new Error('Say what needs to change.')
  const shot = typeof input.screenshot === 'string' && input.screenshot.length < 16 * 1024 * 1024 && /^[A-Za-z0-9+/=]+$/.test(input.screenshot) ? input.screenshot : null
  // Pictures you attached by the comment (paste, drop or +), after the screenshot.
  const pictures = checkImages(input.images)
  const fp = await fingerprint(dir, review.after)
  store.decide(projectId, app.id, { status, fingerprint: fp ?? '', ...(comment ? { comment } : {}), reviewId: review.id, ...(shot ? { screenshot: true } : {}) })
  let sent = false
  let queued = false
  if (status !== 'approved' && input.send !== false) {
    const base = requestChangesText({
      app,
      status,
      comment,
      before: beforeLabel(review.before),
      after: afterLabel(review.after),
      ...(input.page ? { page: String(input.page).slice(0, 300) } : {}),
      screenshot: !!shot
    })
    const text = pictures.length ? `${base}\n\nI also attached ${picturesLabel(pictures.length)} of my own${shot ? ', after the screenshot' : ''}.` : base
    if (!chat.chatStatus(project.id).open) await chat.openChat(project)
    const view = await queue.submit(project.id, text, [...(shot ? [{ mediaType: 'image/png', data: shot }] : []), ...pictures], 'queue')
    sent = true
    queued = view.chat.some((m) => m.text === text)
  }
  // The app's waiting 'ready to check' cards are answered the same way.
  for (const l of decidedListeners) {
    try {
      await l({ projectId, appId: app.id, status, ...(comment ? { comment } : {}) })
    } catch (e) {
      console.warn(`Linking the App Studio decision to the ready cards failed: ${(e as Error).message}`)
    }
  }
  changed(projectId)
  return { state: store.state(projectId, app.id, fp), sent, queued }
}

// ---- Shipping ----

interface ShipEntry {
  state: AppShipState
  abort: AbortController
  log: string[]
}

const ships = new Map<string, ShipEntry>() // by `${projectId}:${appId}`

async function afterFingerprint(projectId: string, app: StudioApp, dir: string): Promise<string | null> {
  return fingerprint(dir, store.openReviewOf(projectId, app.id)?.after ?? { kind: 'working' })
}

function plansFor(app: StudioApp, dir: string): { web?: ReturnType<typeof webShipPlan>; android?: ReturnType<typeof androidShipPlan> } {
  const scripts = readScripts(dir)
  const withCommand = { ...app, ...(app.deployScript ? { deployCommand: scripts[app.deployScript] ?? app.deployCommand } : {}) }
  if (app.deployScript && !scripts[app.deployScript]) delete withCommand.deployScript
  if (app.androidScript && !scripts[app.androidScript]) delete withCommand.androidScript
  return {
    ...(app.targets.includes('web') ? { web: webShipPlan(withCommand) } : {}),
    ...(app.targets.includes('android') ? { android: androidShipPlan(withCommand, { hasBuildScript: !!scripts.build }) } : {})
  }
}

export async function shipView(projectId: string, appId: string): Promise<AppShipView> {
  const { app, dir } = appOf(projectId, appId)
  const fp = await afterFingerprint(projectId, app, dir)
  const state = store.state(projectId, app.id, fp)
  const entry = ships.get(`${projectId}:${appId}`)
  return { ...plansFor(app, dir), state, gate: shipGate(state), fingerprint: fp, run: entry ? { ...entry.state } : null, log: entry ? entry.log.slice(-400) : [] }
}

// The first confirmation: you saw the plan and said yes. Gives the ticket for the second.
export async function prepareShip(projectId: string, appId: string, target: ReleaseTarget, override = false): Promise<{ ticket: string; confirm: string; command: string }> {
  const { app, dir } = appOf(projectId, appId)
  if (target !== 'web' && target !== 'android') throw new Error('Unknown target.')
  if (ships.get(`${projectId}:${appId}`)?.state.phase === 'running') throw new Error('Something is already being published or built for this app.')
  const plan = plansFor(app, dir)[target]
  if (!plan) throw new Error(`${app.name} doesn’t ship to ${target === 'web' ? 'the web' : 'Android'} (the app’s settings).`)
  if (!plan.available) throw new Error(plan.missing ?? 'That isn’t available for this app.')
  const fp = await afterFingerprint(projectId, app, dir)
  const t = tickets.make({ projectId, appId, target, fingerprint: fp, override: !!override }, store.state(projectId, app.id, fp))
  return { ticket: t.ticket, confirm: plan.confirm, command: plan.command ?? '' }
}

// The second, explicit confirmation: only with the ticket from prepareShip.
export async function ship(ticket: string): Promise<AppShipState> {
  const found = tickets.peek(String(ticket))
  if (!found) throw new Error('That confirmation has expired; confirm it again.')
  const { projectId, appId } = found
  const { project, app, dir } = appOf(projectId, appId)
  const fp = await afterFingerprint(projectId, app, dir)
  const t = tickets.take(String(ticket), { fingerprint: fp, state: store.state(projectId, app.id, fp) })
  const plan = plansFor(app, dir)[t.target]
  if (!plan?.available) throw new Error(plan?.missing ?? 'That isn’t available any more.')
  if (t.override) store.decide(projectId, app.id, { status: 'override', fingerprint: fp ?? '', target: t.target })
  const key = `${projectId}:${appId}`
  const entry: ShipEntry = {
    abort: new AbortController(),
    log: [],
    state: { id: crypto.randomUUID(), appId, target: t.target, phase: 'running', command: plan.command ?? '', step: 'Starting', startedAt: Date.now(), ...(t.override ? { override: true } : {}) }
  }
  ships.set(key, entry)
  settleBuildFailures(projectId, appId) // an earlier failure of this app no longer needs you
  const emit = () => send('studio:appShip', projectId, appId, { ...entry.state })
  let pending: string[] = []
  let timer: NodeJS.Timeout | null = null
  const flush = () => {
    timer = null
    if (pending.length) send('studio:appShipLog', projectId, appId, pending)
    pending = []
  }
  const onLine = (line: string) => {
    entry.log.push(line)
    if (entry.log.length > 4000) entry.log.splice(0, entry.log.length - 4000)
    pending.push(line)
    timer ??= setTimeout(flush, 200)
  }
  emit()
  void runShipFor(project, app, dir, t.target, entry, onLine, () => emit())
    .then((r) => {
      if (r.ok) entry.state = { ...entry.state, phase: 'done', endedAt: Date.now(), step: 'Done', ...(r.artifact ? { artifact: r.artifact } : {}) }
      else if (r.cancelled) entry.state = { ...entry.state, phase: 'cancelled', endedAt: Date.now() }
      else entry.state = { ...entry.state, phase: 'failed', endedAt: Date.now(), failure: summariseBuildFailure(r.output, entry.state.step) }
    })
    .catch((e) => {
      entry.state = { ...entry.state, phase: 'failed', endedAt: Date.now(), failure: { summary: (e as Error).message, detail: '' } }
    })
    .finally(() => {
      flush()
      emit()
      changed(projectId)
      // Finished or failed (not cancelled): a heads-up or a "needs you" card in the project's chat, with a notification.
      const end = entry.state
      if (end.phase === 'done' || end.phase === 'failed') {
        try {
          raiseBuild({ projectId, appKey: appId, appId, appName: app.name, target: t.target, startedAt: end.startedAt, ok: end.phase === 'done', reason: end.failure?.summary, detail: end.failure?.detail })
        } catch (e) {
          console.warn(`Raising the build result failed: ${(e as Error).message}`)
        }
      }
    })
  return { ...entry.state }
}

async function runShipFor(
  _project: Project,
  app: StudioApp,
  dir: string,
  target: ReleaseTarget,
  entry: ShipEntry,
  onLine: (line: string) => void,
  emit: () => void
): Promise<{ ok: boolean; cancelled?: boolean; output: string; artifact?: string }> {
  const step = (label: string) => {
    entry.state = { ...entry.state, step: label }
    onLine(`▸ ${label}`)
    emit()
  }
  const base = { signal: entry.abort.signal, onLine }
  const done = (r: RunResult) => ({ ok: r.code === 0 && !r.cancelled && !r.timedOut, cancelled: r.cancelled, output: r.timedOut ? `${r.output}\nIt took too long and was stopped.` : r.output })
  // The project's own command (publish, or its Android build): as it is, in its folder.
  const script = target === 'web' ? app.deployScript : app.androidScript
  if (script) {
    step(`npm run ${script}`)
    return done(await runNpm(dir, ['run', script], { ...base, env: toolEnv({ FORCE_COLOR: '0' }), timeoutMs: 90 * 60_000 }))
  }
  if (target !== 'android' || app.android?.kind !== 'capacitor') throw new Error('There is no command to run for that.')
  // A Capacitor app without its own script: build the web part, sync, a test APK.
  const tools = await getToolchain(true)
  if (!tools.javaHome || !tools.androidHome) throw new Error('Java (JDK 21) and the Android SDK are needed for Android builds. App Studio’s Ship panel of a design lists what to install.')
  const javaEnv = { JAVA_HOME: tools.javaHome, ANDROID_HOME: tools.androidHome, ANDROID_SDK_ROOT: tools.androidHome }
  if (readScripts(dir).build) {
    step('Build the web part (npm run build)')
    const r = await runNpm(dir, ['run', 'build'], { ...base, env: toolEnv({ FORCE_COLOR: '0' }, 'production'), timeoutMs: 20 * 60_000 })
    if (r.code !== 0 || r.cancelled) return done(r)
  }
  step('Copy it into the Android project (cap sync android)')
  const sync = await runCapacitor(dir, ['sync', 'android'], { ...base, env: toolEnv(javaEnv, 'production'), timeoutMs: 10 * 60_000 })
  if (sync.code !== 0 || sync.cancelled) return done(sync)
  step('Build a test APK (gradlew assembleDebug)')
  const android = path.join(dir, 'android')
  const args = ['assembleDebug', '--no-daemon', '--console=plain', '--warning-mode=none']
  const gradle = isWindows
    ? await runTool(path.join(android, 'gradlew.bat'), args, { ...base, cwd: android, env: toolEnv(javaEnv), shell: true, timeoutMs: 40 * 60_000 })
    : await runTool(path.join(android, 'gradlew'), args, { ...base, cwd: android, env: toolEnv(javaEnv), timeoutMs: 40 * 60_000 })
  const apk = path.join(android, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
  const r = done(gradle)
  return r.ok && fs.existsSync(apk) ? { ...r, artifact: apk } : r
}

export function cancelShip(projectId: string, appId: string): void {
  ships.get(`${projectId}:${appId}`)?.abort.abort()
}

// ---- The studio_review tool and its card ----

// The app's dependency names, a hint for the card (a 3D or game library means a page to try out).
function libsOf(projectId: string, app: StudioApp): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir(findProject(projectId), app), 'package.json'), 'utf8'))
    return [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
  } catch {
    return []
  }
}

// One card per studio_review call, right after it: when a review is updated, its new
// card shows at the bottom of the chat (not only the old one far up).
function postCard(projectId: string, card: StudioReviewCard, toolUseId?: string): void {
  const id = toolUseId ? `${studioReviewItemId(card.reviewId)}-${toolUseId}` : studioReviewItemId(card.reviewId)
  chat.postItem(projectId, { kind: 'studio-review', id, card }, toolUseId)
}

// ---- "Needs you" for a review waiting on the user (attention.ts raises its card) ----

export interface ReviewRequested {
  projectId: string
  reviewId: string
  appId: string
  appName: string
  note?: string
  call: string // the studio_review call (or when the review was updated): one card per call
  decided: boolean // this version was already approved, or changes asked for
}
const requestedListeners: ((e: ReviewRequested) => void | Promise<void>)[] = []
export function onReviewRequested(l: (e: ReviewRequested) => void | Promise<void>): void {
  requestedListeners.push(l)
}
// The owner acted on a review's card (Open in Browser, Open in App Studio, Dismiss): attention.ts settles its
// "needs you" item, so neither card comes back after a restart.
const handledListeners: ((e: { projectId: string; reviewId: string; appId: string; how: ReviewCardHow }) => void)[] = []
export function onReviewCardHandled(l: (e: { projectId: string; reviewId: string; appId: string; how: ReviewCardHow }) => void): void {
  handledListeners.push(l)
}

// Marks the review's latest card handled (src/shared/appStudioApps.ts AppReview.handled). `call`: the card's own call,
// when known; a click on an older card of the same review doesn't settle a newer one (new changes).
export async function markReviewCardHandled(projectId: string, reviewId: string, how: ReviewCardHow, call?: string): Promise<boolean> {
  const review = store.review(String(reviewId))
  if (!review || review.projectId !== projectId || !review.open) return false
  if (call && call !== reviewCall(review)) return false
  let fp: string | null = null
  try {
    fp = await fingerprint(appOf(projectId, review.appId).dir, review.after)
  } catch {
    // The app or its folder is gone: still handled, only without the changes' fingerprint.
  }
  if (!store.markHandled(review.id, how, fp)) return false
  changed(projectId)
  for (const l of handledListeners) {
    try {
      l({ projectId, reviewId: review.id, appId: review.appId, how })
    } catch {
      // A listener's problem mustn't undo the mark.
    }
  }
  return true
}

const closedListeners: ((e: { projectId: string; reviewId: string; appId: string }) => void)[] = []
export function onReviewClosed(l: (e: { projectId: string; reviewId: string; appId: string }) => void): void {
  closedListeners.push(l)
}

// The orchestrator asked for a review: its card, then the "needs you" item (unless already decided).
function postRequested(projectId: string, card: StudioReviewCard, toolUseId?: string): void {
  postCard(projectId, card, toolUseId)
  void (async () => {
    const review = store.review(card.reviewId)
    if (!review?.open) return
    let decided = false
    try {
      const { app, dir } = appOf(projectId, review.appId)
      const fp = await fingerprint(dir, review.after)
      decided = !!fp && store.state(projectId, app.id, fp).status !== 'pending'
    } catch {
      // The app or its folder is gone: still ask (App Studio says what's wrong).
    }
    const e: ReviewRequested = {
      projectId,
      reviewId: review.id,
      appId: card.appId,
      appName: card.appName,
      ...(card.note ? { note: card.note } : {}),
      call: toolUseId ?? String(review.updatedAt),
      decided
    }
    for (const l of requestedListeners) {
      try {
        await l(e)
      } catch (err) {
        console.warn(`Raising the App Studio review card failed: ${(err as Error).message}`)
      }
    }
  })()
}

const toolCall = createStudioReviewTool({
  store,
  detect: (projectId) => {
    const project = findProject(projectId)
    return detectApps(project.path, { projectName: project.name })
  },
  resolveBefore: (projectId, app, asked) => resolveFor(findProject(projectId), appDir(findProject(projectId), app), app, asked),
  checkAfter: (projectId, app, after) => checkAfter(appDir(findProject(projectId), app), after),
  post: postRequested,
  libs: libsOf,
  fingerprint: (projectId, app, after) => fingerprint(appDir(findProject(projectId), app), after),
  changed: (projectId, reviewId) => {
    changed(projectId)
    send('studio:reviewRequested', projectId, reviewId)
  }
})

setStudioReviewHandler(async (project, args, extra: any) => {
  const toolUseId = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined
  return toolCall(project.id, args, toolUseId)
})

// A chat opened (e.g. after a restart): the cards of its open reviews, after their calls. A card you already opened
// or dismissed only goes back where it was (after its call, folded); when its call isn't in the chat any more it isn't
// put at the bottom again (it came back there after every restart: the owner, 2026-11-18).
chat.onChatOpened((projectId) => {
  for (const r of store.reviews(projectId)) {
    if (!r.toolUseId || !cardBackOnOpen(r, chat.chatHasItem(projectId, r.toolUseId))) continue
    const app = store.app(projectId, r.appId)
    if (app) postCard(projectId, cardOf(app, r, libsOf(projectId, app)), r.toolUseId)
  }
})

// ---- For the "ready to check" cards (attention.ts) ----

// The attached app a thread's changed files are in (paths relative to the git
// root, or the project), if App Studio reviews it for release (isReleaseReviewApp).
export function studioAppForFiles(projectId: string, projectPath: string, gitRootDir: string | undefined, files: string[]): { id: string; name: string } | null {
  const apps = store.apps(projectId).filter(isReleaseReviewApp)
  if (!apps.length || !files.length) return null
  const base = gitRootDir ?? projectPath
  const rels = files
    .map((f) => path.relative(projectPath, path.resolve(base, f)).split(path.sep).join('/'))
    .filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r))
  const app = appForFiles(apps, rels)
  return app ? { id: app.id, name: app.name } : null
}

// ---- Start-up: half-made trees from last time go ----

export function setupReviews(): void {
  setTimeout(() => {
    try {
      tree.pruneTrees(treesRoot(), { keep: treesInUse() })
    } catch {
      // nothing to prune
    }
  }, 30_000).unref?.()
}

// ---- The bridge ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerReviews(handle: Handle): void {
  handle('studio:apps', (id: string) => listApps(String(id)))
  handle('studio:suggestApps', (id: string, all?: boolean) => suggestApps(String(id), !!all))
  handle('studio:attachApp', (id: string, rel: string, edit?: AppEdit) => attachApp(String(id), String(rel ?? ''), edit))
  handle('studio:updateApp', (id: string, appId: string, edit: AppEdit) => updateApp(String(id), String(appId), edit))
  handle('studio:removeApp', (id: string, appId: string) => removeApp(String(id), String(appId)))
  handle('studio:dismissApp', (id: string, rel: string) => dismissSuggestion(String(id), String(rel ?? '')))
  handle('studio:beforeOptions', (id: string, appId: string) => beforeOptions(String(id), String(appId)))
  handle('studio:comparisons', (id: string, appId: string) => comparisons(String(id), String(appId)))
  handle('studio:openReview', (id: string, appId: string, o?: { before?: string; after?: string }) =>
    openReview(String(id), String(appId), { ...(o?.before !== undefined ? { before: String(o.before) } : {}), ...(o?.after !== undefined ? { after: String(o.after) } : {}) })
  )
  handle('studio:setReviewSource', (id: string, reviewId: string, o: { before?: string; after?: string }) => setReviewSource(String(id), String(reviewId), o ?? {}))
  handle('studio:startReview', (id: string, reviewId: string) => startReview(String(id), String(reviewId)))
  handle('studio:reviewAfterUrl', (id: string, reviewId: string) => reviewAfterUrl(String(id), String(reviewId)))
  handle('studio:stopReview', (id: string, reviewId: string) => stopReview(String(id), String(reviewId)))
  handle('studio:closeReview', (id: string, reviewId: string) => closeReview(String(id), String(reviewId)))
  handle('studio:reviewCardHandled', (id: string, reviewId: string, how: string, call?: string) =>
    how === 'browser' || how === 'studio' ? markReviewCardHandled(String(id), String(reviewId), how, typeof call === 'string' ? call : undefined) : false
  )
  handle('studio:reviewChanges', (id: string, reviewId: string, make?: boolean) => reviewChanges(String(id), String(reviewId), make !== false))
  handle('studio:decide', (id: string, reviewId: string, input: Parameters<typeof decide>[2]) => decide(String(id), String(reviewId), input))
  handle('studio:appShipView', (id: string, appId: string) => shipView(String(id), String(appId)))
  handle('studio:appShipPrepare', (id: string, appId: string, target: ReleaseTarget, override?: boolean) => prepareShip(String(id), String(appId), target, !!override))
  handle('studio:appShip', (ticket: string) => ship(String(ticket)))
  handle('studio:appShipCancel', (id: string, appId: string) => cancelShip(String(id), String(appId)))
}

