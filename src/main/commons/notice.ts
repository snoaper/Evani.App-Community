// Evani.commons: what the flow tells the orchestrator, and a block's own reference picture and prompt.
//
// Before 24 Nov 2026 the flow's notices (a blocked column's one sentence, the heartbeat's news, a tree run's end) were
// only a line in the chat's view (chat.postNotice): the log said "The orchestrator was told once", and Evani.Dev's
// orchestrator never read them (columns 69 and 80). Now each notice is an automatic message in the block-home project's
// orchestrator chat, headed as the Evani.commons tab's (tabNoticeLead, Bible TOOL-26), the way the tab's own
// evani.notify reaches it. The message says what clears the block, where Evani.App knows it.
//
// A block Evani.app has nothing of (a first version) needs a reference picture and a prompt of its own before any run
// can start (sync.ts lockOf). The flow reads them from one folder in the block's home, OWN_FOLDER/<asset>@<style>:
// `reference.png` (or .jpg, .webp) and `prompt.txt`, and who made the picture from `reference.json` (OWN_RECORD:
// { generator, made, reference_sha256 }), named only when that record is of this very picture. The owner's Go or Retry
// makes all three when they are missing (makeReference.ts); the orchestrator may make them too, when asked.
// A block's folder under its own id comes first; when it has none, the folder under another id of the same block
// (blockId.ts: the engine's short material key) is that block's too (25 Nov 2026, column 108: its reference was made
// under the short id, and the column moved to the canonical one keeps the same locked picture and words).
//
// No Electron here.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import { tabNoticeLead } from '../../shared/bible/tools.ts'
import { formsOf, readBlockForms, type BlockForms } from './blockId.ts'
import type { RepairNotice } from './repair.ts'
import type { OwnLock } from './sync.ts'

export const OWN_FOLDER = ['.evani', 'commons', 'own'] as const
export const OWN_PICTURES = ['reference.png', 'reference.jpg', 'reference.webp'] as const
export const OWN_PROMPT = 'prompt.txt'
export const OWN_RECORD = 'reference.json'
const MAX_OWN_PICTURE = 32 * 1024 * 1024
const MAX_OWN_PROMPT = 8000
// The tab's name, as the notice's head gives it.
export const COMMONS_TAB_NAME = 'Evani.commons'

