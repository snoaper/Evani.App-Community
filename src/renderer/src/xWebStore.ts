// The X tab's state in the window, per project (what src/main/xWeb.ts sends:
// the account, the posting mode, Claude's drafts and the activity log). Kept
// outside React so it survives switching tabs and projects.
//
// For other parts of the window:
//   openXTab(projectId?)  show the project's X tab (e.g. from a card)
//   showDraftInX(…)       Show draft: the project and its X tab, with the draft in X's post box

import { useSyncExternalStore } from 'react'
import { SHOW_DRAFT_TEXT, type XShowDraftResult, type XWebView } from '../../shared/xweb'
import { api, errorText } from './util'
import { goToProject } from './askStore'

let views: Record<string, XWebView> = {}
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setXWebView(projectId: string, view: XWebView): void {
  views = { ...views, [projectId]: view }
  emit()
}

export function useXWeb(projectId: string): XWebView | null {
  return useSyncExternalStore(subscribe, () => views[projectId] ?? null)
}

export function loadXWeb(projectId: string): void {
  api
    .xwebView(projectId)
    .then((view) => setXWebView(projectId, view))
    .catch(() => {})
}

api.onXwebUpdate(({ projectId, view }) => setXWebView(projectId, view))

export function openXTab(projectId?: string): void {
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'x' } }))
}

// ---- X tab › Drafts: the list shown in place of the page, per project ----

let draftsOpen: Record<string, boolean> = {}

export function useXDraftsOpen(projectId: string): boolean {
  return useSyncExternalStore(subscribe, () => !!draftsOpen[projectId])
}

export function setXDraftsOpen(projectId: string, open: boolean): void {
  if (!!draftsOpen[projectId] === open) return
  draftsOpen = { ...draftsOpen, [projectId]: open }
  emit()
}

// "Open" on a chat card: the project, its X tab, the Drafts list.
export async function openXDrafts(projectId: string): Promise<void> {
  setXDraftsOpen(projectId, true)
  loadXWeb(projectId)
  await goToProject(projectId)
  openXTab(projectId)
  setTimeout(() => openXTab(projectId), 150)
}

// ---- Your clicks that take the X page somewhere (Home, Back…, a post's link) ----
// While Evani.App is using the page (typing a draft, reading), the page stays
// with it and a plain note says so in the X tab, for a few seconds; never an error.

export type XPageAction = 'back' | 'forward' | 'reload' | 'stop' | 'home' | 'notifications' | 'profile'
let pageNotes: Record<string, string> = {}
const noteTimers: Record<string, ReturnType<typeof setTimeout>> = {}

export function useXPageNote(projectId: string): string {
  return useSyncExternalStore(subscribe, () => pageNotes[projectId] ?? '')
}

function showPageNote(projectId: string, note: string | null | undefined): void {
  clearTimeout(noteTimers[projectId])
  if (!note) {
    if (!pageNotes[projectId]) return
    pageNotes = { ...pageNotes, [projectId]: '' }
  } else {
    pageNotes = { ...pageNotes, [projectId]: note }
    noteTimers[projectId] = setTimeout(() => showPageNote(projectId, null), 8000)
  }
  emit()
}

const pageNoteOf = (projectId: string, work: Promise<string | null>): Promise<void> =>
  work.then((note) => showPageNote(projectId, note)).catch((e) => showPageNote(projectId, errorText(e)))

export function goXPage(projectId: string, action: XPageAction): Promise<void> {
  return pageNoteOf(projectId, api.xwebGo(projectId, action))
}

export function openPostInX(projectId: string, url: string): Promise<void> {
  return pageNoteOf(projectId, api.xwebOpenPost(projectId, url))
}

// ---- Show draft (a card's or the X tab's button): the draft in X's post box, you press Post ----
// What happened, per draft, shared by every place the draft is shown (the chat
// card and the X tab's list).

export type ShowDraftState = { busy: true } | { busy: false; result: XShowDraftResult }
let shows: Record<string, ShowDraftState> = {}

export function useShowDraft(postId: string): ShowDraftState | null {
  return useSyncExternalStore(subscribe, () => shows[postId] ?? null)
}

export function clearShowDraft(postId: string): void {
  if (!shows[postId]) return
  const next = { ...shows }
  delete next[postId]
  shows = next
  emit()
}

// Select the project and its X tab, then have the page open X's post box with the draft in it.
export async function showDraftInX(projectId: string, postId: string, text: string): Promise<void> {
  shows = { ...shows, [postId]: { busy: true } }
  emit()
  await goToProject(projectId)
  openXTab(projectId)
  // The project's panel may only just be showing after switching project: ask again once it is.
  setTimeout(() => openXTab(projectId), 150)
  let result: XShowDraftResult
  try {
    result = await api.xwebShowDraft(projectId, postId)
  } catch (e) {
    result = { ok: false, reason: 'no-composer', message: `${SHOW_DRAFT_TEXT.noComposer} (${errorText(e)})`, text }
  }
  shows = { ...shows, [postId]: { busy: false, result } }
  // In X's post box: the page, not the Drafts list, so you see it. (Not: the list says why.)
  if (result.ok) draftsOpen = { ...draftsOpen, [projectId]: false }
  emit()
}

// In `npm run dev`, editing this file reloads the window, so the listener above is never registered twice.
import.meta.hot?.accept(() => location.reload())
