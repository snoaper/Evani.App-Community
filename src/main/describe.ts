// Plain-English titles for changed files in the Git tab. Plain rules go first
// (describeCore.ts: deleted, binary and lock files, notes, tests, settings,
// styles, built output and tiny edits get a title from the file's type, place
// and size, with no request at all). Only real code changes the rules can't read
// are written by Claude Haiku. Each change is described once: results are cached
// by file + content, so only new or edited changes cost a request.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { ChangeDescription, ChangeGroupDescription, ChangeGroupSummary, GitFile } from '../shared/types'
import { runModel } from './runModel'
import { repo, type Repo } from './git'
import { diffSize, ruleDescription, type ChangeSize } from './describeCore'

const MAX_CHANGE_TEXT = 1500 // characters of diff sent per file
const CACHE_LIMIT = 5000

// ---- Cache (userData/change-descriptions.json) ----

let cache: Record<string, ChangeDescription> | null = null
const cacheFile = () => path.join(app.getPath('userData'), 'change-descriptions.json')

function loadCache(): Record<string, ChangeDescription> {
  if (!cache) {
    try {
      cache = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'))
    } catch {
      cache = {}
    }
  }
  return cache!
}

function saveCache(): void {
  const entries = Object.entries(loadCache())
  cache = Object.fromEntries(entries.slice(-CACHE_LIMIT)) // keep the newest
  fs.writeFileSync(cacheFile(), JSON.stringify(cache))
}

// ---- What changed in one file, as short text for the prompt ----

async function changeText({ git, root }: Repo, file: GitFile): Promise<{ text: string; size?: ChangeSize }> {
  const full = path.join(root, file.path)
  if (file.workingDir === '?' || file.index === 'A') {
    try {
      const stat = fs.statSync(full)
      const buffer = fs.readFileSync(full)
      if (stat.size > 200_000 || buffer.subarray(0, 8000).includes(0)) {
        return { text: `new file (binary or large, ${Math.round(stat.size / 1024)} KB)` }
      }
      const whole = buffer.toString('utf8')
      const lines = whole ? whole.split('\n').length - (whole.endsWith('\n') ? 1 : 0) : 0
      return { text: 'new file:\n' + whole.slice(0, MAX_CHANGE_TEXT), size: { added: lines, removed: 0, isNew: true } }
    } catch {
      return { text: 'new file' }
    }
  }
  if (file.workingDir === 'D' || file.index === 'D') return { text: 'file deleted' }
  let diff = ''
  try {
    diff = await git.diff(['HEAD', '--', file.path])
  } catch {
    // No commits yet: compare against the index instead.
    diff = (await git.diff(['--cached', '--', file.path])) + (await git.diff(['--', file.path]))
  }
  return { text: diff.slice(0, MAX_CHANGE_TEXT) || 'changed (no text diff)', size: diff ? diffSize(diff) : undefined }
}

// ---- Asking Claude ----

const PROMPT = `You are labelling uncommitted changes in a code repository so a person can scan them quickly.
For each file below, write:
- "title": what the change does, in plain words, at most 8 words. Don't just repeat the file name.
- "detail": one to three sentences explaining the change in more detail.
Reply with only a JSON array, no other text: [{"path": "...", "title": "...", "detail": "..."}]
`

// Its own short system prompt, not Claude Code's long default one (the request goes on stdin).
const describeArgs = () => [
  '-p',
  '--safe-mode',
  '--model',
  'haiku', // small and cheap: the rules in describeCore.ts already took the easy ones
  '--effort',
  'low',
  '--system-prompt',
  'You label code changes for a person scanning them. Reply with JSON only.',
  '--tools',
  '',
  '--no-session-persistence',
  '--output-format',
  'json'
]

