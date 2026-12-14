// The Design tab: the project's design system on claude.ai/design and the
// local component library that Claude Code's /design-sync keeps in sync with it.
// Types and plain logic shared by the main process and the UI. Nothing here
// uses Electron, so the tests run it in Node.
//
// What /design-sync is (Claude Code's own skill, started by you): it converts a
// React design system (Storybook or a bare package) into the claude.ai/design
// layout in `ds-bundle/` (components/<group>/<Name>/<Name>.html preview cards
// whose first line is `<!-- @dsCard group="…" -->`, _ds_bundle.js, styles.css,
// _ds_sync.json as the sync anchor) and uploads it with the DesignSync tool
// (finalize_plan, then write_files / delete_files). `.design-sync/config.json`
// pins the target project (projectId). Evani.App never calls DesignSync itself:
// it reads this local state and the transcripts, and helps you start the command.

// ---- The linked design system ----

export interface DesignLink {
  projectId?: string // the claude.ai/design project's id, when the link had one
  name?: string
  url: string // https://claude.ai/design/p/<projectId>, or the claude.ai link you pasted
  linkedAt: number
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

// The address /design-sync itself gives for a project.
export const designProjectUrl = (projectId: string) => `https://claude.ai/design/p/${projectId}`

// Only claude.ai pages are opened from the Design tab.
export function isClaudeUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && (u.hostname === 'claude.ai' || u.hostname.endsWith('.claude.ai'))
  } catch {
    return false
  }
}

// A pasted link or bare project id. Returns null for anything that isn't a
// claude.ai link or an id.
export function parseDesignLink(input: string): { projectId?: string; url: string } | null {
  const text = input.trim()
  if (!text) return null
  const id = UUID.exec(text)?.[0]?.toLowerCase()
  if (id && text.length === id.length) return { projectId: id, url: designProjectUrl(id) }
  if (!isClaudeUrl(text)) return null
  const url = new URL(text)
  // A design project link (any form): the canonical address.
  if (id && url.pathname.startsWith('/design')) return { projectId: id, url: designProjectUrl(id) }
  return { ...(id ? { projectId: id } : {}), url: url.toString() }
}

// ---- Preview cards ----

export interface DsCardMarker {
  group: string
  viewport?: { width: number; height: number }
  name?: string
}

const unescape = (text: string) =>
  text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

// The `<!-- @dsCard group="…" viewport="900x700" -->` marker, which must be the
// file's first line. Returns null when the file doesn't start with one.
export function parseDsCard(head: string): DsCardMarker | null {
  const first = head.replace(/^﻿/, '').split(/\r?\n/, 1)[0]
  const m = /^\s*<!--\s*@dsCard\b(.*?)-->/.exec(first)
  if (!m) return null
  const attrs: Record<string, string> = {}
  for (const a of m[1].matchAll(/([A-Za-z][\w-]*)\s*=\s*"([^"]*)"/g)) attrs[a[1].toLowerCase()] = unescape(a[2])
  const marker: DsCardMarker = { group: attrs.group?.trim() || 'Ungrouped' }
  const vp = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/.exec(attrs.viewport?.trim() ?? '')
  if (vp) marker.viewport = { width: Number(vp[1]), height: Number(vp[2]) }
  if (attrs.name?.trim()) marker.name = attrs.name.trim()
  return marker
}

// ---- What's in the project ----

//   preview      the card was rebuilt locally after the last sync
//   source       a source file for the component (or its authored preview) changed after it
//   uncommitted  a source file for it has uncommitted changes in git
export type DesignChangeReason = 'preview' | 'source' | 'uncommitted'

export interface DesignChange {
  reason: DesignChangeReason
  path: string
  at?: number
}

export interface DesignCard {
  path: string // relative to the project, forward slashes
  name: string
  group: string
  viewport?: { width: number; height: number }
  mtimeMs: number
  changes?: DesignChange[] // only worked out when there's a last sync to compare with
}

export interface DesignLibrary {
  root: string // the folder its cards are served from (relative)
  cards: number
  manifest?: string // _ds_manifest.json
  anchor?: { path: string; mtimeMs: number } // _ds_sync.json: the last build's sync anchor
  bundle?: boolean // _ds_bundle.js
  styles?: string // styles.css
}

export interface DesignConfig {
  path: string // .design-sync/config.json
  projectId?: string // the project /design-sync is pinned to
  shape?: string // storybook or package
  pkg?: string
  error?: string
}

export interface DesignLocal {
  scannedAt: number
  truncated: boolean
  cards: DesignCard[]
  libraries: DesignLibrary[]
  config?: DesignConfig
  docs: string[] // .design-sync/NOTES.md, conventions.md
  tokens: { path: string; cssVariables?: number }[]
  cssVariables: number // distinct --custom-properties across the token and style files read
  componentDirs: { path: string; entries: number }[]
  storybook: string[]
  react: boolean
}

