// EVANI AI's own orchestrator (src/shared/assistant.ts): a project orchestrator's options,
// plus her cross-project tools (src/shared/tessTools.ts) as an in-process MCP server.
//
// Her tools here work as they do in her voice conversation (createTessSession checks each
// call): a status tool answers at once; an action is done by the window with the same calls
// as the buttons (runTessAction, through 'assistant:action'). One that can't be undone, or a
// risky one, first waits for the user's own OK on a card in her chat (chat.askInChat).
//
// Her folder (<projects folder>\EVANI AI): made with git, a README and a .vibedeck folder the
// first time; nothing in it is ever replaced.

import type { WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import { TESS_SERVER, TESS_TOOLS, tessToolId, type TessAction } from '../shared/tessTools'
import { ASSISTANT_ID, ASSISTANT_README, assistantPromptNote, assistantToolSpecs, isAssistant, type AssistantExtras } from '../shared/assistant'
import { cantUndo } from '../shared/tessOrigin'
import { createTessSession, tessMcpServer, tessToolDefinitions, type ToolResult } from './tessAgent'
import { setAssistantTools } from './assistantTools'
import { assistantProjectList, assistantTessDeps, assistantTessInput } from './tess'
import { askInChat, chatPermissionMode, userMessage } from './chat'
import { setAssistantExtras } from './orchestrator'
import { gitInit } from './git'
import { getState } from './store'
import { homeDir } from './tessHome'

let ui: WebContents | null = null
export function setAssistantUi(webContents: WebContents): void {
  ui = webContents
}

// ---- Her folder ----

// Makes her folder if it's missing: git, a README and .vibedeck. Never replaces anything there.
export async function ensureAssistantHome(project: Project | undefined = getState().projects.find(isAssistant)): Promise<void> {
  if (!project) return
  const dir = project.path
  fs.mkdirSync(path.join(dir, '.vibedeck'), { recursive: true })
  if (!fs.existsSync(path.join(dir, '.git'))) await gitInit(dir).catch(() => {})
  const readme = path.join(dir, 'README.md')
  if (!fs.existsSync(readme)) fs.writeFileSync(readme, ASSISTANT_README, { flag: 'wx' })
}

// ---- Actions, done by the window ----

const ACTION_TIMEOUT_MS = 60_000
const waiting = new Map<string, (r: { ok: boolean; message: string }) => void>()

function runInWindow(action: TessAction): Promise<{ ok: boolean; message: string }> {
  if (!ui || ui.isDestroyed()) return Promise.resolve({ ok: false, message: "Evani.App's window isn't open, so nothing was done." })
  const id = randomUUID()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      resolve({ ok: false, message: 'The window didn’t answer in time; it may still be doing it. Tell the user in a sentence.' })
    }, ACTION_TIMEOUT_MS)
    waiting.set(id, (r) => {
      clearTimeout(timer)
      waiting.delete(id)
      resolve(r)
    })
    ui!.send('assistant:action', id, action)
  })
}

// The window's answer for one action.
export function actionDone(id: string, ok: boolean, message: string): void {
  waiting.get(String(id))?.({ ok: !!ok, message: String(message ?? '').slice(0, 2000) })
}

// Does this one wait for the user's own OK first? Risky ones, and ones that can't be undone
// (her orchestrator also reads files, pages and agents' words, so it always counts as "after output").
// (run_command isn't one of her orchestrator's tools: it runs commands itself.)
export const needsOk = (a: Pick<TessAction, 'tool' | 'risk' | 'gate' | 'outward'>): boolean => a.gate === 'confirm' || a.risk === 'risky' || cantUndo({ tool: a.tool, outward: a.outward })

// One call of one of her tools from her orchestrator.
async function handle(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  if (chatPermissionMode(ASSISTANT_ID) === 'plan' && !SPECS.some(s => s.name === name && s.kind === 'query')) {
    return { text: 'Plan mode allows status checks only. Nothing was changed.', isError: true }
  }
  const input = await assistantTessInput(userMessage(ASSISTANT_ID)?.text ?? '')
  let action: TessAction | null = null
  const session = createTessSession(input, { ...assistantTessDeps, onAction: (a) => (action = a) })
  const r = await session.handle(name, args)
  const picked = action as TessAction | null
  if (!picked) return r // a status answer, or a mistake to fix
  if (needsOk(picked)) {
    const ok = await askInChat(ASSISTANT_ID, picked.question ?? `${picked.summary}?`, picked.summary, tessToolId(name))
    if (!ok) return { text: 'The user said no on the card. Nothing was done; don’t try again unless they ask.' }
  }
  const done = await runInWindow(picked)
  return done.ok ? { text: `Done: ${done.message}` } : { text: `It didn’t work: ${done.message}`, isError: true }
}

// ---- Her orchestrator's extras ----

const SPECS = assistantToolSpecs(TESS_TOOLS)

export function assistantExtras(): AssistantExtras {
  return {
    server: tessMcpServer(SPECS, handle),
    serverName: TESS_SERVER,
    prompt: assistantPromptNote({ projects: assistantProjectList(), earlierFile: path.join(homeDir(), 'conversation.json') }),
    // Her tools never need a permission card of their own: the ones that can't be undone ask on hers (above).
    allowed: SPECS.map((t) => tessToolId(t.name))
  }
}

export function initAssistant(): void {
  setAssistantTools(tessToolDefinitions(SPECS, handle))
  setAssistantExtras(() => assistantExtras())
}
