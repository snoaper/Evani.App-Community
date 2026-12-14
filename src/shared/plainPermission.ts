// The words on an Allow card: a plain question about what will happen, never a tool name.
//
// Claude Code asks "may I use Bash?"; the person at the keyboard cares about "may it make the city
// world 100 x 100 m?". So the card says:
//   title        a question built from the step's own short description (a shell step's
//                `description`, a worker's own words), else a plain sentence from what is known
//   consequence  one plain line when the step goes outward or is hard to undo ("This updates the
//                live website", "This sends an email", "This deletes ..."), found with the same
//                classifiers the safety list uses (away.ts askKinds, tessCommand.ts classifyCommand)
//   who          the project and thread asking
//   raw          the command or file path, kept for the closed "Details" part of the card only
//
// Nothing here allows or refuses anything: it is only wording (chat.ts canUseTool shows the card).
//
// Pure (no Electron), so tests/plainPermission.test.mjs can check it and the "needs you" copy
// (attentionCore.ts permissionItem) uses the same text.

import { askKinds, type AskKind } from './away'
import { REASONS, classifyCommand } from './tessCommand'
import { gateOf } from './bypassGate'
import { commandWordRisks, destructiveCommand, insideProject } from './safety'
import { siteDomain, siteLabel } from './siteDomain'

export interface PlainPermissionInput {
  tool: string
  input?: unknown
  projectName?: string
  projectPath?: string
  // The thread asking when it is a worker (its task), else unset.
  thread?: string
  // What Claude Code itself said about the step (kept for Details only).
  sdkTitle?: string
  sdkDescription?: string
  // The Bypass gate's verdict for the step (bypassGate.ts gateOf), when there is one: its plain question and
  // consequence are used as given, and take the place of this file's own guess at the consequence.
  gate?: { kind: string; question?: string; consequence?: string }
}

export interface PlainPermission {
  label: string // the question
  consequence?: string // one plain line when it goes outward or is hard to undo
  outward: boolean // the consequence is about something outward or hard to undo
  who?: string
  site?: string // the website's full domain, when the question had to shorten it (shown under it, with a tooltip)
  raw: string // for "Details" only
}

const MAX_QUESTION = 140

// "100x100m" reads badly to someone who isn't technical.
export function plainText(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(km|cm|mm|px|m)\b/gi, '$1 × $2 $3')
    .trim()
}

// Words that name the tool or the shell: never on the card face.
const JARGON = /\b(bash|power\s?shell|pwsh|git bash|cmd\.exe|multiedit|write tool|edit tool|bash tool|the tool|tool call)\b/i
const SHELL_PHRASE = /\b(using|via|with|in|through|by running|by using|from)\s+(the\s+)?(git\s*bash|bash|power\s?shell|pwsh|cmd(\.exe)?|terminal|shell)\b/gi

const lowerFirst = (s: string): string => (/^[A-Z][a-z]+(\s|$)/.test(s) ? s[0].toLowerCase() + s.slice(1) : s)
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// A step's own description as a plain question. Null when it can't be one (empty, or it names a tool).
export function questionFromDescription(description: unknown): string | null {
  let text = plainText(String(description ?? '')).replace(SHELL_PHRASE, '').replace(/\s+/g, ' ').replace(/[\s.:;,-]+$/, '').trim()
  if (text.length < 3 || JARGON.test(text)) return null
  text = clip(text, MAX_QUESTION)
  if (text.endsWith('?')) return text[0].toUpperCase() + text.slice(1)
  if (/^(go ahead|ok(ay)?|shall|should|can|may|could|would|do|does|is|are)\b/i.test(text)) return `${text[0].toUpperCase()}${text.slice(1)}?`
  const first = text.split(' ')[0]
  const gerund = /ing$/i.test(first) && first.length > 4 && !/^(thing|string|nothing|something|anything|everything|spring|ring|king|ping)$/i.test(first)
  return `Go ahead ${gerund ? 'with' : 'and'} ${lowerFirst(text)}?`
}


const SHELLS = new Set(['Bash', 'PowerShell'])
const EDITS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const READS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'])
const WEB = new Set(['WebFetch', 'WebSearch'])

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

// In the project folder, or one of its work folders (a helper's worktree, the dev work folder: safety.ts).
function inside(folder: string, file: string): boolean {
  const n = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const f = n(folder)
  const x = n(file)
  return !!f && (x === f || x.startsWith(`${f}\\`) || insideProject(folder, file))
}

const pathOf = (i: Record<string, unknown>): string => str(i.file_path) || str(i.notebook_path) || str(i.path)

// ---- The plain consequence line ----

// Most serious first. One or two of these go on the card.
const CONSEQUENCE: Partial<Record<AskKind, string>> = {
  money: 'This involves money or a payment.',
  delete: 'This deletes or replaces things, and you may not be able to get them back.',
  messages: 'This sends a message or an email to people.',
  post: 'This posts something publicly.',
  restart: 'This restarts or updates Evani.App.',
  credentials: 'This involves a password, a key or a sign-in.',
  outside: 'This reaches outside this project.'
}
const KIND_ORDER: AskKind[] = ['money', 'deploy', 'push', 'delete', 'messages', 'post', 'restart', 'credentials', 'commit', 'outside']

