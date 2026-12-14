// "Needs you" requests from threads and orchestrators (ask_user, see
// src/main/askUserControl.ts), kept outside React: the sidebar's tags, the
// cards in the chat and the Threads tab all read the same list.
//
// showAsk(id) selects the request's project and scrolls its chat to the card
// (used by the tags, the Threads tab and clicked notifications).

import { useSyncExternalStore } from 'react'
import { changesRequested, type AskRequest } from '../../shared/askUser'
import { api } from './util'
import type { ImageAttachment } from '../../shared/types'
import { openAwaySummary } from './awayStore'
import { goneNote, needsRefocus, planShow } from '../../shared/askShow'
import { closeThreadView, threadViewNow } from './threadViewStore'

const AWAY_SUMMARY_ID = 'away-summary' // askUserControl.ts

let requests: AskRequest[] = []
let focus: string | null = null // a card to scroll to once it's on screen
let projectNames: Record<string, string> = {}
let selectProject: ((projectId: string) => Promise<void> | void) | null = null
const listeners = new Set<() => void>()

// A card held for its plain-words version isn't shown yet (askUserCore.ts): it appears once, final.
const shown = (list: AskRequest[]): AskRequest[] => (list.some((r) => r.holding) ? list.filter((r) => !r.holding) : list)

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api
  .askList()
  .then((list) => {
    requests = shown(list)
    emit()
  })
  .catch(() => {})
api.onAskUpdate((list) => {
  requests = shown(list)
  lastResync = Date.now() // fresh from the computer: no need to read it again soon
  emit()
})
api.onAskShow((id) => void showAsk(id))

// Read the whole list again: a card or sidebar row that missed a change (an update lost while Evani.App
// was busy, or an answer given another way) settles to what the computer has. Results and updates come
// in order, so this never puts back an older list.
let resyncing: Promise<void> | null = null
let lastResync = 0
function resync(): Promise<void> {
  lastResync = Date.now()
  resyncing ??= api
    .askList()
    .then((list) => {
      requests = shown(list)
      emit()
    })
    .catch(() => {})
    .finally(() => (resyncing = null))
  return resyncing
}
// Coming back to the window, and now and then while something waits on you: at most once in a while.
const RESYNC_GAP_MS = 30_000
const RESYNC_EVERY_MS = 120_000
const resyncIfDue = (gap: number) => {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  if (Date.now() - lastResync >= gap && requests.some((r) => r.state === 'pending')) void resync()
}
// (Only in a real window: the cards are also drawn in tests with no document.)
if (typeof document !== 'undefined') {
  window.addEventListener('focus', () => resyncIfDue(RESYNC_GAP_MS))
  document.addEventListener('visibilitychange', () => resyncIfDue(RESYNC_GAP_MS))
  setInterval(() => resyncIfDue(RESYNC_EVERY_MS), RESYNC_EVERY_MS)
}

// A card's own button was refused (it was already answered, or it's gone): show the error, and the card
// and its sidebar row settle to the computer's list instead of staying open.
async function settlingOnError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    await resync()
    throw e
  }
}

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

// Every change of the list, outside React (for listeners outside the window's components); called once now.
export function watchAsks(fn: (list: AskRequest[]) => void): () => void {
  const listener = () => fn(requests)
  listeners.add(listener)
  fn(requests)
  return () => listeners.delete(listener)
}

export function useAsks(): AskRequest[] {
  return useSyncExternalStore(subscribe, () => requests)
}

export function useAsk(id: string): AskRequest | undefined {
  return useSyncExternalStore(subscribe, () => requests.find((r) => r.id === id))
}

export function useAskFocus(): string | null {
  return useSyncExternalStore(subscribe, () => focus)
}

export function useProjectName(projectId: string): string {
  return useSyncExternalStore(subscribe, () => projectNames[projectId] ?? '')
}

// Every project's name, by id ("While you were away" names many projects at once).
export function useProjectNames(): Record<string, string> {
  return useSyncExternalStore(subscribe, () => projectNames)
}

// Whether a request is still waiting for you (its card stays in a trimmed chat, chatStore.ts).
// (A ready card where you asked for changes counts until the thread has made them.)
export const isAskPending = (id: string) => requests.some((r) => r.id === id && (r.state === 'pending' || changesRequested(r)))

export const pendingAsks = (list: AskRequest[], projectId?: string) =>
  list.filter((r) => r.state === 'pending' && r.source !== 'failed' && (!projectId || r.projectId === projectId))

