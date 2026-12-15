// MCP and plugin activity marks share one project-keyed file. Reading a
// mark for the chat or the plugin scanner needs neither controller.
import { app } from 'electron'
import path from 'node:path'
import { noteUsage, readUsage, usageKeysOf, type UsageStore } from './mcpSharedCore'
import { saveThread } from './saveThreadCore'

const usageFile = () => path.join(app.getPath('userData'), 'tool-usage.json')
let usage: UsageStore | null = null
let usageTimer: NodeJS.Timeout | null = null
const allUsage = (): UsageStore => (usage ??= readUsage(usageFile()))

export function noteToolUse(projectId: string, m: unknown): void {
  const keys = usageKeysOf(m)
  if (!keys.length) return
  usage = noteUsage(allUsage(), projectId, keys, Date.now())
  usageTimer ??= setTimeout(() => {
    usageTimer = null
    // A drive held by another program cannot stall a chat. A failed
    // save is covered by the next snapshot, as these marks are hints.
    saveThread().write(usageFile(), JSON.stringify({ version: 1, projects: usage }))
  }, 2000)
}

export const usageFor = (projectId: string): Record<string, number> => allUsage()[projectId] ?? {}
