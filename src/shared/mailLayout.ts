// Evani.Mail's layout and keys (no Electron, no React): where the reading pane sits, how dense the
// list is, the panes' sizes, the conversation view switch, and the keyboard shortcuts.
//
// The layout is kept per computer (the window's own storage: one value for every Mail tab). The owner's
// default (21 Nov 2026): the reading pane on the right, with Bottom and Off as the choices.

import { cleanUndoSeconds, DEFAULT_UNDO_SEND, type UndoSendSeconds } from './mailCompose'

export type ReadingPane = 'right' | 'bottom' | 'off'
export type MailDensity = 'full' | 'medium' | 'compact'

export interface MailLayout {
  readingPane: ReadingPane
  density: MailDensity
  conversations: boolean // group related emails under one row
  foldersOpen: boolean // the folder pane shows (collapsed: a thin strip with a button)
  foldersWidth: number // px
  listWidth: number // px, with the reading pane on the right
  listHeight: number // px, with the reading pane at the bottom
  undoSend: UndoSendSeconds // seconds a sent email waits, so Undo can take it back (0: off)
}

export const DEFAULT_LAYOUT: MailLayout = {
  readingPane: 'right',
  density: 'medium',
  conversations: true,
  foldersOpen: true,
  foldersWidth: 210,
  listWidth: 380,
  listHeight: 300,
  undoSend: DEFAULT_UNDO_SEND
}

export const LAYOUT_LIMITS = {
  foldersWidth: [150, 360],
  listWidth: [240, 720],
  listHeight: [140, 900]
} as const

export const READING_PANE_LABELS: Record<ReadingPane, string> = { right: 'Right', bottom: 'Bottom', off: 'Off' }
export const DENSITY_LABELS: Record<MailDensity, string> = { full: 'Full', medium: 'Medium', compact: 'Compact' }

const clamp = (n: unknown, [lo, hi]: readonly [number, number], fallback: number): number => {
  const v = Math.round(Number(n))
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback
}

// What was saved (any shape, or nothing) as a layout: unknown values take the default.
export function cleanLayout(saved: unknown): MailLayout {
  const o = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>
  return {
    readingPane: o.readingPane === 'bottom' || o.readingPane === 'off' ? o.readingPane : 'right',
    density: o.density === 'full' || o.density === 'compact' ? o.density : 'medium',
    conversations: o.conversations !== false,
    foldersOpen: o.foldersOpen !== false,
    foldersWidth: clamp(o.foldersWidth, LAYOUT_LIMITS.foldersWidth, DEFAULT_LAYOUT.foldersWidth),
    listWidth: clamp(o.listWidth, LAYOUT_LIMITS.listWidth, DEFAULT_LAYOUT.listWidth),
    listHeight: clamp(o.listHeight, LAYOUT_LIMITS.listHeight, DEFAULT_LAYOUT.listHeight),
    undoSend: o.undoSend === undefined ? DEFAULT_UNDO_SEND : cleanUndoSeconds(o.undoSend)
  }
}

export const LAYOUT_KEY = 'evani-mail:layout'

// ---- Keyboard shortcuts (Outlook's, while the Mail tab shows and you're not typing) ----

export type MailKeyAction =
  | 'new' // Ctrl+N
  | 'reply' // Ctrl+R
  | 'replyAll' // Ctrl+Shift+R
  | 'forward' // Ctrl+Shift+F
  | 'read' // Ctrl+Q
  | 'unread' // Ctrl+U
  | 'flag' // Insert
  | 'delete' // Delete
  | 'archive' // E (and Backspace? no: Backspace stays the browser's)
  | 'find' // Ctrl+F, F3
  | 'selectAll' // Ctrl+A
  | 'escape'

export interface KeyLike {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}

export function mailKeyAction(e: KeyLike): MailKeyAction | null {
  if (e.altKey) return null
  const ctrl = !!(e.ctrlKey || e.metaKey)
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (ctrl) {
    if (k === 'n' && !e.shiftKey) return 'new'
    if (k === 'r') return e.shiftKey ? 'replyAll' : 'reply'
    if (k === 'f') return e.shiftKey ? 'forward' : 'find'
    if (k === 'q' && !e.shiftKey) return 'read'
    if (k === 'u' && !e.shiftKey) return 'unread'
    if (k === 'a' && !e.shiftKey) return 'selectAll'
    return null
  }
  if (e.shiftKey && k !== '#') return null
  if (k === 'Insert') return 'flag'
  if (k === 'Delete' || k === '#') return 'delete'
  if (k === 'e') return 'archive'
  if (k === 'F3') return 'find'
  if (k === 'Escape') return 'escape'
  return null
}

// What the shortcuts are, for the Keyboard shortcuts list in the View menu.
export const SHORTCUT_LIST: { keys: string; what: string }[] = [
  { keys: 'Ctrl+N', what: 'New email' },
  { keys: 'Ctrl+R', what: 'Reply' },
  { keys: 'Ctrl+Shift+R', what: 'Reply all' },
  { keys: 'Ctrl+Shift+F', what: 'Forward' },
  { keys: 'Ctrl+Q', what: 'Mark as read' },
  { keys: 'Ctrl+U', what: 'Mark as unread' },
  { keys: 'Insert', what: 'Flag or unflag' },
  { keys: 'Delete', what: 'Delete' },
  { keys: 'E', what: 'Archive' },
  { keys: 'Ctrl+F', what: 'Search mail' },
  { keys: 'Ctrl+A', what: 'Select every email listed' },
  { keys: 'Esc', what: 'Clear the selection, or close the email' }
]
