// Global EVANI AI's conversation in the app (the logic is in tessHomeCore.ts): her
// own folder under Evani.App's profile (never a project), her saved chat, the
// real Claude Code session, and the window's channels.
//
// Her folder: <profile>/tess-home. Claude Code keeps her transcript in the
// account's own history for that folder, so it resumes after a restart; if
// she's on another account next time, the transcript is copied across first.
// Test copies (headless) never start her: they have no Claude.

import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import type { ChatItem } from '../shared/types'
import type { TessHomeEvent, TessHomeState, TessPlan } from '../shared/tessTools'
import { TessHome, type HomeStartOptions, type HomeTurn } from './tessHomeCore'
import { fetchJsonWith, homeSessionOptions, weatherForecast } from './tessWebCore'
import { webSearchDenial, webSearchOn } from '../shared/webSearch'
import { claudeEnv } from './claude'
import { withCacheTtl } from './cacheTtl'
import { configDirFor, copySession } from './accountDirs'
import { getState } from './store'
import { headless } from './health'
import { lowerNewSessions } from './workPriority'
import { sweepWorkJob } from './processJob'
import { accountName, ownSession } from './procOwner'
import { pauseGate } from './pauseGateCore'

let ui: WebContents | null = null
let home: TessHome | null = null

export const homeDir = () => path.join(app.getPath('userData'), 'tess-home')
const savedFile = () => path.join(homeDir(), 'conversation.json')

function start(o: HomeStartOptions) {
  const settings = getState().settings
  const claudePath = settings.claudePath.trim()
  // Her tools, web search and page reading, and Chrome when Settings > Computer & browser > Chrome browser is on;
  // nothing from settings files, CLAUDE.md, plugins, skills or other MCP configs (tessWebCore.ts).
  const options = homeSessionOptions({
    system: o.system,
    cwd: o.cwd,
    ...(o.resume ? { resume: o.resume } : {}),
    env: withCacheTtl(claudeEnv(o.account), o.account), // billed per use: the 1-hour prompt cache (cacheTtl.ts)
    tools: o.tools,
    handle: o.handle,
    // Allow internet search off: web steps are refused on every step, even in a session that began with it on.
    hook: async (input: any) => {
      const denied = webSearchDenial(getState().settings, input)
      return Object.keys(denied).length ? denied : o.hook(input)
    },
    chrome: !!settings.computerUse,
    webSearch: webSearchOn(settings),
    ...(claudePath ? { claudePath } : {})
  })
  // Inside Evani.App's own jobs, listed in the processes list (procOwner.ts).
  const owned = ownSession(options, { name: 'EVANI AI', account: accountName(o.account), project: o.cwd, projectId: '', kind: 'assistant' })
  const q = query({ prompt: o.prompts as AsyncIterable<any>, options })
  owned.onStop(() => q.close())
  // Below-normal priority, and it ends with Evani.App (like the orchestrators).
  lowerNewSessions()
  sweepWorkJob()
  async function* messages() {
    try {
      for await (const m of q) {
        owned.output(m)
        yield m
      }
    } finally {
      owned.end()
    }
  }
  return { [Symbol.asyncIterator]: () => messages(), interrupt: async () => void (await q.interrupt()), setModel: (model: string) => q.setModel(model), close: () => q.close() }
}

function send(e: TessHomeEvent): void {
  if (ui && !ui.isDestroyed()) ui.send('tess:home', e)
}

// The one conversation (made on first use). `account`: which account she runs on when it starts.
export function tessHome(account: () => string): TessHome {
  if (home) return home
  fs.mkdirSync(homeDir(), { recursive: true })
  home = new TessHome({
    cwd: homeDir(),
    load: () => {
      try {
        return JSON.parse(fs.readFileSync(savedFile(), 'utf8'))
      } catch {
        return null
      }
    },
    save: (saved) => {
      try {
        const tmp = `${savedFile()}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(saved))
        fs.renameSync(tmp, savedFile())
      } catch {
        // Next save tries again.
      }
    },
    start,
    account,
    moveSession: (sessionId, from, to) => {
      copySession({ fromConfig: configDirFor(from), toConfig: configDirFor(to), folder: homeDir(), sessionId })
      return true
    },
    emit: send,
    disabled: () => (headless ? 'EVANI AI has no Claude in a test copy of Evani.App.' : null),
    // Restart & update (pauseGateCore.ts): no new request while it's pending; her next step is refused while it pauses.
    paused: () => pauseGate.blocked('tess'),
    pauseStep: () => (pauseGate.blocked('tess') ? pauseGate.preTool() : {}),
    // get_weather: only when she asks (two small requests to Open-Meteo, no key).
    weather: (args) => weatherForecast(args, fetchJsonWith(fetch))
  })
  app.on('before-quit', () => home?.close())
  return home
}

export const homeAvailable = () => !headless

// Restart & update's pause (pauseControl.ts): close her conversation once the request she's
// working on has finished (cut off only past `backstopMs`). Null: it wasn't running (nothing to save).
export function pauseTessHome(why: 'update' | 'shutdown', backstopMs?: number) {
  return home ? home.pauseWhenDone(why, backstopMs) : null
}

// One request; while it's going, a pause waits for it (pauseGateCore.ts sideBusy) rather than cut it off.
export function homeAsk(turn: HomeTurn, account: () => string): Promise<TessPlan> {
  const side = pauseGate.track('tess', 'EVANI AI', null)
  return tessHome(account)
    .ask(turn)
    .finally(() => side.end())
}

// ---- The window's channels ----

export function registerTessHome(handle: (channel: string, fn: (...args: any[]) => unknown) => void, account: () => string): void {
  const h = () => tessHome(account)
  handle('tess:home', (): TessHomeState => h().state())
  handle('tess:homeNote', (item: ChatItem) => {
    // Only what the window adds to her chat: notices and "Do it?" cards.
    const id = String(item?.id ?? '').slice(0, 80)
    const text = (v: unknown, n: number) => String(v ?? '').slice(0, n)
    if (item?.kind === 'notice') h().note({ kind: 'notice', id, text: text(item.text, 2000), tone: item.tone === 'error' ? 'error' : 'info' })
    else if (item?.kind === 'permission') h().note({ kind: 'permission', id, label: text(item.label, 300), detail: text(item.detail, 600) })
    else throw new Error('Only notices and confirmations can be added.')
  })
  handle('tess:homeDecide', (id: string, allow: boolean) => h().decide(String(id), !!allow))
  handle('tess:homeDismiss', (id: string) => h().dismiss(String(id)))
  handle('tess:homeStop', () => h().stop())
  handle('tess:homeNew', () => h().reset())
}

export function setTessHomeUi(webContents: WebContents): void {
  ui = webContents
}