// ---- Past syncs, from the transcripts ----

export interface DesignEvent {
  kind: 'command' | 'call'
  time: number
  hint?: string // command: what followed /design-sync
  id?: string // call: the tool_use id
  method?: string
  projectId?: string
  planId?: string
  files?: number // write_files: files in the call
  paths?: number // delete_files: paths in the call
  anchor?: boolean // write_files included _ds_sync.json
  name?: string // create_project: the name asked for
  planWrites?: number
  planDeletes?: number
  result?: DesignResult
}

export interface DesignResult {
  ok: boolean
  text?: string
  projectId?: string
  name?: string
  planId?: string
  written?: number
  deleted?: number
  projects?: { projectId: string; name: string }[] // list_projects
}

export type DesignRunStatus = 'complete' | 'partial' | 'failed' | 'no-upload'

export interface DesignSyncRun {
  id: string
  sessionId: string
  agentId?: string // a worker ran it
  hint?: string
  startedAt: number
  endedAt: number
  projectId?: string
  projectName?: string
  createdProject?: boolean
  planned?: { writes: number; deletes: number }
  written: number
  deleted: number
  errors: number
  lastError?: string
  anchored: boolean // _ds_sync.json was uploaded: the run finished its upload
  status: DesignRunStatus
}

export interface DesignHistory {
  runs: DesignSyncRun[]
  files: number // transcripts read
  error?: string
}

export const DESIGN_TOOL = 'DesignSync'
const isDesignTool = (name: unknown) => typeof name === 'string' && (name === DESIGN_TOOL || name.endsWith(`__${DESIGN_TOOL}`))

