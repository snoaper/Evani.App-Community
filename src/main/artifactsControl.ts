// "Open" on things an agent made: the window's clicks arrive here and every check
// is done again (artifactsCore.ts), whatever the window says. Nothing opens by
// itself: this only answers a click.
//
//   artifact:open    a file or an address -> what to show (the window then shows it)
//   artifact:worker  what a worker made (from its saved transcript), for its row in the chat
//   artifact:view    a page or React component in the locked-down viewer (artifactViewer.ts)

import { app, shell } from 'electron'
import path from 'node:path'
import { htmlPreviews, registerHtmlPreview } from './htmlPreview'
import fs from 'node:fs'
import { resolveLocalArtifact } from './localArtifactsCore'
import { dataGuardDirs } from './dataGuard'
import { dataGuardRefusal } from './dataGuardCore'
import { LOCAL_ARTIFACT_UNAVAILABLE, type LocalArtifactResult } from '../shared/localArtifactUrl'
import { ARTIFACT_MESSAGES, artifactKindOf, goneMessage, type Artifact, type ArtifactOpenResult } from '../shared/artifacts'
import { encodeRelPath } from '../shared/viewer'
import { getActivity, onActivityChange } from './activity'
import { REVIEW_DIR_NAME, setReviewRoundsBase } from './reviewRoundsCore'
import { KEPT_DIR_NAME, keepAndMark, keptEntry, keptState, mayRefresh, sweepKept, type JobKeepState } from './keptPicturesCore'
import { setKeptHoldBase } from './keptHoldCore'
import { healthLog } from './freezeWatch'
import { assetBase } from './assetProtocol'
import { answerKept, answerOpen, artifactsOfScan, planOpen, presentFiles } from './artifactsCore'
import { HtmlServeError, createHtmlServers, planRequest } from './htmlServeCore'
import { rememberServed } from './cardTargetCore'
import { registerArtifactViewer } from './artifactViewer'
import { keysFolder } from './keyFolderGate'
import { startedFromPhone } from './remoteOrigin'
import { findProject, getState } from './store'
import { entryMediaOwner, readTranscriptImage, runTranscriptFile, runTranscriptFileSoon, scanAgentTranscript, transcriptHelper, transcriptImage, type AgentScan } from './transcript'
import { threadOf } from '../shared/threadChain'
import os from 'node:os'
import { ChatThumbStore, previewBatch } from './chatThumbsCore'
import { captureEntryPicture, claudeImagesRoot, goneOnlyIfKept, resolveHelperPicture, resolveThreadMedia, type ThreadMediaResult } from './threadMediaCore'
import { cachedThreadReviews } from './threadReview'
import { rememberedReviewState } from '../shared/rememberedReview'
import { projectSlug } from './accountDirs'
import { picturesDir } from './messagePictures'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// Web pages open in the Browser tab over a local server (htmlServeCore.ts), never as file://.
const htmlServers = createHtmlServers()

export function closeArtifactServer(): void {
  void htmlServers.stopAll()
  void htmlPreviews.stopAll()
}

// A removed project's page server goes with it.
export function closeHtmlServerFor(projectPath: string): void {
  void htmlPreviews.stopProject(projectPath)
  void htmlServers.stopRoot(projectPath).catch(() => undefined)
}

// A page on the local server, remembered so a card naming its address can serve it again once the server
// stopped (idle, or Evani.App restarted): cardTargetCore.ts openCardUrl.
export async function servePage(file: string, projectRoot?: string): Promise<{ url: string; root: string; port: number; inProject: boolean }> {
  const r = await htmlServers.open(file, projectRoot)
  rememberServed(r.url, r.root)
  return r
}

// html:serve: a page (project-relative, absolute or file://) to the address it is served at.
export type HtmlServeResult = { ok: true; url: string; root: string; inProject: boolean } | { ok: false; message: string }

