// Chats (the sidebar section that replaced the Lobby): start a chat, pick its agent (Claude or
// ChatGPT, from the same account list as the chat header's picker), and talk back and forth.
// A chat does something on the PC only when asked, with the same abilities as a project's
// orchestrator (tools, threads, workers), but it isn't a project: it is a Project record marked
// `quickChat`, listed under Chats instead of Projects, working in its own folder inside the one
// "Evani Chats" folder next to the project folders (Settings' projects folder, C:\VibeArea by default).
// Old Lobby web chats are moved in once at start (src/main/quickChatsCore.ts).
//
// Pure (no Electron, no fs): the main process, the window and the tests share it.

import type { Project, WebChat } from './types'
import { isAssistant } from './assistant'
import { accountOption, type AiAccount } from './aiAccounts'

export const CHATS_FOLDER = 'Evani Chats'
export const NEW_CHAT_TITLE = 'New chat'

// The sidebar's hover lines (one short plain sentence each).
export const SIDEBAR_TIPS = {
  projects: 'Your projects: each has its own folder, chat and threads',
  devices: 'Test phones and tablets your agents can use',
  chats: 'Quick chats and small jobs, not tied to a project'
} as const

export const isQuickChat = (p: { quickChat?: unknown } | null | undefined): boolean => !!p?.quickChat

// The projects the Projects list shows: not EVANI AI (she has her own entry) and not chats.
export const listedProjects = <P extends { id: string; quickChat?: unknown }>(projects: readonly P[]): P[] => projects.filter((p) => !isAssistant(p) && !isQuickChat(p))

// The chats, newest first.
export const quickChatsOf = <P extends { quickChat?: { createdAt: number } }>(projects: readonly P[]): P[] =>
  projects.filter((p) => !!p.quickChat).sort((a, b) => (b.quickChat!.createdAt ?? 0) - (a.quickChat!.createdAt ?? 0))

export const chatsRoot = (projectsRoot: string, join: (...parts: string[]) => string): string => join(projectsRoot, CHATS_FOLDER)

// A chat's own folder name: the day it started and a short piece of its id (stable when it's renamed).
export function chatFolderName(id: string, createdAt: number): string {
  const day = new Date(createdAt).toISOString().slice(0, 10)
  const short = id.replace(/^(chat|web)-/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'chat'
  return `${day} ${short}`
}

export function newQuickChat(o: { id: string; createdAt: number; projectsRoot: string; join: (...parts: string[]) => string; name?: string }): Project {
  return {
    id: o.id,
    name: o.name?.trim() || NEW_CHAT_TITLE,
    path: o.join(chatsRoot(o.projectsRoot, o.join), chatFolderName(o.id, o.createdAt)),
    quickChat: { createdAt: o.createdAt }
  }
}

// The ChatGPT choices for a new chat: one per OpenAI account, off (with the reason in its tooltip) when it
// can't run a chat now, by the same rule as the chat header's picker (accountOption: an API key or a
// signed-out account can't).
export function chatAgentChoices(views: readonly AiAccount[]): { id: string; label: string; off: boolean }[] {
  return views.flatMap((v) => (v.provider === 'openai' ? [accountOption(v)].map((a) => ({ id: a.id, label: a.label, off: a.status === 'signed-out' })) : []))
}

// A title from the first message: its first line, cut at a word, at most ~48 characters.
export function chatTitleFrom(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim() ?? ''
  if (line.length <= 48) return line
  const cut = line.slice(0, 48)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : 48)}…`
}

// Named after its first real message (not a slash command), once, while it still has the starting name.
export function firstMessageTitle(p: Pick<Project, 'name' | 'quickChat'>, text: string): string | null {
  if (!p.quickChat || p.name !== NEW_CHAT_TITLE) return null
  const t = text.trim()
  if (!t || t.startsWith('/') || t.startsWith('<')) return null
  return chatTitleFrom(t) || null
}

// What a chat's agent is told on top of a project orchestrator's rules.
import { chatPromptNote } from './bible/orchestration' // words: the Evani Bible
export { chatPromptNote }

// ---- The one-time move of the old Lobby's web chats into Chats ----

export interface LobbyMove {
  web: WebChat
  chat: Project
}

// Which Lobby web chats still need moving, and the chat each becomes (the same title, conversation
// and start time). One already moved (a chat whose lobbyId is its id) is left alone, so running it
// again does nothing.
export function planLobbyMove(o: { webChats: readonly WebChat[]; projects: readonly Project[]; projectsRoot: string; join: (...parts: string[]) => string }): LobbyMove[] {
  const moved = new Set(o.projects.flatMap((p) => (p.quickChat?.lobbyId ? [p.quickChat.lobbyId] : [])))
  const taken = new Set(o.projects.map((p) => p.id))
  return o.webChats
    .filter((w) => !w.projectId && !moved.has(w.id))
    .map((web) => {
      let id = `chat-${web.id.replace(/^web-/, '')}`
      while (taken.has(id)) id = `${id}-1`
      taken.add(id)
      const createdAt = Number.isFinite(web.createdAt) ? web.createdAt : Date.now()
      const chat = newQuickChat({ id, createdAt, projectsRoot: o.projectsRoot, join: o.join, name: web.title && web.title !== 'New web chat' ? web.title : NEW_CHAT_TITLE })
      chat.quickChat = { createdAt, lobbyId: web.id }
      if (web.sessionId) chat.sessionId = web.sessionId
      return { web, chat }
    })
}
