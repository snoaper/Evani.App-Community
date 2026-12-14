// Folder grants for edits outside the project (rules: src/shared/editGrant.ts; disk: editGrantCore.ts):
// the folders on this computer no grant may reach, and saving a grant. Wired in chat.ts canUseTool.

import { app, BrowserWindow } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { dangerFor, withGrant, type GrantContext } from '../shared/editGrant'
import { decideEdit, type EditDecision } from './editGrantCore'
import { fileInCopy } from './fileDeskEntry'
import { getState, updateState } from './store'
import { dataFolderPaths } from '../../scripts/dataFolder.mjs'
import type { Project } from '../shared/types'

// A folder of keys on this computer (it also matches the "API Keys" name rule).
const KEY_FOLDERS = ['C:\\VibeArea\\OneDrive API Keys 2026-08-23']

function safe(get: () => string): string | undefined {
  try {
    return get() || undefined
  } catch {
    return undefined
  }
}

export function grantContext(project?: Pick<Project, 'path'>): GrantContext {
  const env = process.env
  const home = safe(() => os.homedir())
  const appData = safe(() => app.getPath('appData')) ?? env.APPDATA
  const localAppData = env.LOCALAPPDATA ?? (home ? path.join(home, 'AppData', 'Local') : undefined)
  const sysDrive = (env.SystemDrive || 'C:') + '\\'
  const trees = [
    env.windir || env.SystemRoot || path.join(sysDrive, 'Windows'),
    env.ProgramFiles || path.join(sysDrive, 'Program Files'),
    env['ProgramFiles(x86)'] || path.join(sysDrive, 'Program Files (x86)'),
    env.ProgramW6432,
    env.ProgramData || path.join(sysDrive, 'ProgramData'),
    // Evani.App's own data (the data guard's folders) and install folders.
    safe(() => app.getPath('userData')),
    ...(appData ? Object.values(dataFolderPaths(appData)) : []),
    appData && path.join(appData, 'Evani.App Beta'),
    ...(localAppData ? ['Evani.App', 'Evani.App Beta', 'VibeDeck', 'Programs\\Evani.App', 'Programs\\VibeDeck'].map((n) => path.join(localAppData, n)) : []),
    safe(() => path.dirname(app.getPath('exe'))),
    safe(() => path.dirname(process.execPath)),
    ...KEY_FOLDERS
  ].filter((p): p is string => !!p)
  const projectsRoot = getState().settings?.projectsRoot
  return {
    home,
    appData,
    localAppData,
    protectedTrees: [...new Set(trees)],
    broadRoots: [project?.path, projectsRoot].filter((p): p is string => !!p)
  }
}

export function decideEditStep(project: Project, tool: string, input: unknown): EditDecision {
  try {
    // Stage 5b C5: a helper's own copy of the project, made by Evani.App, is not "outside the project" for this card: the
    // folder lock (activity.ts) lets only that copy's helper write there.
    const file = (input as { file_path?: unknown; notebook_path?: unknown } | null)?.file_path ?? (input as { notebook_path?: unknown } | null)?.notebook_path
    if (typeof file === 'string' && path.isAbsolute(file) && fileInCopy(file)) return { kind: 'none' }
    const live = getState().projects.find((p) => p.id === project.id) ?? project
    return decideEdit(tool, input, { projectPath: live.path, grants: live.allowedPaths, ctx: grantContext(live) })
  } catch {
    return { kind: 'none' } // can't tell: the usual card
  }
}

// Your click on "Allow edits in <folder>": saved for the project until you remove it.
// Checked again here: a folder that may not be granted never is.
export function addEditGrant(projectId: string, folder: string): boolean {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project || dangerFor(folder, grantContext(project))) return false
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (p) p.allowedPaths = withGrant(p.allowedPaths, folder)
  })
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
  return true
}
