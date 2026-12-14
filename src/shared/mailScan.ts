// What the attachment virus check tells the Mail tab (the check itself is
// src/main/mailScanCore.ts). Plain words for the badge on each attachment.

import type { ScamLevel } from './mailScamCore'
import { ARCHIVE_EXTENSIONS, DOCUMENT_EXTENSIONS, MACRO_EXTENSIONS, PAGE_EXTENSIONS, RISKY_EXTENSIONS } from './mailScamData'

export type ScanStatus = 'clean' | 'infected' | 'unavailable' | 'marked'

export interface ScanResult {
  status: ScanStatus
  label: string // the badge, in plain words
  detail: string // a sentence for the tooltip
  method: 'attachment-manager' | 'defender-cli' | 'mac-quarantine' | 'none'
}

export const SCAN_LABELS: Record<ScanStatus, string> = {
  clean: 'Checked, no virus found',
  infected: 'Virus found, blocked',
  unavailable: 'Couldn’t scan (protection off or blocked)',
  marked: 'Marked and checked by your Mac when opened'
}

// An attachment that must not be opened or saved.
export const isBlocked = (s: ScanResult | undefined | null): boolean => s?.status === 'infected'

// ---- Risky attachments in suspicious mail (B's scam score decides how careful to be) ----
// Web pages (.html, .htm and the like) are the usual fake sign-in form; Office files with macros,
// compressed files and double endings ("invoice.pdf.html") are the other usual tricks. In mail the
// scorer calls "caution" they need a clear yes first; in "likely scam" mail they are not opened at
// all (Save still works for someone who is sure). Programs and scripts are never opened anyway
// (mailScanCore neverOpen). Safe mail: no extra step.

export type AttachmentGate = { kind: 'ok' } | { kind: 'warn'; message: string } | { kind: 'block'; message: string }

// Which of the risky kinds a file name is, in plain words (undefined: not one of them).
export function riskyAttachmentKind(name: string): string | undefined {
  const n = String(name ?? '')
  if (/[\u202a-\u202e]/.test(n)) return 'a file whose name hides its real type'
  const ends = n.replace(/[\s\u00a0]+$/g, '').split('.').slice(1).map((e) => e.trim().toLowerCase())
  const last = ends[ends.length - 1] ?? ''
  const before = ends[ends.length - 2] ?? ''
  if (!last) return undefined
  if (before && DOCUMENT_EXTENSIONS.has(before) && (PAGE_EXTENSIONS.has(last) || ARCHIVE_EXTENSIONS.has(last) || RISKY_EXTENSIONS.has(last)))
    return `a file with two endings (.${before}.${last}), a trick to hide what it is`
  if (PAGE_EXTENSIONS.has(last)) return 'a web page sent as a file, a common way to fake a sign-in page'
  if (MACRO_EXTENSIONS.has(last)) return 'an Office file that can run macros'
  if (ARCHIVE_EXTENSIONS.has(last)) return 'a compressed file, which can hide what is inside from virus checks'
  return undefined
}

export function attachmentGate(name: string, level: ScamLevel | undefined | null): AttachmentGate {
  if (level !== 'caution' && level !== 'likely scam') return { kind: 'ok' }
  const kind = riskyAttachmentKind(name)
  if (!kind) return { kind: 'ok' }
  const file = String(name ?? '').replace(/[\u202a-\u202e]/g, '')
  if (level === 'likely scam')
    return { kind: 'block', message: `“${file}” wasn’t opened: this email looks like a scam and the file is ${kind}. Don’t enter passwords or card details anywhere it asks.` }
  return { kind: 'warn', message: `This email has warning signs and “${file}” is ${kind}. Only open it if you are sure who sent it, and never type a password into it.` }
}
