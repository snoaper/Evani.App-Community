// "What you're reviewing" (see src/shared/assetBrief.ts), main-process side:
// finds the thread that wrote an asset (assetBriefCore.ts), or its git history
// when there's none (read-only), and asks a cheap model for a plain-language
// note, with a small picture of the asset when there is one.
//
// Lazy: a note is only written when the UI asks for it (an asset opened for
// review, or the first few items of the Review queue). Each is cached in
// userData/asset-briefs.json by project, path and content hash, so a file is
// described once per version. `force` writes it again (the ↻ button).

import { gitText } from './boundedRunCore'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, nativeImage } from 'electron'
import { briefKey, findPair, type AssetBrief, type BriefRequest } from '../shared/assetBrief'
import { ASSET_KINDS, assetKind, extOf } from '../shared/viewer'
import { accountOf, knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import { checkRelPath, resolveInProject } from './assetGuard'
import { briefArgs, briefInput, buildBriefPrompt, findOrigin, originContext, parseBrief, runStats, streamResult, type BriefFacts } from './assetBriefCore'
import { runModel } from './runModel'
import { findProject } from './store'

// Sonnet 5.5 at low effort. Compared with Haiku 4.5 on real Gauntlet assets
// (scripts/asset-brief-sample.mjs), it named the work the way you'd know it,
// kept to the word limits and never gave checks that contradicted each other;
// Haiku sometimes did. About 2 cents a note against under 1, in the same time.
export const BRIEF_MODEL = 'claude-sonnet-5-5'
export const BRIEF_EFFORT = 'low'
const TIMEOUT_MS = 90_000
const MAX_IMAGE = 2 * 1024 * 1024 // base64 characters of the picture sent from the UI
const IMAGE_SIDE = 768
const PER_PROJECT = 3000 // notes kept per project
const REVIEWABLE = new Set(Object.keys(ASSET_KINDS))

// ---- Cache (userData/asset-briefs.json): project id -> briefKey -> note ----

type Stored = AssetBrief & { file: { mtimeMs: number; size: number } }
let cache: Record<string, Record<string, Stored>> | null = null
const cacheFile = () => path.join(app.getPath('userData'), 'asset-briefs.json')

function loadCache(): Record<string, Record<string, Stored>> {
  if (!cache) {
    try {
      cache = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'))
    } catch {
      cache = {}
    }
  }
  return cache!
}

let saveTimer: NodeJS.Timeout | null = null
function saveCache(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      fs.mkdirSync(path.dirname(cacheFile()), { recursive: true })
      fs.writeFileSync(cacheFile(), JSON.stringify(loadCache()))
    } catch {
      // Kept in memory; written next time.
    }
  }, 500)
}

function store(projectId: string, brief: Stored): void {
  const all = loadCache()
  const mine = (all[projectId] ??= {})
  // One note per file: the old version's goes.
  for (const [key, b] of Object.entries(mine)) if (b.path === brief.path) delete mine[key]
  mine[briefKey(brief.path, brief.hash)] = brief
  const keys = Object.keys(mine)
  if (keys.length > PER_PROJECT) for (const key of keys.slice(0, keys.length - PER_PROJECT)) delete mine[key]
  saveCache()
}

const strip = ({ file: _, ...b }: Stored): AssetBrief => b

// ---- Content hashes ----

const hashes = new Map<string, string>() // full path + mtime + size -> sha256

function hashFile(full: string, mtimeMs: number, size: number): Promise<string> {
  const key = `${full}\n${mtimeMs}\n${size}`
  const known = hashes.get(key)
  if (known) return Promise.resolve(known)
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(full)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => {
        const digest = hash.digest('hex')
        if (hashes.size > 5000) hashes.clear()
        hashes.set(key, digest)
        resolve(digest)
      })
  })
}

// The cached note for this version of the file, if there is one. An unchanged
// modified time and size count as the same content (no need to read it).
async function cachedFor(projectId: string, rel: string, full: string, st: fs.Stats): Promise<{ brief?: Stored; hash: string }> {
  const mine = loadCache()[projectId] ?? {}
  const prev = Object.values(mine).find((b) => b.path === rel)
  if (prev && prev.file.mtimeMs === st.mtimeMs && prev.file.size === st.size && mine[briefKey(rel, prev.hash)] === prev) return { brief: prev, hash: prev.hash }
  const hash = await hashFile(full, st.mtimeMs, st.size)
  const hit = mine[briefKey(rel, hash)]
  return { brief: hit, hash }
}