const clipText = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max)}…` : text)

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n')
  return ''
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

// What a DesignSync result says, from its text (often JSON) and the structured copy Claude Code keeps.
function readResult(block: any, structured: unknown): DesignResult {
  const text = contentText(block?.content)
  const result: DesignResult = { ok: !block?.is_error }
  if (text) result.text = clipText(text)
  const sources: any[] = []
  if (structured && typeof structured === 'object') sources.push(structured)
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') sources.push(parsed)
  } catch {
    // Plain text.
  }
  for (const s of sources) {
    result.projectId ??= str(s.projectId)
    result.name ??= str(s.name)
    result.planId ??= str(s.planId)
    result.written ??= num(s.written)
    result.deleted ??= num(s.deleted)
    if (!result.projects && Array.isArray(s.projects)) {
      result.projects = s.projects
        .filter((p: any) => str(p?.projectId) && str(p?.name))
        .slice(0, 100)
        .map((p: any) => ({ projectId: p.projectId, name: p.name }))
    }
  }
  return result
}

// Reads a transcript line by line, keeping /design-sync commands and DesignSync calls (with their results).
export interface DesignParser {
  events: DesignEvent[]
  pending: Map<string, DesignEvent> // calls waiting for their result
}

export const newDesignParser = (events: DesignEvent[] = []): DesignParser => ({
  events,
  pending: new Map(events.filter((e) => e.kind === 'call' && e.id && !e.result).map((e) => [e.id!, e]))
})

const COMMAND = /<command-name>\/design-sync<\/command-name>/
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/

function commandHint(text: string): string | null {
  if (COMMAND.test(text)) return (COMMAND_ARGS.exec(text)?.[1] ?? '').trim()
  const typed = /^\s*\/design-sync(?:\s+([\s\S]*))?$/.exec(text)
  return typed ? (typed[1] ?? '').trim() : null
}

// One JSONL line (anything else is ignored). Transcript contents are data: only read.
export function parseDesignLine(parser: DesignParser, line: string): void {
  let o: any
  try {
    o = JSON.parse(line)
  } catch {
    return
  }
  const time = Date.parse(o?.timestamp) || 0
  const content = o?.message?.content
  if (o?.type === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      if (block?.type !== 'tool_use' || !isDesignTool(block.name) || !block.id || parser.pending.has(block.id)) continue
      if (parser.events.some((e) => e.id === block.id)) continue
      const input = block.input ?? {}
      const event: DesignEvent = { kind: 'call', time, id: String(block.id), method: str(input.method) ?? '?' }
      if (str(input.projectId)) event.projectId = input.projectId
      if (str(input.planId)) event.planId = input.planId
      if (event.method === 'write_files' && Array.isArray(input.files)) {
        event.files = input.files.length
        event.anchor = input.files.some((f: any) => f?.path === '_ds_sync.json')
      }
      if (event.method === 'delete_files' && Array.isArray(input.paths)) event.paths = input.paths.length
      if (event.method === 'create_project' && str(input.name)) event.name = input.name
      if (event.method === 'finalize_plan') {
        event.planWrites = Array.isArray(input.writes) ? input.writes.length : 0
        event.planDeletes = Array.isArray(input.deletes) ? input.deletes.length : 0
      }
      parser.events.push(event)
      parser.pending.set(event.id!, event)
    }
    return
  }
  if (o?.type !== 'user') return
  // Skill text Claude Code adds after the command is marked isMeta: not a command.
  const text = typeof content === 'string' ? content : Array.isArray(content) ? contentText(content) : ''
  const hint = text && !o.isMeta ? commandHint(text) : null
  if (hint !== null) parser.events.push({ kind: 'command', time, hint })
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block?.type !== 'tool_result') continue
    const event = parser.pending.get(block.tool_use_id)
    if (!event) continue
    parser.pending.delete(block.tool_use_id)
    event.result = readResult(block, o.toolUseResult)
    if (event.result.projectId && !event.projectId) event.projectId = event.result.projectId
  }
}

// Project names the results mention (create_project, get_project, list_projects), by id.
export function designProjectNames(events: DesignEvent[], names = new Map<string, string>()): Map<string, string> {
  for (const e of events) {
    if (!e.result?.ok) continue
    for (const p of e.result.projects ?? []) names.set(p.projectId, p.name)
    const id = e.result.projectId ?? e.projectId
    const name = e.result.name ?? (e.method === 'create_project' ? e.name : undefined)
    if (id && name) names.set(id, name)
  }
  return names
}

const UPLOADS = new Set(['finalize_plan', 'write_files', 'delete_files', 'create_project'])

// One transcript's events as sync runs: each /design-sync starts one, and the
// DesignSync calls after it belong to it. Calls with no command before them
// (a worker running it, or a resumed conversation) start a run of their own.
// `names`: project names seen anywhere (create_project, get_project, list_projects).
export function groupDesignRuns(events: DesignEvent[], meta: { sessionId: string; agentId?: string }, names = new Map<string, string>()): DesignSyncRun[] {
  type Working = DesignSyncRun & { calls: number }
  const runs: Working[] = []
  let run = null as Working | null // (set inside start(): no narrowing to null)
  const start = (e: DesignEvent, hint?: string): Working => {
    const next: Working = {
      id: `${meta.sessionId}:${meta.agentId ?? ''}:${e.id ?? e.time}:${runs.length}`,
      sessionId: meta.sessionId,
      ...(meta.agentId ? { agentId: meta.agentId } : {}),
      ...(hint ? { hint } : {}),
      startedAt: e.time,
      endedAt: e.time,
      written: 0,
      deleted: 0,
      errors: 0,
      anchored: false,
      status: 'no-upload',
      calls: 0
    }
    runs.push(next)
    run = next
    return next
  }
  for (const e of events) {
    if (e.result?.ok && e.result.projectId && e.result.name) names.set(e.result.projectId, e.result.name)
    for (const p of e.result?.projects ?? []) names.set(p.projectId, p.name)
    if (e.kind === 'command') {
      // The typed command and Claude Code's own record of it arrive together: one run.
      const current: Working | null = run
      if (current && !current.calls && e.time - current.startedAt < 120_000) {
        if (e.hint) current.hint = e.hint
        continue
      }
      start(e, e.hint || undefined)
      continue
    }
    const r: Working = run ?? start(e)
    r.calls++
    r.endedAt = Math.max(r.endedAt, e.time)
    const projectId = e.projectId ?? e.result?.projectId
    if (projectId) r.projectId = projectId
    if (!e.result) continue // no result (yet): not counted
    if (!e.result.ok) {
      if (UPLOADS.has(e.method ?? '') || e.method === 'get_project') {
        r.errors++
        if (e.result.text) r.lastError = e.result.text
      }
      continue
    }
    switch (e.method) {
      case 'create_project':
        r.createdProject = true
        if (e.result.name ?? e.name) r.projectName = e.result.name ?? e.name
        if (r.projectId && r.projectName) names.set(r.projectId, r.projectName)
        break
      case 'finalize_plan':
        r.planned = { writes: e.planWrites ?? 0, deletes: e.planDeletes ?? 0 }
        break
      case 'write_files':
        r.written += e.result.written ?? e.files ?? 0
        if (e.anchor) r.anchored = true
        break
      case 'delete_files':
        r.deleted += e.result.deleted ?? e.paths ?? 0
        break
    }
  }
  return runs.map(({ calls: _, ...r }) => {
    if (!r.projectName && r.projectId && names.has(r.projectId)) r.projectName = names.get(r.projectId)
    r.status = r.anchored ? 'complete' : r.written + r.deleted > 0 ? 'partial' : r.errors > 0 ? 'failed' : 'no-upload'
    return r
  })
}

// The last time anything was uploaded: what "changed since the last sync" compares with.
export function lastSyncTime(runs: DesignSyncRun[]): number | undefined {
  const uploaded = runs.filter((r) => r.written + r.deleted > 0).map((r) => r.endedAt)
  return uploaded.length ? Math.max(...uploaded) : undefined
}

// ---- What the Design tab shows ----

// Which of the commands the project's orchestrator (Claude Code, through the
// SDK) offers. `known` is false until it has started.
export interface DesignCommands {
  known: boolean
  sync: boolean // /design-sync
  consent: boolean // /design consent
  login: boolean // /design-login (an interactive terminal command: not offered to SDK sessions)
}

export interface DesignView {
  link?: DesignLink
  local: DesignLocal
  history: DesignHistory
  lastSync?: number
  lastSyncFrom?: 'transcripts' | 'anchor' // a run in the transcripts, or the local _ds_sync.json
  changed: number | null // components changed since the last sync (null: never synced)
  commands: DesignCommands
  previewBase: string // vibedeck-asset://ds-<key>: card paths go after it
  loginTerminal: boolean // Evani.App can open a terminal for /design-login here
  share: import('./designLink').DesignShareView // master, subscriber or standalone (src/shared/designLink.ts)
}

// Each Claude account's sign-in and Claude Design permission, status values only
// (src/main/designAccessCore.ts). Never a credential.
export type YesNoUnknown = 'yes' | 'no' | 'unknown'

export interface DesignAccessShape {
  signedIn: YesNoUnknown
  designGrant: YesNoUnknown
  /** How the account can use Claude Design: its login's own design scope, or the /design-login grant. */
  via?: 'login-scope' | 'design-login'
  reason: string
}

export interface AccountDesignAccess extends DesignAccessShape {
  id: string
  account: string // the account's name in Evani.App
  isDefault: boolean
  /** The account the asking project runs on. */
  isProjectAccount?: boolean
}

// What a push from the master did, per linked project.
export interface DesignPushResult {
  view: DesignView
  results: { id: string; name: string; ok: boolean; error?: string; created?: boolean }[]
}

export interface DesignSummary {
  cards: number
  changed: number | null
  lastSync?: number
  linked: boolean
}

// ---- The commands the Design tab offers (you send them; nothing runs by itself) ----

export const LOGIN_COMMAND = '/design-login'
export const CONSENT_COMMAND = '/design consent'

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

export interface SuggestedCommand {
  text: string
  note: string
  warn?: string
}

// "Sync with design system". A projectId pinned in .design-sync/config.json
// always wins in /design-sync, so plain /design-sync syncs there. With no pin,
// naming the linked project re-adopts it (the skill warns before overwriting).
export function syncCommand(link: DesignLink | undefined, pinnedId: string | undefined): SuggestedCommand {
  if (pinnedId) {
    const other = link?.projectId && link.projectId !== pinnedId
    return {
      text: '/design-sync',
      note: `Syncs to the project pinned in .design-sync/config.json (${pinnedId.slice(0, 8)}…). Changed components are re-verified and uploaded.`,
      ...(other
        ? {
            warn:
              `The linked project (${link!.projectId!.slice(0, 8)}…) isn't the one this repo is pinned to; /design-sync uses the pinned one. ` +
              'Change the link, or edit projectId in .design-sync/config.json.'
          }
        : {})
    }
  }
  if (link?.projectId) {
    return {
      text: oneLine(`/design-sync ${link.name ? `${link.name} ` : ''}(project ${link.projectId})`),
      note: 'Nothing is pinned in this repo yet, so this asks /design-sync to adopt the linked project. It warns you before replacing anything already in it.'
    }
  }
  return {
    text: '/design-sync',
    note: 'No design system is linked or pinned yet: /design-sync will offer to create a new one.'
  }
}

// "Create design system from this project": a first-time import into a new project.
export function createCommand(projectName: string, pinnedId: string | undefined): SuggestedCommand {
  const name = oneLine(projectName) || 'this project'
  return {
    text: `/design-sync ${name} Design System`,
    note: 'A first sync: /design-sync creates a new claude.ai/design project (it asks you to confirm the name), then builds, checks and uploads the components. A first import can take a long time and use a lot of your plan.',
    ...(pinnedId
      ? {
          warn: `This repo is already pinned to a project (${pinnedId.slice(0, 8)}…) in .design-sync/config.json, so /design-sync syncs there instead. Remove projectId from that file first to start a new one.`
        }
      : {})
  }
}
