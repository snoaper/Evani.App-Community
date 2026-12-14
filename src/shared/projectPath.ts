// "Change path…" (a project's right-click menu, src/renderer/src/components/ChangePath.tsx): three ways
// to change where a project lives, data safety first.
//
//   move     copy the project folder to a new place, check the copy (every file and folder, their
//            sizes, git's HEAD and status), then switch the project over to it in one step. The old
//            folder is kept; "Remove old copy" deletes it only after a plain confirm. Never while work
//            runs: the move waits ("This project will move once its work finishes") and goes by itself
//            once nothing is running. Nothing is ever stopped to make room for it. Any failure leaves
//            the project on its original folder, the original files untouched, and the partial copy
//            removed (src/main/projectMoveCore.ts performMove).
//   relink   point the project at a folder the user already moved themselves; no file is touched. The
//            folder is checked to be the same project first (git remote and HEAD, or the project
//            marker); a mismatch is said plainly and needs "Use it anyway".
//   link     a second folder linked to the project (the project may work there too); helpers keep
//            working in the main one. Unlinking never touches its files.
//
// Pure: no Electron, no file access. Tests: tests/projectMove.test.mjs.

export type PathChangeMode = 'move' | 'relink' | 'link'

/** A move that waits for the project's work to finish (saved on the project, so a restart keeps it). */
export interface PendingPathMove {
  to: string // the folder the project moves to
  at: number // when it was asked
  failed?: string // the last try didn't work: why, in plain words (Try again or Cancel)
}

/** The folder a project moved from: kept until the user removes it ("Remove old copy"). */
export interface OldCopy {
  path: string
  movedAt: number
}

/** A second folder linked to the project. */
export interface LinkedPath {
  path: string
  addedAt: number
  allowed?: boolean // linking it added it to the project's allowed folders (unlinking takes it off again)
}

export type MovePhase = 'idle' | 'waiting' | 'checking' | 'copying' | 'verifying' | 'switching' | 'done' | 'failed'

/** What the dialog shows about a project's move (src/main/projectMove.ts pathMoveStatus). */
export interface PathMoveStatus {
  projectId: string
  phase: MovePhase
  to?: string
  running?: string[] // what it waits for, in plain words
  copied?: number // files and folders copied so far
  total?: number
  bytesCopied?: number
  bytesTotal?: number
  message?: string // a plain line (why it failed, what it waits for)
}

/** Whether a folder picked for "Relink only" is the same project. */
export interface RelinkCheck {
  verdict: 'same' | 'unknown' | 'mismatch'
  lines: string[] // plain lines: what was compared and what was found
  problem?: string // set: it can't be used at all (missing, not a folder, another project's)
}

export const MODE_LABELS: Record<PathChangeMode, { title: string; detail: string }> = {
  move: {
    title: 'Move it',
    detail: 'Copy everything to the new place, check the copy, then switch the project over. The old folder is kept until you remove it.'
  },
  relink: {
    title: 'Relink only',
    detail: 'You already moved the folder yourself: point the project at it. No files are copied, moved or changed.'
  },
  link: {
    title: 'Add a second linked folder',
    detail: 'Link another folder to this project as well. Helpers keep working in the main folder.'
  }
}

/** The plain line shown while a move waits for work. */
export function waitingLine(running: readonly string[]): string {
  if (!running.length) return 'This project will move once its work finishes.'
  return `This project will move once its work finishes. Still running: ${running.join('; ')}.`
}

/** The fraction done, 0-1, for the progress bar. */
export function moveProgress(s: Pick<PathMoveStatus, 'copied' | 'total' | 'bytesCopied' | 'bytesTotal'>): number {
  if (s.bytesTotal && s.bytesTotal > 0) return Math.max(0, Math.min(1, (s.bytesCopied ?? 0) / s.bytesTotal))
  if (s.total && s.total > 0) return Math.max(0, Math.min(1, (s.copied ?? 0) / s.total))
  return 0
}

/** Bytes in plain words ("1.2 GB"). */
export function sizeWords(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return i === 0 ? `${n} bytes` : `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`
}

/** The words a "Remove old copy" confirm must carry back: the exact folder it deletes. */
export const removeConfirmToken = (oldPath: string): string => `delete:${oldPath}`
