// A new project aimed at a folder that is already another project's main folder gets a new
// folder of its own inside it, so two projects never share one working folder.
// Electron-free: tests/projectFolder.test.mjs. Only an exact match of the folder counts: a folder
// inside or above another project is left alone.
import path from 'node:path'
import { downloadName } from './browserCore'

type Platform = NodeJS.Platform
type Named = { name: string; path: string }

// A folder as it is compared: resolved, no trailing separator, and case-insensitive on Windows
// (so 'C:\Work\Site' and 'c:\work\site\' are the same folder).
export function normalFolder(folder: string, platform: Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  let out = p.resolve(folder)
  const root = p.parse(out).root
  while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1)
  return platform === 'win32' ? out.toLowerCase() : out
}

export function sameFolder(a: string, b: string, platform: Platform = process.platform): boolean {
  return normalFolder(a, platform) === normalFolder(b, platform)
}

// The project whose main folder this is, if any.
export function projectOwningFolder<T extends Named>(projects: readonly T[], folder: string, platform: Platform = process.platform): T | undefined {
  return projects.find((p) => sameFolder(p.path, folder, platform))
}

// The new folder's name: the project's name made safe for Windows with the app's own cleaning
// (browserCore.downloadName: no illegal characters, no reserved names, no trailing dot or space),
// then " 2", " 3" and so on while the name is taken.
export function uniqueSubfolderName(projectName: string, taken: (name: string) => boolean): string {
  const base = downloadName(projectName, () => false)
  let name = base
  for (let n = 2; taken(name) && n < 10000; n++) name = `${base} ${n}`
  return name
}

export interface ProjectFolderPlan {
  /** The folder the new project works in. */
  folder: string
  /** Set when the target already belonged to another project: the plain line to show. */
  note?: string
  /** That other project (its folder, settings and threads are never touched). */
  other?: string
  /** True when `folder` is a new subfolder that has to be created. */
  nested: boolean
}

// Where a new project named `name` should live when it was aimed at `target`.
// `exists(dir)` says whether something is already at that path.
export function planProjectFolder(
  projects: readonly Named[],
  target: string,
  name: string,
  exists: (dir: string) => boolean,
  platform: Platform = process.platform
): ProjectFolderPlan {
  const other = projectOwningFolder(projects, target, platform)
  if (!other) return { folder: target, nested: false }
  const p = platform === 'win32' ? path.win32 : path.posix
  const sub = uniqueSubfolderName(name, (n) => exists(p.join(target, n)) || projects.some((x) => sameFolder(x.path, p.join(target, n), platform)))
  return {
    folder: p.join(target, sub),
    nested: true,
    other: other.name,
    note: `That folder already belongs to "${other.name}", so this project was put in a new folder inside it called "${sub}".`
  }
}
