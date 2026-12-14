// The antivirus health check, in plain words (owner's card, 2026-11-09: "Show when antivirus blocks Evani";
// docs/research/codex-robustness-lessons.md, lesson 4). Pure data and words, no Node or React, so the
// Settings card (AntivirusHealthSettings.tsx), the main process (src/main/antivirusHealth.ts) and the tests
// (tests/antivirusHealth.test.mjs) share them.
//
//   - Blocks: Windows Defender's own history, read only. A detection counts only when its file (or the
//     program it stopped) is inside Evani.App's folders; everything else on the PC is ignored.
//   - Dev Drive: whether Windows has a Dev Drive and whether Evani.App's work folder is on it. Evani.App
//     never creates a drive, moves folders or changes Defender; it only uses a Dev Drive the owner made,
//     after his own click, for new work, and switching back is one click.
//   - Mac and Linux: the check says it doesn't apply, and there is no Dev Drive offer.

export type AntivirusPlatform = 'windows' | 'other'

// One Defender action against something of Evani.App's.
export interface AntivirusBlock {
  key: string // stable: the same detection keeps it across checks (the Needs-you note is raised once)
  at: number // when Defender first saw it (ms)
  what: string // the file or program, shortened for display
  path: string // the full path, for the tooltip
  threat: string // Defender's name for it ('' when it gave none)
  action: 'quarantined' | 'removed' | 'blocked' | 'allowed' | 'found'
  folder: string // which of Evani.App's folders, in plain words
}

export interface DevDriveState {
  volumes: string[] // Dev Drives found, e.g. ['D:\\']
  workFolder: string // where Evani.App's builds and test copies go now
  onDevDrive: boolean // workFolder is on one of them
  chosen: string | null // the Dev Drive folder the owner chose (null: the usual folder)
}

export interface AntivirusView {
  platform: AntivirusPlatform
  checkedAt: number | null // null: not checked yet
  checking: boolean
  error: string | null // the check couldn't read Defender (plain words)
  blocks: AntivirusBlock[] // newest first; empty when all is fine
  devDrive: DevDriveState | null // null off Windows, or before the first check
}

export const EMPTY_VIEW: AntivirusView = { platform: 'windows', checkedAt: null, checking: false, error: null, blocks: [], devDrive: null }

export const LOOKBACK_DAYS = 30

const ACTION_WORDS: Record<AntivirusBlock['action'], string> = {
  quarantined: 'moved it to quarantine',
  removed: 'deleted it',
  blocked: 'blocked it',
  allowed: 'found it, then allowed it',
  found: 'flagged it'
}

export const actionWords = (a: AntivirusBlock['action']): string => ACTION_WORDS[a] ?? ACTION_WORDS.found

/** The one-line heading for the blocks part: '' when all is fine (nothing is shown then). */
export function blocksHeadline(v: AntivirusView): string {
  if (v.platform !== 'windows') return ''
  const n = v.blocks.length
  if (!n) return ''
  return n === 1
    ? 'Windows Defender blocked one of Evani.App’s files.'
    : `Windows Defender blocked ${n} of Evani.App’s files.`
}

/** One block in plain words, e.g. "evani-shell.exe in Evani.App’s program folder: Defender moved it to quarantine." */
export function blockLine(b: AntivirusBlock): string {
  return `${b.what} in ${b.folder}: Defender ${actionWords(b.action)}.`
}

/** What it means and what to do, for an owner who isn't technical. */
export const BLOCK_ADVICE =
  'If a part of Evani.App stopped working around that time, this is why. If you trust the file, open Windows Security › Virus & threat protection › Protection history and choose Restore. Evani.App never changes Windows Defender’s settings itself.'

/** The Needs-you note: only when something new was really blocked (null when all is fine). */
export function needsYouNote(blocks: readonly AntivirusBlock[]): { question: string; reason: string; impact: string } | null {
  if (!blocks.length) return null
  const first = blocks[0]
  return {
    question: blocks.length === 1 ? 'Windows Defender blocked one of Evani.App’s files.' : `Windows Defender blocked ${blocks.length} of Evani.App’s files.`,
    reason: `${blockLine(first)}${blocks.length > 1 ? ` And ${blocks.length - 1} more.` : ''}`,
    impact: `${BLOCK_ADVICE} The details are in Settings › Computer & browser › Antivirus.`
  }
}

/** Mac and Linux: what the check says instead. */
export const NOT_WINDOWS_LINE = 'This check is for Windows Defender, so it doesn’t apply on this computer.'

export const HEALTHY_LINE = 'Windows Defender hasn’t blocked any of Evani.App’s files.'

// ---- Dev Drive ----

export const DEV_DRIVE_WHY =
  'A Dev Drive is a part of your disk Windows sets up for code. Windows Defender still checks the files on it, but without holding up each save, so builds, tests and helpers’ copies of a project run noticeably faster.'

/** How to make one: Evani.App can't (it needs administrator rights and free disk space). */
export const DEV_DRIVE_STEPS: readonly string[] = [
  'Open Windows Settings › System › Storage › Advanced storage settings › Disks & volumes.',
  'Choose “Create dev drive” (Windows asks for administrator permission).',
  'Pick “Create new VHD” and give it at least 50 GB, or use free space on a disk.',
  'Come back here: Evani.App finds it by itself and offers to use it.'
]

export type DevDriveOffer = 'none' | 'make-one' | 'use-it' | 'using'

/** Which Dev Drive part to show: none off Windows (or before the first check). */
export function devDriveOffer(v: AntivirusView): DevDriveOffer {
  if (v.platform !== 'windows' || !v.devDrive) return 'none'
  if (v.devDrive.onDevDrive) return v.devDrive.chosen ? 'using' : 'none'
  return v.devDrive.volumes.length ? 'use-it' : 'make-one'
}

/** The folder Evani.App would use on a Dev Drive: <drive>\Evani.App-dev. */
export function devDriveWorkFolder(volume: string): string {
  const root = volume.replace(/[\\/]+$/, '')
  return `${root}\\Evani.App-dev`
}

/** The clear words before the owner's click: what moves and what doesn't. */
export function devDriveMoveWords(folder: string): string {
  return `From now on Evani.App puts its builds, test copies and other bulky work in ${folder}. What is already in the usual folder stays where it is, and your projects don’t move. You can switch back here at any time.`
}

export const SWITCH_BACK_WORDS =
  'New work goes back to the usual folder. Anything already on the Dev Drive stays there until you delete it yourself.'

/** Shorten a long path for display: the file name, or "…\\folder\\file" when there is room. */
export function shortName(p: string, max = 48): string {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  const name = parts[parts.length - 1] ?? p
  if (name.length >= max) return `${name.slice(0, max - 1)}…`
  const parent = parts[parts.length - 2]
  const both = parent ? `${parent}\\${name}` : name
  return both.length <= max ? both : name
}
