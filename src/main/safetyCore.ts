// Your safety level and safety guide, kept so that only Settings can change
// them (src/main/safety.ts wires it; the rules are src/shared/safety.ts).
//
// Agents run with shell access and can edit any file in Evani.App's data
// folder, so the file isn't trusted by itself: it's signed (an HMAC with a key
// kept encrypted on this computer), and a file that was changed outside
// Settings is not used. Then the level is "Ask me for everything", no guide
// applies, and Settings says what happened and asks you to save it again.
// Nothing here is reachable from Claude's tools or EVANI AI: only the Settings
// window's own calls (index.ts, 'safety:*').
//
// No Electron here, so tests run it in Node (tests/safety.test.mjs).

import { DEFAULT_SAFETY_LEVEL, cleanGuide, isSafetyLevel, type SafetyLevel } from '../shared/safety'

export interface SafetyState {
  level: SafetyLevel
  guide: string // the general guide ('' = none)
  projects: Record<string, string> // a project's own guide, used instead of the general one
}

export interface SafetyView extends SafetyState {
  changedOutside?: boolean // the file was changed outside Settings, so it isn't used
}

export interface SafetyDeps {
  read(): string | null // the file's text, or null when there's none
  write(text: string): void
  seal(data: string): string // HMAC of `data`
  now(): number
}

const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/

const empty = (): SafetyState => ({ level: DEFAULT_SAFETY_LEVEL, guide: '', projects: {} })

const body = (s: SafetyState, savedAt: number) => JSON.stringify({ v: 1, level: s.level, guide: s.guide, projects: s.projects, savedAt })

export function createSafetyStore(d: SafetyDeps) {
  let cache: SafetyView | null = null

  function load(): SafetyView {
    if (cache) return cache
    const text = d.read()
    if (text === null) return (cache = empty())
    try {
      const file = JSON.parse(text) as { body?: unknown; seal?: unknown }
      if (typeof file.body !== 'string' || typeof file.seal !== 'string' || file.seal !== d.seal(file.body)) return (cache = { ...empty(), changedOutside: true })
      const b = JSON.parse(file.body) as { level?: unknown; guide?: unknown; projects?: unknown }
      const projects: Record<string, string> = {}
      if (b.projects && typeof b.projects === 'object')
        for (const [id, g] of Object.entries(b.projects as Record<string, unknown>)) if (PROJECT_ID.test(id) && cleanGuide(g)) projects[id] = cleanGuide(g)
      return (cache = { level: isSafetyLevel(b.level) ? b.level : DEFAULT_SAFETY_LEVEL, guide: cleanGuide(b.guide), projects })
    } catch {
      return (cache = { ...empty(), changedOutside: true })
    }
  }

  function save(next: SafetyState): SafetyView {
    const text = body(next, d.now())
    d.write(JSON.stringify({ body: text, seal: d.seal(text) }, null, 2))
    cache = { level: next.level, guide: next.guide, projects: { ...next.projects } }
    return view()
  }

  const current = (): SafetyState => {
    const v = load()
    return { level: v.level, guide: v.guide, projects: { ...v.projects } }
  }

  function view(): SafetyView {
    const v = load()
    return { ...v, projects: { ...v.projects } }
  }

  return {
    view,
    level: (): SafetyLevel => load().level,
    // The guide for a project: its own, else the general one ('' = none).
    guideFor: (projectId?: string | null): string => {
      const v = load()
      return (projectId && v.projects[projectId]) || v.guide
    },
    setLevel(level: unknown): SafetyView {
      if (!isSafetyLevel(level)) throw new Error('Unknown safety level.')
      return save({ ...current(), level })
    },
    // The general guide (projectId null) or a project's own; empty text clears it.
    setGuide(projectId: string | null, text: unknown): SafetyView {
      const s = current()
      const guide = cleanGuide(text)
      if (projectId === null) s.guide = guide
      else {
        if (!PROJECT_ID.test(projectId)) throw new Error('Unknown project.')
        if (guide) s.projects[projectId] = guide
        else delete s.projects[projectId]
      }
      return save(s)
    },
    // A project was removed: its own guide goes.
    forgetProject(projectId: string): void {
      const s = current()
      if (!(projectId in s.projects)) return
      delete s.projects[projectId]
      save(s)
    },
    // Read the file again (tests; after the window says it changed).
    reload: () => void (cache = null)
  }
}

export type SafetyStore = ReturnType<typeof createSafetyStore>
