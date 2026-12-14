// The locked-down artifact viewer in the main process (the logic and the policy
// are in artifactViewerCore.ts):
//
//   artifact:view   a page an agent wrote (a file in the project) or an HTML page /
//                   React component from a reply -> a new view on its own
//                   vibedeck-artifact://v<random>/ origin, for the window's frame
//
// Also: the scheme is answered (default session only, so no other page or tab
// can load it), frames on it may not navigate anywhere else, and a window that
// shows one gets WebRTC limited to proxies so a page can't open a peer-to-peer
// connection past the policy. Permissions are refused in voice.ts.

import { app, protocol, type WebContents, type WebFrameMain } from 'electron'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  ARTIFACT_SCHEME,
  MAX_ARTIFACT_SOURCE,
  VIEWER_WORDS,
  isArtifactUrl,
  type ArtifactViewResult
} from '../shared/artifactViewer'
import { ARTIFACT_MESSAGES } from '../shared/artifacts'
import { planFile, planOpen } from './artifactsCore'
import { KEPT_DIR_NAME, keepOne, keptEntry } from './keptPicturesCore'
import { keysFolder } from './keyFolderGate'
import { startedFromPhone } from './remoteOrigin'
import { servedFile, servedMime } from './artifactServe'
import { compileReact, createArtifactHost, createVendorStore, frameNavigationAllowed, type EsbuildLike } from './artifactViewerCore'
import { findProject } from './store'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// esbuild comes with electron-vite in node_modules; loaded only when a component is first shown.
let esbuild: EsbuildLike | null = null
const loadEsbuild = (): EsbuildLike => (esbuild ??= createRequire(path.join(app.getAppPath(), 'package.json'))('esbuild') as EsbuildLike)

const vendors = createVendorStore({
  get appRoot() {
    return app.getAppPath()
  },
  get cacheDir() {
    return path.join(app.getPath('userData'), 'artifact-vendor')
  },
  loadEsbuild
})

const host = createArtifactHost({ vendorFile: (name) => vendors.file(name), servedFile, mimeOf: servedMime })

const fail = (title: string, message: string, detail?: string): ArtifactViewResult => ({ ok: false, title, message, ...(detail ? { detail } : {}) })

async function view(req: unknown): Promise<ArtifactViewResult> {
  const r = (req && typeof req === 'object' ? req : {}) as Record<string, unknown>
  const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 80) : 'Artifact'
  try {
    if (typeof r.path === 'string') {
      let project
      try {
        project = findProject(String(r.projectId))
      } catch {
        return fail(title, VIEWER_WORDS.failed)
      }
      const plan = await planFile(project.path, r.path)
      if (!plan.ok) {
        // A helper's page that is gone, or outside the project: its copy kept with the conversation, served from that
        // copy's own folder in the same locked-down frame (keptPicturesCore.ts).
        const kept = typeof r.worker === 'string' ? await keptPageView(project, r.worker, r.path, plan.message) : null
        if (kept) return kept
        return fail(title, plan.message)
      }
      if (plan.kind !== 'page') return fail(title, ARTIFACT_MESSAGES.notAllowed)
      const v = host.add({ kind: 'html', title: plan.name, file: { root: project.path, rel: plan.rel } })
      return { ok: true, url: host.urlOf(v), channel: v.channel, kind: 'html', title: plan.name, canBrowser: true }
    }
    if (typeof r.source !== 'string' || (r.kind !== 'html' && r.kind !== 'react')) return fail(title, VIEWER_WORDS.failed)
    if (r.source.length > MAX_ARTIFACT_SOURCE) return fail(title, VIEWER_WORDS.tooBig)
    if (r.kind === 'html') {
      const v = host.add({ kind: 'html', title, html: r.source })
      return { ok: true, url: host.urlOf(v), channel: v.channel, kind: 'html', title, canBrowser: false }
    }
    let built
    try {
      built = await compileReact(loadEsbuild(), r.source)
    } catch {
      return fail(title, VIEWER_WORDS.libraryFailed)
    }
    if (!built.ok) return fail(title, built.message, built.detail)
    // The libraries it uses are ready before the frame asks for them (built once, then cached).
    try {
      await Promise.all([...built.vendors, 'tailwind' as const].map((n) => vendors.file(n)))
    } catch {
      return fail(title, VIEWER_WORDS.libraryFailed)
    }
    const v = host.add({ kind: 'react', title, app: built.code, vendors: built.vendors })
    return { ok: true, url: host.urlOf(v), channel: v.channel, kind: 'react', title, canBrowser: false }
  } catch {
    return fail(title, VIEWER_WORDS.failed)
  }
}

