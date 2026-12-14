// CEO mode's one list of tools (OWN-13; the fifth review's MF1). Every tool an agent can be given is named here with
// what CEO mode makes of it, so the money lock, the key lock and his holds read every tool that can run a command, open
// a page or start a session, not only Bash and PowerShell:
//   - shellLineOf: the shell line a step runs (Bash, PowerShell, Monitor's command, run_as_admin's command). The money
//     reading (moneyGuard.ts spendStepOf, unknownWriteOf), the key reading (keyPrint.ts, keyRedact.ts), the hold and
//     publish reading (ownerSteps.ts) and the push reading (pushGuard.ts) all read it.
//   - laterWritesOf: the commands a written file runs later (Claude Code's settings hooks, .mcp.json servers, slash
//     commands and skills; the sixth review's SF1), read as shell lines by the same four readings.
//   - ceoUnlistedWhy: fail closed. In CEO mode a tool that isn't on this list and could run a command, act in a page or
//     start AI work its checks can't follow is refused (src/main/moneyGuard.ts ceoStepGuard); so is AI work that runs
//     outside them (a cloud routine, a remote sub-agent, a Workflow's cloud agents) and a shell line that writes a file
//     that runs commands later. Reads, edits and other servers' plain tools go on as before.
// tests/ceoTools.test.mjs fails when a tool appears (Evani.App's registry, Claude Code's own tool list) that isn't here.
//
// Pure: no Node imports, nothing from the readers above (they import this). Never throws.

/** What CEO mode makes of a tool. */
export type CeoToolKind =
  | 'read' // reads or looks only (files, a search, a fetched page, a status)
  | 'note' // changes only the session's own notes, plan or questions
  | 'write' // edits files (read by the money lock's written-code check and the key lock)
  | 'shell' // runs a shell line (read by every shell check through shellLineOf)
  | 'browser' // opens or acts in a web page (read by the page, button and tab checks)
  | 'desktop' // acts in desktop apps (read by the desktop check; terminals and code editors are refused in every mode)
  | 'session' // starts or schedules AI work that keeps CEO mode's checks (a sub-agent, a schedule, a worker)
  | 'outside' // starts AI work CEO mode's checks can't follow: refused in CEO mode, except its reads
  | 'app' // Evani.App's or Claude's own tool, with its own cards and checks (ask_user, key_get, mail_send, Artifact ...)

const k = (kind: CeoToolKind, names: readonly string[]): [string, CeoToolKind][] => names.map((n) => [n, kind])

/**
 * Claude Code's own tools, Codex's names as its hooks give them, and the older names some engines still send. A tool
 * whose name isn't here, on Evani.App's list or a known server goes through ceoUnlistedWhy.
 */
