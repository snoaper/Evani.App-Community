// Import status. The renderer has exactly one activation call, the user's confirm in Settings > Tabs
// (customTabs:confirmImport), and the main process accepts it only for a finished AI review whose
// package hash and result match what the report showed (customTabSharingCore.ts). No tool or tab can confirm.
import type { GalleryTabStatus, ReviewOutcome, TabScorecard } from './tabGallery'

//   pending           (Orchestrator route) waiting for its review task
//   reviewing         the review is running (AI route: the static checks and two AI passes)
//   awaiting-confirm  passed; the report is shown and the user must confirm to install
//   warn              needs your decision: a first confirm, then a second "Install anyway" that acknowledges the warnings
//   blocked           AI route: a real BLOCK verdict, final, no override or retry. Orchestrator route: stopped, retry allowed
//   failed            the review didn't finish or errored (retry allowed), or it was cancelled
//   installed         installed after the user's confirm (or the Orchestrator route's tests)
export type TabImportState = 'pending' | 'reviewing' | 'awaiting-confirm' | 'warn' | 'blocked' | 'failed' | 'installed'
export type TabImportSource = 'import' | 'gallery' | 'recheck'

// The full report of one AI review, shown before any confirm.
export interface TabReviewReport {
  outcome: ReviewOutcome
  provider?: 'claude' | 'openai' // the AI provider both passes ran on (the user's own account)
  runtime: 'not-available' | 'passed' // "Runtime test: not available on this PC" when no isolated tester exists
  permissions: TabScorecard['permissions'] // from tab.json, in plain words
  version: string
  description?: string
  at: number
}

export interface TabImportView {
  id: string
  name: string
  projectId: string
  taskId: string
  hash: string
  state: TabImportState
  message: string
  createdAt: number
  reviewNotes?: string
  // The AI route (every install path since the Tabs gallery):
  mode?: 'ai'
  tabId?: string
  source?: TabImportSource
  galleryId?: string
  version?: string // the gallery version
  report?: TabReviewReport
  // What the next confirm does: 'install' (passed), 'first' then 'second' (warn: "Install anyway").
  confirmStep?: 'install' | 'first' | 'second'
}

// The renderer's confirm, from the report it showed.
export interface TabConfirmRequest {
  hash: string
  level: 'pass' | 'warn'
  acknowledgeWarnings?: boolean // the second "Install anyway" step of a warn
}

// Share to gallery (maker side): the same two-pass review on the maker's own provider, shown before sharing.
export interface TabShareCheck {
  checkId: string // pass it to share; bound to this exact package hash
  tabId: string
  name: string
  version: string
  hash: string
  report: TabReviewReport
  canShare: boolean // false for a block or a check that didn't finish
  why?: string // plain words when it can't be shared
}
export interface TabShareResult {
  version: string
  listed: boolean
  pagePath: string
}
// One-click Share (Settings › Tabs): the owner's click is the approval. The check, the sign-in and the
// server's rules run quietly; the result is one short line (the detail goes behind a closed Details).
//   published        uploaded (or this exact version was already live: already): url is its page on the site
//   confirm-replace  a version of this tab is already live on the website: ask once, then call again with
//                    replace = liveVersion (the safety guide: publishing over live material asks first)
//   failed           nothing was uploaded; reason is one plain line, details the rest
export type TabPublishResult =
  | { state: 'published'; tabId: string; name: string; version: string; url: string; listed: boolean; already?: boolean }
  | { state: 'confirm-replace'; tabId: string; name: string; version: string; liveVersion: string }
  | { state: 'failed'; tabId: string; name?: string; reason: string; signIn?: boolean; details: string[]; report?: TabReviewReport }
// "Run AI check" on one of your own gallery versions (a web upload waits for it).
export interface TabGalleryAiCheckResult {
  tabId: string
  version: string
  report: TabReviewReport
  uploaded: boolean // the result went to the gallery (a block too); a check that didn't finish never does
  status?: GalleryTabStatus // the version's gallery status after the upload
  why?: string // plain words when nothing was uploaded
}

export type TabPackageResult = { cancelled: true } | { cancelled: false; import: TabImportView }
export type TabExportResult = { cancelled: true } | { cancelled: false; name: string }
export const TAB_IMPORT_TOOL = 'custom_tab_import_review'
export const TAB_IMPORT_FULL_TOOL = `mcp__vibedeck__${TAB_IMPORT_TOOL}`
// Stages a gallery tab or a project ZIP for the compulsory AI review. It can never confirm or install.
export const TAB_INSTALL_TOOL = 'custom_tab_install'
export const TAB_INSTALL_FULL_TOOL = `mcp__vibedeck__${TAB_INSTALL_TOOL}`

// The plain words for a review's overall result (Settings > Tabs).
export const REVIEW_LEVEL_WORDS: Record<ReviewOutcome['level'], string> = {
  pass: 'Safe to install',
  warn: 'Needs your decision',
  block: 'Blocked',
  failed: 'Check didn’t finish'
}
export const RUNTIME_WORDS: Record<TabReviewReport['runtime'], string> = {
  'not-available': 'Runtime test: not available on this PC',
  passed: 'Runtime test: passed'
}
export const BLOCKED_WORDS = 'This tab can’t be installed. There’s no override.'