// The kept copy of a helper's page, in the locked-down frame. The original wins while it is there: one inside the
// project is shown itself (planFile above); one outside it (a helper's own work folder) refreshes its copy first, so
// the copy shown is its latest version. Only the copy's own folder is served.
async function keptPageView(project: { id: string; path: string }, worker: string, given: string, why: string): Promise<ArtifactViewResult | null> {
  if (why !== ARTIFACT_MESSAGES.missing && why !== ARTIFACT_MESSAGES.outside) return null
  const base = path.join(app.getPath('userData'), KEPT_DIR_NAME)
  if (why === ARTIFACT_MESSAGES.outside) {
    const open = await planOpen(project.path, given, { anywhere: !startedFromPhone(), keysFolders: [keysFolder()] }).catch(() => null)
    if (open?.how === 'page') await keepOne(base, project.id, worker, { original: given, full: open.full, keysFolders: [keysFolder()] }, true).catch(() => undefined)
    // Anything else but gone (the copy as kept): not a page this window may open from there.
    else if (!(open?.how === 'error' && open.message === ARTIFACT_MESSAGES.missing)) return null
  }
  const kept = keptEntry(base, project.id, worker, given)
  if (!kept) return null
  const rel = path.relative(kept.root, kept.file).split(path.sep).join('/')
  const name = path.basename(given.replace(/\\/g, '/'))
  const v = host.add({ kind: 'html', title: name, file: { root: kept.root, rel } })
  return { ok: true, url: host.urlOf(v), channel: v.channel, kind: 'html', title: name, canBrowser: true }
}

// ---- Frames on the artifact origin stay there ----

function chainOf(frame: WebFrameMain | null | undefined): string[] {
  const out: string[] = []
  for (let f = frame; f && out.length < 24; ) {
    try {
      out.push(f.url)
      f = f.parent
    } catch {
      break
    }
  }
  return out
}

const rtcLimited = new WeakSet<WebContents>()

function guardFrames(wc: WebContents): void {
  wc.on('will-frame-navigate', (event) => {
    const allowed = frameNavigationAllowed({
      target: event.url,
      frameChain: chainOf(event.frame),
      initiatorChain: event.initiator ? chainOf(event.initiator) : null
    })
    if (!allowed) {
      event.preventDefault()
      return
    }
    // The first artifact in this window: no peer-to-peer connections from it (the policy can't stop WebRTC).
    if (isArtifactUrl(event.url) && !rtcLimited.has(wc)) {
      rtcLimited.add(wc)
      try {
        wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      } catch {
        // an older Electron: the page's own script still takes WebRTC away
      }
    }
  })
}

// Custom tabs (customTabs.ts) share the scheme on their own t<random> hosts: their server answers
// first and returns null for every other host, which the artifact viewer then answers.
type SchemeServer = (request: Request) => Promise<Response | null>
let customTabServer: SchemeServer | null = null
export function setCustomTabServer(fn: SchemeServer | null): void {
  customTabServer = fn
}

async function serveScheme(request: Request): Promise<Response> {
  if (customTabServer) {
    const r = await customTabServer(request).catch(() => null)
    if (r) return r
  }
  return host.serve(request)
}

// Called from artifactsControl.ts (registerArtifacts), before the app is ready.
export function registerArtifactViewer(handle: Handle): void {
  app.on('web-contents-created', (_event, wc) => guardFrames(wc))
  void app.whenReady().then(() => protocol.handle(ARTIFACT_SCHEME, (request) => serveScheme(request)))
  handle('artifact:view', (req: unknown) => view(req))
}
