import { app, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicRenameSync } from './atomicRenameCore'
import type { CustomTabs } from './customTabsCore'
import { createTabSharing, exportForRecheck, exportTabPackage, readPlainFile } from './customTabSharingCore'
import { MAX_ZIP_BYTES } from './customTabZipCore'
import { createTabReviewIdentity } from './customTabReviewIdentityCore'
import { setTabImportReviewHandler, setTabInstallHandler, tabImportCodexIdentity } from './customTabImportTool'
import { getState } from './store'
import { onHookEvent } from './activity'
import * as chat from './chat'
import { queue } from './queueControl'
import { tabPackageDialogs } from './customTabPackageDialogsCore'
import { reviewTabWithModel } from './tabReviewModel'
import { downloadGalleryTab } from './tabInstallGateCore'
import { createTabInstallTool, stageGalleryTab, type InstallDeps } from './tabInstallToolCore'
import { createGalleryShare } from './tabGalleryShareCore'
import { evaniServerOrigin, getClient, siteAddresses } from './evaniPlatform'
import { checkTransferUrl } from './evaniPlatformCore'
import type { BlockMatch } from '../shared/tabGallery'
import { setTabLinkHandler } from './evaniLink'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// Every install path goes through one gate (customTabSharingCore.ts, the AI route): Settings › Tabs
// Import ZIP (the dialog), the gallery's evani://tab link, the custom_tab_install tool and Check with
// AI on a hand-added tab all only stage a package; the user's confirm (customTabs:confirmImport) installs.
export function registerTabSharing(handle: Handle, tabs: () => CustomTabs, changed: () => void, send: (channel: string, payload: unknown) => void, blockedBy?: (t: BlockMatch) => { reason: string } | null) {
  const dataDir = app.getPath('userData')
  const claudeRuns = new WeakMap<object, string>()
  const identities = createTabReviewIdentity((projectId) => {
    const query = chat.chatQuery(projectId)
    if (query && !claudeRuns.has(query)) claudeRuns.set(query, crypto.randomUUID())
    return {
      codex: tabImportCodexIdentity(projectId),
      claudeSession: query ? getState().projects.find((p) => p.id === projectId)?.sessionId : undefined,
      claudeRun: query ? claudeRuns.get(query) : undefined
    }
  })
  const sharing = createTabSharing({
    dataDir, now: Date.now,
    currentIdentity: identities.identity,
    installed: () => tabs().scan(),
    // Only ever called from confirm(), the user's own click on the report (or the old route's tests).
    install: (pkg, source) => {
      const root = tabs().paths.root
      if (fs.existsSync(root) && (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root).toLowerCase() !== path.resolve(root).toLowerCase())) throw new Error('The installed-tab destination is a link or reparse path. The import remains inactive.')
      return tabs().create({ manifest: pkg.manifest, files: pkg.files.filter((f) => f.path !== 'tab.json').map((f) => ({ path: f.path, content: f.body.toString('base64'), encoding: 'base64' })) }, source)
    },
    // The compulsory review: static checks, then two AI passes on the user's own provider.
    aiReview: reviewTabWithModel,
    exportForRecheck: (id) => exportForRecheck(tabs().paths.root, id),
    acceptRecheck: (id, folderHash, source) => tabs().acceptRecheck(id, folderHash, source),
    // Evani's block list: a withdrawn package is blocked before any check runs, and again at the confirm.
    ...(blockedBy ? { blockedBy } : {}),
    route: (projectId, prompt) => {
      const exists = getState().projects.some((p) => p.id === projectId)
      const identity = exists ? identities.identity(projectId) : undefined
      if (!exists || !identity || !chat.chatStatus(projectId).connected || queue.isHeld(projectId)) return { blocked: 'Waiting for an available Orchestrator in this project. The tab is quarantined; start the project chat and retry review.' }
      queue.send(projectId, prompt(identity), [], 'queue', { as: { auto: true, shown: 'Custom tab import: required compatibility review and tests' } })
      return { identity }
    },
    // Rust's isolated guest session.protocol.handle and webRequest.onBeforeRequest
    // are no-ops (bridge/shim/views.cjs). The ordinary action runner uses real
    // storage/approvals. Neither is an isolated compatibility tester. Fail closed.
    changed
  })
  onHookEvent((project, event, _activity, input) => { if (event === 'PreToolUse') identities.note(project.id, input) })
  setTabImportReviewHandler(async (projectId, args, extra) => {
    try {
      if (queue.isHeld(projectId) || !chat.chatStatus(projectId).connected) throw new Error('This project is paused or its Orchestrator stopped. The tab remains inactive.')
      const caller = identities.caller(projectId, args, extra)
      const signal = (extra as { signal?: AbortSignal } | undefined)?.signal
      const result = await sharing.review(caller, args, signal)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (e) { return { content: [{ type: 'text', text: String((e as Error).message).slice(0, 500) }], isError: true } }
  })
  const dialogs = tabPackageDialogs({
    dialogs: dialog,
    exportZip: (id) => {
      if (!tabs().scan().some((t) => t.id === id && t.state === 'ready')) throw new Error('Check this tab before sharing it.')
      return exportTabPackage(tabs().paths.root, id)
    },
    stage: (zip, projectId) => ({ cancelled: false, import: sharing.stage(zip, projectId) }),
    read: (file) => readPlainFile(file, MAX_ZIP_BYTES),
    write: (file, zip) => {
      const target = path.resolve(file), rel = path.relative(path.resolve(dataDir), target)
      if (!rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) throw new Error('Save the ZIP outside Evani.App’s private data folder.')
      const parent = path.dirname(target)
      if (fs.realpathSync(parent).toLowerCase() !== parent.toLowerCase()) throw new Error('The save folder is a link or reparse path.')
      if (fs.existsSync(target)) {
        const st = fs.lstatSync(target)
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('Choose a plain ZIP file destination.')
      }
      const temp = path.join(parent, `.evani-export-${crypto.randomUUID()}.tmp`)
      const parentBefore = fs.statSync(parent)
      fs.writeFileSync(temp, zip, { flag: 'wx' })
      const owned = fs.lstatSync(temp)
      try {
        const parentAfter = fs.statSync(parent)
        if (parentBefore.dev !== parentAfter.dev || parentBefore.ino !== parentAfter.ino || fs.realpathSync(parent).toLowerCase() !== parent.toLowerCase()) throw new Error('The save folder changed while exporting. No destination was replaced.')
        atomicRenameSync(temp, target)
      } finally {
        if (fs.existsSync(temp)) {
          const left = fs.lstatSync(temp)
          if (!left.isSymbolicLink() && left.dev === owned.dev && left.ino === owned.ino) fs.unlinkSync(temp)
        }
      }
    }
  })
  handle('customTabs:exportZip', (id: unknown) => dialogs.export(id))
  handle('customTabs:importZip', (projectId: unknown) => dialogs.import(projectId))
  handle('customTabs:imports', () => sharing.list())
  handle('customTabs:retryImport', (id: unknown) => sharing.retry(id))
  handle('customTabs:cancelImport', (id: unknown) => sharing.cancel(id))
  // The user's confirm from the report in Settings › Tabs: the only call that installs. It must name
  // the package hash and the result shown (a warn takes Install…, then Install anyway).
  handle('customTabs:confirmImport', (id: unknown, req: unknown) => sharing.confirm(id, req))
  // Check with AI on a tab that needs checking (added or changed by hand, or its record was lost).
  handle('customTabs:recheck', (id: unknown, projectId: unknown) => sharing.recheck(id, typeof projectId === 'string' ? projectId : ''))

  // ---- custom_tab_install and the gallery's evani://tab link: they only stage (tabInstallToolCore.ts) ----
  const installDeps: InstallDeps = {
    stage: (zip, projectId, from, how) => sharing.stage(zip, projectId, from, how),
    list: () => sharing.list(),
    download: (id, version, signal) => {
      const base = evaniServerOrigin()
      if (!base) throw new Error('The Evani server address isn’t set.')
      return downloadGalleryTab({ base, id, version, fetch: (u, i) => globalThis.fetch(u, i as RequestInit), allowUrl: checkTransferUrl, signal })
    },
    projectPath: (projectId) => getState().projects.find((p) => p.id === projectId)?.path ?? null,
    readFile: readPlainFile,
    maxZipBytes: MAX_ZIP_BYTES
  }
  setTabInstallHandler(createTabInstallTool(installDeps))
  // The link: download that listed version, start the check, open Settings › Tabs on its report. A
  // problem is kept (read once by Settings › Tabs) and announced; nothing is installed either way.
  let lastLinkProblem: string | null = null
  setTabLinkHandler((link) => {
    // A link is nobody's click: it counts towards the hourly limit, and an extra one waits for the user.
    void stageGalleryTab(installDeps, link, '', AbortSignal.timeout(120_000), { link: true })
      .then((v) => { lastLinkProblem = null; send('customTabs:openReview', { importId: v.id }) })
      .catch((e) => {
        lastLinkProblem = `The gallery tab couldn’t be checked: ${String((e as Error)?.message ?? e).slice(0, 300)}`
        send('customTabs:openReview', { error: lastLinkProblem })
      })
  })
  handle('customTabs:linkProblem', () => { const p = lastLinkProblem; lastLinkProblem = null; return p })

  // ---- Share to gallery and "Your gallery tabs" (tabGalleryShareCore.ts) ----
  const gallery = createGalleryShare({
    now: Date.now,
    installed: () => tabs().scan(),
    exportStrict: (id) => exportTabPackage(tabs().paths.root, id, { strict: true }),
    review: (pkg, sha256, signal) => reviewTabWithModel(pkg, sha256, signal, ''),
    client: () => getClient(),
    siteOrigin: () => siteAddresses().site ?? null
  })
  handle('customTabs:shareCheck', (tabId: unknown) => gallery.check(tabId))
  handle('customTabs:share', (checkId: unknown) => gallery.share(checkId))
  // One-click Share: the owner's click in Settings › Tabs is the approval for that one tab.
  handle('customTabs:publish', (tabId: unknown, replace: unknown) => gallery.publish(tabId, { replace }))
  handle('customTabs:galleryMine', () => gallery.mine())
  handle('customTabs:galleryAiCheck', (id: unknown, version: unknown, sha256: unknown) => gallery.aiCheck(id, version, sha256))
  return sharing
}
