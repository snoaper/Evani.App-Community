// Claude Code's Artifact tool puts a page on claude.ai (an outward step), adds files to
// one there, or deletes them. Evani.App never lets that happen on an agent's say-so:
// each such call waits for an ask-first card ("Publish" / "Don't publish") that only
// the user's own click in the window can answer. While the user is away, or Burn mode
// is on, it is refused instead (src/main/publishGateCore.ts is the rule; the card is
// in src/renderer/src/components/AskUser.tsx).
//
// This file is the pure part: which calls need asking, and what the card shows.
// Pure (no imports), so the main process, the window and tests/publishGate.test.mjs share it.

export const ARTIFACT_TOOL = 'Artifact'

export type PublishKind = 'publish' | 'upload' | 'delete' | 'other'

// Actions that only read, list or keep a private pin: not asked here (Claude Code's normal
// permission step still applies to them where Evani.App's mode asks).
const HARMLESS = new Set(['list', 'read', 'list_types', 'watch', 'unwatch', 'status', 'list_assets', 'read_asset', 'pin', 'unpin'])

// What kind of outward step this tool call is, or null when it isn't one. Cautious: an
// action we don't know is asked about as 'other', and so is any other tool named Artifact...
export function publishKind(tool: unknown, input: unknown): PublishKind | null {
  const name = String(tool ?? '')
  if (name !== ARTIFACT_TOOL) return /^Artifact[A-Z_]/.test(name) ? 'other' : null
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const action = given.action === undefined || given.action === null || given.action === '' ? 'publish' : String(given.action)
  if (action === 'publish') return 'publish'
  if (action === 'upload_asset') return 'upload'
  if (action === 'delete_asset') return 'delete'
  return HARMLESS.has(action) ? null : 'other'
}

// What the card shows, all of it plain text (nothing here is ever run or injected).
export interface PublishCard {
  kind: PublishKind
  title: string // the page's title as it will appear on claude.ai
  subtitle?: string // the one-line description the agent gave
  file?: string // the file being published (as the agent named it)
  files?: string[] // upload: the files being added
  bytes?: number // the page's size
  excerpt?: string // the start of the page's visible text
  updates?: string // the claude.ai link it would change in place
  assetId?: string // delete: the file it would remove
  pin?: boolean // also pinned to the claude.ai sidebar
  force?: boolean // overwrites a newer version
  capabilities?: string[] // what the page asks claude.ai to give it
  note?: string // one plain sentence on what happens
}

export const PUBLISH_LIMITS = { title: 120, subtitle: 200, excerpt: 500, file: 260, files: 12, capabilities: 12 }

export const PUBLISH_OPTIONS = ['Publish', "Don't publish"] as const

const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")

// The <title> in the first 8 KB, as Claude Code itself reads it.
export function htmlTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 8192))
  return m ? clip(decode(m[1]), PUBLISH_LIMITS.title) : ''
}

// The start of a page's visible words (scripts, styles and tags left out).
export function visibleText(html: string): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<head\b[\s\S]*?<\/head\s*>/i, ' ')
    .replace(/<[^>]*>/g, ' ')
  return clip(decode(body), PUBLISH_LIMITS.excerpt)
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

// The card for a call. `file`: what could be read from the page (its size and start), if anything.
export function publishCardOf(tool: unknown, input: unknown, file?: { bytes?: number; head?: string }): PublishCard | null {
  const kind = publishKind(tool, input)
  if (!kind) return null
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? clip(v, max) : undefined)
  const path = text(given.file_path, PUBLISH_LIMITS.file)
  const files = Array.isArray(given.file_paths) ? given.file_paths.filter((f): f is string => typeof f === 'string').slice(0, PUBLISH_LIMITS.files).map((f) => clip(f, PUBLISH_LIMITS.file)) : undefined
  const capabilities = given.capabilities && typeof given.capabilities === 'object' ? Object.keys(given.capabilities as object).slice(0, PUBLISH_LIMITS.capabilities) : undefined
  const updates = text(given.url, 300)
  const base: PublishCard = {
    kind,
    title: '',
    ...(path ? { file: path } : {}),
    ...(kind === 'upload' && (files?.length || path) ? { files: files?.length ? files : [path!] } : {}),
    ...(updates ? { updates } : {}),
    ...(given.pin === true ? { pin: true } : {}),
    ...(given.force === true ? { force: true } : {}),
    ...(capabilities?.length ? { capabilities } : {})
  }
  if (kind === 'publish') {
    const title = text(given.title, PUBLISH_LIMITS.title) || (file?.head ? htmlTitle(file.head) : '') || (path ? baseName(path).replace(/\.[^.]*$/, '') : '') || 'Untitled page'
    const subtitle = text(given.description, PUBLISH_LIMITS.subtitle)
    const excerpt = file?.head ? visibleText(file.head) : ''
    return {
      ...base,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(file?.bytes !== undefined ? { bytes: file.bytes } : {}),
      ...(excerpt ? { excerpt } : {}),
      note: updates
        ? 'It changes a page you already have on claude.ai. Anything on the page can be seen by whoever can open that page.'
        : 'It puts a new page on claude.ai, under your account. Anything on the page can be seen by whoever can open that page.'
    }
  }
  if (kind === 'upload') {
    return { ...base, title: `Add ${base.files?.length === 1 ? 'a file' : `${base.files?.length ?? 'some'} files`} to a page on claude.ai`, note: 'It sends the files from this computer to a page on claude.ai.' }
  }
  if (kind === 'delete') {
    const assetId = text(given.asset_id, 64)
    return { ...base, title: 'Remove a file from a page on claude.ai', ...(assetId ? { assetId } : {}), note: "It permanently removes the file from the page on claude.ai. That can't be undone." }
  }
  return { ...base, title: `Use ${String(tool)} on claude.ai`, note: 'It sends something to claude.ai, and Evani.App cannot tell what.' }
}

// The card's headline question.
export function publishQuestion(card: PublishCard): string {
  if (card.kind === 'publish') return card.updates ? `Update "${card.title}" on claude.ai?` : `Publish "${card.title}" to claude.ai?`
  if (card.kind === 'upload') return `${card.title}?`
  if (card.kind === 'delete') return `${card.title}?`
  return `${card.title}?`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

// What the agent is told when it isn't allowed (never a hint to try another way round).
export const PUBLISH_REFUSED = {
  declined: "The user chose not to publish this. Don't try again or work around it (another tool, a script, a different file). Say in your report that it is ready and what the user would need to publish it themselves.",
  away: "The user is away, and publishing to claude.ai is only ever done on the user's own click. It was not published. Don't retry. Leave the page ready and say in your report that it still needs publishing.",
  burn: 'Burn mode is on, so nothing is published while it runs. Leave the page ready and say in your report that it still needs publishing.',
  timeout: 'The user did not answer in time, so it was not published. Leave the page ready and say in your report that it still needs publishing.',
  released: 'Evani.App paused or stopped this work, so it was not published. Leave the page ready and say in your report that it still needs publishing.',
  nowhere: 'This chat has no project to ask the user in, so nothing is published from here.'
} as const
