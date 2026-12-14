// Evani.commons: the owner's Make new reference (tab 1.5.211) for a column whose OWN locked reference (a first version's,
// in its home's .evani/commons/own/<block>/) was made from its style's earlier preview picture (src/shared/commonsStylePreview.ts
// marks it "Needs new reference"). The owner, 9 Dec 2026, 21:05 UTC in Satoshi's Deep's chat: "I guess we need to reset the
// voxel catalogue and update to the style we are creating here in satoshis deep right". REPO-29: a reference changes only
// by the owner's own action; this is that action, and nothing else can take it:
//   - only his real click in the visible tab (the command's `by` is "owner": Evani.App's own record of the click, never an
//     argument), and only after he answered two questions, each a fresh click of his (two one-time answers below, each for
//     that column, that block and that very lock, good for RENEW_ASK_MS). No agent, the orchestrator, a send, the automatic
//     flow, a tree run or a timer can ask or answer them (src/main/commons/index.ts renewCmd);
//   - the picture comes only from the reference maker's own path (makeReference.ts picture: ChatGPT on the subscription with
//     the style's picture now as its first image input, the content credentials checked, the Voxel palette guard), from the
//     lock's own prompt, which is kept word for word;
//   - the old lock is never overwritten or deleted: its picture is MOVED into replaced/<its sha, 12>/ beside its record
//     and prompt, checked byte for byte, before the new picture takes its place; it stays readable there;
//   - the new record says it replaced that picture, when, by his click (asked twice), on which column, and from which
//     style picture (style_ref, the WK08 now);
//   - a lock on Evani.app is never touched here (only his reference replacement there renews it).
// Rounds scored against the old picture are no longer trusted scores for the new lock (commonsQuality.ts trustedWhy), so
// nothing is sent on them without a fresh trusted review: nothing in REPO-09, REPO-29 or TRUSTED_MODELS is loosened.
//
// No Electron here. Tests: tests/commonsFlow/renewReference.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import { MAKERS, REPLACED_FOLDER, type MakerId, type PictureAnswer } from './makeReference.ts'
import { OWN_PICTURES, OWN_PROMPT, OWN_RECORD, ownLockFolder } from './notice.ts'
import type { PaletteCheck } from './voxelPalette.ts'

// How long each of the two questions waits for his next click.
export const RENEW_ASK_MS = 2 * 60_000
// How soon an answer may come after its question (the safety review's S2, 10 Dec 2026): a click's user activation in the
// tab's frame lasts about 5 s and covers every call made in it, so an answer is taken only once that has run out. Each of
// the three calls is then a click of its own, and no script in the page can chain them from one click. Too soon: the
// question stays open and is said again.
export const RENEW_ANSWER_GAP_MS = 5_500
// Who wrote the new record, and how.
export const RENEWED_BY = 'the owner (Evani.commons Make new reference)'
export const RENEWED_HOW = 'his own click on Make new reference in the visible Evani.commons tab, after answering its two questions'
const MAX_ASKS = 50