async function serveHtml(req: { projectId?: unknown; path?: unknown; worker?: unknown } | undefined): Promise<HtmlServeResult> {
  try {
    const plan = planRequest(req, getState().projects)
    const r = await servePage(plan.file, plan.projectRoot)
    return { ok: true, url: r.url, root: r.root, inProject: r.inProject }
  } catch (e) {
    // A helper's page that is gone: the copy kept with the conversation (its page and the files it loads), served
    // from its own kept folder.
    const kept = await keptPage(req)
    if (kept) {
      try {
        const r = await servePage(kept.file, kept.root)
        return { ok: true, url: r.url, root: r.root, inProject: false }
      } catch {
        /* the plain words below */
      }
    }
    if (kept === null && typeof req?.worker === 'string' && typeof req.path === 'string' && typeof req.projectId === 'string') {
      const why = keptState(keptBase(), req.projectId, req.worker, req.path)
      if (why.expiredAt || why.skipped) return { ok: false, message: goneMessage({ kind: 'page', keptSkip: why.skipped, expiredAt: why.expiredAt }) }
    }
    return { ok: false, message: e instanceof HtmlServeError ? e.message : 'I could not open that page. Please try again.' }
  }
}

// The kept copy of a helper's page whose original is gone (null: none kept; undefined: not a helper's page, or its
// original is still there, which is what opens: the latest version).
export async function keptPage(req: { projectId?: unknown; path?: unknown; worker?: unknown } | undefined): Promise<{ file: string; root: string } | null | undefined> {
  if (typeof req?.worker !== 'string' || typeof req.path !== 'string' || typeof req.projectId !== 'string') return undefined
  try {
    const project = findProject(req.projectId)
    const plan = await planOpen(project.path, req.path, { anywhere: !startedFromPhone(), keysFolders: [keysFolder()] }).catch(() => null)
    if (!plan || plan.how !== 'error' || plan.message !== ARTIFACT_MESSAGES.missing) return plan ? undefined : null
    return keptEntry(keptBase(), project.id, req.worker, req.path)
  } catch {
    return null
  }
}

const error = (message: string): ArtifactOpenResult => ({ action: 'error', message })

export async function localArtifact(projectId: unknown, given: unknown, mode: unknown = 'image', maxImageBytes?: number): Promise<LocalArtifactResult> {
  try {
    if (mode !== 'image' && mode !== 'open') return { action: 'error', message: LOCAL_ARTIFACT_UNAVAILABLE }
    const project = findProject(String(projectId)), root = project.path
    return resolveLocalArtifact({ id: project.id, path: root }, given, mode, {
      keysFolders: [keysFolder()], maxImageBytes,
      denied: full => !!dataGuardRefusal('Read', { file_path: full }, root, { dataDirs: dataGuardDirs() }),
      currentProjectPath: () => getState().projects.find(p => p.id === project.id)?.path,
      videoSrc: (id, rel) => `${assetBase}/m/${id}/${encodeRelPath(rel)}`,
      servePage: async (full, folder) => (await servePage(full, folder)).url
    })
  } catch { return { action: 'error', message: LOCAL_ARTIFACT_UNAVAILABLE } }
}

