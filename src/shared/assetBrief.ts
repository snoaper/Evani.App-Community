// "What you're reviewing": a short, plain-language note shown above an asset
// in the Viewer's review screen (and as one line in the Review queue). It says
// what the file is, which piece of work made it, and what to look at.
//
// Written by a cheap Claude call (src/main/assetBrief.ts) from the thread that
// wrote the file (its transcript) or, failing that, the file's name, folder
// and git history. Cached per project by path + content hash.
//
// Types and plain logic shared by the main process and the UI. No Electron.

// The conversation (or worker) that wrote or last changed the file.
export interface BriefOrigin {
  sessionId: string
  agentId?: string // a worker inside that session
  title: string // the task, as the conversation or worker is named
  time: number // when the tool call ran (ms), 0 if unknown
  tool: string // e.g. "Bash", "Write", "mcp__claude-in-chrome__gif_creator"
  // wrote: a write to exactly this file. ran: a command or tool naming it.
  // mentioned: only named it (read it, sent it): it may have come from elsewhere.
  how: 'wrote' | 'ran' | 'mentioned'
}

// The last commit that touched it, when no thread was found.
export interface BriefCommit {
  hash: string
  subject: string
  time: number
}

export interface AssetBrief {
  path: string // relative to the project, forward slashes
  hash: string // sha256 of the content it describes
  what: string // one sentence: what this is
  why: string // one sentence: which piece of work produced it
  checks: string[] // 1-3 short things to look at
  task?: string // a short plain name for the work that made it, e.g. "Wreck fix"
  origin?: BriefOrigin
  commit?: BriefCommit // only without an origin
  pair?: string // the before/after counterpart's path, if there is one
  image: boolean // the model saw a picture of it
  model: string
  costUsd?: number
  tokens?: number
  ms?: number
  at: number
}

// How it's asked for: a JPEG (base64, ≤768 px) of the asset, if the UI has one.
export interface BriefRequest {
  path: string
  image?: string
  width?: number // the asset's own size in pixels, for the prompt
  height?: number
  force?: boolean // regenerate even if cached
}

// ---- Before / after pairs ----
// Sibling files that differ only in a "before" / "after" word: before-x.png
// and after-x.png, x-before.jpg and x_after.jpg, or before/x.png and after/x.png.

const SIDES = ['before', 'after'] as const
type Side = (typeof SIDES)[number]

const other = (side: Side): Side => (side === 'before' ? 'after' : 'before')

// The name with its before/after word swapped, keeping its case. Null when it
// has neither word, or both (one image showing both).
function swapWord(name: string): { side: Side; swapped: string } | null {
  const re = /(^|[-_. ])(before|after)(?=$|[-_. ])/gi
  const hits = [...name.matchAll(re)]
  const sides = new Set(hits.map((m) => m[2].toLowerCase()))
  if (hits.length !== 1 || sides.size !== 1) return null
  const m = hits[0]
  const word = m[2]
  const side = word.toLowerCase() as Side
  let next: string = other(side)
  if (word === word.toUpperCase()) next = next.toUpperCase()
  else if (word[0] === word[0].toUpperCase()) next = next[0].toUpperCase() + next.slice(1)
  const start = m.index! + m[1].length
  return { side, swapped: name.slice(0, start) + next + name.slice(start + word.length) }
}

const stemOf = (name: string) => (name.lastIndexOf('.') > 0 ? name.slice(0, name.lastIndexOf('.')) : name)
const extOfName = (name: string) => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '')

export interface BeforeAfter {
  before: string
  after: string
  side: Side // which one `rel` is
}

// The before/after counterpart of `rel` among `paths` (all project paths, or
// just its folder's). Same extension first, then any extension.
export function findPair(rel: string, paths: Iterable<string>): BeforeAfter | null {
  const slash = rel.lastIndexOf('/')
  const dir = slash >= 0 ? rel.slice(0, slash) : ''
  const name = rel.slice(slash + 1)
  const all = new Set<string>()
  const byLower = new Map<string, string>()
  for (const p of paths) {
    all.add(p)
    byLower.set(p.toLowerCase(), p)
  }
  const find = (candidate: string) => (candidate !== rel ? (all.has(candidate) ? candidate : byLower.get(candidate.toLowerCase())) : undefined)
  const make = (side: Side, found: string): BeforeAfter => (side === 'before' ? { before: rel, after: found, side } : { before: found, after: rel, side })

  // In the name.
  const swapped = swapWord(stemOf(name))
  if (swapped) {
    const ext = extOfName(name)
    const same = find(`${dir ? dir + '/' : ''}${swapped.swapped}${ext ? '.' + ext : ''}`)
    if (same) return make(swapped.side, same)
    const prefix = `${dir ? dir + '/' : ''}${swapped.swapped}.`.toLowerCase()
    for (const p of all) {
      if (p !== rel && p.toLowerCase().startsWith(prefix) && !p.slice(prefix.length).includes('/')) return make(swapped.side, p)
    }
  }
  // In the folder: .../before/x.png and .../after/x.png.
  if (dir) {
    const parts = dir.split('/')
    const last = parts[parts.length - 1]
    const side = last.toLowerCase()
    if (side === 'before' || side === 'after') {
      const word = other(side)
      const folder = [...parts.slice(0, -1), last === last.toUpperCase() ? word.toUpperCase() : last[0] === last[0].toUpperCase() ? word[0].toUpperCase() + word.slice(1) : word].join('/')
      const found = find(`${folder}/${name}`)
      if (found) return make(side, found)
    }
  }
  return null
}

// ---- Cache keys ----

// Bump when the prompt changes enough that old notes should be written again.
export const BRIEF_VERSION = 1

// A brief is good for one version of one file.
export function briefKey(rel: string, hash: string): string {
  return `${BRIEF_VERSION}\n${rel}\n${hash}`
}

// ---- For the UI ----

// The cost tooltip on ↻.
export function briefCostLine(b: Pick<AssetBrief, 'model' | 'costUsd' | 'ms' | 'tokens' | 'image' | 'at'>): string {
  const parts = [`Written by ${b.model}`]
  if (b.costUsd !== undefined) parts.push(`$${b.costUsd < 0.01 ? b.costUsd.toFixed(4) : b.costUsd.toFixed(3)}`)
  if (b.tokens) parts.push(`${b.tokens.toLocaleString('en-GB')} tokens`)
  if (b.ms) parts.push(`${(b.ms / 1000).toFixed(1)}s`)
  if (b.image) parts.push('looked at the picture')
  return parts.join(' · ')
}
