// A delivery card (ASK-21): when the orchestrator (or a helper) hands the owner a finished file, an installer, an
// export, a document, it calls deliver_file and the chat shows a card with the file's name, a plain next step and
// "Open folder" (Windows Explorer with the file selected), instead of a path in plain text. The full path sits in
// the card's closed Details only. What the button may do: see ASK-21 and src/main/deliveryCardCore.ts (the card:
// DeliveryCard.tsx).
// Pure: no Electron, no DOM, no Node.

export const DELIVER_FILE_TOOL = 'deliver_file'
export const DELIVER_FILE_FULL_NAME = `mcp__vibedeck__${DELIVER_FILE_TOOL}`

export const DELIVERY_BUTTON = 'Open folder'

export interface DeliveryCard {
  id: string
  projectId: string
  path: string // the absolute path, as given (Details only)
  name: string // its file (or folder) name: the headline
  folder: boolean // a folder was delivered, not a file
  next: string // the owner's next step, in plain words
  note?: string // an optional plain line about it
  at: number
}

// Where it stands now, asked by the card when it shows and after each click (main checks the disk).
export type DeliveryStatus =
  | { state: 'ready' }
  // Gone: `nearest` is the name of the nearest folder above it that is still there (Open folder opens that one);
  // without it the button is off.
  | { state: 'missing'; nearest?: string }
  | { state: 'unknown' } // the card is no longer kept (its button is off)

export type DeliveryReveal = { ok: true; shown: 'item' | 'nearest' } | { ok: false; why: string }

export const MAX_NAME = 200
export const MAX_NEXT = 400
export const MAX_NOTE = 400

const tidy = (s: unknown, max: number): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** The last part of a path, Windows or POSIX ("C:\a\b\setup.exe" -> "setup.exe"). */
export function baseName(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

/** An absolute path on either system: "C:\…", "C:/…", "\\server\share\…" or "/…". A bare "C:" or "C:file" is not. */
export function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]+\\[^\\]+/.test(p) || p.startsWith('/')
}

export interface DeliveryInput {
  path: string
  next: string
  note?: string
}

/** deliver_file's arguments checked: the path absolute and plain, the next step there. */
export function checkDeliveryInput(args: unknown): { ok: true; value: DeliveryInput } | { ok: false; why: string } {
  const a = (args ?? {}) as Record<string, unknown>
  const path = typeof a.path === 'string' ? a.path.trim().replace(/^"(.*)"$/, '$1') : ''
  if (!path) return { ok: false, why: 'deliver_file needs path: the full path of the finished file.' }
  if (/[\0\r\n]/.test(path)) return { ok: false, why: 'The path has a line break or a null character in it. Give the file’s full path on one line.' }
  if (!isAbsolutePath(path)) return { ok: false, why: `"${path.slice(0, 200)}" is not a full path. Give the file’s absolute path, like C:\\Projects\\App\\release\\setup.exe.` }
  const next = tidy(a.next_step ?? a.next, MAX_NEXT)
  if (!next) return { ok: false, why: 'deliver_file needs next_step: one short plain sentence on what the owner does with it, like "Install it on both PCs by double-clicking it."' }
  const note = tidy(a.note, MAX_NOTE)
  return { ok: true, value: { path, next, ...(note ? { note } : {}) } }
}

/** What follows the name in the headline: ready, or that it has gone. */
export function deliveryState(card: Pick<DeliveryCard, 'folder'>, status?: DeliveryStatus | null): string {
  if (status?.state === 'missing') return 'no longer there'
  return card.folder ? 'folder ready' : 'ready'
}

/** The card's headline: the name only, never the path (ASK-03). */
export function deliveryHeadline(card: Pick<DeliveryCard, 'name' | 'folder'>, status?: DeliveryStatus | null): string {
  return `${card.name.slice(0, MAX_NAME)} · ${deliveryState(card, status)}`
}

/** What the card says when the file isn't there any more, and what its button does then. */
export function missingWords(status: Extract<DeliveryStatus, { state: 'missing' }>, folder = false): string {
  const what = folder ? 'This folder' : 'This file'
  return status.nearest
    ? `${what} isn’t there any more: it may have been moved or deleted. Open folder shows the nearest folder that is still there (${status.nearest}).`
    : `${what} isn’t there any more: it may have been moved or deleted, and its folder is gone too.`
}

export const UNKNOWN_WORDS = 'This card is too old to open its folder any more.'

export const DELIVER_FILE_DESCRIPTION =
  'Show a ready file (setup program, export, document or release folder) to the owner as a delivery card in the chat (see ASK-21): ' +
  'the file’s name, your plain next step and an "Open folder" button that shows it selected in Windows Explorer. ' +
  'Use it every time you tell the owner a file is ready, instead of writing its path in your reply. ' +
  'path: the absolute path of the file (or folder); it must exist now. next_step: one short plain sentence on what the owner does with it ("Install it on both PCs: double-click it and click Yes."). ' +
  'note: optional, one plain line about it. The card never opens, runs or installs the file; the owner does that. ' +
  'After it, keep your reply to the plain words around it; the path is already in the card’s Details.'
