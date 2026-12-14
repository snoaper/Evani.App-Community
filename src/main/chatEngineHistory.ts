// The merged visible history across engine switches. Engine transcripts remain
// in their own accounts; this snapshot never contains credentials or images.
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { ChatItem } from '../shared/types'

function file(projectId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error('Invalid project id')
  return path.join(app.getPath('userData'), 'chat-engine-history', `${projectId}.json`)
}

export function readEngineHistory(projectId: string): ChatItem[] | null {
  try {
    const data = JSON.parse(fs.readFileSync(file(projectId), 'utf8'))
    if (!Array.isArray(data)) return null
    return data.filter((item) => item && typeof item.kind === 'string' && typeof item.id === 'string')
  } catch { return null }
}

/** A saved history's text read: its items, or failed when it isn't a history (damaged). */
export function engineHistoryFrom(text: string): { items: ChatItem[]; failed: boolean } {
  try {
    const data = JSON.parse(text)
    if (!Array.isArray(data)) return { items: [], failed: true }
    return { items: data.filter((item) => item && typeof item.kind === 'string' && typeof item.id === 'string'), failed: false }
  } catch {
    return { items: [], failed: true }
  }
}

/**
 * The saved history, telling a missing file (no history yet: nothing, not failed) from one that can't be read or is
 * damaged (failed), for CEO mode's read-in of the owner's earlier holds (the eighth review's MF5: a failed read never
 * counts as "no holds").
 */
export function readEngineHistoryChecked(projectId: string): { items: ChatItem[]; failed: boolean } {
  let text: string
  try {
    text = fs.readFileSync(file(projectId), 'utf8')
  } catch (e) {
    return { items: [], failed: (e as NodeJS.ErrnoException)?.code !== 'ENOENT' }
  }
  return engineHistoryFrom(text)
}

export function saveEngineHistory(projectId: string, items: ChatItem[]): void {
  const target = file(projectId)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  // Keep the same visible window as chat.ts. Pending cards are owned by their
  // controllers; a restart must not restore a live permission resolver.
  const temp = `${target}.tmp`
  fs.writeFileSync(temp, JSON.stringify(items.slice(-400).map((item) => item.kind === 'permission' && !item.decided ? { ...item, decided: 'deny' } : item.kind === 'assistant' ? { ...item, streaming: false } : item)))
  fs.renameSync(temp, target)
}