// A picture, video or sound the worker thread view shows (threadMediaCore.ts decides): inside the project,
// Claude Code's own pictures for this project, or the pictures attached to messages. `from`: the transcript entry that
// names it: a helper's own picture (that entry's: transcript.ts entryMediaOwner) also loads from wherever it saved it
// (its own work folder), or from the copy kept with the conversation once that is gone (resolveHelperPicture).
async function threadMedia(projectId: unknown, given: unknown, from?: { key?: unknown; entry?: unknown }): Promise<ThreadMediaResult> {
  const name = typeof given === 'string' ? given.replace(/\\/g, '/').split('/').pop()?.slice(0, 120) || 'file' : 'file'
  try {
    const project = findProject(String(projectId)), root = project.path
    const deps = {
      keysFolders: [keysFolder()],
      denied: (full: string) => !!dataGuardRefusal('Read', { file_path: full }, root, { dataDirs: dataGuardDirs() }),
      currentProjectPath: () => getState().projects.find(p => p.id === project.id)?.path,
      videoSrc: (id: string, rel: string) => `${assetBase}/m/${id}/${encodeRelPath(rel)}`,
      servePage: async (full: string, folder: string) => (await servePage(full, folder)).url,
      roots: [claudeImagesRoot(os.tmpdir(), projectSlug(root)), { dir: picturesDir() }]
    }
    const owner = from ? entryMediaOwner(from.key, from.entry, given) : null
    // In a helper's thread, "no longer available" only for what Evani.App once kept a copy of (REPO-17).
    const helperOf = owner ?? (from ? transcriptHelper(from.key) : null)
    const honest = (r: ThreadMediaResult): ThreadMediaResult => {
      if (!helperOf || helperOf.projectId !== project.id) return r
      const segs = threadOf(getActivity(project.id).runs, helperOf.agentId)?.segments.map((s) => s.id) ?? []
      return goneOnlyIfKept(r, keptBase(), project.id, [helperOf.agentId, ...segs.filter((s) => s !== helperOf.agentId)], given)
    }
    if (!owner || owner.projectId !== project.id) return honest(await resolveThreadMedia({ id: project.id, path: root }, given, deps))
    // A helper's own picture: its entry's own capture first, so a later file of the same name never replaces it.
    const group = threadOf(getActivity(project.id).runs, owner.agentId)
    const helper = await resolveHelperPicture({ id: project.id, path: root }, given, {
      ...deps, keptBase: keptBase(), workerId: owner.agentId, alsoIn: group?.segments.map((s) => s.id) ?? [], entryId: owner.entryId,
      ...(owner.inline !== undefined ? { inlineBytes: () => inlinePicture(from!.key, from!.entry, owner.inline!) } : {})
    })
    if (helper.action === 'image') return helper
    // What the helper's own copies can't show (a video, a sound, a GIF, a picture in Claude Code's own folder) loads as before.
    const r = await resolveThreadMedia({ id: project.id, path: root }, given, deps)
    if (r.action === 'image' || r.action === 'video' || r.action === 'audio') return r
    return honest(helper.action === 'unavailable' ? r : helper)
  } catch { return { action: 'unavailable', name } }
}

// The picture inside a transcript entry's tool result, as bytes (null: none, or not one this view may show).
async function inlinePicture(key: unknown, entry: unknown, n: number): Promise<Buffer | null> {
  const r = await transcriptImage(key, entry, n).catch(() => null)
  return r ? dataBytes(r.src) : null
}
const dataBytes = (src: string): Buffer | null => {
  const m = /^data:image\/[a-z+.-]+;base64,(.+)$/i.exec(src)
  return m ? Buffer.from(m[1], 'base64') : null
}

// ---- A helper's pictures, captured the moment they appear (keptPicturesCore.ts capturePicture) ----

// Each picture an entry names, once: from the picture inside the entry when it has one, else the file while it is
// there. Names only guessed from printed text are captured only when there really is such a file. At most
// CAPTURE_PER_PASS a pass (the rest on the next one); entries already captured cost one small file check.
const CAPTURE_PER_PASS = 300
const captured = new Set<string>() // project + worker + entry + path: captured (or found captured) this session
async function captureThreadPictures(projectId: string, workerId: string, media: AgentScan['media']): Promise<number> {
  let done = 0
  let tried = 0
  for (const m of media) {
    const key = `${projectId}\n${workerId}\n${m.entry}\n${m.path.toLowerCase()}`
    if (captured.has(key)) continue
    if (++tried > CAPTURE_PER_PASS) break
    const r = await captureEntryPicture(
      { entry: m.entry, path: m.path, ...(m.inline && !m.entry.startsWith('#') ? { inlineBytes: async () => { const x = await readTranscriptImage(m.inline!.at, m.entry, m.inline!.n); return x ? dataBytes(x.src) : null } } : {}) },
      { keptBase: keptBase(), projectId, workerId, keysFolders: [keysFolder()], denied: (full) => !!dataGuardRefusal('Read', { file_path: full }, findProject(projectId).path, { dataDirs: dataGuardDirs() }) }
    ).catch(() => 'skipped' as const)
    // Nothing to capture: a name only guessed from printed text was never a picture of this job; a real one is looked
    // for again on the next few passes (its file may still be being written).
    const misses = r === 'skipped' ? (missed.get(key) ?? 0) + 1 : 0
    if (r !== 'skipped' || m.guessed || misses >= 3) {
      missed.delete(key)
      captured.add(key)
      if (captured.size > 50_000) captured.delete(captured.values().next().value!)
      if (r === 'captured') done++
    } else missed.set(key, misses)
  }
  return done
}
const missed = new Map<string, number>()

