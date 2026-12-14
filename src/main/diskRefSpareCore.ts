// Is a reference picture inside a working copy that is being removed only a spare copy? (No Electron.)
//
// The rule is SAFE-49 (see it; src/shared/diskRetention.ts isReferencePath says what a reference picture is). Here,
// a reference picture inside a copy goes with the copy only when BOTH are proven, read from the bytes, never assumed:
//   1. proof one: in that copy, git has it on its list and its bytes are still what git has for it (the blob in
//      that copy's index; for a leftover git no longer has an entry for, the blob at the same path in the main
//      version: the content is exactly what git saved there);
//   2. an identical copy is kept where clean-up never removes it: the project's main checkout at its current commit
//      holds the same path, with the same blob in that commit and the same bytes on disk (no link, inside the project).
// Anything missing (not tracked, changed, a different or missing kept copy, can't be read) keeps the picture, with why.
// Tests: tests/diskRefKept.test.mjs (temp repositories only).

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { isReferencePath } from '../shared/diskRetention'
import { sizeKey } from './diskFastScanCore'

type GitRun = (cwd: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string }>

export const SPARE_WHY = {
  untracked: 'not saved in git in that copy',
  changed: 'changed in that copy',
  notInMain: 'not saved in the main version',
  differs: 'the main version’s picture is different',
  mainMissing: 'the project folder’s own copy is missing or different',
  unread: 'couldn’t be read'
} as const

// What the look found: `spare` (each picture's key, with the SHA-256 of the bytes proven, so the remover can read it
// once more right before it goes), and `kept` (each other reference picture, relative to the folder, with why).
export interface SpareLook {
  spare: Map<string, string>
  kept: Map<string, string>
}

// Git's object id for these bytes: SHA-1 (40 hex) or SHA-256 (64 hex), as the repository uses.
export function blobId(bytes: Buffer, hexLength: number): string {
  const h = crypto.createHash(hexLength === 64 ? 'sha256' : 'sha1')
  h.update(`blob ${bytes.length}\0`)
  h.update(bytes)
  return h.digest('hex')
}
const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')

// A regular file's bytes (never through a link), or null.
function readPlain(abs: string): Buffer | null {
  try {
    const st = fs.lstatSync(abs)
    if (!st.isFile()) return null
    return fs.readFileSync(abs)
  } catch {
    return null
  }
}

const safeRel = (rel: string): boolean => !!rel && !path.isAbsolute(rel) && !rel.split('/').some((p) => !p || p === '.' || p === '..')

// The blob each path has in `commit` (the main version), asked in the project folder. Paths with no entry are absent.
export async function blobsAt(realRoot: string, commit: string, rels: readonly string[], git: GitRun): Promise<Map<string, string> | null> {
  const out = new Map<string, string>()
  for (let i = 0; i < rels.length; i += 100) {
    const part = rels.slice(i, i + 100)
    const r = await git(realRoot, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...part], 60_000)
    if (r.code !== 0) return null
    for (const rec of r.stdout.split('\0')) {
      const m = /^(\d{6}) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(rec)
      if (m && (m[1] === '100644' || m[1] === '100755')) out.set(m[3], m[2])
    }
  }
  return out
}

// Proof 2 and the bytes for one picture at `abs` (`rel` inside its folder); `own`: the blob git tracks it as in that
// copy (null: a leftover with no git entry). The SHA-256 of its bytes when it is a spare copy, else why it stays.
function proveOne(abs: string, rel: string, own: string | null, main: Map<string, string>, realRoot: string): { sha: string } | { why: string } {
  const bytes = readPlain(abs)
  if (!bytes) return { why: SPARE_WHY.unread }
  const inMain = main.get(rel)
  const id = blobId(bytes, (own ?? inMain ?? '').length === 64 ? 64 : 40)
  if (own !== null && id !== own) return { why: SPARE_WHY.changed }
  if (!inMain) return { why: SPARE_WHY.notInMain }
  if (id !== inMain) return { why: own === null ? SPARE_WHY.notInMain : SPARE_WHY.differs }
  const mainFile = path.join(realRoot, ...rel.split('/'))
  try {
    const real = fs.realpathSync.native(mainFile)
    if (!sizeKey(real).startsWith(sizeKey(realRoot) + (process.platform === 'win32' ? '\\' : '/'))) return { why: SPARE_WHY.mainMissing }
  } catch {
    return { why: SPARE_WHY.mainMissing }
  }
  const kept = readPlain(mainFile)
  if (!kept || !kept.equals(bytes)) return { why: SPARE_WHY.mainMissing }
  return { sha: sha256(bytes) }
}

// The reference pictures git tracks in a working copy (`dir`: the copy, or the copy moved aside while its `.git` file
// still names its entry), each proven spare or not. Untracked ones are not listed here: they are never spare.
export async function spareInCopy(dir: string, realRoot: string, mainHead: string, git: GitRun): Promise<SpareLook> {
  const look: SpareLook = { spare: new Map(), kept: new Map() }
  const r = await git(dir, ['ls-files', '-s', '-z'], 60_000)
  if (r.code !== 0 || !mainHead) return look
  const tracked = new Map<string, string>()
  for (const rec of r.stdout.split('\0')) {
    const m = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t(.+)$/s.exec(rec)
    if (!m || m[3] !== '0' || (m[1] !== '100644' && m[1] !== '100755')) continue
    if (safeRel(m[4]) && isReferencePath(m[4])) tracked.set(m[4], m[2])
  }
  if (!tracked.size) return look
  const main = await blobsAt(realRoot, mainHead, [...tracked.keys()], git)
  for (const [rel, own] of tracked) {
    const p = main ? proveOne(path.join(dir, ...rel.split('/')), rel, own, main, realRoot) : { why: SPARE_WHY.unread }
    if ('sha' in p) look.spare.set(sizeKey(path.join(dir, ...rel.split('/'))), p.sha)
    else look.kept.set(rel, p.why)
  }
  return look
}

// The same for a folder git no longer has an entry for (a leftover, or a kept-reference place): `files` are its
// pictures (diskCopiesCore.ts referencesOnly). With no git index left, proof 1 is the bytes being exactly the blob the
// main version saved at the same path.
export async function spareInLeftover(dir: string, files: readonly string[], realRoot: string, mainHead: string, git: GitRun): Promise<SpareLook> {
  const look: SpareLook = { spare: new Map(), kept: new Map() }
  const rels = files.map((f) => path.relative(dir, f).split(path.sep).join('/'))
  const ok = rels.filter(safeRel)
  for (const rel of rels) if (!safeRel(rel)) look.kept.set(rel, SPARE_WHY.unread)
  const main = mainHead && ok.length ? await blobsAt(realRoot, mainHead, ok, git) : null
  for (const rel of ok) {
    const p = main ? proveOne(path.join(dir, ...rel.split('/')), rel, null, main, realRoot) : { why: SPARE_WHY.unread }
    if ('sha' in p) look.spare.set(sizeKey(path.join(dir, ...rel.split('/'))), p.sha)
    else look.kept.set(rel, p.why)
  }
  return look
}

// The remover's last word on one picture (diskScanCore.ts removeNoFollow): proven spare, and its bytes still the same.
export function stillSpare(spare: ReadonlyMap<string, string> | undefined, abs: string): boolean {
  const want = spare?.get(sizeKey(abs))
  if (!want) return false
  const bytes = readPlain(abs)
  return !!bytes && sha256(bytes) === want
}
