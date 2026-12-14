// The plain logic behind "What you're reviewing" (see src/shared/assetBrief.ts):
// which thread wrote a file, what that thread said around it, the prompt for
// the cheap Claude call and checking its reply. No Electron here, so the tests
// and scripts/asset-brief-sample.mjs run it in Node.
//
// Finding the thread: Claude Code keeps every conversation (and each worker in
// it) as JSONL under ~/.claude/projects/<project folder>/. Transcripts that
// were being written when the file was last modified are searched for the
// file's name; each tool call that names it is scored:
//
//   wrote      Write/Edit/MultiEdit/NotebookEdit on exactly this file, or a
//              shell command that clearly writes it (threadReview's shellWrites)
//   ran        any other tool call naming it: a cp with odd quoting, a
//              screenshot or GIF saved by Chrome tools, a Blender render...
//   mentioned  read-only use: Read, ls, SendUserFile, a reply attaching it
//
// The best kind wins, then the call closest to (and not long after) the
// file's modified time. Transcript contents are data: read, never acted on.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { z } from 'zod'
import type { BriefOrigin } from '../shared/assetBrief'
import { shellWrites } from './threadReview'
import { engineModelOf } from './runModelCore'

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'SendUserFile', 'NotebookRead', 'WebFetch'])
const REPLY_TOOL = /(^|__)(reply|send_?message|send_?user_?message|notify|post_?message)$/i
// Shell verbs that only look at files.
const READ_VERBS = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'less', 'more', 'file', 'stat', 'du', 'wc', 'find', 'grep', 'rg', 'echo', 'test', 'git', 'md5sum', 'sha256sum',
  'get-childitem', 'get-item', 'get-content', 'test-path', 'select-string', 'get-filehash', 'measure-object', 'identify', 'exiftool', 'ffprobe', 'start', 'explorer', 'invoke-item'
])

const AFTER_SLACK = 2 * 60_000 // a call this long after the file's time can't have written it
const FILE_WINDOW = 5 * 60_000 // transcripts written around the file's time
const CHUNK = 4 * 1024 * 1024
const ID = /^[A-Za-z0-9_-]+$/

const RANK = { wrote: 3, ran: 2, mentioned: 1 } as const

export interface TranscriptFile {
  file: string
  sessionId: string
  agentId?: string
}

export interface OriginCandidate extends BriefOrigin {
  file: string
  input: string // the tool call's input, JSON
  score: number
}

// ---- Which transcripts to look in ----

// Every transcript (sessions and their workers) in these project folders that
// was being written around `mtimeMs`. Newest first.
export async function transcriptsAround(dirs: string[], mtimeMs: number): Promise<TranscriptFile[]> {
  const out: (TranscriptFile & { mtime: number })[] = []
  const seen = new Set<string>()
  const consider = async (file: string, sessionId: string, agentId?: string) => {
    const st = await fs.promises.stat(file).catch(() => null)
    if (!st) return
    // Last written before the file was: it can't have written it. Started
    // after: neither. (Birth time is 0 where the file system doesn't keep it.)
    if (st.mtimeMs < mtimeMs - FILE_WINDOW) return
    if (st.birthtimeMs > 0 && st.birthtimeMs > mtimeMs + FILE_WINDOW) return
    out.push({ file, sessionId, agentId, mtime: st.mtimeMs })
  }
  for (const dir of dirs) {
    let names: string[] = []
    try {
      names = await fs.promises.readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (name.endsWith('.jsonl')) {
        const sessionId = name.slice(0, -6)
        const agent = sessionId.match(/^agent-([A-Za-z0-9_-]+)$/)?.[1]
        if (!ID.test(sessionId) || seen.has(sessionId)) continue
        seen.add(sessionId)
        // Older Claude Code versions kept workers next to the sessions.
        await consider(path.join(dir, name), agent ? '' : sessionId, agent)
      } else if (ID.test(name) && !name.includes('.')) {
        const sub = path.join(dir, name, 'subagents')
        let workers: string[] = []
        try {
          workers = await fs.promises.readdir(sub)
        } catch {
          continue
        }
        for (const w of workers) {
          const agentId = w.match(/^agent-([A-Za-z0-9_-]+)\.jsonl$/)?.[1]
          if (agentId) await consider(path.join(sub, w), name, agentId)
        }
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).map(({ mtime: _, ...t }) => t)
}

// Does the file contain these bytes? Read in large pieces, without keeping it.
export async function fileContains(file: string, needle: Buffer): Promise<boolean> {
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(file, 'r')
  } catch {
    return false
  }
  try {
    const buffer = Buffer.allocUnsafe(CHUNK + needle.length)
    let carry = 0
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, carry, CHUNK, position)
      if (!bytesRead) return false
      position += bytesRead
      const end = carry + bytesRead
      if (buffer.subarray(0, end).indexOf(needle) >= 0) return true
      // Keep the tail, in case the name spans two pieces.
      carry = Math.min(needle.length - 1, end)
      buffer.copy(buffer, 0, end - carry, end)
    }
  } finally {
    await handle.close()
  }
}