// The rule (artifactsCore.ts planOpen): inside the project, Evani.App's own viewer, reader or
// Browser tab; elsewhere on this computer, the computer's own app; anything that could run, shown
// in File Explorer only; never the API keys folder. Only the desktop window's own click reaches
// here (ownWindowOnly); a step started from the phone keeps the project-only rule.
async function open(projectId: unknown, req: { path?: unknown; url?: unknown; worker?: unknown } | undefined): Promise<ArtifactOpenResult> {
  let project
  try {
    project = findProject(String(projectId))
  } catch {
    return error(ARTIFACT_MESSAGES.failed)
  }
  const deps = {
    anywhere: !startedFromPhone(),
    keysFolders: [keysFolder()],
    openPath: (full: string) => shell.openPath(full),
    showInFolder: (full: string) => shell.showItemInFolder(full),
    servePage: async (full: string, root: string) => (await servePage(full, root)).url,
    videoSrc: (id: string, rel: string) => `${assetBase}/m/${id}/${encodeRelPath(rel)}`
  }
  // The original while it is there (the latest version); a helper's copy kept with the conversation only once it is
  // gone (keptPicturesCore.ts).
  const r = await answerOpen(project, req, deps)
  if (r.action !== 'error' || !r.gone || typeof req?.path !== 'string') return r
  const worker = typeof req.worker === 'string' ? req.worker : ''
  if (worker) {
    const kept = keptEntry(keptBase(), project.id, worker, req.path)
    if (kept) {
      const shown = await answerKept(kept, path.basename(req.path.replace(/\\/g, '/')), deps)
      if (shown) return shown
    }
  }
  noteGone(project.id, worker, req.path)
  if (!worker) return r
  const why = keptState(keptBase(), project.id, worker, req.path)
  if (!why.expiredAt && !why.skipped) return r
  return { ...r, message: goneMessage({ kind: artifactKindOf(req.path) ?? 'file', keptSkip: why.skipped, expiredAt: why.expiredAt }) }
}

// ---- Files kept with the conversation (keptPicturesCore.ts) ----

const keptBase = (): string => path.join(app.getPath('userData'), KEPT_DIR_NAME)
// Small previews of thread pictures: Evani.App's own cache, safe to clear (made again when shown).
let thumbStore: ChatThumbStore | null = null
const chatThumbs = (): ChatThumbStore => (thumbStore ??= new ChatThumbStore(path.join(app.getPath('userData'), 'chat-thumbs')))

// A picture that is gone is logged once per path (health.log), not on every look.
const goneLogged = new Set<string>()
function noteGone(projectId: string, worker: string, file: string): void {
  const key = `${projectId}\n${worker}\n${file}`
  if (goneLogged.has(key)) return
  goneLogged.add(key)
  if (goneLogged.size > 2000) goneLogged.delete(goneLogged.keys().next().value!)
  console.log(`artifacts: file no longer available: ${file} (project ${projectId}${worker ? `, thread ${worker}` : ''})`)
  healthLog('chip-file-gone', { projectId, thread: worker || undefined, path: file })
}

// ---- What a worker made ----

// Read once per change of its transcript (a finished worker's never changes).
const scans = new Map<string, { file: string; size: number; mtimeMs: number; artifacts: Artifact[] }>()
const shownPictures = new Map<string, string[]>() // project + worker -> the pictures its updates showed

