// The permission register: ask once (the owner's rule, 2026-11-13; the Evani Bible's REPO-23). Pure: no Electron; the
// wiring is permissionRegister.ts, and the one card check that reads it is chat.ts makeAskTool, which every engine's
// Allow card passes through (Claude Code's canUseTool for the orchestrator and every helper, the OpenAI chat's own
// approvals, OpenAI helpers' Evani tool calls and guarded shell steps through the card desk).
//
// What it keeps: one grant per thing the owner allowed on a card, in that project only ("Only in that project"):
//   - the same tool, and the same command (shell), file (reads and edits), website (WebFetch and Chrome's navigate: the
//     site's domain, ASK-28, siteDomain.ts; an older grant for one exact address still counts), or exact input
//     (any other tool), never a whole kind of step: allowing one file edit doesn't allow other files' edits;
//   - when it was granted and how (a card, or imported from an earlier approval still found in a chat's history).
// What it never keeps:
//   - a refusal (a refused step may be asked again later);
//   - an answer Evani.App made (away, Burn mode, a pause): only the owner's own click;
//   - a step a Bible rule says asks each time (SAFE-01, ASK-02): spending, publishing or deploying, sending,
//     deleting or throwing away work, anything else Evani.App reads as can't-be-undone, the owner's real mouse and
//     keyboard (REPO-08), the API keys' own cards (their "Use it freely" grant is theirs), plan approvals and
//     questions (decisions, not permissions).
// It stays on this computer: nothing here is sent anywhere (no relay, Evani.commons, platform server or telemetry).
//
// Tests: tests/permissionRegister.test.mjs.

import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { stepCategory, type SafetyCategory } from '../shared/safety'
import { outwardOf } from './cardDeskCore'
import type { PermissionGrantView, ToolGrantScope } from '../shared/permissionRegister'
import { siteDomainOf } from '../shared/siteDomain'
import { ownerStepVerdict } from '../shared/ownerSteps'
import { spendVerdict } from '../shared/moneyGuard'

