// Where a new project's folder goes, and whether it may be made there: the one plan for the desktop's New project
// and the paired phone's (src/main/projectCreate.ts runs it, then makes the folder). Electron-free:
// tests/newProject.test.mjs runs it on temp folders.
//
//   - the name and place follow src/shared/newProject.ts (the same rules the form shows);
//   - the folder is the projects folder (Settings, C:\VibeArea by default), then the place's folders, then the name;
//   - anything that would land outside the projects folder is refused, and so is a place inside another project;
//   - a folder that is already another project's main folder gets a new folder inside it (projectFolderCore.ts);
//   - a folder that is already there is never used or overwritten: the plan says so in plain words.
// Reasons never name a PC path (they go to a phone as they are).

import path from 'node:path'
import { cleanNewProject, NEW_PROJECT_WORDS, type NewProjectRequest } from '../shared/newProject'
import { normalFolder, planProjectFolder } from './projectFolderCore'

type Platform = NodeJS.Platform
type Named = { name: string; path: string }

export type NewProjectPlan =
  | { ok: true; request: NewProjectRequest; target: string; folder: string; nested: boolean; note?: string }
  | { ok: false; reason: string; exists?: boolean }

// `inside` is the projects folder itself or a folder below it (resolved, case-insensitive on Windows).
export function insideFolder(root: string, dir: string, platform: Platform = process.platform): boolean {
  const r = normalFolder(root, platform)
  const d = normalFolder(dir, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep)
}

export function planNewProject(
  input: unknown,
  ctx: { root: string; projects: readonly Named[]; exists: (dir: string) => boolean; platform?: Platform }
): NewProjectPlan {
  const platform = ctx.platform ?? process.platform
  const p = platform === 'win32' ? path.win32 : path.posix
  const clean = cleanNewProject(input)
  if (!clean.ok) return { ok: false, reason: clean.reason }
  const { request } = clean
  if (!ctx.root || !p.isAbsolute(ctx.root)) return { ok: false, reason: 'Set a projects folder in Settings on the PC first.' }
  const parts = request.place ? request.place.split('/') : []
  const placeDir = p.join(ctx.root, ...parts)
  const target = p.join(placeDir, request.name)
  if (!insideFolder(ctx.root, placeDir, platform) || !insideFolder(ctx.root, target, platform) || normalFolder(target, platform) === normalFolder(ctx.root, platform)) {
    return { ok: false, reason: NEW_PROJECT_WORDS.outside }
  }
  // A place inside another project's folder would put a project in the middle of that one's files.
  if (parts.length) {
    const host = ctx.projects.find((x) => x.path && insideFolder(x.path, placeDir, platform))
    if (host) return { ok: false, reason: NEW_PROJECT_WORDS.insideProject(host.name) }
  }
  const plan = planProjectFolder(ctx.projects, target, request.name, ctx.exists, platform)
  if (!plan.nested && ctx.exists(target)) return { ok: false, reason: NEW_PROJECT_WORDS.exists(request.name), exists: true }
  if (plan.nested && ctx.exists(plan.folder)) return { ok: false, reason: NEW_PROJECT_WORDS.exists(p.basename(plan.folder)), exists: true }
  return { ok: true, request, target, folder: plan.folder, nested: plan.nested, ...(plan.note ? { note: plan.note } : {}) }
}
