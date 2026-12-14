// The message box's unsent words, per project: one store for the whole window, saved in localStorage as they change.
// Every chat box (a project's chat, EVANI AI's, a popped-out chat, the phone) reads and writes here, so a send that is
// accepted after its box was redrawn (a long compact-before-send while you went to EVANI AI and back, a chat popped
// out or back in) still empties the box you see, and the saved copy, and the old words never come back.
// A send that fails clears nothing: the words stay.
// No React here: a view subscribes with onDraftsChange and reads allDrafts() as it draws.

// Kept in localStorage so unsent words survive a restart (Restart & update counts them as unsent work: RestartDialog.tsx).
export const DRAFTS_KEY = 'vibedeck:drafts'

type Drafts = Record<string, string>
let raw: string | null | undefined // what localStorage held when this window last read or wrote it
let drafts: Drafts = {}
// Every change gets an identity, even when the same words are typed again after clearing them: a send only clears
// the words it took (clearSentDraft), never newer ones.
const generations = new Map<string, number>()
const listeners = new Set<() => void>()

const storage = (): Storage | undefined => { try { return globalThis.localStorage } catch { return undefined } }
const bump = (id: string) => generations.set(id, (generations.get(id) ?? 0) + 1)

function parse(text: string | null): Drafts {
  try {
    const value = JSON.parse(text || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([, t]) => typeof t === 'string')) as Drafts
  } catch {
    return {}
  }
}

// Another window (a popped-out chat) changed what is saved: take it, and count each changed draft as a change.
function refresh(): void {
  let now: string | null = null
  try { now = storage()?.getItem(DRAFTS_KEY) ?? null } catch { return }
  if (now === raw) return
  raw = now
  const next = parse(now)
  // Words that are only spaces or new lines are never saved; this window keeps its own.
  for (const [id, text] of Object.entries(drafts)) if (!text.trim() && !(id in next)) next[id] = text
  for (const id of new Set([...Object.keys(drafts), ...Object.keys(next)])) if ((drafts[id] ?? '') !== (next[id] ?? '')) bump(id)
  drafts = next
}

function persist(): void {
  const saved = JSON.stringify(Object.fromEntries(Object.entries(drafts).filter(([, t]) => t.trim())))
  try {
    storage()?.setItem(DRAFTS_KEY, saved)
    raw = saved
  } catch {
    // Storage full or blocked: the words still show in the box.
  }
}

const emit = () => { for (const listener of [...listeners]) listener() }

/** All drafts by project id (the same object until something changes). */
export function allDrafts(): Drafts {
  refresh()
  return drafts
}
export const draftOf = (id: string): string => allDrafts()[id] ?? ''
export function draftGeneration(id: string): number {
  refresh()
  return generations.get(id) ?? 0
}

/** Change one project's draft. Writing the words it already has is not a change. */
export function writeDraft(id: string, update: string | ((text: string) => string)): void {
  refresh()
  const before = drafts[id] ?? ''
  const text = typeof update === 'function' ? update(before) : update
  if (text === before) return
  bump(id)
  drafts = { ...drafts, [id]: text }
  persist()
  emit()
}

/** A message was accepted (sent, queued or turned into a brief card): its words leave the box and the saved copy,
 *  unless they were changed after it was sent (newer typing belongs to its own message). */
export function clearSentDraft(id: string, generation: number): void {
  if (draftGeneration(id) === generation) writeDraft(id, '')
}

/** Called after any draft changes, in this window or another; returns the unsubscribe. */
export function onDraftsChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
// Another window of this app saved its drafts: every box here re-reads them.
try {
  globalThis.window?.addEventListener?.('storage', (e: Event) => {
    const key = (e as StorageEvent).key
    if (key === DRAFTS_KEY || key === null || key === undefined) emit()
  })
} catch {
  // No window (a test): nothing to listen to.
}