export type GrantMatchKind = PermissionGrantView['kind']
export interface CodexRead {
  project: string
  tool: string
  scope: string
  label: string
}
export interface VerifiedToolRead extends CodexRead {
  projectPath: string
  binding: string
  toolLabel: string
}
export interface GrantMatch {
  kind: GrantMatchKind
  value: string
}
export type GrantSource = 'card' | 'imported' | 'owner'
export interface PermissionGrant {
  id: string
  project: string
  tool: string
  match: GrantMatch
  label: string // plain words for the register view ("Run npm run build")
  grantedAt: number
  source: GrantSource
  lastUsedAt?: number
  uses?: number
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'shell', 'local_shell', 'exec_command', 'shell_command'])
const PATH_TOOLS: ReadonlySet<string> = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Glob', 'Grep', 'LS'])
// Decisions, not permissions (out of the register's scope): plan approvals and questions.
const DECISION_TOOLS: ReadonlySet<string> = new Set(['ExitPlanMode', 'AskUserQuestion', 'ask_user', 'ask_orchestrator', 'answer_worker'])
// Fields that only describe a step for the owner: the same step with other words is the same step.
const WORDS_ONLY: ReadonlySet<string> = new Set(['description', 'reason', 'why', 'note', 'title', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox'])
// An exact-input grant longer than this isn't kept (it would never repeat, and the register stays small).
export const MAX_MATCH = 4000

/** The bare tool name: `mcp__vibedeck__evani_publish` → `evani_publish`. */
const bare = (tool: string): string => /^mcp__.+?__(.+)$/.exec(tool)?.[1] ?? tool

// Tools whose every use asks, by their bare name: sending, publishing, paying, deleting, restarting the app, and
// steps that move the owner's real mouse or keyboard or act on a web page for them (a click on the same spot of
// another page can buy or send).
const PER_ACTION_WORDS =
  /(^|_)(send|post|reply|publish|deploy|release|delete|remove|trash|purge|destroy|wipe|erase|buy|pay|purchase|spend|charge|transfer|withdraw|checkout|shred|uninstall|install|restart|quit|kill|stop|retire|demote|promote|submit|upload|approve|sign|unlock|grant)(_|$)/i
const PER_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'request_model_use', 'cloud_media_start', 'generate_image', 'key_get', 'password_add', 'mail_move_account', 'mail_add_account',
  'mail_add_domain', 'mail_add_domain_inbox', 'run_worker_on_account', 'restart_and_update', 'pause_and_quit', 'computer', 'form_input',
  'javascript_tool', 'file_upload', 'upload_image', 'browser_batch', 'shortcuts_execute', 'browser_act', 'browser_eval', 'act', 'request_device'
])
const REAL_INPUT = /^mcp__(desktop|computer-use|remote-devices)__/

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).filter((k) => !WORDS_ONLY.has(k)).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`
}

/** A file path as the register keeps it: absolute (from the project), forward slashes, case-folded on Windows. */
export function normalPath(p: string, projectPath: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === 'win32' || /^[a-z]:[\\/]/i.test(p) || /^[a-z]:[\\/]/i.test(projectPath)
  const lib = win ? path.win32 : path.posix
  const abs = lib.isAbsolute(p) || !projectPath ? lib.normalize(p) : lib.resolve(projectPath, p)
  const s = abs.replace(/\\/g, '/').replace(/\/+$/, '')
  return win ? s.toLowerCase() : s
}

function pathOf(i: Record<string, unknown>): string {
  return str(i.file_path) || str(i.notebook_path) || str(i.path)
}

/**
 * What a grant for this step matches, or null when the step can't be held to one exact thing (an empty command, a
 * file tool with no file, an input too long to repeat). Never wider than the step: same tool, same target.
 */
export function grantMatchOf(tool: string, input: unknown, projectPath: string): GrantMatch | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (SHELL_TOOLS.has(tool)) {
    const raw = Array.isArray(i.command) ? i.command.map(String).join(' ') : str(i.command) || str(i.cmd)
    const command = squash(raw)
    return command && command.length <= MAX_MATCH ? { kind: 'command', value: command } : null
  }
  if (PATH_TOOLS.has(tool)) {
    const p = pathOf(i)
    if (!p) return null
    // A search is the same search only in the same folder with the same pattern.
    const pattern = tool === 'Glob' || tool === 'Grep' ? `${str(i.pattern)}` : ''
    const value = normalPath(p, projectPath) + (pattern ? `\n${pattern}` : '')
    return value.length <= MAX_MATCH ? { kind: 'path', value } : null
  }
  // A website is asked about and kept by its domain (ASK-28): docs.example.com/page allows example.com. Local and IP
  // addresses (no domain) keep their exact address, as before.
  const site = websiteOf(tool, i)
  if (site) return { kind: 'domain', value: site }
  return exactMatchOf(tool, i)
}

/** The address of a step that opens a website: WebFetch, and Chrome's navigate (which takes "example.com" too). */
export const CHROME_NAVIGATE = 'mcp__claude-in-chrome__navigate'
function websiteOf(tool: string, i: Record<string, unknown>): string | null {
  if (tool !== 'WebFetch' && tool !== CHROME_NAVIGATE) return null
  const url = str(i.url).trim()
  if (!url || url.length > MAX_MATCH) return null
  return siteDomainOf(url)
}

/** The exact-address (or exact-input) match: how a website grant was kept before ASK-28, and still is for local pages. */
function exactMatchOf(tool: string, i: Record<string, unknown>): GrantMatch | null {
  if (tool === 'WebFetch') {
    const url = str(i.url).trim()
    return url && url.length <= MAX_MATCH ? { kind: 'url', value: url } : null
  }
  const value = stable(i)
  return value.length <= MAX_MATCH ? { kind: 'input', value } : null
}

/** What a grant for this step may be: its own match, and for a website step also the older exact-address grant. */
function matchesOf(tool: string, input: unknown, projectPath: string): GrantMatch[] {
  const own = grantMatchOf(tool, input, projectPath)
  if (!own || own.kind !== 'domain') return own ? [own] : []
  const exact = exactMatchOf(tool, (input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
  return exact ? [own, exact] : [own]
}

export interface GrantFacts {
  tool: string
  input: unknown
  projectPath: string
  keyAsk?: boolean // the key card's own rule: only its own "Use it freely"
  safetyRule?: string | null // the safety list's rule behind this ask, when it asked ('edit-outside' may be granted)
  safetyAsked?: boolean
}

/** Why a step can't be held by a standing grant (the Bible rules that make it ask each time), or null: it may be. */
export function perActionReason(f: GrantFacts): string | null {
  const name = bare(f.tool)
  if (DECISION_TOOLS.has(name) || DECISION_TOOLS.has(f.tool)) return 'a decision, not a permission'
  if (f.keyAsk || name === 'key_get') return 'your API keys keep their own card'
  if (f.safetyAsked && f.safetyRule !== 'edit-outside') return "Evani.App's safety list asks about it each time"
  if (REAL_INPUT.test(f.tool)) return 'it uses your real mouse, keyboard or apps'
  let outward: string | null = null
  try {
    outward = outwardOf(f.tool, f.input, f.projectPath)
  } catch {
    outward = null
  }
  if (outward === 'money') return 'it spends money'
  if (outward === 'publish') return 'it publishes or deploys'
  if (f.tool.startsWith('mcp__') || !(SHELL_TOOLS.has(f.tool) || PATH_TOOLS.has(f.tool) || f.tool === 'WebFetch' || f.tool === 'WebSearch')) {
    if (spendVerdict(f.tool, f.input, { projectPath: f.projectPath })) return 'it can spend money'
    // The calling adapter checks the project's actual holds before a saved grant.
    const owner = ownerStepVerdict(f.tool, f.input, { projectPath: f.projectPath, ownerHolds: [] })
    if (owner && owner.kind !== 'outside') return owner.why
    if (/(^|_)(buy|pay|purchase|spend|charge|transfer|withdraw|checkout)(_|$)/i.test(name)) return 'it spends money or makes a payment'
    if (/(^|_)(upload|submit)(_|$)/i.test(name)) return 'it uploads or submits material'
    if (/(^|_)(send|post|reply)(_|$)/i.test(name)) return 'it sends a message or posts material'
    if (/(^|_)(delete|remove|trash|purge|destroy|wipe|erase|shred)(_|$)/i.test(name)) return 'it removes data'
    if (/(^|_)(publish|deploy|release)(_|$)/i.test(name)) return 'it publishes or deploys'
    if (/(^|_)(restart|quit|install|uninstall)(_|$)/i.test(name)) return 'it changes or restarts installed software'
    if (name === 'request_device') return 'it requests control of a device'
    if (name === 'password_add') return 'it changes your saved sign-ins'
    if (['browser_act', 'browser_eval', 'browser_batch', 'computer', 'form_input', 'javascript_tool'].includes(name)) return 'it acts on a page or device for you'
    if (PER_ACTION_TOOLS.has(name) || PER_ACTION_WORDS.test(name)) return 'this action needs your approval each time'
    return null
  }
  let category: SafetyCategory = 'irreversible'
  try {
    category = stepCategory(f.tool, f.input, f.projectPath).category
  } catch {
    category = 'irreversible'
  }
  if (category === 'irreversible') return "it can't be undone or goes outward (deleting, committing, sending)"
  return null
}

/** A short plain label for the register view. */
export function grantLabelOf(tool: string, match: GrantMatch): string {
  const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
  if (match.kind === 'command') return `Run: ${clip(match.value)}`
  if (match.kind === 'url') return `Open: ${clip(match.value)}`
  if (match.kind === 'domain') return `Open pages on ${clip(match.value)}${tool === CHROME_NAVIGATE ? ' in Chrome' : ''}`
  if (match.kind === 'path') {
    const [file, pattern] = match.value.split('\n')
    const verb = tool === 'Read' || tool === 'NotebookRead' ? 'Read' : tool === 'Glob' || tool === 'Grep' || tool === 'LS' ? 'Search' : 'Change'
    return `${verb}: ${clip(file)}${pattern ? ` (${clip(pattern, 60)})` : ''}`
  }
  return `Use ${bare(tool).replace(/_/g, ' ')}: ${clip(match.value, 120)}`
}

const sameMatch = (a: GrantMatch, b: GrantMatch) => a.kind === b.kind && a.value === b.value

// ---- Site permissions in Evani.App's own web windows (app-wide, not one project's) ----
//
// A web page's permission (the microphone in an AI account's window, accountWebWindowCore.ts accountMicRequest) is
// not a step in a project, so its grant is kept for all of Evani.App: project APP_WIDE, tool `site:<permission>`,
// matched by the site's key. The owner's own word puts the defaults in once ("owner"); revoked in Settings, a
// default is never put back (the register remembers it was given) and that site's request is refused again.

/** The project id of a grant that holds for all of Evani.App (no real project has it). */
export const APP_WIDE = '*'

export interface SiteGrantDefault {
  key: string // remembered once given: never given again after a revoke
  tool: string // `site:<permission>`
  site: string
  label: string
}

/** Given by the owner's own word (2026-11-14, in chat: "we need to allow microphone, when in the usage browsers"). */
export const SITE_GRANT_DEFAULTS: readonly SiteGrantDefault[] = [
  { key: 'microphone:claude', tool: 'site:microphone', site: 'claude', label: 'Microphone for claude.ai in its AI account windows' },
  { key: 'microphone:openai', tool: 'site:microphone', site: 'openai', label: 'Microphone for ChatGPT (chatgpt.com) in its AI account windows' }
]

/** Whether a site permission would be allowed with no register to read (the defaults). */
export const siteDefaultAllows = (tool: string, site: string): boolean => SITE_GRANT_DEFAULTS.some((d) => d.tool === tool && d.site === site)

/** The register itself: grants by project, looked up by exact tool and match. */
export class PermissionRegister {
  private grants: PermissionGrant[]
  private seq = 0
  constructor(entries: unknown = []) {
    this.grants = (Array.isArray(entries) ? entries : []).filter(isGrant)
  }

  /** The grant that covers this step in this project, if any (null for a step that always asks). */
  find(project: string, f: GrantFacts): PermissionGrant | null {
    if (perActionReason(f)) return null
    const matches = matchesOf(f.tool, f.input, f.projectPath)
    if (!matches.length) return null
    return this.grants.find((g) => g.project === project && g.tool === f.tool && matches.some((m) => sameMatch(g.match, m))) ?? null
  }

  // Separate from generic input matches. Neither history imports nor a normal Allow can create these.
  codexRead(read: CodexRead, rememberAt?: number): PermissionGrant | null {
    const { project, tool, scope, label } = read
    if (!project || project === APP_WIDE || !scope) return null
    const had = this.grants.find(g => g.project === project && g.tool === tool && g.source === 'card' &&
      g.match.kind === 'codex-read' && g.match.value === scope)
    if (had || rememberAt === undefined) return had ?? null
    const grant: PermissionGrant = {
      id: `pg-read-${rememberAt.toString(36)}-${++this.seq}`, project, tool, label,
      match: { kind: 'codex-read', value: scope }, source: 'card', grantedAt: rememberAt
    }
    this.grants.push(grant)
    return grant
  }

  /** Match only a freshly verified action, on the same connection and account. */
  toolRead(read: VerifiedToolRead, remember?: { scope: ToolGrantScope; at: number }): PermissionGrant | null {
    if (!read.project || read.project === APP_WIDE || !read.projectPath || !read.binding || !read.tool) return null
    const find = (scope: ToolGrantScope) => {
      const project = scope === 'app' ? APP_WIDE : read.project
      const value = createHash('sha256').update(JSON.stringify([
        'verified-read-v1', scope, read.binding, read.tool,
        scope === 'project' ? normalPath(read.projectPath, '') : null
      ])).digest('hex')
      const match: GrantMatch = { kind: 'tool-read', value }
      const existing = this.grants.find(g => g.project === project && g.tool === read.tool && sameMatch(g.match, match))
      if (existing || remember?.scope !== scope) return existing ?? null
      const grant: PermissionGrant = {
        id: `pg-tool-${randomUUID()}`, project, tool: read.tool, label: read.toolLabel,
        match, source: 'card', grantedAt: remember.at
      }
      this.grants.push(grant)
      return grant
    }
    return remember ? find(remember.scope) : find('project') ?? find('app')
  }

  /** Marks a grant used (when it let a step through with no card). */
  used(id: string, at: number): void {
    const g = this.grants.find((x) => x.id === id)
    if (!g) return
    g.lastUsedAt = at
    g.uses = (g.uses ?? 0) + 1
  }

  /**
   * The owner allowed this step on a card: keep it (null when it may not be kept). An existing grant is returned as is.
   * `exact`: keep the exact address, not the site (an approval from before ASK-28, brought in from a chat's history:
   * it allowed that one page, so it is never widened to the whole site).
   */
  add(project: string, f: GrantFacts, source: GrantSource, at: number, o: { exact?: boolean } = {}): PermissionGrant | null {
    if (!project || perActionReason(f)) return null
    const own = grantMatchOf(f.tool, f.input, f.projectPath)
    const match = o.exact && own?.kind === 'domain' ? exactMatchOf(f.tool, (f.input && typeof f.input === 'object' ? f.input : {}) as Record<string, unknown>) : own
    if (!match) return null
    const had = this.grants.find((g) => g.project === project && g.tool === f.tool && sameMatch(g.match, match))
    if (had) return had
    const g: PermissionGrant = { id: `pg-${at.toString(36)}-${(++this.seq).toString(36)}-${Math.random().toString(36).slice(2, 7)}`, project, tool: f.tool, match, label: grantLabelOf(f.tool, match), grantedAt: at, source }
    this.grants.push(g)
    return g
  }

  /** Revokes one grant: the next matching step asks again. */
  revoke(id: string): PermissionGrant | null {
    const i = this.grants.findIndex((g) => g.id === id)
    if (i < 0) return null
    return this.grants.splice(i, 1)[0]
  }

  /** Drops every grant of a project that is gone. */
  forgetProject(project: string): number {
    const before = this.grants.length
    this.grants = this.grants.filter((g) => g.project !== project)
    return before - this.grants.length
  }

  /** The app-wide grant for this site permission, if it is there. */
  siteGrant(tool: string, site: string): PermissionGrant | null {
    return this.grants.find((g) => g.project === APP_WIDE && g.tool === tool && g.match.kind === 'site' && g.match.value === site) ?? null
  }

  /** Puts in the defaults not given before (`given`: their keys, updated). Returns how many were added. */
  seedSiteDefaults(given: Set<string>, at: number): number {
    let added = 0
    for (const d of SITE_GRANT_DEFAULTS) {
      if (given.has(d.key)) continue
      given.add(d.key)
      if (this.siteGrant(d.tool, d.site)) continue
      this.grants.push({ id: `pg-${at.toString(36)}-${(++this.seq).toString(36)}-${d.key.replace(/[^a-z0-9]/gi, '')}`, project: APP_WIDE, tool: d.tool, match: { kind: 'site', value: d.site }, label: d.label, grantedAt: at, source: 'owner' })
      added++
    }
    return added
  }

  list(project?: string): PermissionGrant[] {
    return this.grants.filter((g) => !project || g.project === project).map((g) => ({ ...g, match: { ...g.match } }))
  }
  entries(): PermissionGrant[] {
    return this.list()
  }
}

function isGrant(g: unknown): g is PermissionGrant {
  const x = g as PermissionGrant
  return !!x && typeof x === 'object' && typeof x.id === 'string' && typeof x.project === 'string' && typeof x.tool === 'string' &&
    !!x.match && ['command', 'path', 'url', 'input', 'site', 'domain', 'codex-read', 'tool-read'].includes(x.match.kind) && typeof x.match.value === 'string' &&
    typeof x.grantedAt === 'number' && (x.source === 'card' || x.source === 'imported' || x.source === 'owner') && typeof x.label === 'string' &&
    (x.match.kind === 'tool-read'
      ? x.source === 'card' && /^[a-f0-9]{64}$/.test(x.match.value)
      : (x.match.kind === 'site') === (x.project === APP_WIDE))
}

/** The register view's rows (newest first), with each project's name. */
export function grantViews(grants: PermissionGrant[], projectName: (id: string) => string | undefined): PermissionGrantView[] {
  return [...grants]
    .sort((a, b) => b.grantedAt - a.grantedAt)
    .map((g) => ({
      id: g.id,
      projectId: g.project,
      project: g.project === APP_WIDE ? 'All of Evani.App' : (projectName(g.project) ?? 'A project no longer in Evani.App'),
      tool: g.tool,
      kind: g.match.kind,
      label: g.label,
      target: g.match.kind === 'tool-read' ? g.tool : g.match.kind === 'codex-read' ? g.label : g.match.value,
      grantedAt: g.grantedAt,
      source: g.source,
      ...(g.lastUsedAt ? { lastUsedAt: g.lastUsedAt } : {}),
      ...(g.uses ? { uses: g.uses } : {})
    }))
}

// ---- Earlier approvals, brought in once as imported grants ----

/** A step that an earlier Allow card in a chat's saved history was about: read back from the card's own Details. */
export function stepFromCard(item: { kind?: string; decided?: string; raw?: string; keyUse?: unknown; granted?: unknown; keyChoice?: unknown }): { tool: string; input: Record<string, unknown> } | null {
  if (item?.kind !== 'permission' || item.decided !== 'allow' || typeof item.raw !== 'string' || item.keyUse || item.keyChoice) return null
  const lines = item.raw.split('\n')
  const field = (name: string) => {
    const at = lines.findIndex((l) => l.startsWith(`${name}: `))
    return at < 0 ? '' : lines[at].slice(name.length + 2)
  }
  const tool = field('Step type').trim()
  if (!tool) return null
  // A command can run over several lines: everything from "Command: " up to the next known field.
  const KNOWN = /^(Description given|Claude Code's note|Claude Code's wording|Step type): /
  const at = lines.findIndex((l) => l.startsWith('Command: '))
  if (at >= 0) {
    const rest: string[] = [lines[at].slice('Command: '.length)]
    for (let k = at + 1; k < lines.length && !KNOWN.test(lines[k]); k++) rest.push(lines[k])
    const command = rest.join('\n')
    if (command.endsWith('…')) return null // clipped on the card: not the exact command
    return { tool, input: { command } }
  }
  const file = field('File')
  if (file) return { tool, input: { file_path: file } }
  const url = field('Address')
  if (url) return { tool, input: { url } }
  const json = field('Input')
  if (json && !json.endsWith('…')) {
    try {
      const input = JSON.parse(json)
      if (input && typeof input === 'object' && !Array.isArray(input)) return { tool, input }
    } catch {
      return null
    }
  }
  return null
}

/** Earlier allowed cards of a project, brought in as imported grants (each once). Returns how many were added. */
export function importEarlier(register: PermissionRegister, project: string, projectPath: string, items: unknown[], at: number): number {
  let added = 0
  for (const item of items) {
    const step = stepFromCard((item ?? {}) as Parameters<typeof stepFromCard>[0])
    if (!step) continue
    // A card from an edit outside the project answered with its folder grant is covered by that grant already.
    if ((item as { granted?: unknown }).granted) continue
    const before = register.list(project).length
    const g = register.add(project, { tool: step.tool, input: step.input, projectPath }, 'imported', at, { exact: true })
    if (g && register.list(project).length > before) added++
  }
  return added
}