const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')
const clip = (s: unknown, max: number): string => {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const isPng = (b: Buffer): boolean => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47

// A folder that is itself, never a link to somewhere else (SAFE-48: nothing is moved or written through a link).
function realDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}
function realFile(p: string): boolean {
  try {
    const st = fs.lstatSync(p)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

// The block's own lock now: its folder, its picture's name and SHA-256, and its prompt's words. null: none.
export function ownLockNow(homeDir: string | null, block: string): { dir: string; name: string; sha256: string; prompt: string } | null {
  const dir = ownLockFolder(homeDir, block)
  if (dir === null || !realDir(dir)) return null
  for (const name of OWN_PICTURES) {
    const file = path.join(dir, name)
    if (!realFile(file)) continue
    let prompt = ''
    try {
      prompt = fs.readFileSync(path.join(dir, OWN_PROMPT), 'utf8').trim()
    } catch {
      prompt = ''
    }
    return { dir, name, sha256: sha256(fs.readFileSync(file)), prompt }
  }
  return null
}

export interface RenewInfo {
  maker: MakerId
  from: string // where the maker saved the picture, inside the project
  at: string
  column: string
  style_ref?: { id: string; sha256: string }
  // Which Voxel standard the picture passed, and how (voxelPalette.ts PaletteCheck; the safety review's S3).
  palette_check?: PaletteCheck
}
export type Renewed = { ok: true; from: string; to: string; backup: string } | { ok: false; why: string }

// The new picture takes the place of the old lock, which is kept. `expect`: the SHA-256 of the lock the owner was asked
// about (anything else there now: nothing changes). `prompt`: the words the picture was made from, which must be the
// lock's own prompt word for word.
export function renewOwnLock(homeDir: string, block: string, picture: Buffer, expect: string, prompt: string, info: RenewInfo): Renewed {
  if (typeof homeDir !== 'string' || homeDir === '' || typeof block !== 'string' || !BLOCK_RE.test(block) || !/^[0-9a-f]{64}$/.test(expect)) return { ok: false, why: 'that is not a lock that can be renewed' }
  const now = ownLockNow(homeDir, block)
  if (now === null) return { ok: false, why: 'it has no own locked reference here any more, so nothing was changed' }
  if (now.sha256 !== expect) return { ok: false, why: `its locked reference changed after you were asked (it is ${now.sha256.slice(0, 12)}… now), so nothing was changed: press Make new reference again` }
  if (now.prompt === '' || now.prompt !== prompt.trim()) return { ok: false, why: 'its prompt changed while the picture was made, so nothing was changed' }
  if (!isPng(picture)) return { ok: false, why: 'the new picture is not a PNG, so nothing was changed' }
  const to = sha256(picture)
  if (to === now.sha256) return { ok: false, why: 'the new picture is the same as the old one, so nothing was changed' }
  const dir = now.dir
  const backupRel = `${REPLACED_FOLDER}/${now.sha256.slice(0, 12)}`
  const backup = path.join(dir, REPLACED_FOLDER, now.sha256.slice(0, 12))
  const stamp = info.at.replace(/[^0-9]/g, '').slice(0, 14)
  // A name in the backup that is free (never over a file there): `name`, else `name` with the time before its ending.
  const freeName = (name: string): string => {
    if (!fs.existsSync(path.join(backup, name))) return name
    const dot = name.lastIndexOf('.')
    const other = `${name.slice(0, dot)}.${stamp}${name.slice(dot)}`
    return fs.existsSync(path.join(backup, other)) ? `${name.slice(0, dot)}.${stamp}-${process.pid}${name.slice(dot)}` : other
  }
  const record = {
    v: 1,
    generator: MAKERS[info.maker].generator,
    source_model: MAKERS[info.maker].source_model,
    made: info.at,
    made_by: RENEWED_BY,
    reference: 'reference.png',
    reference_sha256: to,
    prompt_sha256: sha256(Buffer.from(now.prompt, 'utf8')),
    from: clip(info.from, 300),
    ...(info.style_ref ? { style_ref: { id: clip(info.style_ref.id, 40), sha256: clip(info.style_ref.sha256, 64) } } : {}),
    ...(info.palette_check ? { palette_check: info.palette_check } : {}),
    renewed: { at: info.at, by: 'owner', how: RENEWED_HOW, column: clip(info.column, 120), replaced_sha256: now.sha256, backup: backupRel }
  }
  const tmpPicture = path.join(dir, `.reference.png.${process.pid}.renew.tmp`)
  const tmpRecord = path.join(dir, `.${OWN_RECORD}.${process.pid}.renew.tmp`)
  try {
    if (fs.existsSync(path.join(dir, REPLACED_FOLDER)) && !realDir(path.join(dir, REPLACED_FOLDER))) return { ok: false, why: `its ${REPLACED_FOLDER} folder is a link, so nothing was moved` }
    if (fs.existsSync(backup) && !realDir(backup)) return { ok: false, why: `its backup folder (${backupRel}) is a link, so nothing was moved` }
    fs.mkdirSync(backup, { recursive: true })
    // 1. Copies of the old record and prompt into the backup (the prompt stays in place: it is the lock's prompt still).
    for (const f of [OWN_RECORD, OWN_PROMPT]) if (realFile(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(backup, freeName(f)), fs.constants.COPYFILE_EXCL)
    // 2. The new picture and record, written beside the lock under names readOwnLock never reads: as new files only, so
    // never through a link left there (a leftover from an earlier try, or a link, is taken away first: only that name).
    for (const t of [tmpPicture, tmpRecord]) fs.rmSync(t, { force: true })
    fs.writeFileSync(tmpPicture, picture, { flag: 'wx' })
    fs.writeFileSync(tmpRecord, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' })
    if (sha256(fs.readFileSync(tmpPicture)) !== to) throw new Error('the new picture did not save as it was made')
  } catch (error) {
    for (const t of [tmpPicture, tmpRecord]) fs.rmSync(t, { force: true })
    return { ok: false, why: `nothing was changed: the old lock could not be kept or the new one written (${clip((error as Error)?.message, 160)})` }
  }
  // 3. In one go, with nothing else running in between: the old picture moves into the backup (checked), then the new
  // picture and record take their places.
  const kept = path.join(backup, freeName(now.name))
  try {
    // A rename replaces a file there on Windows: the name must be free (the safety review's N4).
    if (fs.existsSync(kept)) throw new Error(`${path.basename(kept)} is already in ${backupRel}`)
    fs.renameSync(path.join(dir, now.name), kept)
  } catch (error) {
    for (const t of [tmpPicture, tmpRecord]) fs.rmSync(t, { force: true })
    return { ok: false, why: `nothing was changed: the old picture could not be moved aside (${clip((error as Error)?.message, 160)})` }
  }
  if (sha256(fs.readFileSync(kept)) !== now.sha256) {
    // Never: a rename keeps the bytes. Put it back and change nothing.
    fs.renameSync(kept, path.join(dir, now.name))
    for (const t of [tmpPicture, tmpRecord]) fs.rmSync(t, { force: true })
    return { ok: false, why: 'nothing was changed: the old picture did not move aside unchanged' }
  }
  const newPicture = path.join(dir, 'reference.png')
  let pictureIn = false
  try {
    fs.renameSync(tmpPicture, newPicture)
    pictureIn = true
    fs.renameSync(tmpRecord, path.join(dir, OWN_RECORD))
  } catch (error) {
    // The old lock goes back where it was, so the column keeps the reference it had (the safety review's S1, 10 Dec 2026:
    // when the record could not take its place after the new picture did, the new picture stood as the lock with the old
    // record). The new picture first goes back to its temp name, then the old one back to its own; "back in place" is
    // decided by the old picture's SHA-256 where it was, never by a file being there.
    try {
      if (pictureIn && realFile(newPicture) && sha256(fs.readFileSync(newPicture)) === to) fs.renameSync(newPicture, tmpPicture)
    } catch {
      // The new picture can't move aside: the old one stays in the backup (below).
    }
    try {
      if (!fs.existsSync(path.join(dir, now.name))) fs.renameSync(kept, path.join(dir, now.name))
    } catch {
      // It stays readable in the backup.
    }
    let back = false
    try {
      back = realFile(path.join(dir, now.name)) && sha256(fs.readFileSync(path.join(dir, now.name))) === now.sha256
    } catch {
      back = false
    }
    for (const t of [tmpPicture, tmpRecord]) fs.rmSync(t, { force: true })
    return { ok: false, why: `the new reference could not take the old one’s place (${clip((error as Error)?.message, 160)}); the old one is ${back ? 'back in place' : `kept in ${backupRel}, and this column’s lock needs a look before it is used`}` }
  }
  return { ok: true, from: now.sha256, to, backup: backupRel }
}

// ---- The two questions, and the making ----

interface Ask {
  token: string
  step: 1 | 2
  project: string
  column: string
  block: string
  lock: string
  at: number // when the question was given
  until: number
}
export type AskAnswer = { asked: 1 | 2; confirm: string; ready_in: number } | { go: true } | { refused: string } | { soon: string; ready_in: number }
export interface RenewJobView {
  state: 'making' | 'failed' | 'done'
  words: string
  at: string
}
export interface Renewals {
  // The owner's click: no `confirm` asks the first question; the first answer asks the second; the second answer is "go".
  ask(o: { project: string; column: string; block: string; lock: string; confirm?: unknown }): AskAnswer
  // Makes the picture (deps.picture) and puts it in place (renewOwnLock); `done` is told how it ended.
  start(o: { project: string; column: string; block: string; home: string; lock: string; prompt: string; ready?(): string | null; done(r: Renewed & { note?: string; check?: PaletteCheck }): Promise<void> | void }): void
  view(project: string, block: string): RenewJobView | null
  settled(): Promise<void>
}
export interface RenewalDeps {
  now(): number
  random(n: number): Uint8Array
  // The reference maker's picture (makeReference.ts ReferenceMaker.picture, on his click). Left out: none can be made here.
  picture?(project: string, block: string, prompt: string): Promise<PictureAnswer>
  log?(line: string): void
}

export function openRenewals(deps: RenewalDeps): Renewals {
  const asks = new Map<string, Ask>()
  const jobs = new Map<string, RenewJobView & { run: Promise<void> }>()
  const key = (project: string, block: string): string => `${project}\n${block}`
  const iso = (): string => new Date(deps.now()).toISOString()
  const token = (): string => Buffer.from(deps.random(16)).toString('hex')
  const tidy = (): void => {
    const t = deps.now()
    for (const [k, a] of asks) if (a.until <= t) asks.delete(k)
    while (asks.size > MAX_ASKS) asks.delete(asks.keys().next().value as string)
  }
  return {
    ask(o) {
      tidy()
      if (o.confirm === undefined) {
        const a: Ask = { token: token(), step: 1, project: o.project, column: o.column, block: o.block, lock: o.lock, at: deps.now(), until: deps.now() + RENEW_ASK_MS }
        asks.set(a.token, a)
        return { asked: 1, confirm: a.token, ready_in: RENEW_ANSWER_GAP_MS }
      }
      const a = typeof o.confirm === 'string' ? asks.get(o.confirm) : undefined
      const same = a !== undefined && a.project === o.project && a.column === o.column && a.block === o.block && a.lock === o.lock
      // Too soon after its question: not taken, and not used up (his next click, once it has run out, answers it).
      if (a !== undefined && same && deps.now() < a.at + RENEW_ANSWER_GAP_MS) {
        const wait = a.at + RENEW_ANSWER_GAP_MS - deps.now()
        return { soon: `That click came too soon after the question: read it, then click again in ${Math.max(1, Math.ceil(wait / 1000))} s. Nothing was changed`, ready_in: wait }
      }
      // Each answer is used once, whatever it was for.
      if (a !== undefined) asks.delete(a.token)
      if (a === undefined || !same) return { refused: 'That question was answered already, has run out, or was about something else. Nothing was changed: press Make new reference again' }
      if (a.step === 1) {
        const b: Ask = { ...a, token: token(), step: 2, at: deps.now(), until: deps.now() + RENEW_ASK_MS }
        asks.set(b.token, b)
        return { asked: 2, confirm: b.token, ready_in: RENEW_ANSWER_GAP_MS }
      }
      return { go: true }
    },
    start(o) {
      const k = key(o.project, o.block)
      const job: RenewJobView & { run: Promise<void> } = { state: 'making', words: 'Making the new reference with ChatGPT from the style picture now; the old one stays in place until the new one is saved', at: iso(), run: Promise.resolve() }
      jobs.set(k, job)
      deps.log?.(`[commons make new reference] ${o.block}: the owner’s Make new reference on ${o.column}`)
      job.run = (async () => {
        let r: Renewed & { note?: string; check?: PaletteCheck }
        if (!deps.picture) r = { ok: false, why: 'pictures from ChatGPT aren’t available here' }
        else {
          let p: PictureAnswer
          try {
            p = await deps.picture(o.project, o.block, o.prompt)
          } catch (error) {
            p = { ok: false, why: clip((error as Error)?.message, 200) || 'it failed' }
          }
          // Still free to change it now, minutes after his click (Hold all, a column of the block at work)?
          let stop: string | null = null
          try {
            stop = p.ok && o.ready ? o.ready() : null
          } catch (error) {
            stop = clip((error as Error)?.message, 160) || 'it could not be checked'
          }
          r = !p.ok
            ? { ok: false, why: `no new picture was made: ${clip(p.why, 300)}` }
            : stop !== null
              ? { ok: false, why: `the new picture was made (${clip(p.rel, 160)}) but not put in place: ${clip(stop, 240)}` }
              : { ...renewOwnLock(o.home, o.block, p.picture, o.lock, o.prompt, { maker: p.maker, from: p.rel, at: iso(), column: o.column, ...(p.style_ref ? { style_ref: p.style_ref } : {}), ...(p.check ? { palette_check: p.check } : {}) }), ...(p.note ? { note: p.note } : {}), ...(p.check ? { check: p.check } : {}) }
        }
        job.state = r.ok ? 'done' : 'failed'
        job.words = r.ok ? `New reference made (${r.to.slice(0, 12)}…); the one before is kept in ${r.backup}` : `The new reference was not made: ${clip(r.why, 320)}${/needs a look/.test(r.why) ? '' : '. The old one is still the lock'}`
        job.at = iso()
        deps.log?.(`[commons make new reference] ${o.block}: ${job.words}`)
        try {
          await o.done(r)
        } catch (error) {
          deps.log?.(`[commons make new reference] ${o.block}: ${clip((error as Error)?.message, 200)}`)
        }
      })()
    },
    view(project, block) {
      const j = jobs.get(key(project, block))
      return j ? { state: j.state, words: j.words, at: j.at } : null
    },
    settled: async () => {
      await Promise.all([...jobs.values()].map((j) => j.run))
    }
  }
}