// `shown`: the row is on screen (the window asked), so its copies' 24 hours start again; the background keeper isn't.
async function workerArtifacts(projectId: unknown, agentId: unknown, shown = true): Promise<{ artifacts: Artifact[]; running: boolean }> {
  try {
    const project = findProject(String(projectId))
    const id = String(agentId)
    const run = getActivity(project.id).runs.find((r) => r.id === id)
    const running = !!run && !run.endedAt
    // An own-session worker's transcript is its <workerSessionId>.jsonl (workerTranscriptCore.ts).
    const found = await runTranscriptFileSoon(project, run ?? { id })
    if (!found) return { artifacts: [], running }
    const st = await fs.promises.stat(found.file)
    const key = `${project.id}\n${id}`
    const known = scans.get(key)
    let artifacts: Artifact[]
    if (known && known.file === found.file && known.size === st.size && known.mtimeMs === st.mtimeMs) artifacts = known.artifacts
    else {
      const scan = await scanAgentTranscript(project, id, undefined, run, true, found)
      if (!scan) return { artifacts: [], running }
      // Every picture its entries name, captured now: each entry keeps its own copy (keptPicturesCore.ts).
      await captureThreadPictures(project.id, id, scan.media).catch((e) => console.log(`kept pictures: ${(e as Error).message}`))
      artifacts = artifactsOfScan(scan.tools, scan.lastText, project.path)
      // The pictures its updates showed (WORK-18) are kept too, for its own chat; they're not chips in the main chat.
      shownPictures.set(key, scan.pictures)
      if (shownPictures.size > 200) shownPictures.delete(shownPictures.keys().next().value!)
      scans.set(key, { file: found.file, size: st.size, mtimeMs: st.mtimeMs, artifacts })
      if (scans.size > 200) scans.delete(scans.keys().next().value!)
    }
    // Its files: copied in while they are there, and marked kept or gone (checked on every look:
    // a folder can go without the transcript changing).
    const marked = await keepAndMark(artifacts, {
      base: keptBase(), project, workerId: id, keysFolders: [keysFolder()], refresh: mayRefresh(run, Date.now()), shown,
      gone: (file) => noteGone(project.id, id, file),
      log: (line) => console.log(line)
    })
    const own = new Set(artifacts.map((a) => (a.path ?? '').replace(/\\/g, '/').toLowerCase()))
    const shownOnly = (shownPictures.get(key) ?? []).filter((p) => !own.has(p.toLowerCase()))
    if (shownOnly.length) {
      await keepAndMark(shownOnly.map((p) => ({ key: `shown:${p}`, kind: 'image' as const, label: path.basename(p), path: p })), {
        base: keptBase(), project, workerId: id, keysFolders: [keysFolder()], refresh: mayRefresh(run, Date.now()), shown,
        log: (line) => console.log(line)
      }).catch(() => undefined)
    }
    return { artifacts: marked, running }
  } catch {
    return { artifacts: [], running: false }
  }
}

// Where a helper thread's job stands, for the kept copies' one rule (keptPicturesCore.ts keptCopyExpired): running
// while any worker of its thread is; committed when the Threads review found its changes committed (any worker of its
// thread); else ended. A thread with no run and no saved transcript is gone. Null: can't tell now (kept).
export function keptJobState(projectId: string, workerId: string): JobKeepState | null {
  try {
    const project = findProject(projectId)
    const runs = getActivity(project.id).runs
    const ids = threadOf(runs, workerId)?.segments.map((s) => s.id) ?? [workerId]
    if (!ids.includes(workerId)) ids.push(workerId)
    const mine = runs.filter((r) => ids.includes(r.id))
    if (!mine.length) return runTranscriptFile(project, { id: workerId }) ? 'ended' : 'gone'
    if (mine.some((r) => !r.endedAt)) return 'running'
    const reviews = cachedThreadReviews(project.id)?.reviews ?? {}
    // Not checked this session, or archived (archived threads aren't reviewed): its last check of this very end
    // still counts (src/shared/rememberedReview.ts), so an archived committed job keeps the committed rule.
    return mine.some((r) => (reviews[r.id]?.state ?? rememberedReviewState(r)) === 'committed') ? 'committed' : 'ended'
  } catch {
    return null
  }
}

