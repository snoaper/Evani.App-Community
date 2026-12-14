// Vibe prompt engineer cards for each project (see src/main/promptEngineer.ts),
// kept outside React like the chats, plus what you've typed into each card so
// far (kept while you look at other projects).
//
// For other code in the window (e.g. the "Hey Evani" voice listener):
//   engineerPrompt(projectId, text, source?)  sends `text` the way the composer
//   does: a card when the prompt engineer is on for that project (always, whatever
//   the words: shared/promptEngineerGate.ts), otherwise straight to the orchestrator
//   (queued if Claude is busy).

import { useSyncExternalStore } from 'react'
import type { AppState, ImageAttachment, Project, SendMode } from '../../shared/types'
import type { EngineerAnswers, EngineerCard, EngineerSource } from '../../shared/promptEngineer'
import { createPendingCards, type PendingStart } from '../../shared/pendingEngineerCard'
import { ENGINEER_MAX_ROUNDS } from '../../shared/promptEngineerGate'
import { api } from './util'

const cards = new Map<string, EngineerCard[]>()
// What each project shows: its cards, then a "working on it" card for a send the main process hasn't answered yet
// (src/shared/pendingEngineerCard.ts). Kept, so the list is the same object until something changes.
const shown = new Map<string, readonly EngineerCard[]>()
const pending = createPendingCards()
const listeners = new Set<() => void>()
const loading = new Set<string>()
const EMPTY: EngineerCard[] = []

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function refresh(projectId: string): void {
  shown.set(projectId, pending.list(projectId, cards.get(projectId) ?? EMPTY))
}

function setCards(projectId: string, list: EngineerCard[]): void {
  pending.seen(projectId, list)
  cards.set(projectId, list)
  refresh(projectId)
  emit()
}

// ---- The card at once ----

// A pending card that never got its real one goes after a while (shared/pendingEngineerCard.ts); checked each second
// while any is waiting.
let sweepTimer: ReturnType<typeof setInterval> | undefined
function sweepSoon(): void {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    if (pending.sweep()) {
      for (const projectId of shown.keys()) refresh(projectId)
      emit()
    }
    if (!pending.waiting()) {
      clearInterval(sweepTimer)
      sweepTimer = undefined
    }
  }, 1000)
}

// Shows a "working on it" card for this send now, before the main process has answered. Returns its id for
// settlePendingCard. Nothing here waits on the main process (tests/promptEngineerPendingCard.test.mjs times it).
export function startPendingCard(projectId: string, input: Omit<PendingStart, 'maxRounds'>): string {
  const id = pending.start(projectId, { ...input, maxRounds: ENGINEER_MAX_ROUNDS })
  refresh(projectId)
  emit()
  sweepSoon()
  return id
}

// The send's answer: the card it made (the pending card becomes it), or null (sent straight on, or failed: it goes).
export function settlePendingCard(projectId: string, pendingId: string, cardId: string | null): void {
  pending.settle(projectId, pendingId, cardId)
  refresh(projectId)
  emit()
}

// The React key for a card: a card that replaced a pending one keeps its key, so it is the same card on screen.
export const engineerCardKey = (cardId: string): string => pending.keyOf(cardId)

api.onEngineerCards(setCards)

// In `npm run dev`, editing this file reloads the window, so the listener
// above is never registered twice.
import.meta.hot?.accept(() => location.reload())

// Whether this project's cards have arrived yet (before that, "no cards" doesn't mean none).
export const engineerCardsLoaded = (projectId: string): boolean => cards.has(projectId)

export function useEngineerCards(projectId: string | undefined): EngineerCard[] {
  const list = useSyncExternalStore(subscribe, () => (projectId ? (shown.get(projectId) as EngineerCard[] | undefined) ?? EMPTY : EMPTY))
  // Loaded once per project (cards survive a restart); updates arrive by themselves.
  if (projectId && !cards.has(projectId) && !loading.has(projectId)) {
    loading.add(projectId)
    api
      .getEngineerCards(projectId)
      .then((l) => !cards.has(projectId) && setCards(projectId, l))
      .catch(() => {})
  }
  return list
}

// ---- Your answers on each card, by card id ----

// Kept in the window's storage too, so what you've typed on a card (answers,
// edits, "Additional info") survives a restart like the card itself.
const DRAFTS_KEY = 'vibedeck.promptEngineer.drafts'
const MAX_DRAFTS = 40

function loadDrafts(): Map<string, EngineerAnswers> {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '[]')
    if (Array.isArray(raw)) return new Map(raw.filter((x) => Array.isArray(x) && typeof x[0] === 'string' && x[1] && typeof x[1] === 'object'))
  } catch {
    // unreadable: start afresh
  }
  return new Map()
}

const drafts = loadDrafts()

function saveDrafts(): void {
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify([...drafts].slice(-MAX_DRAFTS)))
  } catch {
    // storage full or unavailable: drafts just don't survive a restart
  }
}

export const emptyAnswers = (): EngineerAnswers => ({ answers: {}, assumptions: {} })

export function hasDraft(cardId: string): boolean {
  return drafts.has(cardId)
}

export function getDraft(cardId: string): EngineerAnswers {
  return drafts.get(cardId) ?? emptyAnswers()
}

export function setDraft(cardId: string, answers: EngineerAnswers): void {
  drafts.delete(cardId) // most recent last (the oldest go first when there are too many)
  drafts.set(cardId, answers)
  saveDrafts()
}

export function forgetDraft(cardId: string): void {
  if (drafts.delete(cardId)) saveDrafts()
}

// ---- "Saved to next steps" ----

// A short confirmation shown where the card was, for a few seconds after "Add to next steps" closed it.
const savedNotes = new Map<string, string>()
const savedTimers = new Map<string, ReturnType<typeof setTimeout>>()
export const SAVED_NOTE_MS = 5000

export function noteSavedToNextSteps(projectId: string, title: string): void {
  savedNotes.set(projectId, title)
  clearTimeout(savedTimers.get(projectId))
  savedTimers.set(projectId, setTimeout(() => { savedNotes.delete(projectId); savedTimers.delete(projectId); emit() }, SAVED_NOTE_MS))
  emit()
}

export function dismissSavedNote(projectId: string): void {
  clearTimeout(savedTimers.get(projectId))
  savedTimers.delete(projectId)
  if (savedNotes.delete(projectId)) emit()
}

export function useSavedNote(projectId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => (projectId ? savedNotes.get(projectId) : undefined))
}

// ---- On or off ----

// The project's own choice, else Settings.
export function engineerEnabled(project: Project | null | undefined, settings: AppState['settings'] | undefined): boolean {
  return project?.promptEngineer ?? !!settings?.promptEngineer
}

// See the top of this file.
export function engineerPrompt(
  projectId: string,
  text: string,
  source: EngineerSource = 'voice',
  images: ImageAttachment[] = [],
  mode: SendMode = 'steer'
): ReturnType<typeof api.engineerPrompt> {
  return api.engineerPrompt(projectId, text, images, mode, source)
}
