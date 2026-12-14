// Every project's chat, kept outside React so a reply streaming in only
// re-renders the chat, not the whole window.

import { useSyncExternalStore } from 'react'
import type { ChatItem, ChatState } from '../../shared/types'
import { trimItems } from '../../shared/chatWindow'
import { isAskPending } from './askStore'
import { keepsOpenResearchCard } from '../../shared/askShow'
import { lastTurnFailed } from '../../shared/petCore'
import { api } from './util'
import { markSwitch } from './projectSwitchStore'
import { savePowerOn } from './savePower'
import { SAVE_POWER_REDRAW_MS } from '../../shared/savePower'

const chats = new Map<string, ChatState>()
const listeners = new Set<() => void>()
let revision = 0
let flagsRevision = 0

function putChat(id: string, chat: ChatState): void {
  const before = chats.get(id)
  if (before === chat) return
  chats.set(id, chat)
  revision++
  if (!!before?.connected !== !!chat.connected || !!before?.busy !== !!chat.busy) flagsRevision++
}

function emit(): void {
  listeners.forEach((l) => l())
}

// Updates from the main process (a reply streaming in can send dozens a second,
// a worker finishing a burst of steps) are kept at once, in order, but the
// window redraws for them at most once a frame, just before it's painted. The
// timer covers a hidden window, where frames don't run.
let queued = false
function emitSoon(): void {
  if (queued) return
  queued = true
  const run = () => {
    if (!queued) return
    queued = false
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    emit()
  }
  // Save power (savePower.ts): a few redraws a second instead of one a frame.
  const slow = savePowerOn()
  const frame = slow ? 0 : requestAnimationFrame(run)
  const timer = setTimeout(run, slow ? SAVE_POWER_REDRAW_MS : 100)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// The item changed (usually the newest, e.g. a reply streaming in, so look from the end).
// A new one goes at the end, or ahead of `before` when it belongs earlier (chat.ts postItemAt).
function upsert(items: ChatItem[], item: ChatItem, before?: string): ChatItem[] {
  let i = items.length - 1
  while (i >= 0 && items[i].id !== item.id) i--
  const next = items.slice()
  const at = i < 0 && before ? next.findIndex((x) => x.id === before) : -1
  if (i >= 0) next[i] = item
  else if (at >= 0) next.splice(at, 0, item)
  else next.push(item)
  return next
}

// Older items still waiting for you stay when a long chat is trimmed (as in chat.ts).
const stillNeeded = (x: ChatItem) => (x.kind === 'permission' && !x.decided) || (x.kind === 'ask' && isAskPending(x.askId)) || keepsOpenResearchCard(x)

api.onChatItem((id, item, before) => {
  const chat = chats.get(id)
  if (!chat) return
  const items = upsert(chat.items, item, before)
  // Only the latest few hundred items are kept (src/shared/chatWindow.ts); the rest are in the Transcript.
  const trimmed = trimItems(items, stillNeeded)
  putChat(id, { ...chat, items: trimmed ?? items, ...(trimmed ? { earlier: true } : {}) })
  emitSoon()
})

// A card was dismissed (here, in another window or on the phone): it leaves this chat (src/shared/cardDismiss.ts).
api.onChatDismissed?.((id, itemId) => {
  const chat = chats.get(id)
  if (!chat || !chat.items.some((x) => x.id === itemId)) return
  putChat(id, { ...chat, items: chat.items.filter((x) => x.id !== itemId) })
  emitSoon()
})

api.onChatStatus((id, status) => {
  putChat(id, { items: [], ...chats.get(id), ...status })
  emitSoon()
})

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

// Whether the window already holds this chat (a switch to it shows it at once, src/shared/projectSwitch.ts).
export const chatLoaded = (id: string): boolean => chats.has(id)

// The chat as main has it, keeping the window's own item objects where they say the same: when the window already
// held the chat (it is kept current by the updates above), main's answer then redraws nothing.
function shareItems(before: ChatState | undefined, next: ChatState): ChatState {
  if (!before?.items.length || before.items.length !== next.items.length) return next
  let same = true
  const items = next.items.map((item, i) => {
    const old = before.items[i]
    if (old.id === item.id && JSON.stringify(old) === JSON.stringify(item)) return old
    same = false
    return item
  })
  return { ...next, items: same ? before.items : items }
}

// Open a project's chat (starts its orchestrator if it isn't running).
export async function openChat(projectId: string): Promise<void> {
  const chat = await api.openChat(projectId)
  markSwitch(projectId, 'chatOpenMs')
  putChat(projectId, shareItems(chats.get(projectId), chat))
  emit()
  markSwitch(projectId, 'chatMs')
}

// Open a web chat (starts it, and puts it on claude.ai, if it isn't running). Same store, by its id.
export async function openWebChat(id: string): Promise<void> {
  putChat(id, await api.openWebChat(id))
  emit()
}

export function useChat(projectId: string | undefined): ChatState | undefined {
  return useSyncExternalStore(subscribe, () => (projectId ? chats.get(projectId) : undefined))
}

// Which projects' orchestrators are running, and which are busy replying.
let flags = { key: '', running: new Set<string>(), busy: new Set<string>() }
let flagsAt = -1

function flagsSnapshot() {
  if (flagsAt === flagsRevision) return flags
  flagsAt = flagsRevision
  const running = [...chats].filter(([, c]) => c.connected).map(([id]) => id)
  const busy = [...chats].filter(([, c]) => c.busy).map(([id]) => id)
  const key = `${running.join(',')}|${busy.join(',')}`
  if (key !== flags.key) flags = { key, running: new Set(running), busy: new Set(busy) }
  return flags
}

export function useChatFlags(): { running: Set<string>; busy: Set<string> } {
  return useSyncExternalStore(subscribe, flagsSnapshot)
}

// Projects whose Claude couldn't start, or whose latest turn ended in an error
// (the pet on its sidebar row looks worried: src/shared/petCore.ts).
let problems = { key: '', ids: new Set<string>() }
let problemsAt = -1
// A status update keeps the items array. A streamed reply replaces only its own
// array, so the sidebar needn't walk every other project's history again.
const failedHistories = new WeakMap<ChatItem[], boolean>()
function failed(items: ChatItem[]): boolean {
  let value = failedHistories.get(items)
  if (value === undefined) {
    value = lastTurnFailed(items)
    failedHistories.set(items, value)
  }
  return value
}

function problemsSnapshot() {
  if (problemsAt === revision) return problems.ids
  problemsAt = revision
  const ids = [...chats].filter(([, c]) => c.readiness?.state === 'error' || failed(c.items)).map(([id]) => id)
  const key = ids.join(',')
  if (key !== problems.key) problems = { key, ids: new Set(ids) }
  return problems.ids
}

export function useChatProblems(): Set<string> {
  return useSyncExternalStore(subscribe, problemsSnapshot)
}

// A project's chat replaced as a whole (e.g. "New conversation with handoff" started a fresh one).
export function setChatState(projectId: string, state: ChatState): void {
  putChat(projectId, state)
  emit()
}
