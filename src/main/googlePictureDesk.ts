// browser_make_image in the running app (googlePictureTool.ts defines it, googlePictureCore.ts runs it): its page is
// a tab of its own in the project's Browser tab (browser.ts openTab with activate: false, so it is never shown and
// never takes the user's place), driven through browser.ts agentOp on that tab's own key, the browser_* tools' path
// (browserPages.ts keeps such a page running while the Browser tab is hidden). The AI's browser policy still applies
// (Settings: browser access off, blocked sites); the per-site card is not asked, because the "Let helpers make
// pictures with Google in the Browser tab" switch is the owner's standing OK (TOOL-34). Registered from index.ts.

import fs from 'node:fs'
import path from 'node:path'
import { googlePicturesOn } from '../shared/googlePictures'
import { getState } from './store'
import { logAppError } from './health'
import * as browser from './browser'
import { agentPolicy, chatScope } from './browserSites'
import { createGoogleLimiter, makeGooglePicture, type GooglePictureDeps } from './googlePictureCore'
import { setGooglePictureDesk } from './googlePictureTool'

const limiter = createGoogleLimiter()

// The page and files for one call in `projectId`.
function depsFor(projectId: string): GooglePictureDeps {
  return {
    on: () => googlePicturesOn(getState().settings),
    siteRefusal: (url) => {
      const r = agentPolicy.checkAgentNavigation({ url, kind: 'newTab', projectId, chatId: chatScope(projectId) })
      return r.decision === 'refuse' ? r.reason : null
    },
    projectPath: (id) => getState().projects.find((p) => p.id === id)?.path ?? null,
    page: {
      open: (url) => {
        try {
          return { key: browser.openTab(projectId, url, { activate: false }).key }
        } catch (e) {
          return { error: (e as Error).message }
        }
      },
      // Only ever its own tab's key: never the active tab, never a tab the user opened.
      op: (key, op) => browser.agentOp(key, op),
      close: (key) => {
        const tabId = key.slice(key.indexOf('~') + 1)
        if (key.startsWith(`${projectId}~`) && tabId) browser.closeTab(projectId, tabId)
      }
    },
    files: {
      realpath: (p) => fs.realpathSync(p),
      isFile: (p) => fs.statSync(p).isFile(),
      size: (p) => fs.statSync(p).size,
      read: (p) => fs.readFileSync(p),
      exists: (p) => fs.existsSync(p),
      write: (p, bytes) => {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        const tmp = `${p}.${process.pid}.tmp`
        fs.writeFileSync(tmp, bytes)
        fs.renameSync(tmp, p)
      }
    },
    // A picture on another Google address the page couldn't read itself (no CORS): those addresses are signed links.
    fetchUrl: async (url) => {
      if (!/^https:\/\/([a-z0-9-]+\.)*(googleusercontent|gstatic|google)\.com\//i.test(url)) return null
      const r = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (!r.ok) return null
      return { bytes: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('content-type') ?? undefined }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => logAppError('googlePictures', line)
  }
}

export function registerGooglePictures(): void {
  setGooglePictureDesk((projectId, args, signal) => makeGooglePicture(depsFor(projectId), limiter, projectId, args, signal))
}
