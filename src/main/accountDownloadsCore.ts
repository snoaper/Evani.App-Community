// Downloads from the AI account windows (accountWebWindow.ts): where a file the provider's site sends (an invoice
// PDF from claude.ai's Billing, an export from ChatGPT) is saved. Electron-free, so tests can load it.
//
// The owner (2026-11-27, a picture of claude.ai Settings › Billing › Invoices): "Download PDF" did nothing. Cause: the
// account windows share the usage-reset window's locked-down storage, which cancels every download
// (usageResetWindow.ts hardenSession), and the shell never shows a Save box (rust-shell/bridge/shim/views.cjs
// _download saves only to a path it is given). Now a download from an account window (its page or a pop-up it opened)
// goes straight into the user's Downloads folder, with no Save box and no note: its name made safe
// (safeDownloadName), and on a clash both are kept: "Invoice.pdf", then "Invoice (1).pdf", "Invoice (2).pdf"… never
// overwriting (owner's default, 2026-11-27). Nothing is ever saved outside the Downloads folder (downloadSavePath).

import path from 'node:path'

/** The name used when a site suggests none (or nothing of it survives). */
export const FALLBACK_DOWNLOAD_NAME = 'download'
/** Longest file name kept (Windows allows 255; room left for " (999)"). */
export const MAX_DOWNLOAD_NAME = 180
/** How many numbered names are tried before giving up (the download is then refused). */
export const MAX_DOWNLOAD_COPIES = 999

// Names Windows keeps for devices, with or without an extension ("CON", "nul.txt", "COM1.pdf").
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

/** Splits "Invoice.pdf" into ["Invoice", ".pdf"]; a name with no extension (or only a leading dot) has none. */
export function splitName(name: string): [string, string] {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return [name, '']
  const ext = name.slice(dot)
  // An "extension" that is long or has spaces is part of the name ("Report v2.final draft").
  if (ext.length > 16 || /\s/.test(ext)) return [name, '']
  return [name.slice(0, dot), ext]
}

/**
 * A suggested file name made safe to save on Windows: only its last part (no folders, so "..\..\x" is "x"), no
 * characters Windows refuses or control characters, no trailing dots or spaces, no device names, not too long.
 * Never empty (FALLBACK_DOWNLOAD_NAME).
 */
export function safeDownloadName(suggested: unknown): string {
  let name = String(suggested ?? '')
  // Only the last part of any path, whichever slash it uses.
  name = name.split(/[\\/]+/).pop() ?? ''
  name = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    // Bidirectional overrides and zero-width marks (a name shown as "invoice.pdf" that is "invoice.exe").
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')
  // Only dots ("." or ".."), or nothing left.
  if (!name || /^\.+$/.test(name)) return FALLBACK_DOWNLOAD_NAME
  if (RESERVED.test(name)) name = `_${name}`
  if (name.length > MAX_DOWNLOAD_NAME) {
    const [base, ext] = splitName(name)
    name = `${base.slice(0, Math.max(1, MAX_DOWNLOAD_NAME - ext.length)).trimEnd()}${ext}`
  }
  return name
}

/** The n-th copy's name: 0 is the name itself, then "Invoice (1).pdf", "Invoice (2).pdf"… */
export function numberedName(name: string, n: number): string {
  if (!n) return name
  const [base, ext] = splitName(name)
  return `${base} (${n})${ext}`
}

/** Is `file` inside `folder` (not the folder itself, not above it, not on another drive)? */
export function insideFolder(folder: string, file: string): boolean {
  if (!folder || !file) return false
  const rel = path.relative(path.resolve(folder), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..')
}

/**
 * Where a download is saved: the Downloads folder and its safe name, the first numbered copy that is not `taken`
 * (a file already there, or another download still on its way to that name). Null when no safe place was found:
 * no folder, a path that would leave the folder, or every numbered copy taken.
 */
export function downloadSavePath(folder: string, suggested: unknown, taken: (file: string) => boolean): string | null {
  if (!folder || !path.isAbsolute(folder)) return null
  const name = safeDownloadName(suggested)
  for (let n = 0; n <= MAX_DOWNLOAD_COPIES; n++) {
    const file = path.join(folder, numberedName(name, n))
    if (!insideFolder(folder, file) || path.dirname(path.resolve(file)) !== path.resolve(folder)) return null
    if (!taken(file)) return file
  }
  return null
}

/** The same file's key for clash checks (Windows names ignore case). */
export const downloadKey = (file: string): string => path.resolve(file).toLowerCase()
