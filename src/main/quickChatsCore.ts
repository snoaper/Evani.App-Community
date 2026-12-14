// Chats on disk (src/shared/quickChats.ts): the one "Evani Chats" folder next to the project
// folders, each chat's own folder in it, and the one-time move of the old Lobby's web chats.
//
// The move copies first, checks every copy, and only then switches over (one save of the
// settings). It never deletes anything: the old Lobby folder and its conversations stay where
// they were, and a backup of the old Lobby list and folder is kept in the app-data folder
// (lobby-backup/). Running it again finds nothing left to move and changes nothing.
//
// No Electron imports: paths and the state come in from quickChats.ts, so tests run it on a copy.

import fs from 'node:fs'
import path from 'node:path'
import type { AppState, WebChat } from '../shared/types'
import { CHATS_FOLDER, chatsRoot, planLobbyMove } from '../shared/quickChats'
import { projectSlug } from './accountDirs'

// Where the files the old Lobby chats made are copied (they all shared one folder).
export const EARLIER_FILES = 'Earlier chat files'

export const CHATS_README =`# ${CHATS_FOLDER}

Evani.App's Chats live here: quick chats and small jobs, not tied to a project.
Each chat has its own folder. Files a chat makes for you go in its folder unless you ask
for another place. Removing a chat from the list in Evani.App never deletes its folder.
`

// The Evani Chats folder (made with a README the first time) and, with `folder`, one chat's own folder in it.
export function ensureChatsFolder(projectsRoot: string, folder?: string): string {
  const root = chatsRoot(projectsRoot, path.join)
  fs.mkdirSync(root, { recursive: true })
  const readme = path.join(root, 'README.md')
  if (!fs.existsSync(readme)) fs.writeFileSync(readme, CHATS_README)
  if (folder) fs.mkdirSync(folder, { recursive: true })
  return root
}

const sizeOf = (file: string): number => {
  try {
    return fs.statSync(file).size
  } catch {
    return -1
  }
}

// Copy one file unless the same-sized copy is already there (a second run). True when the copy is good.
function copyChecked(from: string, to: string): boolean {
  const want = sizeOf(from)
  if (want < 0) return false
  if (sizeOf(to) !== want) {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
  }
  return sizeOf(to) === want
}

// A folder copied in without overwriting anything already there (a second run, or files a chat made since).
function copyFolderKeep(from: string, to: string): void {
  if (!fs.existsSync(from)) return
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: false })
}

export interface LobbyMoveReport {
  moved: { webId: string; chatId: string; title: string; folder: string; transcripts: number }[]
  failed: { webId: string; why: string }[]
  backup?: string
}

// The move. `projectsDirs`: every Claude account's transcripts folder (<config>/projects), where
// each old Lobby chat's conversation may be. `lobbyDir`: the old Lobby folder (userData/lobby).
export function moveLobbyChats(o: {
  getState: () => AppState
  updateState: (change: (s: AppState) => void) => AppState
  userData: string
  lobbyDir: string
  projectsDirs: string[]
  log?: (line: string) => void
}): LobbyMoveReport {
  const report: LobbyMoveReport = { moved: [], failed: [] }
  const state = o.getState()
  const projectsRoot = state.settings.projectsRoot
  const plan = planLobbyMove({ webChats: state.webChats ?? [], projects: state.projects, projectsRoot, join: path.join })
  if (!plan.length) return report

  // 1. The backup, first: the old Lobby list (added to, never replaced) and a copy of its folder.
  const backup = path.join(o.userData, 'lobby-backup')
  fs.mkdirSync(backup, { recursive: true })
  const listFile = path.join(backup, 'lobby-chats.json')
  let kept: WebChat[] = []
  try {
    kept = JSON.parse(fs.readFileSync(listFile, 'utf8')).webChats ?? []
  } catch {
    // none yet
  }
  const keptIds = new Set(kept.map((w) => w.id))
  const all = [...kept, ...plan.map((m) => m.web).filter((w) => !keptIds.has(w.id))]
  fs.writeFileSync(listFile, JSON.stringify({ note: 'The Lobby chats as they were before they moved into Chats. Nothing was deleted.', savedAt: new Date().toISOString(), lobbyFolder: o.lobbyDir, webChats: all }, null, 2))
  copyFolderKeep(o.lobbyDir, path.join(backup, 'lobby-folder'))
  report.backup = backup

  // 2. The files the Lobby chats made, copied once into Evani Chats.
  const root = ensureChatsFolder(projectsRoot)
  copyFolderKeep(o.lobbyDir, path.join(root, EARLIER_FILES))

  // 3. Each chat's own folder and its conversation copied to where Claude Code looks for that folder's.
  const ready: typeof plan = []
  for (const m of plan) {
    try {
      ensureChatsFolder(projectsRoot, m.chat.path)
      let transcripts = 0
      let bad = ''
      const sid = m.web.sessionId
      if (sid) {
        for (const dir of o.projectsDirs) {
          const from = path.join(dir, projectSlug(o.lobbyDir))
          const file = path.join(from, `${sid}.jsonl`)
          if (!fs.existsSync(file)) continue
          const to = path.join(dir, projectSlug(m.chat.path))
          if (!copyChecked(file, path.join(to, `${sid}.jsonl`))) bad = `its conversation didn't copy to ${to}`
          // Its sub-agent transcripts, if any, without overwriting.
          copyFolderKeep(path.join(from, sid), path.join(to, sid))
          transcripts++
        }
      }
      if (bad) report.failed.push({ webId: m.web.id, why: bad })
      else {
        ready.push(m)
        report.moved.push({ webId: m.web.id, chatId: m.chat.id, title: m.chat.name, folder: m.chat.path, transcripts })
      }
    } catch (e) {
      report.failed.push({ webId: m.web.id, why: (e as Error).message })
    }
  }
  if (!ready.length) return report

  // 4. The switch-over, in one save: the chats in, those web chats off the active list (kept in the backup).
  const movedWeb = new Set(ready.map((m) => m.web.id))
  o.updateState((s) => {
    const have = new Set(s.projects.map((p) => p.id))
    for (const m of ready) if (!have.has(m.chat.id)) s.projects.push(m.chat)
    s.webChats = (s.webChats ?? []).filter((w) => !movedWeb.has(w.id))
    const open = ready.find((m) => m.web.id === s.selectedWebChatId)
    if (open) {
      s.selectedWebChatId = null
      s.selectedProjectId = open.chat.id
    }
  })
  // 5. Checked after: every moved chat is in the saved list.
  const after = new Set(o.getState().projects.map((p) => p.id))
  for (const m of report.moved) if (!after.has(m.chatId)) report.failed.push({ webId: m.webId, why: 'not in the saved list after the move' })
  o.log?.(`Moved ${report.moved.length} Lobby chat(s) into ${root}${report.failed.length ? `; ${report.failed.length} left in place` : ''}. Backup: ${backup}`)
  return report
}
