// New project: the one create path. The desktop's New project (index.ts projects:create), a project another PC asked
// to sync (projectSync.ts, after the Yes) and the paired phone's New project (remote.ts projects.create) all come here.
// It plans the folder (projectCreateCore.ts: the name, place and folder checks), makes a new folder (never one that
// is already there: the last step fails rather than reuse it), sets up git, places the project on what a new
// project starts on, saves it with its goal, and tells every window and phone that the list changed.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import type { AppState } from '../shared/types'
import { planNewProject } from './projectCreateCore'
import { getState, updateState } from './store'
import * as git from './git'
import { newProjectChat } from './modelProviders'
import { newProjectAccountFor } from './accountAuto'

// Connected phones look at the project list again (index.ts gives it remote.ts's remoteForward at start; kept out of
// this file's imports so the create path loads on its own in tests).
let tellPhones: () => void = () => {}
export function setCreateNotice(fn: () => void): void {
  tellPhones = fn
}

// What a new project starts on: its chat engine (newProjectChat) and, in Automatic, its Claude account.
export const newProjectPlacement = () => {
  const chat = newProjectChat(getState().settings)
  return { ...chat, ...newProjectAccountFor(chat) }
}

export interface CreateOptions {
  // true: it becomes the open project on the PC (the desktop's own New project). The phone and a synced project join the list only.
  select: boolean
  // Who asked: the desktop window gets its state back from the call; anyone else's create tells the windows too.
  from: 'desktop' | 'phone' | 'sync'
}

export type Created = AppState & { folderNote?: string; projectId: string }

export async function createProject(input: { name: string; goal?: string; place?: string }, o: CreateOptions): Promise<Created> {
  const state = getState()
  const plan = planNewProject(input, { root: state.settings.projectsRoot, projects: state.projects, exists: fs.existsSync })
  if (!plan.ok) throw new Error(plan.exists && o.from === 'desktop' ? `${plan.reason} Use "Add existing folder" to open it.` : plan.reason)
  const dir = plan.folder
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  try {
    fs.mkdirSync(dir) // not recursive: a folder that appeared since the check is never taken over
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error(`A folder named "${path.basename(dir)}" is already there.`)
    throw new Error('The PC couldn’t make the project’s folder.')
  }
  await git.gitInit(dir)
  // In Automatic it joins the Claude bundle on the account the bundle would use now (accountAuto.ts).
  const placed = newProjectPlacement()
  const id = randomUUID()
  const next = updateState((s) => {
    s.projects.push({ id, name: plan.request.name, path: dir, ...placed, ...(plan.request.goal ? { goal: plan.request.goal } : {}) })
    if (!o.select) return
    s.selectedProjectId = id
    s.lastActiveProjectId = id
  })
  // Connected phones look at the list again; a create the window didn't ask for redraws it too.
  tellPhones()
  if (o.from !== 'desktop') for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
  return { ...next, projectId: id, ...(plan.note ? { folderNote: plan.note } : {}) }
}
