// evani://mcp/install links ("Add to Evani.App" on a partner's website) on the Electron side of
// the main process. The logic is in mcpInstallDeskCore.ts and src/shared/mcpInstallLink.ts (rule
// TOOL-28). evaniLink.ts hands every evani://mcp/... link here (first start, a link while Evani.App
// runs, macOS open-url); the window's McpInstallAsk card asks for it when it is ready, so a link
// that started Evani.App waits until the main window shows.
//
// Add writes through the MCP & plugins tab's own path (mcp.ts addMcp, Claude Code's user scope:
// "Installed for every project") in Account 1's config, which accountDirs.ts keeps in step for
// added accounts. Nothing from the link reaches a shell, openExternal or a model.

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { BrowserWindow } from 'electron'
import { defaultGlobalConfigFile } from './accountDirs'
import { addMcp, addMcpJson, removeMcp } from './mcp'
import { createMcpInstallDesk } from './mcpInstallDeskCore'
import { setMcpInstallLinkHandler } from './evaniLink'

export const MCP_INSTALL_CHANGED = 'mcpInstall:changed'

const userServers = (): Record<string, unknown> => {
  try {
    const j = JSON.parse(fs.readFileSync(defaultGlobalConfigFile(), 'utf8').replace(/^﻿/, ''))
    return j && typeof j.mcpServers === 'object' && j.mcpServers ? j.mcpServers : {}
  } catch {
    return {}
  }
}

const tellWindows = (): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(MCP_INSTALL_CHANGED)
}

const home = (): string => os.homedir()

const desk = createMcpInstallDesk({
  userServers,
  add: (input) => addMcp(home(), input),
  remove: (name) => removeMcp(home(), name, 'user'),
  restore: (name, config) => addMcpJson(home(), name, 'user', config),
  now: () => Date.now(),
  newId: randomUUID,
  changed: tellWindows
})

export function registerMcpInstallLinks(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('mcpInstall:view', () => desk.view())
  handle('mcpInstall:answer', (id: unknown, add: unknown, trust: unknown) => desk.answer(id, add === true, trust === true))
  setMcpInstallLinkHandler((raw) => {
    const r = desk.offer(raw)
    if (r === 'ignored') console.log('[mcp-install] another install link came in while a card was open; it was dismissed')
  })
}
