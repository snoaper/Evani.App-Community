// New project: the one set of rules for a new project's name, its optional goal and its optional place, used by
// the desktop's New project (Sidebar.tsx, index.ts projects:create) and the paired phone's New project
// (remoteApiCore.ts projects.create). Plain logic, no Node or Electron: the window and the phone use it to say
// what's wrong before anything is sent, and the PC checks again before it makes anything
// (src/main/projectCreateCore.ts plans the folder; src/main/projectCreate.ts makes it). Tests: tests/newProject.test.mjs.
//
// A place is a folder inside the projects folder (C:\VibeArea by default), written as one or more folder names
// ("Games" or "Games/2026"); the phone never sees or sends a PC path. Anything that would land outside the
// projects folder is refused on the PC (projectCreateCore.ts).

import { normalizeGoal, GOAL_MAX_CHARS } from './projectGoal'

export const NEW_PROJECT_NAME_MAX = 120
export const NEW_PROJECT_PLACE_MAX = 240

export const NEW_PROJECT_WORDS = {
  badName: 'Use a name without \\ / : * ? " < > | that doesn\'t end in a dot.',
  noName: 'Type a name for the project.',
  longName: `Use a name of at most ${NEW_PROJECT_NAME_MAX} characters.`,
  reservedName: 'Windows keeps that name for itself. Pick another name.',
  badPlace: 'Write the place as folder names inside your projects folder, like Games or Games/2026.',
  outside: 'New projects can only go inside your projects folder.',
  insideProject: (other: string) => `That place is inside the project "${other}". Pick another place.`,
  exists: (name: string) => `A folder named "${name}" is already there.`,
  // What the phone's form says about where the project goes (no PC path goes to a phone).
  phoneWhere: 'A new folder with git in your projects folder on the PC.'
} as const

// Windows' reserved device names (a folder can't be called CON or LPT1, with or without an extension).
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const BAD_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

// Why a folder name can't be used, or null when it can. The desktop's own rule (no \ / : * ? " < > |, no trailing
// dot), plus what Windows refuses anyway: control characters, reserved names, a trailing space, an overlong name.
export function nameProblem(raw: unknown): string | null {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) return NEW_PROJECT_WORDS.noName
  if (BAD_CHARS.test(name) || name.endsWith('.')) return NEW_PROJECT_WORDS.badName
  if (name.length > NEW_PROJECT_NAME_MAX) return NEW_PROJECT_WORDS.longName
  if (RESERVED.test(name)) return NEW_PROJECT_WORDS.reservedName
  return null
}

// The place as folder names ([] for the projects folder itself), or a reason. Slashes either way separate the
// names; each name follows the name rule; "." and ".." are refused (they are never a folder of their own here).
export function placeParts(raw: unknown): { parts: string[] } | { reason: string } {
  if (raw == null) return { parts: [] }
  if (typeof raw !== 'string' || raw.length > NEW_PROJECT_PLACE_MAX) return { reason: NEW_PROJECT_WORDS.badPlace }
  const trimmed = raw.trim()
  if (!trimmed) return { parts: [] }
  // A drive or a leading slash is a PC path: the phone and the form only name folders inside the projects folder.
  if (/^[a-z]:/i.test(trimmed) || /^[\\/]/.test(trimmed)) return { reason: NEW_PROJECT_WORDS.outside }
  const parts = trimmed.split(/[\\/]+/).map((p) => p.trim()).filter(Boolean)
  if (parts.some((p) => p === '.' || p === '..')) return { reason: NEW_PROJECT_WORDS.outside }
  if (parts.length > 8 || parts.some((p) => nameProblem(p))) return { reason: NEW_PROJECT_WORDS.badPlace }
  return { parts }
}

export interface NewProjectRequest {
  name: string
  goal?: string
  place?: string
}

// A request as it may arrive from a phone (or the window): the right shape, the name and place checked, the goal
// tidied (src/shared/projectGoal.ts rules). Returns the clean request or the plain reason it can't be made.
export function cleanNewProject(v: unknown): { ok: true; request: NewProjectRequest } | { ok: false; reason: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: NEW_PROJECT_WORDS.noName }
  const o = v as Record<string, unknown>
  for (const k of Object.keys(o)) if (k !== 'name' && k !== 'goal' && k !== 'place') return { ok: false, reason: 'Only a name, a goal and a place can be sent.' }
  const why = nameProblem(o.name)
  if (why) return { ok: false, reason: why }
  if (o.goal != null && (typeof o.goal !== 'string' || o.goal.length > GOAL_MAX_CHARS * 2)) return { ok: false, reason: `Keep the goal to ${GOAL_MAX_CHARS} characters.` }
  const place = placeParts(o.place)
  if ('reason' in place) return { ok: false, reason: place.reason }
  const goal = normalizeGoal(o.goal)
  return {
    ok: true,
    request: { name: (o.name as string).trim(), ...(goal ? { goal } : {}), ...(place.parts.length ? { place: place.parts.join('/') } : {}) }
  }
}