const clip = (s: string, max: number): string => {
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const numberOf = (column: string): string => column.slice(column.lastIndexOf(':') + 1)

// Where a block's own reference picture and prompt go, under its home's folder.
export function ownFolderOf(homeDir: string, block: string): string {
  return path.join(homeDir, ...OWN_FOLDER, block)
}

// A block's own reference picture and prompt, or null when either is missing, empty, too big or not a picture.
export function readOwnLock(homeDir: string | null, block: string): OwnLock | null {
  if (typeof homeDir !== 'string' || homeDir === '' || typeof block !== 'string' || !BLOCK_RE.test(block)) return null
  // Its own id first, then the block's other ids (the folder a reference was made in before its column moved).
  for (const id of [block, ...formsOf(readBlockForms(homeDir), block).filter((f) => f !== block)]) {
    const lock = BLOCK_RE.test(id) ? readOwnLockIn(ownFolderOf(homeDir, id)) : null
    if (lock !== null) return lock
  }
  return null
}
// The block's own folder whose lock readOwnLock reads (its own id first, then its other ids), or null.
export function ownLockFolder(homeDir: string | null, block: string): string | null {
  if (typeof homeDir !== 'string' || homeDir === '' || typeof block !== 'string' || !BLOCK_RE.test(block)) return null
  for (const id of [block, ...formsOf(readBlockForms(homeDir), block).filter((f) => f !== block)]) {
    if (BLOCK_RE.test(id) && readOwnLockIn(ownFolderOf(homeDir, id)) !== null) return ownFolderOf(homeDir, id)
  }
  return null
}
// ownLockFolder off the main thread (10 Dec 2026, the board read's freeze: state() asked it of every column with blocking
// reads of each prompt and whole picture). The same folder by the same tests as readOwnLockIn: a prompt of 1 to
// MAX_OWN_PROMPT characters and a picture within its size limit, told a picture by its first bytes only (all isPicture
// reads). `forms`: the project's block forms, read once by the caller for all its blocks.
export async function ownLockFolderAsync(homeDir: string | null, block: string, forms: BlockForms): Promise<string | null> {
  if (typeof homeDir !== 'string' || homeDir === '' || typeof block !== 'string' || !BLOCK_RE.test(block)) return null
  for (const id of [block, ...formsOf(forms, block).filter((f) => f !== block)]) {
    if (BLOCK_RE.test(id) && (await hasOwnLockIn(ownFolderOf(homeDir, id)))) return ownFolderOf(homeDir, id)
  }
  return null
}
async function hasOwnLockIn(dir: string): Promise<boolean> {
  const sizeOf = async (file: string, max: number): Promise<number | null> => {
    try {
      const st = await fs.promises.stat(path.join(dir, file))
      return st.isFile() && st.size > 0 && st.size <= max ? st.size : null
    } catch {
      return null
    }
  }
  if ((await sizeOf(OWN_PROMPT, MAX_OWN_PROMPT * 4)) === null) return false
  let prompt: string
  try {
    prompt = (await fs.promises.readFile(path.join(dir, OWN_PROMPT), 'utf8')).trim()
  } catch {
    return false
  }
  if (prompt === '' || prompt.length > MAX_OWN_PROMPT) return false
  for (const name of OWN_PICTURES) {
    const size = await sizeOf(name, MAX_OWN_PICTURE)
    if (size === null) continue
    let head: Buffer
    try {
      const fh = await fs.promises.open(path.join(dir, name), 'r')
      try {
        const b = Buffer.alloc(Math.min(16, size))
        const { bytesRead } = await fh.read(b, 0, b.length, 0)
        head = b.subarray(0, bytesRead)
      } finally {
        await fh.close()
      }
    } catch {
      continue
    }
    if (isPicture(head)) return true
  }
  return false
}
function readOwnLockIn(dir: string): OwnLock | null {
  const read = (file: string, max: number): Buffer | null => {
    try {
      const st = fs.statSync(path.join(dir, file))
      return st.isFile() && st.size > 0 && st.size <= max ? fs.readFileSync(path.join(dir, file)) : null
    } catch {
      return null
    }
  }
  const promptBytes = read(OWN_PROMPT, MAX_OWN_PROMPT * 4)
  const prompt = promptBytes === null ? '' : promptBytes.toString('utf8').trim()
  if (prompt === '' || prompt.length > MAX_OWN_PROMPT) return null
  for (const name of OWN_PICTURES) {
    const reference = read(name, MAX_OWN_PICTURE)
    if (reference === null || !isPicture(reference)) continue
    return { reference, ext: name.slice(name.lastIndexOf('.') + 1), prompt, ...makerOf(read(OWN_RECORD, 64 * 1024), reference) }
  }
  return null
}
// Who made the picture, from its record: only a record of this very picture (its SHA-256) names a maker, so a picture
// swapped in later names none (and is never sent with a made-up one: handin.ts referenceOf).
function makerOf(raw: Buffer | null, picture: Buffer): { generator?: string; made?: string } {
  if (raw === null) return {}
  let r: unknown
  try {
    r = JSON.parse(raw.toString('utf8'))
  } catch {
    return {}
  }
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return {}
  const o = r as Record<string, unknown>
  if (typeof o.reference_sha256 !== 'string' || o.reference_sha256.toLowerCase() !== crypto.createHash('sha256').update(picture).digest('hex')) return {}
  const generator = typeof o.generator === 'string' ? clip(o.generator, 120) : ''
  if (generator === '') return {}
  const made = typeof o.made === 'string' ? clip(o.made, 40) : ''
  return { generator, ...(made !== '' ? { made } : {}) }
}
function isPicture(b: Buffer): boolean {
  const png = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
  const jpg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
  const webp = b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'
  return png || jpg || webp
}

// What clears a block, for the orchestrator (technical words are fine here: the card keeps its own plain line).
function nextStepOf(n: RepairNotice, homeDir: string | null): string {
  if (n.code === 'no-reference' && n.block) {
    const where = homeDir ? ownFolderOf(homeDir, n.block) : `${OWN_FOLDER.join('/')}/${n.block} in the block’s home`
    return ` What clears it: the block needs its own reference picture and prompt (nothing is online to lock on). The owner’s Retry (or Go) on the column has Evani.App make them the way the old tab did (with ChatGPT; a new Community item takes only the image generator’s untouched PNG with its content credentials) and then start it; when it can’t make one, the column says why. When the owner asks you to make them yourself, save the picture ChatGPT made (generate_image), untouched, as reference.png (never a JPEG, a screenshot or a copy: those carry no content credentials, and the first version could never be sent) and the prompt as prompt.txt in ${where}, with ${OWN_RECORD} naming truthfully who made the picture ({"generator": "<its maker>", "made": "<ISO time>", "reference_sha256": "<the picture’s SHA-256>"}; without it the first version can’t be sent); then the owner’s Retry on the column starts it, and its first version goes to Evani.app with them for his approval.`
  }
  if (n.code === 'conflict') {
    // The engine's own clash (its words name the files). Since 24 Nov 2026 a clash with a block's live version builds on
    // this PC's own copy with live as the bar, and a composite's part that clashes waits on the part's column (sync.ts),
    // so this is a block from before that, or a fold of a round the engine refused. Not "--over-local is missing": that
    // is its own code now (25 Nov 2026, columns 78, 80 and 100).
    return ' What clears it: the engine refused it because this PC’s checkout has its own differing copy of the files named. The owner’s Retry on the column runs the step again: on today’s Evani.App a clash with Evani.app’s live version no longer blocks (the round builds on this PC’s copy, with the live version as the bar), and a block it is built from that clashes is waited on in its own column. If the engine refuses it again, which copy to keep is the owner’s decision.'
  }
  if (n.code === 'over-local-missing') {
    // The engine answered `commons fold --package … --explain` (or `--over-local`) as an engine without the option does:
    // it named the option as unknown, or ignored it and tried a plain fold (sync.ts overLocalMissing).
    return ' What clears it: a round built on this PC’s own copy did not beat Evani.app’s live version, and this PC’s engine answered as one without the option that takes the live version over its copy (cargo xtask commons fold --package <folder> --server-score <x> --explain --json must answer {"ok":true,"proof":{"explain":true,…}}; this one named the option as unknown or tried a plain fold). It needs that engine in the block’s home, or the owner’s choice of which copy to keep.'
  }
  if (n.code === 'over-local-refused') {
    return ' What clears it: a round built on this PC’s own copy did not beat Evani.app’s live version, and the engine refused to take the live version over that copy (its words say why). Which copy to keep is the owner’s decision; his Go on the column builds on this PC’s copy again.'
  }
  if (n.code === 'shared-file') {
    return ' What clears it: a round built on this PC’s own copy did not beat Evani.app’s live version, and the files that differ are shared with the blocks named, so Evani.App did not take the live version over them by itself (cargo xtask commons fold --package … --over-local --shared would). Which copy to keep is the owner’s decision; his Go on the column builds on this PC’s copy again.'
  }
  if (n.code === 'kept-local') {
    // The engine's pack or submission refused a kept copy (Bible TOOL-39): it is this PC's own, never sent.
    return ' What clears it: the engine refused to pack or send a copy this PC kept over Evani.app’s live version (cargo xtask commons keep-local), which is never sent. A new round built on it is sent once it beats the live version; the owner’s Go on the column makes one.'
  }
  if (n.code === 'owner-rejected') {
    // The owner's Reject on Evani.app's approval page (2026-11-26): told to whoever sent the round, with his reason.
    return ' What it means: the round is never sent again, and the website’s live version is unchanged. Nothing starts by itself. Pass his reason on to the owner plainly if he asks. When he wants another try, his Run again on the column sets up a new round as a draft; its Go starts it, with his reason at the top of the author’s brief and fix list, and the reviewer judges whether it was answered. The new round never builds on the turned-down one while Evani.app has a live version to take.'
  }
  if (n.code === 'local-uncommitted') {
    return ' What clears it: a round built on this PC’s own copy did not beat Evani.app’s live version, but files of that copy have uncommitted changes in the main checkout, so the live version was not taken over them. Once they are committed or dropped, the owner’s Go on the column runs it again.'
  }
  return ''
}

// The message for the orchestrator (`text`, what its session reads) and the chat's line for it (`shown`).
// "(not new: a block from 24 Nov, 16:03 UTC) ", or nothing when the time can't be read.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function lateOf(since: string): string {
  const t = new Date(since)
  if (!Number.isFinite(t.getTime())) return ''
  const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`
  return `(not new: a block from ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}, ${hm} UTC) `
}
export function noticeMessage(n: RepairNotice, homeDir: string | null = null): { text: string; shown: string } {
  const where = `${n.column ? `column ${numberOf(n.column)}` : ''}${n.block ? `${n.column ? ' ' : ''}(${n.block})` : ''}`
  // A block told late (after a restart, or once a usage pause let it through) says when it came: never read as new.
  const late = n.since ? lateOf(n.since) : ''
  const said = clip(`${where ? `${where}: ` : ''}${late}${n.words}`, 900)
  const next = nextStepOf(n, homeDir)
  return { text: `${tabNoticeLead(COMMONS_TAB_NAME)} ${said}${next}`, shown: clip(`Notice from Evani.commons: ${said}`, 400) }
}