// ---- Where the project's transcripts are ----

function transcriptDirs(project: { path: string; accountId?: string }): string[] {
  const own = accountOf(project)
  const slug = projectSlug(project.path)
  const dirs: string[] = []
  for (const account of [own, ...knownAccounts().filter((a) => a !== own)]) {
    const root = projectsDirFor(account)
    dirs.push(path.join(root, slug))
    // Claude Code worktrees of the project: <slug>--claude-worktrees-<name>.
    try {
      for (const name of fs.readdirSync(root)) if (name.startsWith(`${slug}--claude-worktrees-`)) dirs.push(path.join(root, name))
    } catch {
      // No projects folder for this account.
    }
  }
  return dirs.filter((d) => fs.existsSync(d))
}

// ---- Git (read-only) ----

// At most 30 seconds and a few MB of output (boundedRunCore.ts).
function git(cwd: string, args: string[]): Promise<string> {
  return gitText(cwd, args, { pre: ['-c', 'core.quotePath=false'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBytes: 4 * 1024 * 1024 })
}

async function gitFacts(folder: string, rel: string): Promise<{ flag?: 'new' | 'changed'; commits: { hash: string; subject: string; time: number }[] }> {
  const commits: { hash: string; subject: string; time: number }[] = []
  let flag: 'new' | 'changed' | undefined
  try {
    const status = await git(folder, ['status', '--porcelain=v1', '--', rel])
    const letters = status.slice(0, 2)
    if (letters.includes('?') || letters.includes('A')) flag = 'new'
    else if (letters.trim()) flag = 'changed'
    const log = await git(folder, ['log', '-n', '3', '--format=%H%x1f%ct%x1f%s', '--', rel])
    for (const line of log.split('\n')) {
      const [hash, ct, subject] = line.split('\x1f')
      if (hash && ct) commits.push({ hash, subject: subject ?? '', time: Number(ct) * 1000 })
    }
  } catch {
    // Not a repository, or no commits.
  }
  return { flag, commits }
}

// ---- The picture ----

const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff

// From the UI (any image it could show, or a view of a model), else the file
// itself for PNG and JPEG, which Electron can read here.
function pictureOf(full: string, ext: string, fromUi?: string): { data?: string; width?: number; height?: number } {
  if (typeof fromUi === 'string' && fromUi.length <= MAX_IMAGE) {
    try {
      if (isJpeg(Buffer.from(fromUi.slice(0, 16), 'base64'))) return { data: fromUi }
    } catch {
      // Not base64.
    }
  }
  if (!['png', 'jpg', 'jpeg'].includes(ext)) return {}
  try {
    const image = nativeImage.createFromPath(full)
    if (image.isEmpty()) return {}
    const { width, height } = image.getSize()
    const scale = Math.min(1, IMAGE_SIDE / Math.max(width, height))
    const small = scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' }) : image
    return { data: small.toJPEG(80).toString('base64'), width, height }
  } catch {
    return {}
  }
}

const KIND_WORDS: Record<string, string> = { model: '3D model', texture: 'image', environment: 'HDR lighting image (a 360° picture used to light 3D scenes)', source: 'Blender file' }

// ---- Writing a note ----

let queue: Promise<unknown> = Promise.resolve() // one at a time
const running = new Map<string, Promise<AssetBrief>>()

export async function getBrief(projectId: string, req: BriefRequest): Promise<AssetBrief> {
  const project = findProject(projectId)
  const rel = checkRelPath(String(req?.path ?? ''), REVIEWABLE)
  // Inside the project for real (no symlink or junction out of it).
  const { full: real } = await resolveInProject(project.path, rel)
  const st = await fs.promises.stat(real)
  const { brief, hash } = await cachedFor(project.id, rel, real, st)
  if (brief && !req.force) return strip(brief)
  const key = `${project.id}\n${briefKey(rel, hash)}`
  const busy = running.get(key)
  if (busy) return busy
  const run = queue.then(() => writeBrief(project, rel, real, st, hash, req))
  queue = run.catch(() => {})
  running.set(key, run)
  try {
    return await run
  } finally {
    running.delete(key)
  }
}

async function writeBrief(project: { id: string; name: string; path: string; accountId?: string }, rel: string, real: string, st: fs.Stats, hash: string, req: BriefRequest): Promise<AssetBrief> {
  // The path as the project names it (transcripts use that, not the real path).
  const full = path.resolve(project.path, ...rel.split('/'))
  const ext = extOf(rel)
  const kind = assetKind(rel) ?? 'texture'

  const origin = await findOrigin(transcriptDirs(project), full, st.mtimeMs, project.path).catch(() => null)
  const context = origin ? await originContext(origin, full).catch(() => null) : null
  const facts = await gitFacts(project.path, rel)

  // A before/after counterpart in the same folder (or a before/after folder beside it).
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  const siblings: string[] = []
  const list = async (d: string) => {
    for (const n of await fs.promises.readdir(path.join(project.path, ...(d ? d.split('/') : []))).catch(() => [] as string[])) siblings.push(d ? `${d}/${n}` : n)
  }
  await list(dir)
  const last = dir.split('/').pop()?.toLowerCase()
  if (last === 'before' || last === 'after') await list(`${dir.slice(0, dir.length - last.length)}${last === 'before' ? 'after' : 'before'}`)
  const pair = findPair(rel, siblings.filter((p) => assetKind(p)))

  const picture = pictureOf(real, ext, req.image)
  const when = (ms: number) => (ms ? new Date(ms).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown')
  const input: BriefFacts = {
    project: project.name,
    path: rel,
    kind: KIND_WORDS[kind] ?? 'file',
    size: st.size,
    width: req.width || picture.width,
    height: req.height || picture.height,
    git: facts.flag,
    pair: pair ? { path: pair.side === 'before' ? pair.after : pair.before, side: pair.side } : undefined,
    origin: origin && context ? { how: origin.how, tool: origin.tool, at: when(origin.time), ...context } : undefined,
    commits: origin && context ? undefined : facts.commits.map((c) => ({ subject: c.subject, at: when(c.time) })),
    hasImage: !!picture.data
  }
  const prompt = buildBriefPrompt(input)

  const settings = path.join(app.getPath('userData'), 'asset-brief-settings.json')
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ alwaysThinkingEnabled: false }))
  const started = Date.now()
  const out = await runModel({
    kind: 'Asset brief',
    args: briefArgs(BRIEF_MODEL, settings, BRIEF_EFFORT),
    cwd: project.path,
    timeoutMs: TIMEOUT_MS,
    input: briefInput(prompt, picture.data),
    projectId: project.id,
    images: !!picture.data
  })
  const result = streamResult(out)
  if (result.is_error) throw new Error(String(result.result || 'Claude reported an error').slice(0, 300))
  const known = !!origin && origin.how !== 'mentioned'
  const parsed = parseBrief(String(result.result ?? ''), !!(origin && context))
  const stats = runStats(result, BRIEF_MODEL)
  const brief: Stored = {
    path: rel,
    hash,
    ...parsed,
    ...(origin
      ? { origin: { sessionId: origin.sessionId, agentId: origin.agentId, title: context?.title ?? 'A conversation', time: origin.time, tool: origin.tool, how: known ? origin.how : 'mentioned' } }
      : facts.commits[0]
        ? { commit: facts.commits[0] }
        : {}),
    ...(pair ? { pair: pair.side === 'before' ? pair.after : pair.before } : {}),
    image: !!picture.data,
    model: stats.model,
    costUsd: stats.costUsd,
    tokens: stats.tokens,
    ms: stats.ms ?? Date.now() - started,
    at: Date.now(),
    file: { mtimeMs: st.mtimeMs, size: st.size }
  }
  store(project.id, brief)
  return strip(brief)
}

// Notes already written for these paths (current versions only). Never writes one.
export async function cachedBriefs(projectId: string, paths: string[]): Promise<Record<string, AssetBrief>> {
  const project = findProject(projectId)
  const mine = loadCache()[project.id] ?? {}
  const byPath = new Map(Object.values(mine).map((b) => [b.path, b]))
  const out: Record<string, AssetBrief> = {}
  for (const rel of (Array.isArray(paths) ? paths : []).slice(0, 200)) {
    if (typeof rel !== 'string' || !byPath.has(rel)) continue
    try {
      checkRelPath(rel, REVIEWABLE)
      const full = path.resolve(project.path, ...rel.split('/'))
      const st = await fs.promises.stat(full)
      const { brief } = await cachedFor(project.id, rel, full, st)
      if (brief) out[rel] = strip(brief)
    } catch {
      // Gone or unreadable.
    }
  }
  return out
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerAssetBriefs(handle: Handle): void {
  handle('viewer:brief', (id: string, req: BriefRequest) => getBrief(id, req))
  handle('viewer:briefs', (id: string, paths: string[]) => cachedBriefs(id, paths))
}
