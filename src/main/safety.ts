// Your safety level and guide (the rules: src/shared/safety.ts; the sealed
// store: safetyCore.ts). Read by "I'm away" (askUserControl.ts), Burn mode,
// the orchestrator's and workers' prompts and EVANI AI; changed only by the
// Settings window, through the 'safety:*' channels below, which answer only
// Evani.App's own window. No tool, MCP server or EVANI AI action can change them.
//
// Files: userData/safety.json (signed) and userData/safety.key (the signing
// key, encrypted with Windows' protection for your account).

import { app, ipcMain, safeStorage, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import { registeredChannels, untrustedSenders } from './health'
import { createSafetyStore, type SafetyView } from './safetyCore'
import { guidePromptNote, previewSafety, type SafetyLevel } from '../shared/safety'

const dataFile = () => path.join(app.getPath('userData'), 'safety.json')
const keyFile = () => path.join(app.getPath('userData'), 'safety.key')

// The signing key: random, kept encrypted. Without encryption it lives in
// memory only (the saved settings then don't outlive a restart: back to "Ask me").
let key: Buffer | null = null
function signingKey(): Buffer {
  if (key) return key
  try {
    if (safeStorage.isEncryptionAvailable() && fs.existsSync(keyFile())) key = Buffer.from(safeStorage.decryptString(fs.readFileSync(keyFile())), 'base64')
  } catch {
    key = null // unreadable (another computer): a new key; the saved settings ask again
  }
  if (!key || key.length < 32) {
    key = randomBytes(32)
    if (safeStorage.isEncryptionAvailable()) {
      writeFileAtomicSync(keyFile(), safeStorage.encryptString(key.toString('base64'))) // never cut short (code audit 2026-10-22)
    }
  }
  return key
}

const store = createSafetyStore({
  read: () => {
    try {
      return fs.readFileSync(dataFile(), 'utf8')
    } catch {
      return null
    }
  },
  // Through a temporary file whose rename retries while Windows' scanner holds the file (code audit 2026-10-22).
  write: (text) => writeFileAtomicSync(dataFile(), text),
  seal: (data) => createHmac('sha256', signingKey()).update(data).digest('base64url'),
  now: Date.now
})

// The same signature for another file only Settings writes ("I'm away" lessons, awayLessons.ts).
export const sealWithSafetyKey = (data: string): string => createHmac('sha256', signingKey()).update(data).digest('base64url')

export const safetyLevel = (): SafetyLevel => store.level()
export const safetyGuideFor = (projectId?: string | null): string => store.guideFor(projectId)
// The guide as agents get it ('' when there's none).
export const safetyGuideNote = (projectId?: string | null): string => guidePromptNote(store.guideFor(projectId))
export const forgetSafetyProject = (projectId: string): void => store.forgetProject(projectId)

// ---- The Settings window's channels (and nothing else's) ----

const listeners = new Set<(view: SafetyView) => void>()
export const onSafetyChange = (fn: (view: SafetyView) => void): void => void listeners.add(fn)

export function registerSafety(isMainWindow: (sender: WebContents) => boolean): void {
  const only =
    <T>(fn: (...args: unknown[]) => T) =>
    (event: IpcMainInvokeEvent, ...args: unknown[]): T => {
      if (untrustedSenders.has(event.sender) || !isMainWindow(event.sender)) throw new Error('Only Evani.App’s Settings can change your safety settings.')
      return fn(...args)
    }
  const changed = (view: SafetyView) => {
    for (const l of listeners) l(view)
    return view
  }
  const add = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, only(fn))
    registeredChannels.add(channel)
  }
  add('safety:get', () => {
    store.reload()
    return store.view()
  })
  add('safety:setLevel', (level) => changed(store.setLevel(level)))
  add('safety:preview', async (projectId, tool, value) => {
    if (typeof projectId !== 'string' || typeof tool !== 'string' || typeof value !== 'string') throw Error('Invalid preview.')
    const { findProject } = await import('./store')
    return previewSafety(tool, value, findProject(projectId).path)
  })
  add('safety:setGuide', (projectId, text) => changed(store.setGuide(typeof projectId === 'string' && projectId ? projectId : null, text)))
}
