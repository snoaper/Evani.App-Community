// Launch Pad in the running app (the rules: launchPadCore.ts; the areas and briefs: src/shared/launchPad.ts).
// No IPC or MCP endpoint of its own: reached only through customTabs.ts runTool, after the custom-tab
// permission checks, over the existing customTabs:call channel.
import { app } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createLaunchPad, type LaunchPad, type LiveFacts } from './launchPadCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import { findProject } from './store'
import { premiumState } from './entitlement'
import { getActivity } from './activity'
import { requestById } from './completionRequestBridge'
import { launchPadTokenOf } from '../shared/launchPad'
import { issueLaunchPadReleaseGrant } from './launchPadGrant'
import type { ToolResult } from './customTabsCore'

// The live update feeds and the website's config, read-only (as scripts/release/verify-live.mjs reads them).
const DOWNLOADS = 'https://downloads.evani.app/releases'
const SITE_CONFIG = 'https://evani.app/config.js'
async function readText(url: string): Promise<string | null> {
  try {
    const r = await fetch(`${url}?nocache=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    return r.ok ? await r.text() : null
  } catch {
    return null
  }
}
async function liveFacts(): Promise<LiveFacts> {
  const [feed, mac, site] = await Promise.all([readText(`${DOWNLOADS}/shell/latest.json`), readText(`${DOWNLOADS}/latest-mac.yml`), readText(SITE_CONFIG)])
  let feedVersion: string | null = null
  try {
    const v = feed ? (JSON.parse(feed) as { version?: unknown }).version : null
    feedVersion = typeof v === 'string' ? v : null
  } catch {
    feedVersion = null
  }
  return {
    feed: feedVersion,
    mac: /^version:\s*(\S+)/m.exec(mac ?? '')?.[1] ?? null,
    site: /installerUrl:\s*"https:\/\/downloads\.evani\.app\/releases\/[^"]+"/.test(site ?? '')
  }
}

let pad: LaunchPad | null = null
function launchPad(): LaunchPad {
  const file = () => path.join(app.getPath('userData'), 'launch-pad.json')
  return (pad ??= createLaunchPad({
    now: Date.now,
    load: () => {
      try { return fs.readFileSync(file(), 'utf8') } catch { return null }
    },
    save: (text) => writeFileAtomicSync(file(), text),
    send: async (projectId, text) => {
      const { sendLaunchPadRequest } = await import('./promptEngineer')
      return sendLaunchPadRequest(projectId, text)
    },
    runs: (projectId) => getActivity(projectId).runs,
    savedReleaseToken: (projectId, id) => launchPadTokenOf(requestById(projectId, id)?.request.text),
    dryRun: () => process.env.EVANI_LAUNCH_PAD_DRY_RUN === '1',
    versionFacts: async (projectPath) => (await import('./launchPadVersion')).readVersionFacts(projectPath),
    // The one-run release grant (ASK-26): the only place in the app that makes one.
    grant: (press) => issueLaunchPadReleaseGrant(press),
    token: () => `lp-${crypto.randomBytes(12).toString('hex')}`,
    liveFacts
  }))
}

// context.gesture: the window saw a real click on the visible tab (customTabsCore.ts, from CustomTabPage.tsx's user activation).
// context.pinned: every file that tab's page was served is the Launch Pad this Evani.App ships (customTabsCore.ts).
export async function launchPadFor(projectId: string, args: unknown, context?: { tabId: string; mode: string; gesture?: boolean; pinned?: boolean }): Promise<ToolResult> {
  const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })
  try {
    const project = findProject(projectId)
    const ctx = { projectId, projectPath: project.path, ownerPC: premiumState().ownerPC, tabId: context?.tabId ?? '', mode: context?.mode ?? '', gesture: context?.gesture === true, pinned: context?.pinned === true }
    return reply(JSON.stringify(await launchPad().handle(ctx, args)))
  } catch (e) {
    return reply(e instanceof Error && e.message ? e.message : 'Launch Pad couldn’t do that.', true)
  }
}
