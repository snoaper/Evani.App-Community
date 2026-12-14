// Evani.Map's "AI reading" sparks (docs/evani-map.md, "AI reading"): which project files a helper's step reads, and
// the quarter-second slots they are sent to the tab in. Read-only: nothing here writes or reads a file, starts the
// map or asks it to read the project again; the path-to-group lookup is the map's own, from what is already indexed.
//
//   pathsReadBy  the paths a step reads: Read and NotebookRead (the file), Grep and Glob (their folder or file, and a
//                glob's fixed start), and a shell command that reads (cat, head, sed, rg, Get-Content ...: the paths it
//                names). Claude helpers' steps come through their hooks; OpenAI helpers' through their step guard,
//                where every shell command is "Bash". Made relative to the project (or the helper's own working copy).
//   createReadSlots  reads gathered into ~250 ms slots: one lookup per slot, one message per slot, a group read 300
//                times in a slot is one item with its count (never 300 sparks).
// Electron-free; tests/evaniMapReads.test.mjs.

import type { MapReadItem } from '../shared/evaniMap'
export type { MapReadItem }

export interface ReadStep {
  tool_name?: unknown
  tool_input?: unknown
  cwd?: unknown
}
export interface ReadHelper {
  id: string
  name: string
}

const READ_COMMAND = /^(?:cat|head|tail|less|more|sed|awk|wc|nl|type|rg|grep|egrep|findstr|ls|dir|find|tree|diff|get-content|gc|select-string|sls|get-childitem|gci)$/i
const PATHISH = /^(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?[\w@.+-]+(?:[\\/][\w@.+-]*)+$|^[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,6}$/

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+/g, '/')

/** A path made relative to the project (or the helper's working copy); null when it is outside both. */
export function relativeTo(p: string, roots: readonly string[]): string | null {
  const s = norm(String(p ?? '').trim().replace(/^["']|["']$/g, ''))
  if (!s || s.length > 500 || s.includes('://')) return null
  const absolute = /^[A-Za-z]:\//.test(s) || s.startsWith('/')
  if (!absolute) {
    const rel = s.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
    return rel && !rel.startsWith('../') && rel !== '..' && rel !== '.' ? rel : null
  }
  for (const root of roots) {
    const r = norm(String(root ?? '')).replace(/\/+$/, '')
    if (!r) continue
    if (s.toLowerCase() === r.toLowerCase()) return null
    if (s.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
      const rel = s.slice(r.length + 1).replace(/\/+$/, '')
      return rel || null
    }
  }
  return null
}

/** A glob's fixed start: "src/main/**\/*.ts" reads under src/main. */
function globBase(pattern: string): string {
  const parts = norm(pattern).split('/')
  const fixed: string[] = []
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break
    fixed.push(part)
  }
  return fixed.join('/')
}

/** The words of a shell command, quotes kept together; only its first command (before a pipe or a chain). */
function commandWords(command: string): string[] {
  const words: string[] = []
  const re = /"([^"]*)"|'([^']*)'|([^\s|;&<>]+)|([|;&<>]+)/g
  for (const m of command.slice(0, 2000).matchAll(re)) {
    if (m[4]) {
      if (words.length) words.push('\u0000')
      continue
    }
    words.push(m[1] ?? m[2] ?? m[3] ?? '')
  }
  return words
}

/** The project paths a step reads, relative to the project; [] for a step that reads nothing there. At most 8. */
export function pathsReadBy(step: ReadStep, projectRoot: string): string[] {
  const tool = String(step?.tool_name ?? '')
  const input = (step?.tool_input && typeof step.tool_input === 'object' ? step.tool_input : {}) as Record<string, unknown>
  const cwd = typeof step?.cwd === 'string' ? step.cwd : ''
  const roots = [projectRoot, cwd].filter(Boolean)
  const out = new Set<string>()
  const take = (p: unknown): void => {
    if (typeof p !== 'string' || !p.trim()) return
    // A relative path is the helper's own: from its working folder (the project, or a working copy of it).
    const rel = relativeTo(p, roots)
    if (rel) out.add(rel)
  }
  if (tool === 'Read' || tool === 'NotebookRead') take(input.file_path ?? input.notebook_path)
  else if (tool === 'Grep') take(input.path)
  else if (tool === 'Glob') {
    const base = globBase(String(input.pattern ?? ''))
    if (typeof input.path === 'string' && input.path) take(base ? `${norm(input.path).replace(/\/+$/, '')}/${base}` : input.path)
    else if (base) take(base)
  } else if (tool === 'Bash' || tool === 'PowerShell' || tool === 'shell' || tool === 'local_shell') {
    const raw = input.command
    const command = Array.isArray(raw) ? raw.map(String).join(' ') : String(raw ?? '')
    const words = commandWords(command)
    // Each command in a chain: its verb decides whether the paths it names are read.
    let verb = ''
    for (let i = 0; i < words.length; i++) {
      const w = words[i]
      if (w === '\u0000') {
        verb = ''
        continue
      }
      if (!verb) {
        verb = w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
        continue
      }
      if (!READ_COMMAND.test(verb) || w.startsWith('-') || !PATHISH.test(w) || /[*?]/.test(w)) continue
      take(w)
    }
  }
  return [...out].slice(0, 8)
}

/**
 * Reads gathered into slots of `slotMs`: `add` a step's paths as they come; once per slot `lookup` is asked for the
 * groups of every path in it and `send` gets one item per group (the latest file and helper, and how many reads).
 * A slot with nothing known sends nothing. Timers are injected for tests.
 */
export function createReadSlots(o: {
  slotMs?: number
  lookup: (paths: string[]) => Promise<{ path: string; groups: number[] }[]>
  send: (items: MapReadItem[]) => void
  setTimer?: (fn: () => void, ms: number) => unknown
}): { add(paths: readonly string[], helper: ReadHelper): void; pending(): number } {
  const slotMs = o.slotMs ?? 250
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  let queue: { path: string; helper: ReadHelper }[] = []
  let armed = false
  const flush = async (): Promise<void> => {
    armed = false
    const reads = queue
    queue = []
    if (!reads.length) return
    let found: { path: string; groups: number[] }[] = []
    try {
      found = await o.lookup([...new Set(reads.map((r) => r.path))])
    } catch {
      return
    }
    const groupsOf = new Map(found.map((f) => [f.path, f.groups]))
    const items = new Map<string, MapReadItem>()
    for (const r of reads) {
      for (const group of groupsOf.get(r.path) ?? []) {
        // One item per group and helper: a burst lights its group once, brighter.
        const key = `${group}|${r.helper.id}`
        const had = items.get(key)
        if (had) {
          had.count++
          had.path = r.path
        } else items.set(key, { group, path: r.path, helper: r.helper, count: 1 })
      }
    }
    if (items.size) o.send([...items.values()].slice(0, 60))
  }
  return {
    add(paths, helper) {
      if (!paths.length) return
      // A runaway helper can't fill memory: a slot holds at most 2,000 reads (the rest of the burst is the same glow).
      for (const path of paths) if (queue.length < 2000) queue.push({ path, helper })
      if (!armed) {
        armed = true
        setTimer(() => void flush(), slotMs)
      }
    },
    pending: () => queue.length
  }
}