// The sidebar tells the store the project names and how to select a project.
export function setAskProjects(names: Record<string, string>, select: (projectId: string) => Promise<void> | void): void {
  selectProject = select
  if (JSON.stringify(names) !== JSON.stringify(projectNames)) {
    projectNames = names
    emit()
  }
}

// Switch to a project (e.g. a "Send to …" card's "Open Gauntlet").
export async function goToProject(projectId: string): Promise<void> {
  await selectProject?.(projectId)
}

export async function showAsk(id: string): Promise<void> {
  // The "While you were away" notification: open its summary (AwayControls.tsx).
  if (id === AWAY_SUMMARY_ID) return openAwaySummary()
  // Read the computer's list first: a row whose question is gone (answered or resolved elsewhere) settles
  // and leaves instead of staying as a button that does nothing.
  const was = requests.find((r) => r.id === id)
  await resync()
  const plan = planShow(requests, id, was)
  // Gone (answered, removed or archived elsewhere): a short plain line where you clicked, nothing else.
  if (plan.kind === 'gone') return showAskNote(goneNote(plan.research))
  // Opening a row of the notification list counts as seen, here and on every paired phone.
  void markNoticed([id])
  await selectProject?.(plan.projectId)
  // The card is in the project's own chat: a thread open full size over it (ThreadView.tsx) steps aside.
  if (threadViewNow()?.projectId === plan.projectId) closeThreadView()
  // A card the chat lost (posted while it was closed, or trimmed) is put back before it is shown.
  if (plan.ensureInChat) await api.askEnsureCard?.(id).catch(() => {})
  // Pressing Answer again for the card that is already the focus: let it go first so the chat scrolls again.
  if (needsRefocus(focus, id)) {
    focus = null
    emit()
  }
  focus = id
  emit()
  // A focus no card took (it isn't in this chat) doesn't stay behind to block the next press. A Research card
  // takes it as soon as it is on screen (PriorArtCard.tsx), so one that never did is no longer in the chat.
  setTimeout(() => {
    if (plan.research && focus === id) showAskNote(goneNote(true))
    clearAskFocus(id)
  }, FOCUS_HOLD_MS)
}

const FOCUS_HOLD_MS = 6000

// A short plain line under the sidebar's tags (AskTags) for a click with nothing to show; it goes by itself.
let note: string | null = null
let noteTimer: ReturnType<typeof setTimeout> | null = null
const NOTE_MS = 5000
export function showAskNote(text: string): void {
  note = text
  emit()
  if (noteTimer) clearTimeout(noteTimer)
  noteTimer = setTimeout(() => {
    note = null
    noteTimer = null
    emit()
  }, NOTE_MS)
}
export function useAskNote(): string | null {
  return useSyncExternalStore(subscribe, () => note)
}

// These rows of the notification list were opened (src/shared/noticeList.ts): the computer keeps the mark, so its sidebar and
// the phone's bell agree. Resolves true when the computer took it; false when it didn't (a view-only phone, or a computer that
// doesn't know the call yet), so the phone can keep the mark itself.
export async function markNoticed(ids: string[]): Promise<boolean> {
  const fresh = ids.filter((id) => requests.some((r) => r.id === id && !r.noticed))
  if (!fresh.length) return true
  try {
    requests = shown(await api.askNoticed(fresh))
    emit()
    return true
  } catch {
    return false
  }
}

// The card has scrolled into view.
export function clearAskFocus(id: string): void {
  if (focus !== id) return
  focus = null
  emit()
}

// `options`: several at once (a multi question), their places on the card.
export async function answerAsk(id: string, value: { text?: string; option?: number; options?: number[]; images?: ImageAttachment[] }): Promise<void> {
  requests = shown(await settlingOnError(() => api.askAnswer(id, value)))
  emit()
  // Allowing a folder changes the project's allowed folders (shown in Threads).
  if (requests.find((r) => r.id === id)?.source === 'blocked') window.dispatchEvent(new CustomEvent('vibedeck:reload-state'))
}

// `png`: a picture from Compare before & after (base64) instead of the Browser tab's.
export async function checkAsk(id: string, value: { verdict: 'good' | 'changes'; feedback?: string; screenshot?: boolean; png?: string; images?: ImageAttachment[] }): Promise<void> {
  requests = shown(await settlingOnError(() => api.askCheck(id, value)))
  emit()
}

// "Check after restart" on a ready card (src/shared/readyState.ts).
export async function laterAsk(id: string): Promise<void> {
  requests = shown(await settlingOnError(() => api.askLater(id)))
  emit()
}

export async function dismissAsk(id: string): Promise<void> {
  requests = shown(await settlingOnError(() => api.askDismiss(id)))
  emit()
}