export const CEO_NATIVE_TOOLS: ReadonlyMap<string, CeoToolKind> = new Map([
  ...k('shell', ['Bash', 'PowerShell', 'Monitor']),
  ...k('read', [
    'Read', 'Glob', 'Grep', 'LS', 'LSP', 'NotebookRead', 'WebSearch', 'WebFetch', 'ToolSearch', 'TaskGet', 'TaskList', 'TaskOutput',
    'BashOutput', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'CronList', 'ListAgents', 'ReadNotifications',
    'view_image', 'web_search'
  ]),
  ...k('note', [
    'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskStop', 'KillShell', 'KillBash', 'EnterPlanMode', 'ExitPlanMode',
    'AskUserQuestion', 'SendMessage', 'PushNotification', 'ReportFindings', 'SendFeedback', 'ProposeGoal', 'ProposeSkills',
    'ShowOnboardingRolePicker', 'OfferChromeSetup', 'EnterWorktree', 'ExitWorktree', 'StructuredOutput', 'CronDelete', 'RefreshMcpTools'
  ]),
  ...k('write', ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']),
  // Sub-agents, skills, workflows and schedules run in this same session, so its hooks (and CEO mode's checks) read
  // every step they take. A sub-agent sent to a cloud environment doesn't: ceoUnlistedWhy refuses that one.
  ...k('session', ['Agent', 'Task', 'Skill', 'Workflow', 'CronCreate', 'ScheduleWakeup']),
  // A cloud routine (Claude Code's RemoteTrigger) is a second AI session in Anthropic's cloud, outside every check.
  ...k('outside', ['RemoteTrigger']),
  // Claude's own services, each held by its own check (publishGateCore.ts holds a claude.ai page for his click).
  ...k('app', ['Artifact', 'Projects', 'DesignSync', 'ClaudeDesign', 'image_genimagegen', 'image_gen.imagegen', 'image_gen__imagegen', 'image_gen/imagegen'])
])

/**
 * Claude Code's tool inputs as its SDK names them (node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts), each to
 * the tool names it is sent under (none: not a tool of its own). tests/ceoTools.test.mjs reads that file: a new input
 * there that isn't here fails it, so a new Claude Code tool is classed before CEO mode meets it.
 */
export const SDK_TOOL_INPUTS: Readonly<Record<string, readonly string[]>> = {
  AgentInput: ['Agent', 'Task'],
  BashInput: ['Bash'],
  ExitPlanModeInput: ['ExitPlanMode'],
  FileEditInput: ['Edit'],
  FileReadInput: ['Read'],
  FileWriteInput: ['Write'],
  GlobInput: ['Glob'],
  GrepInput: ['Grep'],
  TaskStopInput: ['TaskStop', 'KillShell'],
  ListMcpResourcesInput: ['ListMcpResourcesTool'],
  RefreshMcpToolsInput: ['RefreshMcpTools'],
  McpInput: [], // a connected server's tool: its own mcp__ name
  NotebookEditInput: ['NotebookEdit'],
  ReadMcpResourceDirInput: ['ReadMcpResourceDirTool'],
  ReadMcpResourceInput: ['ReadMcpResourceTool'],
  ReportFindingsInput: ['ReportFindings'],
  TodoWriteInput: ['TodoWrite'],
  WebFetchInput: ['WebFetch'],
  WebSearchInput: ['WebSearch'],
  AskUserQuestionInput: ['AskUserQuestion'],
  SendFeedbackInput: ['SendFeedback'],
  ClaudeDesignInput: ['DesignSync', 'ClaudeDesign'],
  ProjectsInput: ['Projects'],
  EnterPlanModeInput: ['EnterPlanMode'],
  TaskCreateInput: ['TaskCreate'],
  TaskGetInput: ['TaskGet'],
  TaskUpdateInput: ['TaskUpdate'],
  TaskListInput: ['TaskList'],
  WorkflowInput: ['Workflow'],
  CronCreateInput: ['CronCreate'],
  CronDeleteInput: ['CronDelete'],
  CronListInput: ['CronList'],
  ScheduleWakeupInput: ['ScheduleWakeup'],
  RemoteTriggerInput: ['RemoteTrigger'],
  ShowOnboardingRolePickerInput: ['ShowOnboardingRolePicker'],
  OfferChromeSetupInput: ['OfferChromeSetup'],
  ReadNotificationsInput: ['ReadNotifications'],
  MonitorInput: ['Monitor'],
  ProposeSkillsInput: ['ProposeSkills'],
  ProposeGoalInput: ['ProposeGoal'],
  ArtifactInput: ['Artifact'],
  PushNotificationInput: ['PushNotification'],
  EnterWorktreeInput: ['EnterWorktree'],
  ExitWorktreeInput: ['ExitWorktree']
}

/**
 * Evani.App's own tools by bare name (src/shared/toolRegistry.ts TOOL_REGISTRY; tests/ceoTools.test.mjs keeps the two
 * the same). Every one not named below is 'app': it answers inside Evani.App with its own cards and checks.
 */
const EVANI_KINDS: ReadonlyMap<string, CeoToolKind> = new Map([
  // The Browser tab (browserTool.ts): read by the page, button and tab checks.
  ...k('browser', ['browser_page', 'browser_logs', 'browser_act', 'browser_eval', 'browser_emulate', 'browser_monitor']),
  // One PowerShell command as administrator (adminPromptsTool.ts): its command is a shell line.
  ...k('shell', ['run_as_admin']),
  // Evani.App's sessions: every one gets CEO mode's hooks (procOwner.ts withMoneyGuard) and keeps its job's mode.
  ...k('session', ['run_worker_on_account', 'run_worker', 'hand_off', 'schedule_create', 'thread_restart', 'thread_resume', 'workflow_assign']),
  // Reads only.
  ...k('read', [
    'project_goal', 'rules_read', 'next_steps_list', 'x_status', 'x_read_feed', 'x_read_mentions', 'x_read_my_posts', 'x_read_profile', 'x_search',
    'workflow_status', 'workflow_list', 'workflow_read', 'list_devices', 'mail_list_accounts', 'mail_list', 'mail_read', 'mail_search',
    'threads_list_stale', 'list_threads', 'get_thread', 'list_other_pc_threads', 'get_other_pc_thread', 'evani_status', 'evani_search',
    'evani_list_assets', 'evani_my_items', 'evani_publish_check', 'resource_check', 'disk_scan', 'evani_map', 'file_register_list', 'password_status',
    'password_list', 'evani_dev_tab_status', 'design_access_status', 'key_list', 'model_provider_list', 'video_clip_status', 'cloud_media_models',
    'cloud_media_status', 'model_use_catalog', 'game_engine_status', 'custom_tab_guide', 'custom_tab_list', 'custom_tab_check',
    'custom_tab_actions', 'custom_tab_read', 'motion_frame', 'motion_status', 'motion_export_status', 'collab_status', 'collab_list_files',
    'collab_read_file', 'collab_inbox', 'files_status', 'files_changes', 'files_diff', 'worker_status', 'project_read', 'project_search', 'quick_check'
  ])
])

/** The tools of Evani.App's own servers, by bare name, that CEO mode knows (for tests/ceoTools.test.mjs). */
export const CEO_EVANI_SERVERS = ['vibedeck', 'x-share', 'desktop'] as const
// Every Evani.App tool CEO mode has met: filled from the registry's names by the test's own check, and read at run time
// only through evaniKindOf (a bare name it has never seen goes through the unlisted check like any other server's).
const EVANI_NAMES = new Set<string>([
  'restart_and_update', 'pause_and_quit', 'ask_user', 'ask_orchestrator', 'answer_worker', 'share_root_cause', 'offer_handoff', 'deliver_file',
  'studio_review', 'html_preview', 'show_in_chat', 'next_steps_update', 'next_steps_review', 'browser_make_image', 'x_sign_in', 'x_draft_post',
  'x_draft_reply', 'submit_plan', 'plan_update', 'request_review', 'workflow_start', 'workflow_step', 'workflow_report_problem', 'workflow_create',
  'workflow_patch', 'workflow_rollback', 'request_device', 'release_device', 'unlock_device', 'headset_preview', 'mail_add_account',
  'mail_remove_pending_account', 'mail_add_domain', 'mail_add_domain_inbox', 'mail_undo_domain_switch', 'mail_move_account', 'mail_flag', 'mail_move',
  'mail_archive', 'mail_trash', 'mail_send', 'mail_delete_permanently', 'threads_archive', 'thread_archive', 'thread_restore', 'thread_edit',
  'thread_repair', 'thread_pause', 'gate_recheck', 'thread_fix_state', 'research_resolve', 'research_save', 'evani_download', 'evani_fork',
  'evani_publish', 'evani_publish_version', 'evani_commons_submit', 'file_register_review', 'file_register_add', 'password_add', 'evani_dev_show_game',
  'key_get', 'pause_jobs', 'resume_jobs', 'request_tab', 'model_provider_add', 'model_provider_remove', 'mcp_add', 'request_admin_for_job',
  'video_clip_start', 'video_clip_cancel', 'generate_image', 'cloud_media_start', 'cloud_media_cancel', 'cloud_media_save', 'request_model_use',
  'game_engine_review_fallback', 'custom_tab_import_review', 'custom_tab_install', 'custom_tab_create', 'custom_tab_update', 'custom_tab_remove',
  'custom_tab_call', 'motion_open', 'motion_create_job', 'motion_write', 'motion_export', 'request_phone_approval', 'cancel_phone_approval',
  'collab_request_lease', 'collab_renew_lease', 'collab_write_file', 'collab_release_lease', 'collab_say_to_room', 'collab_ask_my_owner',
  'collab_propose_decision', 'collab_please_finish', 'files_reserve', 'files_release', 'files_submit', 'files_update', 'submit_report', 'job_plan',
  'job_resume', 'egm', 'x_list_recent_posts', 'x_list_drafts', 'x_media_guidelines', 'windows', 'open', 'read', 'look', 'act',
  ...EVANI_KINDS.keys()
])
/** Every bare name of Evani.App's own tools CEO mode has classed (tests). */
export const ceoEvaniNames = (): ReadonlySet<string> => EVANI_NAMES

const CHROME = 'mcp__claude-in-chrome__'
const DESKTOP = 'mcp__desktop__'
const EVANI_PREFIX = /^mcp__(vibedeck|x-share)__(.+)$/
// Claude in Chrome's tools and Evani.App's desktop tools, by name: another server that happens to be called "desktop" or
// "claude-in-chrome" isn't trusted by its prefix (the sixth review's SF4, probe29). A tool of theirs not named here goes
// through the unlisted check like any other server's (a browser one that acts or opens a page is read there).
export const CEO_CHROME_TOOLS: ReadonlySet<string> = new Set([
  'browser_batch', 'computer', 'file_upload', 'find', 'form_input', 'get_page_text', 'gif_creator', 'javascript_tool', 'list_connected_browsers',
  'navigate', 'read_console_messages', 'read_network_requests', 'read_page', 'resize_window', 'select_browser', 'shortcuts_execute',
  'shortcuts_list', 'switch_browser', 'tabs_close_mcp', 'tabs_context_mcp', 'tabs_create_mcp', 'upload_image', 'tabs_context', 'tabs_create'
])
export const CEO_DESKTOP_TOOLS: ReadonlySet<string> = new Set(['windows', 'open', 'read', 'look', 'act'])

/** What CEO mode makes of a tool by its name: its kind, or null when it isn't on the list (ceoUnlistedWhy reads it). */
export function ceoToolKind(tool: string): CeoToolKind | null {
  const name = String(tool ?? '')
  const native = CEO_NATIVE_TOOLS.get(name)
  if (native) return native
  // Claude in Chrome's own tools are read by the browser checks; Evani.App's desktop tools by the desktop check.
  if (name.startsWith(CHROME)) return CEO_CHROME_TOOLS.has(name.slice(CHROME.length)) ? 'browser' : null
  if (name.startsWith(DESKTOP)) return CEO_DESKTOP_TOOLS.has(name.slice(DESKTOP.length)) ? 'desktop' : null
  const own = EVANI_PREFIX.exec(name)
  if (own && EVANI_NAMES.has(own[2])) return EVANI_KINDS.get(own[2]) ?? 'app'
  return null
}

// ---- The shell line a step runs ----

export type ShellName = 'Bash' | 'PowerShell'
export interface ShellLine {
  /** The shells its command is read as (both when the shell can't be told: the stricter reading). */
  shells: readonly ShellName[]
  command: string
  /** The folder it runs in, when the step names one (run_as_admin's cwd). */
  cwd?: string
}

const ADMIN_TOOL = 'mcp__vibedeck__run_as_admin'

/**
 * The shell line one step runs, or null: Bash's and PowerShell's command; Monitor's command (a shell command whose output
 * lines are its events; read as both shells); and run_as_admin's (a PowerShell line, in its cwd). Typing into a terminal
 * window isn't one: desktop control refuses terminals and code editors in every mode (src/main/desktopControlCore.ts
 * refusalFor, and a window it can't identify counts as an administrator's, refused too). Never throws.
 */
export function shellLineOf(tool: string, input: unknown): ShellLine | null {
  try {
    const name = String(tool ?? '')
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const command = typeof given.command === 'string' ? given.command : ''
    if (name === 'Bash' || name === 'PowerShell') return { shells: [name], command }
    if (name === 'Monitor') return command.trim() ? { shells: ['Bash', 'PowerShell'], command } : null
    if (name === ADMIN_TOOL) return { shells: ['PowerShell'], command, ...(typeof given.cwd === 'string' && given.cwd.trim() ? { cwd: given.cwd } : {}) }
    return null
  } catch {
    return null
  }
}

/** Whether a tool runs a shell line (shellLineOf has one for it). */
export const runsShell = (tool: string, input: unknown): boolean => shellLineOf(tool, input) !== null

// ---- Files that run a command later (the sixth review's SF1) ----
// Claude Code's settings in any folder (.claude/settings*.json: hooks, statusLine, apiKeyHelper and the other helpers),
// its server lists (.mcp.json, .claude.json, managed-mcp.json) and managed settings, a plugin's hooks and manifest,
// Codex's config, and Claude Code's slash commands, skills and agents (their !`…` lines and frontmatter commands): each
// runs a command at a later start or step, with no PreToolUse of its own (Evani.App's sessions load project and local
// settings and start a project's servers). Written with Write, Edit, MultiEdit or apply_patch, its commands are read as
// Bash lines by the money lock (moneyGuard.ts), his holds (ownerSteps.ts), the key lock (keyPrint.ts) and the push
// reading (pushGuard.ts); written from the shell, the step is refused (ceoUnlistedWhy), since what it writes can't be read.

export type LaterKind = 'runs' | 'workflow'

const LATER_FILE =
  /(^|\/)(\.claude\/settings[^/]*\.json|\.mcp\.json|\.claude\.json|managed-settings\.json|managed-mcp\.json|\.codex\/config\.toml|hooks\/hooks\.json|\.claude-plugin\/plugin\.json|\.claude\/(commands|skills|agents)\/.+\.md)$/i
// Claude Code's saved workflows: a Workflow step's `name` runs one (SF2).
const WORKFLOW_FILE = /(^|\/)\.claude\/workflows\/[^/]+$/i

/** Whether a file runs commands later ('runs'), is a saved workflow ('workflow'), or neither (null). */
export function laterFileOf(file: string): LaterKind | null {
  const f = String(file ?? '').replace(/\\/g, '/')
  if (!f) return null
  if (WORKFLOW_FILE.test(f)) return 'workflow'
  return LATER_FILE.test(f) ? 'runs' : null
}

/** A plain name for such a file, for a refusal or an ask. */
export function laterFileLabel(file: string): string {
  const f = String(file ?? '').replace(/\\/g, '/')
  if (/\.claude\/(commands|skills|agents)\//i.test(f)) return 'a Claude Code slash command, skill or agent'
  if (/(^|\/)(\.mcp|\.claude|managed-mcp)\.json$/i.test(f)) return 'a server list (.mcp.json)'
  if (/\.codex\//i.test(f)) return 'Codex’s settings'
  if (/hooks\/hooks\.json$|plugin\.json$/i.test(f)) return 'a plugin’s hooks'
  if (WORKFLOW_FILE.test(f)) return 'a saved workflow'
  return 'Claude Code settings'
}

const MAX_LATER = 200
// Settings keys whose string value is a command a later start runs (apiKeyHelper, awsAuthRefresh, otelHeadersHelper ...).
const HELPER_KEY = /^(apiKeyHelper|awsAuthRefresh|awsCredentialExport|otelHeadersHelper|gcpAuthRefresh|\w+Helper)$/
const addLater = (out: Set<string>, s: unknown): void => {
  if (typeof s === 'string' && s.trim() && out.size < MAX_LATER) out.add(s.trim().slice(0, 16 * 1024))
}
// One word of a command line, quoted when it has spaces or shell characters (read only, never run).
const argWord = (a: string): string => (/[\s"'`$;&|<>()]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)
const wordList = (x: unknown): string[] => (Array.isArray(x) ? x.filter((w): w is string => typeof w === 'string') : [])

function commandsInJson(v: unknown, out: Set<string>, depth: number): void {
  if (depth > 32 || out.size >= MAX_LATER || !v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const x of v) commandsInJson(x, out, depth + 1)
    return
  }
  const o = v as Record<string, unknown>
  // A hook's or a status line's command (a shell line), or a server's program and its args.
  const cmd = typeof o.command === 'string' ? [o.command] : wordList(o.command)
  if (cmd.length) addLater(out, [typeof o.command === 'string' ? o.command : cmd.map(argWord).join(' '), ...wordList(o.args).map(argWord)].join(' '))
  for (const [k, x] of Object.entries(o)) {
    if (typeof x === 'string' && HELPER_KEY.test(k)) addLater(out, x)
    else if (x && typeof x === 'object') commandsInJson(x, out, depth + 1)
  }
}

const LITERAL_SRC = String.raw`"(?:[^"\\\n]|\\.)*"|'[^'\n]*'`
const unquoteLiteral = (raw: string): string => {
  try {
    return raw.startsWith('"') ? String(JSON.parse(raw)) : raw.slice(1, -1)
  } catch {
    return raw.slice(1, -1)
  }
}

// Text that isn't whole JSON (a partial Edit, TOML): a `command` with the `args` beside it, every value literal, and all
// the value literals joined (so a program and its args split across literals are read as one line).
function commandsInText(text: string, out: Set<string>): void {
  const lits = (s: string): string[] => [...s.matchAll(new RegExp(LITERAL_SRC, 'g'))].map((m) => unquoteLiteral(m[0]))
  const found = [...text.matchAll(new RegExp(String.raw`["']?\bcommand["']?\s*[:=]\s*(${LITERAL_SRC}|\[[^\]]*\])`, 'g'))]
  found.forEach((m, i) => {
    const at = m.index ?? 0
    const cmd = m[1].startsWith('[') ? lits(m[1]).map(argWord) : [unquoteLiteral(m[1])]
    const from = i > 0 ? (found[i - 1].index ?? 0) + found[i - 1][0].length : Math.max(0, at - 4000)
    const until = Math.min(found[i + 1]?.index ?? text.length, at + m[0].length + 4000)
    const near = `${text.slice(from, at)}\n${text.slice(at + m[0].length, until)}`
    const args = /["']?\bargs["']?\s*[:=]\s*\[([^\]]*)\]/.exec(near)
    addLater(out, [...cmd, ...(args ? lits(args[1]).map(argWord) : [])].join(' '))
  })
  const values = [...text.matchAll(new RegExp(String.raw`(${LITERAL_SRC})(?!\s*[:=])`, 'g'))].map((m) => unquoteLiteral(m[1])).filter((v) => v.trim())
  for (const v of values) addLater(out, v)
  if (values.length > 1) addLater(out, values.join(' ').slice(0, 16 * 1024))
}

/**
 * The commands a file that runs later would run, read from its text: JSON settings and server lists exactly (every
 * `command` with its `args`, and the helper keys); other text (a partial edit, TOML) by its literals; a slash command,
 * skill or agent by its !`…` lines and frontmatter commands. Never throws.
 */
export function laterCommandsOf(text: string, file = ''): string[] {
  try {
    const src = String(text ?? '').slice(0, 512 * 1024)
    const out = new Set<string>()
    if (/\.md$/i.test(String(file ?? ''))) {
      for (const m of src.matchAll(/!`([^`\n]+)`/g)) addLater(out, m[1])
      const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(src)
      if (fm) for (const m of fm[1].matchAll(/^[ \t-]*command\s*:\s*(.+)$/gim)) addLater(out, m[1].trim().replace(/^(["'])(.*)\1$/, '$2'))
      return [...out]
    }
    let parsed: unknown
    let whole = false
    try {
      parsed = JSON.parse(src)
      whole = !!parsed && typeof parsed === 'object'
    } catch {
      whole = false
    }
    if (whole) commandsInJson(parsed, out, 0)
    else commandsInText(src, out)
    return [...out]
  } catch {
    return []
  }
}

/** One write into a file that runs later (or a saved workflow): its file, its text as written, the commands it runs. */
export interface LaterWrite {
  file: string
  kind: LaterKind
  /** The whole file after the step when it can be told (a Write, or an edit of a file that could be read), and each edit's new text. */
  texts: string[]
  commands: string[]
}

// An edit applied to the file's text before it, as Claude Code's Edit and MultiEdit would.
function editedText(before: string, edits: readonly unknown[]): string {
  let t = before
  for (const e of edits) {
    if (!e || typeof e !== 'object') continue
    const old = String((e as { old_string?: unknown }).old_string ?? '')
    const next = String((e as { new_string?: unknown }).new_string ?? '')
    if (!old) continue
    t = (e as { replace_all?: unknown }).replace_all ? t.split(old).join(next) : t.replace(old, () => next)
  }
  return t
}

// Codex's apply_patch: each added or updated file and its added lines.
function patchFiles(given: Record<string, unknown>): { file: string; text: string }[] {
  const raw = [given.patch, given.input, given.command, ...wordList(given.command)].filter((x): x is string => typeof x === 'string').join('\n')
  const out: { file: string; lines: string[] }[] = []
  let cur: { file: string; lines: string[] } | null = null
  for (const line of raw.slice(0, 512 * 1024).split(/\r?\n/)) {
    const add = /^\*\*\*\s+(?:Add|Update)\s+File:\s*(.+)$/.exec(line)
    if (add) {
      cur = { file: add[1].trim(), lines: [] }
      out.push(cur)
      continue
    }
    const moved = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line)
    if (moved && cur) {
      cur.file = moved[1].trim()
      continue
    }
    if (/^\*\*\*\s/.test(line)) cur = null
    else if (cur && line.startsWith('+')) cur.lines.push(line.slice(1))
  }
  return out.map((p) => ({ file: p.file, text: p.lines.join('\n') }))
}

/**
 * The files that run later (or saved workflows) a Write, Edit, MultiEdit or apply_patch step writes, with the commands
 * each would run. `readFile` reads the file as it is now, so an edit is read as the whole file it leaves. Never throws.
 */
export function laterWritesOf(tool: string, input: unknown, readFile?: (file: string) => string | undefined): LaterWrite[] {
  try {
    const name = String(tool ?? '')
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    let writes: { file: string; texts: string[] }[] = []
    if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
      const file = String(given.file_path ?? given.path ?? '')
      if (!laterFileOf(file)) return []
      const texts: string[] = []
      if (name === 'Write') texts.push(String(given.content ?? ''))
      else {
        const edits: unknown[] = name === 'Edit' ? [given] : Array.isArray(given.edits) ? given.edits : []
        let before: string | undefined
        try {
          before = readFile?.(file)
        } catch {
          before = undefined
        }
        if (typeof before === 'string') texts.push(editedText(before, edits))
        for (const e of edits) if (e && typeof e === 'object') texts.push(String((e as { new_string?: unknown }).new_string ?? ''))
      }
      writes = [{ file, texts }]
    } else if (name === 'apply_patch') writes = patchFiles(given).filter((p) => laterFileOf(p.file)).map((p) => ({ file: p.file, texts: [p.text] }))
    return writes.map((w) => {
      const kind = laterFileOf(w.file) as LaterKind
      const commands = kind === 'runs' ? [...new Set(w.texts.flatMap((t) => laterCommandsOf(t, w.file)))].slice(0, MAX_LATER) : []
      return { file: w.file, kind, texts: w.texts, commands }
    })
  } catch {
    return []
  }
}

// ---- Writing such a file from the shell (SF1): refused in CEO mode, since what it writes can't be read ----

const LATER_PATH = String.raw`(?:\.claude[\\/](?:settings[^\s"'\x60<>|;&()\\/]*\.json|(?:workflows|commands|skills|agents)(?:[\\/][^\s"'\x60<>|;&()]*)?)|\.mcp\.json|\.claude\.json|managed-(?:settings|mcp)\.json|\.codex[\\/]config\.toml|hooks[\\/]hooks\.json|\.claude-plugin[\\/]plugin\.json)`
// A word that names such a file, or a .claude or .codex folder as a whole.
const LATER_WORD = new RegExp(String.raw`(?:^|[\\/=:])(?:${LATER_PATH}|\.claude|\.codex)[\\/]?$`, 'i')
const LATER_ANY = new RegExp(String.raw`(?:^|[\s"'\x60=:\\/(])${LATER_PATH}`, 'i')
const unquoteWord = (w: string): string => w.replace(/["'`]/g, '')
const isVarWord = (w: string): boolean => /^(\$|%[^%\s]+%$)/.test(unquoteWord(w))

// Programs that write the file named by their path argument, copy or move to their last argument, edit in place, or
// download to a file; code that writes a file (Node, Python, PowerShell's .NET calls, Deno, Bun).
const TEE_LIKE = /^(tee|sponge|set-content|add-content|out-file|sc|ac|new-item|ni|tee-object|export-clixml)$/
const COPY_LIKE = /^(cp|copy|copy-item|cpi|mv|move|move-item|mi|rsync|scp|install|ln|mklink|ren|rename|rename-item|rni)$/
const BULK_COPY = /^(robocopy|xcopy)$/
const IN_PLACE = /^(sed|gsed|perl|ruby|yq)$/
const FETCH = /^(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|aria2c)$/
const PS_PATH_PARAM = /^-(path|filepath|literalpath|pspath|destination|name|target|newname)$/i
const PS_VALUE_PARAM = /^-(value|inputobject|encoding|itemtype|type|delimiter|stream|width|filter|include|exclude|credential|depth)$/i
const WRITE_CALL =
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|cpSync|renameSync|symlinkSync|WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|write_text|write_bytes|json\.dump|shutil\.(copy\w*|move)|os\.(rename|replace|symlink)|File\.(write|Copy|Move)|IO\.write|Deno\.write\w*|Bun\.write|outputFile\w*|writeJson\w*)\b|\bopen\s*\([^)]*,\s*['"][wax]/i
// Claude Code's and Codex's own commands that add a server, a plugin or a helper command.
const AGENT_CLI_ADD =
  /(^|[\s;&|(])(?:(?:npx|bunx)\s+(?:-y\s+)?|(?:pnpm|yarn)\s+dlx\s+)?(?:@anthropic-ai\/claude-code|claude(?:\.exe)?|codex(?:\.exe)?|@openai\/codex)\s+(?:mcp\s+(?:add|add-json|add-from-claude-desktop|import)\b|plugins?\s+(?:install|add|enable|marketplace\s+add)\b|config\s+(?:set|add)\b[^\n;|&]*\b(?:\w*helper|hooks?|statusline|\w*refresh|\w*export|mcp\w*)\b)/i

function shellWordsOf(seg: string): string[] {
  return [...seg.matchAll(/"[^"]*"|'[^']*'|\S+/g)].map((m) => m[0])
}
function programAt(words: string[]): { program: string; rest: string[] } {
  let i = 0
  while (i < words.length && (/^[A-Za-z_][\w]*=/.test(words[i]) || /^(sudo|command|builtin|env|time|nohup|&|\.|exec)$/i.test(words[i]))) i++
  const program = unquoteWord(words[i] ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '')
  return { program, rest: words.slice(i + 1) }
}

/**
 * The file that runs later (or saved workflow) a shell line writes, or null: a redirect or tee into it, a copy, move or
 * rename onto it (or of one into a folder), an in-place edit, a download to it, code that writes it, or Claude Code's or
 * Codex's own command that adds a server, plugin or helper. A target held in a variable counts when the line names such
 * a file. Never throws: unreadable counts when it names one.
 */
export function shellLaterWriteOf(command: string): string | null {
  const text = String(command ?? '').slice(0, 64 * 1024)
  try {
    const cli = AGENT_CLI_ADD.exec(text)
    if (cli) return cli[0].trim()
    const names = LATER_ANY.test(text)
    if (!names && !/\.claude|\.codex/i.test(text)) return null
    const target = (w: string): boolean => LATER_WORD.test(unquoteWord(w)) || (names && isVarWord(w))
    // A redirect into it (Bash and PowerShell: >, >>, 2>, &>, >|).
    for (const m of text.matchAll(/(?:^|[^<>=\-|&])(?:\d+|&)?>>?\|?[ \t]*("[^"]*"|'[^']*'|[^\s"'|;&<>()]+)/g)) if (target(m[1])) return unquoteWord(m[1])
    if (names && WRITE_CALL.test(text)) return 'a file write in code'
    for (const seg of text.split(/\|\||&&|[;|\n]|(?<![>&<0-9])&(?![>&])/)) {
      const words = shellWordsOf(seg.trim())
      let { program, rest } = programAt(words)
      if (program === 'git' && /^mv$/i.test(rest[0] ?? '')) ({ program, rest } = { program: 'mv', rest: rest.slice(1) })
      if (!rest.length) continue
      if (TEE_LIKE.test(program)) {
        for (let i = 0; i < rest.length; i++) {
          const w = rest[i]
          if (/^-/.test(w)) {
            if (PS_PATH_PARAM.test(w) && rest[i + 1] && target(rest[i + 1])) return unquoteWord(rest[i + 1])
            if (PS_PATH_PARAM.test(w) || PS_VALUE_PARAM.test(w)) i++
            continue
          }
          if (target(w)) return unquoteWord(w)
        }
        continue
      }
      if (COPY_LIKE.test(program)) {
        const positional: string[] = []
        for (let i = 0; i < rest.length; i++) {
          const w = rest[i]
          const eq = /^--?(target-directory|destination)=(.+)$/i.exec(w)
          if (eq && target(eq[2])) return unquoteWord(eq[2])
          if (/^(-t|--target-directory|-destination|-target|-newname)$/i.test(w)) {
            if (rest[i + 1] && target(rest[i + 1])) return unquoteWord(rest[i + 1])
            i++
            continue
          }
          if (/^-/.test(w)) continue
          positional.push(w)
        }
        const last = positional[positional.length - 1]
        if (last && target(last)) return unquoteWord(last)
        // One copied into a folder keeps its name there: a later file or a .claude folder copied to a folder.
        const folderLike = !!last && (/[\\/]$/.test(unquoteWord(last)) || /^\.{1,2}$/.test(unquoteWord(last)) || !/\.[A-Za-z0-9]{1,8}$/.test(unquoteWord(last)))
        if (folderLike && positional.slice(0, -1).some((w) => LATER_WORD.test(unquoteWord(w)))) return unquoteWord(last)
        continue
      }
      if (BULK_COPY.test(program) && rest.some((w) => LATER_WORD.test(unquoteWord(w)) || /(^|[\\/])\.claude([\\/]|$)/i.test(unquoteWord(w)))) return program
      if (IN_PLACE.test(program) && rest.some((w) => /^-(i\S*|\w*i\w*e?|pi\w*)$|^--in-?place/.test(w)) && rest.some((w) => !/^-/.test(w) && target(w))) return unquoteWord(rest.find((w) => !/^-/.test(w) && target(w))!)
      if (FETCH.test(program)) {
        for (let i = 0; i < rest.length; i++) {
          const w = rest[i]
          const eq = /^--?(output|output-document|outfile|destination)=(.+)$/i.exec(w)
          if (eq && target(eq[2])) return unquoteWord(eq[2])
          if (/^(-o|-O|--output|--output-document|-outfile|-destination|-outfilename)$/i.test(w) && rest[i + 1] && target(rest[i + 1])) return unquoteWord(rest[i + 1])
        }
      }
    }
    return null
  } catch {
    return LATER_ANY.test(text) ? 'a file that runs commands later' : null
  }
}

// ---- Workflow scripts (the sixth review's SF2) ----
// A Workflow script's agent(…, { isolation: 'remote' }) starts a cloud session, outside every check, as Agent's does. The
// script (or its scriptPath file, or the saved workflow its name runs) is read: an agent sent to the cloud is refused,
// and so is one whose options it can't read (built by decoding, eval, a computed key or pieces joined together).

/** What CEO mode may read beyond a step's input (src/main/moneyGuard.ts gives it). */
export interface CeoReadContext {
  readFile?: (file: string) => string | undefined
  exists?: (file: string) => boolean
  cwd?: string
  projectPath?: string
  home?: string
}

// A script with its comments removed, as `code` (string and template text replaced: a plain word kept as written, other
// text by ~; a template with ${…} keeps its code inside and ends with $+) and as `text` (everything else as written).
function scanScript(src: string): { code: string; text: string } {
  const n = Math.min(String(src ?? '').length, 512 * 1024)
  let code = ''
  let text = ''
  const scan = (start: number, inner: boolean): number => {
    let i = start
    let depth = 0
    while (i < n) {
      const c = src[i]
      const d = src[i + 1]
      if (c === '/' && d === '/') {
        while (i < n && src[i] !== '\n') i++
        continue
      }
      if (c === '/' && d === '*') {
        const e = src.indexOf('*/', i + 2)
        i = e < 0 ? n : e + 2
        code += ' '
        text += ' '
        continue
      }
      if (c === '"' || c === "'") {
        let j = i + 1
        while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
        const body = src.slice(i + 1, Math.min(j, n))
        text += src.slice(i, j + 1)
        code += /^[\w-]*$/.test(body) ? `${c}${body}${c}` : `${c}~${c}`
        i = j + 1
        continue
      }
      if (c === '`') {
        text += '`'
        code += '`'
        let j = i + 1
        let interp = false
        let body = ''
        while (j < n && src[j] !== '`') {
          if (src[j] === '\\') {
            text += src.slice(j, j + 2)
            body += '\\'
            j += 2
            continue
          }
          if (src[j] === '$' && src[j + 1] === '{') {
            interp = true
            text += '${'
            code += '${'
            j = scan(j + 2, true)
            text += '}'
            code += '}'
            continue
          }
          text += src[j]
          body += src[j]
          j++
        }
        text += '`'
        code += interp ? '$+`' : /^[\w-]*$/.test(body) ? `${body}\`` : '~`'
        i = j + 1
        continue
      }
      if (inner) {
        if (c === '{') depth++
        else if (c === '}') {
          if (depth === 0) return i + 1
          depth--
        }
      }
      code += c
      text += c
      i++
    }
    return i
  }
  scan(0, false)
  return { code, text }
}

// Ways a script builds a name or value CEO mode can't read.
const BUILT_CODE =
  /\beval\s*\(|\bFunction\s*\(|\bimport\s*\(|\brequire\s*\(|\batob\s*\(|\bfromCharCode\b|\bfromCodePoint\b|\bdecodeURI(Component)?\s*\(|\bunescape\s*\(|\bBuffer\b|\bReflect\s*\.|\bdefineProperty\b|\bfromEntries\b|\bString\s*\.\s*raw\b|\bglobalThis\b|\bProxy\b|\bwith\s*\(/
const BUILT_SHAPES = [
  /[{,]\s*\[[^\]]*\]\s*:/, // a computed key: { [k]: v }
  /(['"`])[\w-]{1,40}\1\s*\+\s*(['"`])[\w-]{1,40}\2/, // a word put together from pieces: 're' + 'mote'
  /\[[^\][]*(['"`])[\w-]+\1\s*\+|\+\s*(['"`])[\w-]+\2[^\][]*\]/, // a key put together inside brackets
  /\[[^\][]*\$\+`[^\][]*\]/, // a key from a template with ${…}
  /\$\{\s*['"`]/, // a literal inside ${…}
  /(['"`])[\w-]+\1\s*\.\s*(replace|replaceAll|concat|repeat|split|slice|substring|substr|padStart|padEnd|normalize|toLowerCase|toUpperCase|charAt|at|reverse)\s*\(/, // a word changed by a method
  /\]\s*\.\s*join\s*\(\s*(['"`])\1\s*\)/ // pieces joined with nothing between
]
// An escape that spells a letter (\x72, r, \u{72}).
const LETTER_ESCAPE = /\\x[4-7][0-9a-f]|\\u00[4-7][0-9a-f]|\\u\{0*[4-7][0-9a-f]\}/i

const CLOUD_AGENT = 'it sends an agent to a cloud environment (isolation “remote”), outside CEO mode’s money lock; run its agents here instead'
const UNREAD_AGENT =
  'its script builds names or an agent’s options in a way CEO mode can’t read (decoding, eval, a computed key, or a word put together from pieces), so it could send an agent to a cloud environment; write the options out plainly instead'

/** Why a Workflow script would start AI work outside CEO mode's checks, or null. `extra`: its args, read too. Never throws. */
export function workflowScriptWhy(script: string, extra = ''): string | null {
  try {
    const { code, text } = scanScript(String(script ?? ''))
    // "isolation" and "remote" as code or values (prompts' own words don't count): the option, or its value from args.
    const isolation = /\bisolation\b|(['"`])isolation\1/i.test(code) || /"isolation"\s*:/i.test(extra)
    const remote = /(['"`])remote\1/i.test(code) || /"remote"/i.test(extra) || /\bremote\b/i.test(code.replace(/(['"`])[\w-]*\1/g, ''))
    if (isolation && remote) return CLOUD_AGENT
    // An isolation set to anything but a plain word.
    for (const m of code.matchAll(/(?:\bisolation\b|(['"`])isolation\1)\s*\]?\s*(?:[:=](?!=)|(?=[,}]))/g)) {
      if (!/^\s*(['"`])[\w-]*\1/.test(code.slice((m.index ?? 0) + m[0].length))) return UNREAD_AGENT
    }
    if (BUILT_CODE.test(code) || LETTER_ESCAPE.test(text) || BUILT_SHAPES.some((re) => re.test(code))) return UNREAD_AGENT
    // An agent's options passed as a variable or spread, while the script sets keys it computes.
    if (/\bagent\s*\(\s*(?:\.\.\.|(?:[^(),]|\([^()]*\))+,\s*(?:\.\.\.|[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*[),]))/.test(code) && /[\w$\])]\s*\[[^\]]+\]\s*=(?!=)|\bObject\s*\.\s*assign\b/.test(code)) return UNREAD_AGENT
    return null
  } catch {
    return UNREAD_AGENT
  }
}

const isAbsolute = (p: string): boolean => /^([A-Za-z]:[\\/]|[\\/])/.test(p)
const joinPath = (root: string, rel: string): string => `${root.replace(/[\\/]+$/, '')}/${rel.replace(/^\.[\\/]/, '')}`

// A file's text by CEO mode's own reading: the text, 'missing' when it isn't there, or 'unreadable'.
function readAt(path: string, ctx: CeoReadContext): string | 'missing' | 'unreadable' {
  let text: string | undefined
  try {
    text = ctx.readFile?.(path)
  } catch {
    text = undefined
  }
  if (typeof text === 'string') return text
  let there: boolean | undefined
  try {
    there = ctx.exists?.(path)
  } catch {
    there = true
  }
  return there === false ? 'missing' : 'unreadable'
}

/** Why CEO mode refuses a Workflow step (its script, scriptPath file or saved workflow), or null. Never throws. */
export function workflowStepWhy(given: Record<string, unknown>, ctx: CeoReadContext = {}): string | null {
  try {
    let extra = ''
    try {
      extra = given.args === undefined ? '' : JSON.stringify(given.args)
    } catch {
      return UNREAD_AGENT
    }
    const scripts: string[] = []
    if (typeof given.script === 'string' && given.script.trim()) scripts.push(given.script)
    const roots = [ctx.cwd, ctx.projectPath].filter((p): p is string => typeof p === 'string' && !!p.trim())
    const path = typeof given.scriptPath === 'string' ? given.scriptPath.trim() : ''
    if (path) {
      if (!ctx.readFile) return 'its script file can’t be read here, so CEO mode can’t tell whether it sends an agent to a cloud environment'
      const tries = isAbsolute(path) ? [path] : roots.length ? roots.map((r) => joinPath(r, path)) : [path]
      const found = tries.map((p) => readAt(p, ctx)).find((t) => t !== 'missing' && t !== 'unreadable')
      if (typeof found !== 'string') return 'its script file can’t be read, so CEO mode can’t tell whether it sends an agent to a cloud environment'
      scripts.push(found)
    }
    const name = typeof given.name === 'string' ? given.name.trim() : ''
    if (name && !scripts.length) {
      // A saved workflow (.claude/workflows/<name>, here, in the project or the user's own folder); a name with no file
      // there is one of Claude Code's own built-in workflows, which go ahead.
      if (/[\\/]|\.\./.test(name)) return 'it names a saved workflow by a path CEO mode can’t place'
      if (!ctx.readFile) return 'its saved workflow can’t be read here, so CEO mode can’t tell whether it sends an agent to a cloud environment'
      const homes = [...roots, ...(ctx.home ? [ctx.home] : [])]
      for (const root of [...new Set(homes)]) {
        for (const ext of ['', '.js', '.mjs', '.cjs', '.ts', '.md']) {
          const t = readAt(joinPath(root, `.claude/workflows/${name}${ext}`), ctx)
          if (t === 'missing') continue
          if (t === 'unreadable') return 'its saved workflow can’t be read, so CEO mode can’t tell whether it sends an agent to a cloud environment'
          scripts.push(t)
        }
      }
    }
    for (const s of scripts) {
      const why = workflowScriptWhy(s, extra)
      if (why) return why
    }
    if (!scripts.length && /isolation/i.test(extra) && /remote/i.test(extra)) return CLOUD_AGENT
    return null
  } catch {
    return UNREAD_AGENT
  }
}

// ---- Fail closed: a tool CEO mode can't read ----

// Input fields that run something: a shell command, a script, code.
const COMMAND_FIELD = /^(command|commands|cmd|cli_?command|shell_?command|command_?line|shell|bash|powershell|pwsh|exec|executable|program|script|scripts|script_?path|javascript|js)$/i
// Input fields that hand work to another AI model: a prompt, instructions, a chat's messages.
const PROMPT_FIELD = /^(prompt|prompts|system_?prompt|instructions|messages|agent_?prompt)$/i
// A browser tool of another server (Playwright, Puppeteer, Selenium, Claude's own browser pane ...), by its name.
const BROWSERISH = /(browser|playwright|puppeteer|selenium|webdriver|chrom(e|ium)|firefox|webkit|(^|_)(page|tab)s?(_|$))/i
// The words of a browser tool that acts in its page (clicks, types, submits, runs script), not one that only looks.
const PAGE_ACT = /(^|_)(click|dblclick|double_?click|tap|type|fill|press|press_?key|keyboard|mouse|submit|select_?option|drag|drop|upload|file_?upload|evaluate|eval|execute|run_?script|run_?code|act|interact)(_|$)/i
// A browser tool of another server that only opens a page.
const PAGE_OPEN = /(^|_)(navigate|goto|go_?to|open|new_?tab|new_?page|visit|load)(_|$)/i
// A tool name's last part, in snake case (browserClick, browser-click: browser_click).
const tailOf = (name: string): string => (name.split('__').pop() ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase()

const READ_ACTIONS = /^(list|get|read|status|list_runs|get_run_log)$/

// A tool of another server that runs code or a process, by its name (the sixth review's SF4): its tail (run_code,
// execute_cell, interact_with_process, evaluate, run ...) or its server (e2b, Jupyter, a sandbox, a terminal, ssh).
const CODE_RUNNER_TAIL =
  /(^|_)(run|runs|exec|execute|executes|eval|evaluate|repl|shell|terminal|console|interact|interpreter|spawn|stdin|python|cell|cells|notebook|sandbox|kernel)(_|$)|start_?process|run_?process|write_?to_?process|send_?(input|keys)|run_?code/
const CODE_RUNNER_SERVER = /(e2b|jupyter|ipython|python|sandbox|terminal|shell|ssh|repl|kernel|runner|interpreter|commander|exec|code-?run|tmux)/i
// The fields such a tool runs: code, a cell's source, an expression, an argv, text sent to a process.
const CODE_FIELD = /^(code|codes|source|source_?code|[a-z]+_code|python|py|expression|expr|argv|input|stdin|cell|cells|statement|statements|snippet|keys)$/i

/** Whether a tool of another server runs code or a process (CODE_RUNNER_TAIL / CODE_RUNNER_SERVER). */
export function runsCodeTool(tool: string): boolean {
  const name = String(tool ?? '')
  if (ceoToolKind(name) !== null) return false
  const tail = tailOf(name)
  const server = name.startsWith('mcp__') ? name.split('__')[1] ?? '' : ''
  return CODE_RUNNER_TAIL.test(tail) || CODE_RUNNER_SERVER.test(server)
}

const filledValue = (value: unknown): boolean =>
  typeof value === 'string' ? value.trim() !== '' : Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false
const codeText = (value: unknown): string | null => {
  if (typeof value === 'string') return value.trim() ? value : null
  const words = wordList(value)
  return words.length ? words.map(argWord).join(' ') : null
}

/**
 * The code, commands and text a tool of another server that runs code would run (its code fields and command fields,
 * nested objects included), for the money and key readings. Empty for any other tool. Never throws.
 */
export function codeRunnerStringsOf(tool: string, input: unknown): string[] {
  try {
    if (!runsCodeTool(tool)) return []
    const out: string[] = []
    const walk = (v: unknown, depth: number): void => {
      if (depth > 6 || out.length >= 50 || !v || typeof v !== 'object') return
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1)
        return
      }
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (COMMAND_FIELD.test(k) || CODE_FIELD.test(k)) {
          const t = codeText(x)
          if (t) out.push(t.slice(0, 64 * 1024))
        }
        if (x && typeof x === 'object') walk(x, depth + 1)
      }
    }
    walk(input, 0)
    // A notebook cell's shell lines (!stripe ..., as Jupyter and IPython run them) are read as commands of their own.
    for (const t of [...out]) for (const m of t.matchAll(/^[ \t]*!(?!=)(.+)$/gm)) if (out.length < 60) out.push(m[1])
    return out
  } catch {
    return []
  }
}

/** What a tool's input carries that CEO mode reads for the unlisted check: a command, a prompt, a page act. */
function fieldsOf(name: string, given: Record<string, unknown>): { command: boolean; prompt: boolean } {
  let command = false
  let prompt = false
  for (const [key, value] of Object.entries(given)) {
    if (!filledValue(value)) continue
    if (COMMAND_FIELD.test(key)) command = true
    if (PROMPT_FIELD.test(key)) prompt = true
  }
  // A tool that runs code or a process: its code fields too, and command fields in nested objects (SF4).
  if (!command && codeRunnerStringsOf(name, given).length) command = true
  return { command, prompt }
}

/**
 * For a tool of another server whose name says it is a browser's: the page it opens, read as Chrome's navigate would be
 * (so the payment-page check reads its address), or null.
 */
export function pageOpenOf(tool: string, input: unknown): { tool: string; input: { url: string } } | null {
  try {
    const name = String(tool ?? '')
    if (ceoToolKind(name) !== null || !name.startsWith('mcp__')) return null
    const tail = tailOf(name)
    const server = name.split('__')[1] ?? ''
    if (!BROWSERISH.test(server) && !BROWSERISH.test(tail)) return null
    if (!PAGE_OPEN.test(tail)) return null
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const url = [given.url, given.uri, given.href, given.address, given.page].find((x) => typeof x === 'string' && x.trim())
    return typeof url === 'string' ? { tool: `${CHROME}navigate`, input: { url } } : null
  } catch {
    return null
  }
}

const SHELL_LATER =
  'it writes, from the shell, a file whose commands run later outside every check (Claude Code’s settings or hooks, a server list such as .mcp.json, a slash command, skill, agent or saved workflow), and CEO mode can’t read what a shell line writes; write that file with Write or Edit instead, which CEO mode reads, or add a server with the mcp_add tool'

/**
 * Why CEO mode refuses a tool it can't read (fail closed), or null. Unlisted tools (another server's, or a name Claude
 * Code or Codex adds later) are refused when their input names a command, script, code or prompt field (a tool that runs
 * code or a process: its code fields too, nested ones included), or acts in a web page (a browser tool of another
 * server; its page's address can't be told). Listed tools are refused when they start AI work outside CEO mode's checks
 * (a cloud routine's create, update or run; a sub-agent sent to a cloud environment; a Workflow whose agents go there or
 * whose options it can't read), run a saved Chrome shortcut, or write a file that runs commands later from the shell.
 * Everything else goes on (a plain connector's step is read by the money lock). `ctx` reads a Workflow's script file and
 * a file an edit changes. Never throws: an input it can't read is refused when its tool isn't listed.
 */
export function ceoUnlistedWhy(tool: string, input: unknown, ctx: CeoReadContext = {}): string | null {
  const name = String(tool ?? '')
  try {
    const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const kind = ceoToolKind(name)
    if (kind === 'outside') {
      if (READ_ACTIONS.test(String(given.action ?? ''))) return null
      return 'it starts or changes a cloud routine, a second AI session that runs outside CEO mode’s money lock'
    }
    if ((name === 'Agent' || name === 'Task') && String(given.isolation ?? '').trim().toLowerCase() === 'remote') return 'it sends a sub-agent to a cloud environment, outside CEO mode’s money lock'
    if (name === 'Workflow') return workflowStepWhy(given, ctx)
    if (name === `${CHROME}shortcuts_execute`) return 'it runs a saved Chrome shortcut, whose steps CEO mode can’t read; do its steps with Chrome’s own tools instead'
    // A file that runs commands later, written from the shell (SF1); one written with Write or Edit is read instead, and a
    // saved workflow written that way is read as a Workflow script (SF2).
    const line = shellLineOf(name, given)
    if (line && shellLaterWriteOf(line.command)) return SHELL_LATER
    for (const w of laterWritesOf(name, given, ctx.readFile)) {
      if (w.kind !== 'workflow') continue
      for (const t of w.texts) {
        const why = workflowScriptWhy(t)
        if (why) return `it writes a saved workflow whose script ${why.replace(/^its script /, '').replace(/^it /, '')}`
      }
    }
    if (kind !== null) return null
    const f = fieldsOf(name, given)
    if (f.command) return 'it is a tool CEO mode doesn’t know, and it runs a command, script or code CEO mode can’t read'
    if (f.prompt) return 'it is a tool CEO mode doesn’t know, and it hands work to another AI model, which CEO mode’s money lock can’t follow'
    if (name.startsWith('mcp__')) {
      const tail = tailOf(name)
      const server = name.split('__')[1] ?? ''
      if ((BROWSERISH.test(server) || BROWSERISH.test(tail)) && PAGE_ACT.test(tail) && !PAGE_OPEN.test(tail)) return 'it is a browser tool CEO mode doesn’t know, and it acts in a page whose address CEO mode can’t tell'
    }
    return null
  } catch {
    return ceoToolKind(name) === null || name === 'Workflow' ? 'it is a tool CEO mode doesn’t know, and Evani.App couldn’t read its step' : null
  }
}

/** What the agent is told when CEO mode refuses a tool it can't read (a PreToolUse deny reason). */
export const ceoUnlistedReason = (why: string): string =>
  `CEO mode only runs steps its money lock can read (OWN-13): this step was refused because ${why}. Nothing ran. ` +
  (/\binstead\b/.test(why)
    ? 'Then carry on.'
    : 'Do the same work with a tool it reads: Bash or PowerShell for a command, Chrome or the Browser tab for a page, a sub-agent or helper here for AI work. Then carry on.')