// Shell variables and fields: $1, $NF, ${name}, $_, $env:PATH, $(...), $?, $#.
const SHELL_VAR = /\$(\{[^}]*\}|\(|\d+|[A-Za-z_]\w*(:\w+)?|[_?#@*!$-])/g

const UPLOAD =/\b(upload\w*|s3 (cp|sync|mv)|put-object|scp|rsync|gsutil (cp|rsync)|aws s3|az storage blob upload|firebase storage|curl\b[^|;&]*\s(-T|--upload-file|-F)\b)/i
const SEND_EMAIL = /\b(send\w*|mail)\b[^.]{0,30}\b(e-?mails?|newsletters?|sms)\b|\bsend[-_ ]?mail\b/i

function deployLine(text: string): string {
  if (/evani\.app/i.test(text)) return 'This publishes it to the live evani.app site.'
  if (/\b(app store|play store|google play|testflight)\b/i.test(text)) return 'This sends it to an app store.'
  if (/\b(live|production|prod)\b/i.test(text) || /\b(wrangler|vercel|netlify|firebase|surge|fly(ctl)?|heroku)\b/i.test(text)) return 'This updates the live website.'
  return 'This publishes or releases something for other people.'
}

// What the step would do that can't be undone or goes outward, in plain words (at most two lines).
export function consequenceFor(tool: string, input: unknown, projectPath = ''): string | undefined {
  const i = rec(input)
  const lines: string[] = []
  const add = (line: string) => lines.includes(line) || lines.push(line)

  const mcp = mcpStep(tool)
  if (mcp?.consequence) add(mcp.consequence)

  const description = str(i.description)
  const command = SHELLS.has(tool) ? str(i.command) : ''
  const text = `${description} ${command}`
  if (text.trim()) {
    // In a command, "$1", "$NF", "${x}", "$_" or "$env:X" is a shell variable, never a price.
    const commandWords = command.replace(SHELL_VAR, ' ')
    // A command's words never make it a delete on their own ("watchers.delete(fn)" in code an in-project
    // edit writes is not deleting anything): what the command does decides that (safety.ts destructiveCommand).
    const kinds = new Set<AskKind>([...askKinds({ question: description, reason: '', impact: '' }, 'question'), ...(command ? commandWordRisks(commandWords) : [])])
    const destructive = !!command && destructiveCommand(command, projectPath)
    if (destructive) kinds.add('delete')
    // A real payment (a payment service, a cloud purchase, a crypto transfer), read the way the Bypass gate reads it.
    if (command && gateOf(tool, input, projectPath).kind === 'spend') kinds.add('money')
    for (const kind of KIND_ORDER) {
      if (!kinds.has(kind)) continue
      if (kind === 'deploy') add(deployLine(text))
      else if (kind === 'push') add('This sends your changes to an online copy of the project.')
      else if (kind === 'commit') {
        if (!kinds.has('push')) add("This saves the changes in the project's history.")
      } else if (CONSEQUENCE[kind]) add(CONSEQUENCE[kind] as string)
    }
    if (UPLOAD.test(text)) add('This uploads files to another computer or an online service.')
    if (SEND_EMAIL.test(text)) add('This sends an email.')
  }
  if (command) {
    const verdict = classifyCommand(command, { shell: 'powershell', cwd: projectPath || 'C:\\' })
    const reasons = verdict.reasons as string[]
    // Clearing a temp or test folder a test made loses nothing (safety.ts scratchOnlyDeletes): no delete line for it.
    if (reasons.includes(REASONS.deletes) && destructiveCommand(command, projectPath) && !lines.includes(CONSEQUENCE.delete as string)) add('This deletes files or data, and you may not be able to get them back.')
    if (reasons.includes(REASONS.outward) && !lines.length) add('This sends your code or data to another computer or an online service.')
    if (reasons.includes(REASONS.registry) || reasons.includes(REASONS.system) || reasons.includes(REASONS.power) || reasons.includes(REASONS.permissions)) add('This changes how this computer is set up.')
    if (reasons.includes(REASONS.kills)) add('This stops programs that are running.')
    if (reasons.includes(REASONS.installs)) add('This installs or changes software on this computer.')
  }
  if (EDITS.has(tool) && projectPath) {
    const p = pathOf(i)
    if (p && !inside(projectPath, p)) add('This changes a file outside the project folder.')
  }
  if (READS.has(tool) && projectPath) {
    const p = pathOf(i)
    if (p && !inside(projectPath, p)) add('This looks at a file outside the project folder.')
  }
  return lines.length ? lines.slice(0, 2).join(' ') : undefined
}

// ---- Connected services (MCP tools): a few Evani.App ones are worth naming ----

function mcpStep(tool: string): { question: string; consequence?: string } | null {
  const name = /^mcp__(.+?)__(.+)$/.exec(tool)?.[2] ?? ''
  if (!name) return null
  if (name === 'mail_send') return { question: 'Send this email?', consequence: 'This sends an email.' }
  if (name === 'mail_delete_permanently') return { question: 'Delete this email for good?', consequence: 'This deletes it for good.' }
  if (/^mail_(trash|move|archive|move_account)$/.test(name)) return { question: 'Move this email?' }
  if (/^evani_publish/.test(name)) return { question: 'Publish this to the Evani library?', consequence: 'This puts it on the live Evani library for other people.' }
  if (name === 'restart_and_update') return { question: 'Restart Evani.App to bring in the update?', consequence: 'This closes and reopens Evani.App.' }
  if (name === 'pause_and_quit') return { question: 'Pause the work and close Evani.App?', consequence: 'This closes Evani.App.' }
  if (/^x_(draft|sign)/.test(name)) return { question: 'Save a draft post for X?' }
  return null
}

// ---- The question when the step has no usable description ----

function fallbackQuestion(tool: string, i: Record<string, unknown>, project: string, projectPath: string): string {
  const where = project ? ` in the ${project} project` : ''
  const mcp = mcpStep(tool)
  if (mcp) return mcp.question
  if (SHELLS.has(tool)) return `Run a step${where}?`
  if (EDITS.has(tool)) {
    const p = pathOf(i)
    if (p && projectPath && !inside(projectPath, p)) return 'Change a file outside the project folder?'
    return tool === 'Write' ? `Create or replace a file${where}?` : `Change a file${where}?`
  }
  if (READS.has(tool)) {
    const p = pathOf(i)
    if (p && projectPath && !inside(projectPath, p)) return 'Look at a file outside the project folder?'
    return `Look through the files${where}?`
  }
  if (WEB.has(tool)) {
    if (tool === 'WebFetch') {
      // The website by its domain (ASK-28): one Allow covers all its pages. A local or IP address keeps its host.
      const domain = siteDomain(str(i.url))
      if (domain) return `Allow access to ${siteLabel(domain)}?`
      const host = /^https?:\/\/([^/\s]+)/i.exec(str(i.url))?.[1]
      if (host) return `Open a web page on ${host}?`
      return 'Open a web page?'
    }
    return 'Search the internet?'
  }
  if (tool === 'ExitPlanMode') return 'Go ahead with this plan?'
  if (tool === 'Agent' || tool === 'Task') return `Hand this to a helper${where}?`
  return `Go ahead with a step${where}?`
}

// ---- Details: the raw step, closed by default ----

function rawFor(p: PlainPermissionInput, i: Record<string, unknown>): string {
  const lines: string[] = []
  if (SHELLS.has(p.tool)) lines.push(`Command: ${clip(str(i.command), 4000)}`)
  else if (pathOf(i)) lines.push(`File: ${pathOf(i)}`)
  else if (str(i.url)) lines.push(`Address: ${str(i.url)}`)
  else if (str(i.query)) lines.push(`Search: ${str(i.query)}`)
  else {
    let json = ''
    try {
      json = JSON.stringify(i)
    } catch {
      json = ''
    }
    if (json && json !== '{}') lines.push(`Input: ${clip(json, 1000)}`)
  }
  if (str(i.description)) lines.push(`Description given: ${str(i.description)}`)
  if (p.sdkDescription && p.sdkDescription !== str(i.description) && !lines.some((l) => l.includes(p.sdkDescription as string))) lines.push(`Claude Code's note: ${clip(p.sdkDescription, 600)}`)
  if (p.sdkTitle) lines.push(`Claude Code's wording: ${clip(p.sdkTitle, 400)}`)
  lines.push(`Step type: ${p.tool}`)
  return lines.join('\n')
}

// ---- The whole card ----

// Up to two distinct lines, the first one's meaning first.
function joinLines(...parts: (string | undefined)[]): string | undefined {
  const lines: string[] = []
  for (const part of parts) for (const line of String(part ?? '').split(/(?<=\.)\s+/).filter(Boolean)) if (!lines.includes(line)) lines.push(line)
  return lines.length ? lines.slice(0, 2).join(' ') : undefined
}

export function plainPermission(p: PlainPermissionInput): PlainPermission {
  const i = rec(p.input)
  const project = (p.projectName ?? '').trim()
  const projectPath = p.projectPath ?? ''
  const mcp = mcpStep(p.tool)
  // A shell step's own description first; for the other tools a worker's description, if it gave one.
  // A website ask always names its domain (ASK-28), never the step's own words or the page's full address.
  const domain = p.tool === 'WebFetch' ? siteDomain(str(i.url)) : null
  const own = mcp || domain ? null : questionFromDescription(i.description)
  const gated = p.gate && p.gate.kind !== 'allow' ? p.gate : undefined
  const label = own ?? (gated?.question && !mcp && !domain ? gated.question : fallbackQuestion(p.tool, i, project, projectPath))
  const consequence = joinLines(gated?.consequence, consequenceFor(p.tool, i, projectPath))
  const thread = p.thread ? plainText(p.thread) : ''
  return {
    label,
    ...(consequence ? { consequence } : {}),
    outward: !!consequence,
    ...(thread ? { who: project ? `${project} › ${thread}` : thread } : {}),
    ...(domain && siteLabel(domain) !== domain ? { site: domain } : {}),
    raw: rawFor(p, i)
  }
}