async function* lines(file: string): AsyncGenerator<string> {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  try {
    for await (const line of rl) yield line
  } finally {
    rl.close()
  }
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

// Git Bash /c/foo -> C:/foo, so paths in commands resolve.
const fromGitBash = (p: string) => p.replace(/^\/([a-zA-Z])(?=\/|$)/, (_, d) => `${d.toUpperCase()}:`)

// How a tool call relates to the file.
export function classifyCall(name: string, input: any, target: string, cwd: string): BriefOrigin['how'] | null {
  const base = path.basename(target)
  const json = JSON.stringify(input ?? {})
  if (!json.includes(JSON.stringify(base).slice(1, -1))) return null
  if (WRITE_TOOLS.has(name)) {
    const file = input?.file_path || input?.notebook_path
    return typeof file === 'string' && samePath(path.resolve(cwd, fromGitBash(file)), target) ? 'wrote' : 'mentioned'
  }
  if (SHELL_TOOLS.has(name) && typeof input?.command === 'string') {
    const command: string = input.command
    if (shellWrites(command, cwd).some((f) => samePath(f, target))) return 'wrote'
    // Only in commands that look at files (ls, cat, git log...)?
    const parts = command.split(/&&|\|\||;|\||\r?\n/).filter((s) => s.includes(base))
    const verb = (s: string) => (s.trim().split(/\s+/)[0] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    const redirect = (s: string) => /(^|[^<])>/.test(s)
    if (parts.length && parts.every((s) => READ_VERBS.has(verb(s)) && !redirect(s))) return 'mentioned'
    return 'ran'
  }
  if (READ_TOOLS.has(name) || REPLY_TOOL.test(name)) return 'mentioned'
  return 'ran'
}

// The tool calls in one transcript that name the file.
export async function candidatesIn(t: TranscriptFile, target: string, mtimeMs: number, fallbackCwd: string): Promise<OriginCandidate[]> {
  const base = path.basename(target)
  const needle = JSON.stringify(base).slice(1, -1)
  const folder = path.basename(path.dirname(target))
  const out: OriginCandidate[] = []
  for await (const line of lines(t.file)) {
    if (!line.includes(needle) || !line.includes('"tool_use"')) continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o?.type !== 'assistant' || !Array.isArray(o.message?.content)) continue
    const time = Date.parse(o.timestamp) || 0
    const cwd = typeof o.cwd === 'string' && o.cwd ? o.cwd : fallbackCwd
    for (const block of o.message.content) {
      if (block?.type !== 'tool_use') continue
      const name = String(block.name ?? '')
      let how = classifyCall(name, block.input, target, cwd)
      if (!how) continue
      // Long after the file was written: it didn't write it (this version, anyway).
      if (how !== 'mentioned' && time && time > mtimeMs + AFTER_SLACK) how = 'mentioned'
      const input = JSON.stringify(block.input ?? {})
      // The folder's name in the call too: more likely this very file.
      const inFolder = folder && input.includes(folder) ? 0.5 : 0
      out.push({ ...t, title: '', time, tool: name, how, input: input.slice(0, 2000), score: RANK[how] + inFolder })
    }
  }
  return out
}

// The most likely: best kind, then (for writes) the closest before the file's
// time, (for mentions) the closest either side.
export function pickOrigin(candidates: OriginCandidate[], mtimeMs: number): OriginCandidate | null {
  const distance = (c: OriginCandidate) => {
    if (!c.time) return Number.MAX_SAFE_INTEGER
    const d = mtimeMs - c.time
    return c.how === 'mentioned' ? Math.abs(d) : d >= -AFTER_SLACK ? Math.abs(d) : Number.MAX_SAFE_INTEGER / 2
  }
  let best: OriginCandidate | null = null
  for (const c of candidates) {
    if (!best || c.score > best.score || (c.score === best.score && distance(c) < distance(best))) best = c
  }
  return best
}

// Search the transcripts for the file's origin. `limitBytes`: stop searching
// after reading this much (a project with years of huge transcripts).
export async function findOrigin(dirs: string[], target: string, mtimeMs: number, cwd: string, limitBytes = 3 * 1024 * 1024 * 1024): Promise<OriginCandidate | null> {
  const needle = Buffer.from(JSON.stringify(path.basename(target)).slice(1, -1), 'utf8')
  const all: OriginCandidate[] = []
  let read = 0
  for (const t of await transcriptsAround(dirs, mtimeMs)) {
    const size = (await fs.promises.stat(t.file).catch(() => null))?.size ?? 0
    if (read + size > limitBytes) break
    read += size
    if (!(await fileContains(t.file, needle))) continue
    all.push(...(await candidatesIn(t, target, mtimeMs, cwd)))
  }
  return pickOrigin(all, mtimeMs)
}

// ---- What the thread said around it ----

export interface OriginContext {
  title: string // the task's name
  task: string // what it was asked to do (its first message), shortened
  captions: string[] // captions/descriptions of tool calls that name the file
  call: string // the tool call itself, shortened
  before: string[] // what it said just before
  after: string[] // what it reported after
  final: string // its last message
}

const clip = (text: string, n: number) => {
  const t = text.replace(/\s+\n/g, '\n').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

const tag = (text: string, name: string) => text.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`))?.[1]?.trim()

// The readable part of a first message: a relayed note, a message, or the text.
export function promptText(content: unknown): string | undefined {
  const text = (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : '') ?? ''
  if (!text.trim() || /^<(command-|local-command|system-reminder|task-notification)/.test(text.trimStart())) return undefined
  const inner = tag(text, 'note') ?? tag(text, 'message') ?? text
  const clean = inner
    .replace(/<[^>]+>/g, ' ')
    .replace(/@"[^"]+"/g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
  return clean || undefined
}

function readMeta(file: string): { description?: string } {
  try {
    return JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
  } catch {
    return {}
  }
}

export async function originContext(origin: Pick<OriginCandidate, 'file' | 'agentId' | 'time' | 'input'>, target: string): Promise<OriginContext> {
  const needle = JSON.stringify(path.basename(target)).slice(1, -1)
  const texts: { time: number; text: string }[] = []
  const captions: string[] = []
  let custom: string | undefined
  let ai: string | undefined
  let task: string | undefined
  for await (const line of lines(origin.file)) {
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (!o || typeof o !== 'object') continue
    if (o.type === 'custom-title' && o.customTitle) custom = String(o.customTitle)
    else if (o.type === 'ai-title' && o.aiTitle) ai = String(o.aiTitle)
    else if (o.type === 'summary' && o.summary) ai ??= String(o.summary)
    else if (!task && o.type === 'queue-operation' && o.operation === 'enqueue') task = promptText(o.content)
    else if (o.type === 'user' && !task && !o.isMeta && (origin.agentId || !o.isSidechain)) {
      const c = o.message?.content
      if (!(Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result'))) task = promptText(c)
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      if (o.isSidechain && !origin.agentId) continue
      const time = Date.parse(o.timestamp) || 0
      for (const b of o.message.content) {
        if (b?.type === 'text' && String(b.text ?? '').trim()) texts.push({ time, text: String(b.text) })
        else if (b?.type === 'tool_use') {
          const name = String(b.name ?? '')
          const input = b.input ?? {}
          // A reply to the user through a tool is what it said, too.
          if (REPLY_TOOL.test(name) && typeof (input.text ?? input.message) === 'string') texts.push({ time, text: String(input.text ?? input.message) })
          if (JSON.stringify(input).includes(needle)) {
            for (const key of ['caption', 'description', 'title', 'summary']) {
              const v = input[key]
              if (typeof v === 'string' && v.trim() && !captions.includes(v.trim())) captions.push(v.trim())
            }
          }
        }
      }
    }
  }
  const at = origin.time
  const before = texts.filter((t) => t.time && t.time <= at).slice(-2)
  const after = texts.filter((t) => t.time > at && t.time <= at + 30 * 60_000).slice(0, 2)
  const last = texts[texts.length - 1]
  const meta = origin.agentId ? readMeta(origin.file) : {}
  const firstLine = task?.split('\n').find((l) => l.trim())
  return {
    title: clip(meta.description || custom || ai || firstLine || 'Untitled conversation', 120),
    task: clip(task ?? '', 1500),
    captions: captions.slice(0, 4).map((c) => clip(c, 300)),
    call: clip(origin.input, 600),
    before: before.map((t) => clip(t.text, 600)),
    after: after.map((t) => clip(t.text, 1000)),
    final: last && !after.includes(last) && !before.includes(last) ? clip(last.text, 1000) : ''
  }
}

// ---- The prompt ----

export interface BriefFacts {
  project: string
  path: string
  kind: string // "image", "3D model", "HDR lighting image", "Blender file"
  size: number // bytes
  width?: number
  height?: number
  git?: 'new' | 'changed'
  pair?: { path: string; side: 'before' | 'after' }
  origin?: { how: BriefOrigin['how']; tool: string; at: string } & OriginContext
  commits?: { subject: string; at: string }[] // without an origin
  hasImage: boolean
}

export const BRIEF_SYSTEM =
  'You write short, friendly notes for a non-technical person who is asked to review a file made during work on their project. ' +
  'You explain what the file is, why they are seeing it and what to look at. Reply with JSON only.'

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

export function buildBriefPrompt(f: BriefFacts): string {
  const lines: string[] = []
  const known = !!f.origin && f.origin.how !== 'mentioned'
  lines.push(
    'Write a note for the person reviewing the file below.',
    '',
    'Reply with only this JSON: {"what": "...", "why": "...", "checks": ["...", "..."], "task": "..."}',
    '- "what": one short sentence, at most 16 words, saying what this is and what it shows, e.g. "A screenshot taken after the fix for the car\'s rear damage."',
    f.origin
      ? '- "why": one short sentence, at most 22 words, saying which piece of work made or changed it and what that work was for, naming the task in plain words in single quotes, e.g. "Made by the \'Wreck fix\' task, to show the dented car no longer looks see-through."' +
          (known ? '' : ' The notes only show that task used or shared the file, so say "Shared by" or "Used by" rather than "Made by".')
      : '- "why": one short sentence, at most 22 words, that starts exactly "Not sure which task made this; it looks like" and gives your best guess from the name, folder and history.',
    '- "checks": one to three short questions the person can answer just by looking, e.g. "Does the back of the car look dented, not flat?". Specific to this file, not generic.',
    f.origin ? '- "task": the same short plain name for that piece of work, 2 to 5 words, e.g. "Wreck fix".' : '- "task": "" (empty).',
    'Rules: plain everyday words a non-technical person understands. No jargon or technical terms (no mesh, texture, shader, render, LOD, normals, alpha, commit, build). ' +
      'No file names, file paths, extensions, code, commit hashes, dates or times. "what" and "why" together at most 40 words. Each check at most 15 words.',
    f.hasImage ? 'The attached picture is the file itself (or a view of it). Trust the picture for what it shows; use the notes for why it was made.' : 'There is no picture; go by the notes.',
    '',
    '## The file',
    `Project: ${f.project}`,
    `Path: ${f.path}`,
    `Type: ${f.kind}, ${kb(f.size)}${f.width && f.height ? `, ${f.width}×${f.height} pixels` : ''}`
  )
  if (f.git) lines.push(f.git === 'new' ? 'New: not saved in the project history yet.' : 'Changed since it was last saved in the project history.')
  if (f.pair) lines.push(`It is the "${f.pair.side}" half of a before/after pair (the other half is ${f.pair.path}).`)
  if (f.origin) {
    const o = f.origin
    lines.push(
      '',
      known ? '## The work that made it' : '## Work that used or shared it (it may have been made elsewhere)',
      `Task name: ${o.title}`,
      `When: ${o.at}`,
      o.task ? `What the task was asked to do:\n${o.task}` : '',
      o.captions.length ? `Captions given to the file:\n${o.captions.map((c) => `- ${c}`).join('\n')}` : '',
      `The step that ${o.how === 'wrote' ? 'wrote' : o.how === 'ran' ? 'made' : 'named'} it (${o.tool}):\n${o.call}`,
      o.before.length ? `What the assistant said just before:\n${o.before.map((t) => `> ${t.replace(/\n/g, '\n> ')}`).join('\n')}` : '',
      o.after.length ? `What it reported after:\n${o.after.map((t) => `> ${t.replace(/\n/g, '\n> ')}`).join('\n')}` : '',
      o.final ? `Its last message:\n> ${o.final.replace(/\n/g, '\n> ')}` : ''
    )
  } else {
    lines.push('', 'No conversation was found that made this file.')
    if (f.commits?.length) lines.push('Saved in the project history with these notes (newest first):', ...f.commits.map((c) => `- ${c.subject} (${c.at})`))
    else lines.push('It is not in the project history.')
  }
  return lines.filter((l, i, all) => l !== '' || all[i - 1] !== '').join('\n')
}

// The arguments for `claude -p`: no tools, no session saved, a picture through stream-json.
export function briefArgs(model: string, settingsFile: string, effort?: string): string[] {
  return [
    '-p',
    '--safe-mode',
    '--model',
    model,
    ...(effort ? ['--effort', effort] : []),
    '--settings',
    settingsFile,
    '--system-prompt',
    BRIEF_SYSTEM,
    '--tools',
    '',
    '--no-session-persistence',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose'
  ]
}

// The one message sent on stdin.
export function briefInput(prompt: string, jpegBase64?: string): string {
  const content: any[] = []
  if (jpegBase64) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } })
  content.push({ type: 'text', text: prompt })
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
}

// The result line of a stream-json run.
export function streamResult(stdout: string): any {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i])
      if (o?.type === 'result') return o
    } catch {
      // Not JSON.
    }
  }
  throw new Error('Claude gave no result.')
}

// What the run reports about itself (the model doing the work first).
export function runStats(result: any, fallbackModel: string): { model: string; costUsd?: number; tokens?: number; ms?: number } {
  const usage = Object.entries(result?.modelUsage ?? {}) as [string, any][]
  const named = usage.sort(([, a], [, b]) => (b?.costUSD ?? 0) - (a?.costUSD ?? 0))
  const tokens = usage.reduce((s, [, m]) => s + (m?.inputTokens ?? 0) + (m?.outputTokens ?? 0) + (m?.cacheReadInputTokens ?? 0) + (m?.cacheCreationInputTokens ?? 0), 0)
  return {
    // A brief made on a ChatGPT sign-in names its Codex model (runModelCore.ts claudeShapedReply).
    model: named[0]?.[1]?.canonicalModel || named[0]?.[0] || engineModelOf(result) || fallbackModel,
    costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
    tokens: tokens || undefined,
    ms: typeof result?.duration_ms === 'number' ? result.duration_ms : undefined
  }
}

// ---- Checking the reply ----

const text = z.string().trim().min(1)
export const BriefOut = z.object({
  what: text.max(400),
  why: text.max(400),
  checks: z.array(z.string().trim()).max(6).catch([]),
  task: z.string().trim().max(80).optional().catch(undefined)
})
export type BriefOutput = z.infer<typeof BriefOut>

// Paths, file names and code out of a sentence, in case the model slipped.
export function plain(sentence: string): string {
  return sentence
    .replace(/`[^`]*`/g, '')
    .replace(/\s*\([^)]*(?:[\\/]|\.[A-Za-z0-9]{2,5}\b)[^)]*\)/g, '') // "(a/path.png)"
    .replace(/\b(?=[a-f0-9]*\d)[a-f0-9]{7,40}\b/g, '') // hashes
    .replace(/(?:[A-Za-z]:\\)?(?:[\w.-]+\\)+[\w.-]+/g, '') // Windows paths
    .replace(/(?:[\w.-]+\/){2,}[\w.-]+|(?:[\w.-]+\/)+[\w-]+\.[A-Za-z0-9]{1,5}\b/g, '') // other paths (not "before/after")
    .replace(/\b[\w-]+\.(?:png|jpe?g|webp|gif|avif|bmp|tga|ktx2|hdr|exr|glb|gltf|fbx|obj|stl|ply|blend|ts|js|mjs|json|py|mp4)\b/gi, '') // file names
    .replace(/\(\s*\)/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length

// Cut a sentence to about `max` words, at a word.
function cutWords(s: string, max: number): string {
  const w = s.split(/\s+/).filter(Boolean)
  if (w.length <= max) return s
  return w.slice(0, max).join(' ').replace(/[,;:]$/, '') + '…'
}

export const NOT_SURE = 'Not sure which task made this; it looks like'

// Validate and tidy the reply. `known`: a thread was found (else the "why"
// must say it's a guess).
export function parseBrief(reply: string, known: boolean): BriefOutput {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('No JSON in the reply.')
  const parsed = BriefOut.safeParse(JSON.parse(reply.slice(start, end + 1)))
  if (!parsed.success) throw new Error('The reply was in the wrong shape.')
  let what = plain(parsed.data.what)
  let why = plain(parsed.data.why)
  if (!what || !why) throw new Error('The reply was empty.')
  if (!known && !/^not sure\b/i.test(why)) {
    const guess = why.replace(/^(it )?(looks|seems) like\s+/i, '')
    why = `${NOT_SURE} ${guess.charAt(0).toLowerCase()}${guess.slice(1)}`
  }
  // At most ~40 words between them.
  if (words(what) + words(why) > 44) {
    what = cutWords(what, 20)
    why = cutWords(why, Math.max(14, 44 - words(what)))
  }
  const checks = parsed.data.checks
    .map((c) => plain(c))
    .filter((c) => c.length > 3)
    .map((c) => cutWords(c, 16))
    .slice(0, 3)
  const task = parsed.data.task ? cutWords(plain(parsed.data.task).replace(/^['"]+|['"]+$/g, ''), 6) : ''
  return { what, why, checks, ...(task ? { task } : {}) }
}
