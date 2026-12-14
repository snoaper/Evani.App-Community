import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { findCodexRolloutSoon, parseRolloutName } from './codexTranscriptCore'
import { writeFileAtomic } from './atomicWriteCore'

const CONFLICT = 'This account has different history for that conversation. Neither copy was overwritten.'
const CHANGED = 'The conversation changed while it was being transferred. Work stays queued and neither copy was overwritten.'
const CHUNK = 1024 * 1024

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function unchanged(file: string, old?: fs.Stats): boolean {
  const now = fs.lstatSync(file, { throwIfNoEntry: false })
  return !old ? !now : !!now && now.isFile() && now.dev === old.dev && now.ino === old.ino &&
    now.size === old.size && now.mtimeMs === old.mtimeMs && now.ctimeMs === old.ctimeMs
}

async function metadata(file: string): Promise<{ type?: string; payload?: { id?: string; cwd?: string } }> {
  const parts: Buffer[] = []
  let length = 0
  for await (const chunk of fs.createReadStream(file)) {
    const end = chunk.indexOf(10)
    const slice = end < 0 ? chunk : chunk.subarray(0, end)
    length += slice.length
    if (length > 8 * CHUNK) break // Only the session_meta record, never the pictures or turns.
    parts.push(slice)
    if (end >= 0) return JSON.parse(Buffer.concat(parts).toString('utf8'))
  }
  throw Error('The saved Codex conversation has an unreadable session header.')
}

async function* chunks(file: string, length: number): AsyncGenerator<Buffer> {
  if (length === 0) return
  let read = 0
  for await (const bytes of fs.createReadStream(file, { highWaterMark: CHUNK, end: length - 1 })) {
    read += bytes.length
    yield bytes
  }
  if (read !== length) throw Error(CHANGED)
}

async function fingerprint(file: string, length: number): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of chunks(file, length)) hash.update(bytes)
  return hash.digest('hex')
}

// Transfer just the selected conversation. Large image-rich threads are streamed, with
// bounded memory. A target must be an identical checkpoint or a strict prefix of the source.
export async function copyCodexConversation(o: {
  fromHome: string; toHome: string; projectPath: string; threadId: string; startedAt: number
  current?: () => boolean
}): Promise<string> {
  const file = await findCodexRolloutSoon({ home: o.fromHome, projectPath: o.projectPath, threadId: o.threadId, startedAt: o.startedAt })
  if (!file || parseRolloutName(path.basename(file))?.threadId !== o.threadId) throw Error('The saved Codex conversation is unavailable. Work stays queued; no fresh conversation was substituted.')
  const root = fs.realpathSync(path.join(o.fromHome, 'sessions')), real = fs.realpathSync(file)
  const source = fs.lstatSync(file)
  if (!source.isFile() || !within(fs.realpathSync(o.fromHome), root) || !within(root, real)) throw Error('The saved Codex conversation cannot be transferred safely.')
  const first = await metadata(real)
  const canonical = (p: string) => {
    const absolute = path.resolve(p)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }
  if (first?.type !== 'session_meta' || first.payload?.id !== o.threadId || !first.payload?.cwd ||
      canonical(first.payload.cwd) !== canonical(o.projectPath)) throw Error('The saved conversation belongs to another thread or project.')
  if (o.current && !o.current()) throw Error(CHANGED)

  // Resolve each account-relative folder before creating anything below it. Don't follow
  // a pre-existing redirect out of the selected account or replace a target symlink.
  fs.mkdirSync(o.toHome, { recursive: true })
  const home = fs.realpathSync(o.toHome)
  let parent = home
  for (const dir of ['sessions', ...path.relative(root, path.dirname(real)).split(path.sep).filter(Boolean)]) {
    const child = path.join(parent, dir)
    if (!fs.existsSync(child)) fs.mkdirSync(child)
    if (fs.lstatSync(child).isSymbolicLink() || !within(home, fs.realpathSync(child))) throw Error('The target conversation path is outside its account.')
    parent = child
  }
  const target = path.join(parent, path.basename(real))
  const previous = fs.lstatSync(target, { throwIfNoEntry: false })
  if (previous && !previous.isFile()) throw Error('The target conversation path is outside its account.')
  const stillWanted = () => (!o.current || o.current()) && fs.realpathSync(parent) === parent &&
    unchanged(real, source) && unchanged(target, previous)
  if (previous) {
    if (previous.size > source.size) throw Error(CONFLICT)
    const [existing, prefix] = await Promise.all([fingerprint(target, previous.size), fingerprint(real, previous.size)])
    if (existing !== prefix) throw Error(CONFLICT)
    if (!stillWanted()) throw Error(CHANGED)
    if (source.size === previous.size) return target
  }
  if (!stillWanted()) throw Error(CHANGED)
  const copied = await writeFileAtomic(target, { bytes: source.size, chunks: chunks(real, source.size) }, { stillWanted })
  if (!copied) throw Error(CHANGED)
  return target
}
