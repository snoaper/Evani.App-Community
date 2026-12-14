// Chats (src/shared/quickChats.ts) in the main process: a new chat, its name from its first
// message, and the one-time move of the old Lobby's web chats at start (quickChatsCore.ts).
// A chat is a Project record marked quickChat, so it opens, runs, switches agent and starts
// workers through exactly the same code as a project's orchestrator (chat.ts, orchestrator.ts).

import { app } from 'electron'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AppState, Project } from '../shared/types'
import { firstMessageTitle, newQuickChat } from '../shared/quickChats'
import { getState, updateState } from './store'
import { ensureChatsFolder, moveLobbyChats, type LobbyMoveReport } from './quickChatsCore'
import { knownAccounts, projectsDirFor } from './accountDirs'
import { lobbyDir } from './webChats'
import * as chat from './chat'

// A new chat: its own folder inside Evani Chats (made if missing), selected and opened.
// `placed`: what a new project starts on (its chat engine and, in Automatic, its Claude account).
export function createQuickChat(placed: Partial<Project> = {}): AppState {
  const chatProject = { ...newQuickChat({ id: `chat-${randomUUID()}`, createdAt: Date.now(), projectsRoot: getState().settings.projectsRoot, join: path.join }), ...placed }
  ensureChatsFolder(getState().settings.projectsRoot, chatProject.path)
  return updateState((s) => {
    s.projects.push(chatProject)
    s.selectedProjectId = chatProject.id
    s.lastActiveProjectId = chatProject.id
    s.selectedWebChatId = null
  })
}

let stateChanged: (() => void) | null = null
// A chat named after its first message: the window and phones read the list again.
export function initQuickChats(onStateChanged: () => void): void {
  stateChanged = onStateChanged
}

// Named after its first message as soon as you send it (even while it waits in the queue), once.
export function nameChatFrom(projectId: string, text: string): void {
  const p = getState().projects.find((x) => x.id === projectId)
  const title = p ? firstMessageTitle(p, text) : null
  if (!title) return
  updateState((s) => {
    const live = s.projects.find((x) => x.id === projectId)
    if (live && firstMessageTitle(live, text)) live.name = title
  })
  stateChanged?.()
}

// Any other way your words reach it (the phone, voice): named when it's sent.
chat.onMessageSent((projectId, text, options) => {
  if (options.thread === undefined && !options.auto) nameChatFrom(projectId, text)
})

// The old Lobby's web chats into Chats, once (copy, check, switch; nothing deleted). Safe to run again.
export function moveLobbyIntoChats(log: (line: string) => void = (l) => console.log(`[chats] ${l}`)): LobbyMoveReport {
  try {
    const report = moveLobbyChats({
      getState,
      updateState,
      userData: app.getPath('userData'),
      lobbyDir: lobbyDir(),
      projectsDirs: knownAccounts().map(projectsDirFor),
      log
    })
    for (const f of report.failed) log(`A Lobby chat (${f.webId}) stayed where it was: ${f.why}`)
    return report
  } catch (e) {
    log(`The Lobby chats stayed where they were: ${(e as Error).message}`)
    return { moved: [], failed: [{ webId: '*', why: (e as Error).message }] }
  }
}
