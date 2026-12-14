// Evani.Collaborate's private side (design §4): never shared, never listed to anyone.
//   chat    the private chat between this PC's owner and their own agents, in its own file under
//           the app's data folder (<app data>/collab/private/<project>/chat.jsonl), outside the project
//           and apart from everything the sharing code is given
//   folder  the project's private/ folder: only this PC's owner and their own agents see it
// Only the tab and the owner's own agent tools open this (../service.ts). The sharing code
// (../share/) never imports this file and is never handed its folders: tests/collabPrivacy.test.mjs
// checks the imports and tries to reach these paths through the sharing code's own folder handle.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export interface PrivateMessage {
  id: string
  at: number
  from: 'owner' | 'agent'
  agent?: string
  text: string
}

export function openPrivateStore(o: { dir: string; folder: string; now?: () => number }) {
  const now = o.now ?? Date.now
  fs.mkdirSync(o.dir, { recursive: true })
  const chatFile = path.join(o.dir, 'chat.jsonl')
  const cursorFile = path.join(o.dir, 'cursors.json')
  const load = (): PrivateMessage[] => {
    try {
      return fs
        .readFileSync(chatFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as PrivateMessage
          } catch {
            return null
          }
        })
        .filter((m): m is PrivateMessage => !!m)
    } catch {
      return []
    }
  }
  const cursors = (): Record<string, number> => {
    try {
      return JSON.parse(fs.readFileSync(cursorFile, 'utf8'))
    } catch {
      return {}
    }
  }
  return {
    dir: o.dir,
    folder: o.folder,
    list: load,
    add(from: 'owner' | 'agent', text: string, agent?: string): PrivateMessage {
      const m: PrivateMessage = { id: `p-${crypto.randomBytes(6).toString('hex')}`, at: now(), from, ...(agent ? { agent: agent.slice(0, 40) } : {}), text: String(text).slice(0, 8000) }
      fs.appendFileSync(chatFile, JSON.stringify(m) + '\n')
      return m
    },
    // The owner's messages an agent hasn't read yet (each agent keeps its own place).
    unreadFor(agent: string): PrivateMessage[] {
      const c = cursors()
      const since = c[agent] ?? 0
      const out = load().filter((m) => m.from === 'owner' && m.at > since)
      if (out.length) {
        c[agent] = Math.max(...out.map((m) => m.at))
        fs.writeFileSync(cursorFile, JSON.stringify(c))
      }
      return out
    },
    ensureFolder(): void {
      fs.mkdirSync(o.folder, { recursive: true })
    },
    listFolder(): { exists: boolean; files: { path: string; size: number }[] } {
      if (!fs.existsSync(o.folder)) return { exists: false, files: [] }
      const files: { path: string; size: number }[] = []
      const walk = (abs: string, rel: string, depth: number) => {
        if (depth > 8 || files.length >= 500) return
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
          const r = rel ? `${rel}/${e.name}` : e.name
          if (e.isSymbolicLink()) continue
          if (e.isDirectory()) walk(path.join(abs, e.name), r, depth + 1)
          else if (e.isFile()) files.push({ path: r, size: fs.statSync(path.join(abs, e.name)).size })
        }
      }
      walk(o.folder, '', 0)
      return { exists: true, files }
    }
  }
}
export type PrivateStore = ReturnType<typeof openPrivateStore>