async function askClaude(folder: string, items: { path: string; text: string }[]): Promise<ChangeDescription[]> {
  const body = items.map((i) => `### ${i.path}\n${i.text}`).join('\n\n')
  const out = await runModel({ kind: 'Change labels', args: describeArgs(), cwd: folder, timeoutMs: 180_000, input: PROMPT + '\n' + body })
  const text: string = JSON.parse(out).result ?? ''
  const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)
  const parsed = JSON.parse(json) as { path: string; title: string; detail: string }[]
  return parsed.map((p) => ({ path: p.path, title: p.title, detail: p.detail }))
}

// One request at a time, so scrolling a long list doesn't start lots of Claude processes.
let queue: Promise<unknown> = Promise.resolve()

export async function describeChanges(folder: string, files: GitFile[]): Promise<ChangeDescription[]> {
  const r = await repo(folder)
  const cached = loadCache()
  const results: ChangeDescription[] = []
  const missing: { path: string; text: string; key: string }[] = []

  for (const file of files) {
    const { text, size } = await changeText(r, file)
    const key = crypto.createHash('sha1').update(`${r.root}\n${file.path}\n${text}`).digest('hex')
    const rule = cached[key] ? null : ruleDescription(file.path, text, size)
    if (cached[key]) results.push({ ...cached[key], path: file.path })
    else if (rule) results.push({ path: file.path, ...rule })
    else missing.push({ path: file.path, text, key })
  }
  if (!missing.length) return results

  const run = queue.then(() => askClaude(folder, missing))
  queue = run.catch(() => {})
  const described = await run
  for (const item of missing) {
    const found = described.find((d) => d.path === item.path)
    if (!found) continue
    cached[item.key] = found
    results.push(found)
  }
  saveCache()
  return results
}

// ---- Groups: one title for a bundle of related changes ----
// With hundreds or thousands of changes, describing each file would be slow
// and costly, so the Git tab asks about whole groups (a folder, a file type,
// a batch of changes made together) from their file names.

const GROUP_PROMPT = `You are labelling groups of uncommitted changes in a code repository so a person can scan them quickly.
Each group lists how many files it has, what kind of change they are, and a sample of the file paths.
For each group write:
- "title": what the changes in the group are, in plain words, at most 8 words. Don't just repeat the folder name.
- "detail": one or two sentences.
Reply with only a JSON array, no other text: [{"key": "...", "title": "...", "detail": "..."}]
`

export async function describeGroups(folder: string, groups: ChangeGroupSummary[]): Promise<ChangeGroupDescription[]> {
  const r = await repo(folder)
  const cached = loadCache()
  const results: ChangeGroupDescription[] = []
  const missing: (ChangeGroupSummary & { hash: string })[] = []
  for (const g of groups) {
    const paths = g.paths.slice(0, 40)
    const hash = crypto.createHash('sha1').update(`group\n${r.root}\n${g.label}\n${g.count}\n${g.letters}\n${g.newest ?? ''}\n${paths.join('\n')}`).digest('hex')
    const hit = cached[hash]
    if (hit) results.push({ key: g.key, title: hit.title, detail: hit.detail })
    else missing.push({ ...g, paths, hash })
  }
  if (!missing.length) return results

  const body = missing
    .map((g) => `### ${g.key}\nGroup: ${g.label}\nFiles: ${g.count} (${g.letters})\nSample:\n${g.paths.map((p) => `- ${p}`).join('\n')}`)
    .join('\n\n')
  const ask = async () => {
    const out = await runModel({ kind: 'Change labels', args: describeArgs(), cwd: folder, timeoutMs: 180_000, input: GROUP_PROMPT + '\n' + body })
    const text: string = JSON.parse(out).result ?? ''
    return JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)) as ChangeGroupDescription[]
  }
  const run = queue.then(ask)
  queue = run.catch(() => {})
  const described = await run
  for (const g of missing) {
    const found = described.find((d) => d.key === g.key)
    if (!found) continue
    cached[g.hash] = { path: g.key, title: found.title, detail: found.detail }
    results.push({ key: g.key, title: found.title, detail: found.detail })
  }
  saveCache()
  return results
}
