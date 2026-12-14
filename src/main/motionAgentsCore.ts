// Each Evani.Motion motion has its own Motion AI (the owner: "each evani.motion gets its own AI agent
// so that we can work on multiple"). Before, the tab had one Motion AI per project: opening another
// motion closed it mid-run ("Motion AI stopped when you opened another motion").
//
//   - The desk: per project, the motion on screen (shown) and the motions whose AI is still working
//     behind it (behind). Opening another motion moves a working one behind; it keeps its own session,
//     folder watcher, checkpoints and chat, and its result lands in it. Opening it again brings it back
//     on screen as it is. Once its AI finishes behind, motion.ts closes it (the chat is kept with the
//     motion, .motion/chat.json) and leaves a mark: the dot by its name in the selector.
//   - The limit: at most MOTION_MAX_WORKING motions' AIs work at once, in every project.
//   - The marks: what each other motion's AI is doing, in plain words for the dot's tooltip.
//
// No Electron here (tests: tests/motionAgents.test.mjs); motion.ts wires it.

import path from 'node:path'
import { MOTION_LIMIT_TEXT, MOTION_MAX_WORKING, type MotionAgentMark } from '../shared/motion'
import type { DevChatLine } from '../shared/evaniDev'

export const motionKey = (dir: string): string => path.resolve(dir).toLowerCase()

export interface DeskEntry {
  projectId: string
  key: string // motionKey(the motion folder)
  slug: string
}

export function createMotionDesk<T extends DeskEntry>() {
  const shown = new Map<string, T>() // projectId -> the motion on screen
  const behind = new Map<string, Map<string, T>>() // projectId -> key -> a motion working behind it
  const marks = new Map<string, Map<string, MotionAgentMark>>() // projectId -> slug -> how its AI ended behind

  const behindOf = (projectId: string): Map<string, T> => {
    let m = behind.get(projectId)
    if (!m) behind.set(projectId, (m = new Map()))
    return m
  }

  return {
    shown,
    // Off screen, still working: it stays alive and keeps its result.
    hide(o: T): void {
      if (shown.get(o.projectId) === o) shown.delete(o.projectId)
      behindOf(o.projectId).set(o.key, o)
    },
    // The motion behind with that folder, taken out (to go on screen again).
    takeBack(projectId: string, key: string): T | undefined {
      const m = behind.get(projectId)
      const o = m?.get(key)
      if (o) m!.delete(key)
      return o
    },
    // Gone from the desk (closed), wherever it was.
    drop(o: T): void {
      if (shown.get(o.projectId) === o) shown.delete(o.projectId)
      const m = behind.get(o.projectId)
      if (m?.get(o.key) === o) m.delete(o.key)
    },
    isBehind: (o: T): boolean => behind.get(o.projectId)?.get(o.key) === o,
    isLive: (o: T): boolean => shown.get(o.projectId) === o || behind.get(o.projectId)?.get(o.key) === o,
    behind: (projectId: string): T[] => [...(behind.get(projectId)?.values() ?? [])],
    all(): T[] {
      const out = [...shown.values()]
      for (const m of behind.values()) out.push(...m.values())
      return out
    },
    // The motion with that slug, on screen or behind.
    find(projectId: string, slug: string): T | undefined {
      const s = shown.get(projectId)
      if (s?.slug === slug) return s
      for (const o of behind.get(projectId)?.values() ?? []) if (o.slug === slug) return o
      return undefined
    },
    mark(projectId: string, slug: string, m: MotionAgentMark | null): void {
      let ms = marks.get(projectId)
      if (!m) {
        ms?.delete(slug)
        return
      }
      if (!ms) marks.set(projectId, (ms = new Map()))
      ms.set(slug, m)
    },
    marks: (projectId: string): Map<string, MotionAgentMark> => new Map(marks.get(projectId) ?? [])
  }
}

export type MotionDesk<T extends DeskEntry> = ReturnType<typeof createMotionDesk<T>>

// Refused when the limit is reached (null: it may start). `working`: how many work now, not
// counting the one asking if it works already (a message to a working AI steers it).
export function limitError(working: number): string | null {
  return working >= MOTION_MAX_WORKING ? MOTION_LIMIT_TEXT : null
}

const short = (s: string, n: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// What a motion's AI is doing or how its last run ended, for the dot by its name.
// sinceVersion: the motion's version when the run began; version: now (a newer one: it made something).
export function agentMark(a: { busy: boolean; doing?: string; lines: readonly DevChatLine[]; sinceVersion: number; version: number }, at = Date.now()): MotionAgentMark {
  if (a.busy) return { status: 'working', text: a.doing ? `Motion AI is ${a.doing}…` : 'Motion AI is working on it…', at }
  const last = a.lines[a.lines.length - 1]
  if (last?.bad) return { status: 'error', text: `Motion AI stopped: ${short(last.text, 160)}`, at }
  const made = a.version > a.sinceVersion
  const lastAi = [...a.lines].reverse().find((l) => l.who === 'ai')
  if (!made && lastAi && /\?/.test(lastAi.text)) return { status: 'ask', text: 'Motion AI asked you something: open this motion to answer.', at }
  return { status: 'done', text: made ? `Finished: version ${a.version} is ready to watch.` : 'Motion AI finished.', at }
}