// The pictures of a project's working helpers are copied in a short while after their threads change, whether or not
// their row is on screen: a helper often removes its own work folder (and its pictures) once its work is merged.
const KEEP_AFTER_CHANGE_MS = 20_000
const SWEEP_FIRST_MS = 5 * 60_000 // never while the app is starting: its projects and threads load first
const SWEEP_EVERY_MS = 30 * 60_000

function startKeptPictures(): void {
  const timers = new Map<string, NodeJS.Timeout>()
  const keepFor = async (projectId: string) => {
    const now = Date.now()
    const runs = getActivity(projectId).runs.filter((r) => mayRefresh(r, now)).slice(0, 12)
    for (const r of runs) await workerArtifacts(projectId, r.id, false)
  }
  onActivityChange((projectId) => {
    if (timers.has(projectId)) return
    const t = setTimeout(() => {
      timers.delete(projectId)
      void keepFor(projectId).catch((e) => console.log(`kept pictures: ${(e as Error).message}`))
    }, KEEP_AFTER_CHANGE_MS)
    t.unref?.()
    timers.set(projectId, t)
  }, 'keep the pictures helpers show')
  // How long copies stay is keptPicturesCore.ts keptCopyExpired, the one rule; this only says where each job stands.
  const sweep = () =>
    void sweepKept(keptBase(), {
      projectExists: (id) => getState().projects.some((p) => p.id === id),
      jobState: keptJobState,
      log: (line) => console.log(line)
    }).catch((e) => console.log(`kept pictures: ${(e as Error).message}`))
  setTimeout(sweep, SWEEP_FIRST_MS).unref?.()
  setInterval(sweep, SWEEP_EVERY_MS).unref?.()
}

export function registerArtifacts(handle: Handle): void {
  registerHtmlPreview()
  // The kept pictures' hold (keptHoldCore.ts): clean-ups ask it about this store without knowing where it is.
  setKeptHoldBase(keptBase())
  startKeptPictures()
  // Visual review's steps and the pictures each round used, for the helpers' own chats (reviewRoundsCore.ts).
  setReviewRoundsBase(path.join(app.getPath('userData'), REVIEW_DIR_NAME), keptBase())
  handle('artifact:open', (projectId: unknown, req: { path?: unknown; url?: unknown; worker?: unknown }) => open(projectId, req))
  handle('artifact:local', (projectId: unknown, given: unknown, mode: unknown) => localArtifact(projectId, given, mode))
  handle('artifact:threadMedia', (projectId: unknown, given: unknown, from?: { key?: unknown; entry?: unknown }) => threadMedia(projectId, given, from))
  // The picture tiles in view, in one call, with their small previews (chatThumbsCore.ts; kept in <userData>/chat-thumbs).
  handle('artifact:threadMediaPreviews', (projectId: unknown, key: unknown, requests: unknown) =>
    previewBatch(requests, chatThumbs(), (req) => threadMedia(projectId, req.path, { key, entry: req.entry }), (req, n) => transcriptImage(key, req.entry, n)))
  handle('artifact:saveThreadThumb', (key: unknown, bytes: unknown) => chatThumbs().save(key, bytes))
  handle('html:serve',(req: { projectId?: unknown; path?: unknown; worker?: unknown }) => serveHtml(req))
  // Which of a main-chat row's files are there, so its chip strip shows only those (src/shared/chipVisibility.ts). Read only.
  handle('artifact:present', async (projectId: unknown, paths: unknown) => {
    try {
      return await presentFiles(findProject(String(projectId)).path, paths, { anywhere: true, keysFolders: [keysFolder()] })
    } catch {
      return []
    }
  })
  handle('artifact:worker', (projectId: unknown, agentId: unknown) => workerArtifacts(projectId, agentId, true))
  registerArtifactViewer(handle) // the locked-down viewer for pages and React components (artifactViewer.ts)
}
