// CEO mode's reading of steps that act outside Evani.App in the owner's name (OWN-13; the fifth security review's
// pattern: instead of listing what is bad, this lists what is known to be safe, and any other step that could reach a
// service, a person or an account outside this PC is named here). Since the owner's design (2026-11-19; see OWN-13) these readings no longer make a step wait: they go to the CEO
// log (src/main/moneyGuard.ts). Only their 'hold' findings, publishing while he holds something (or while his holds
// can't be read), still make a step ask (src/shared/ownerSteps.ts ceoHoldStepOf); spending is the money block's.
//
// The allow-list (reviewed; a new tool or route is not on it until it is reviewed and added here):
//   - Claude Code's and Codex's own tools that stay on this PC or inside Evani.App (NATIVE_SAFE); the shell is read by
//     the outward command classes below;
//   - Evani.App's own tools by the class the tool registry gives them (src/shared/toolRegistry.ts): show, coordinate
//     and change tools stay inside Evani.App; outward, secret and exec tools pass only when their own gate was reviewed
//     (OWN_GATED); custom_tab_call by its action (and, at the action, the tab's own description of it); a tool the
//     registry doesn't know asks;
//   - Chrome and the Browser tab: reading and plain clicks pass; typing, scripts, uploads and writing buttons on a page
//     that isn't on this PC ask, and so does opening a sign-in, consent or confirm address; desktop control has its
//     per-app approval card; the X drafts server only drafts (posting is his own Approve);
//   - another server's tool only when it is plainly a read (KNOWN_READS, or a read verb first with no acting, sign-in or
//     messaging word in its name and no secret in its input); its publish or deploy tools follow his publish switch and
//     holds; everything else asks, judged by server and tool name, never by a card's words.
// The outward command classes (shell steps): GitHub's and GitLab's CLIs (only reads pass), network clients writing to
// another computer (a POST, PUT, PATCH or DELETE, an upload, mail over SMTP), remote shells, copies and raw sockets,
// service CLIs (only reads and local dev commands pass), package registries' account commands, opening a web address in
// his own browser, mail through Outlook, MAPI or CDO, unknown programs whose first word signs in or sends, and code
// that writes to another computer. A deploy the Bypass gate already reads as publishing follows his publish switch and
// holds (ASK-25, the earlier reviews' settled route); spending is the money block's.
// Only ever tightens: it never lets through a step another check stopped. Pure (no Electron).

import { commandsOf, gateOf, programOf } from './bypassGate'
import { actsInPage, clip, readScript, RUNS_FILES, scriptsOf, SHELLS, stringsOf, URL_IN, WRITE_METHOD, type SpendContext } from './moneyGuard'
import { innerLinesOf } from './runnerScripts'
import { registryEntry } from './toolRegistry'

export type OutwardKind = 'send' | 'signin' | 'delete' | 'hold' | 'outside'
export interface OutwardStep {
  kind: OutwardKind
  why: string
  detail: string
  // It publishes, uploads or releases (a store or registry upload, a Publish button, an unknown program's publish): while
  // the owner holds something (or his holds can't be read) it is held work (shellOutwardWhy, ownerSteps.ts ceoHoldStepOf).
  publishes?: true
}

export interface OutwardContext extends SpendContext {
  // The project's kept holds (null: not known): a publish step through a connector waits while any is kept or unknown.
  ownerHolds?: readonly string[] | null
  // His publish switch lets publishing go ahead with no card (ASK-25). Unset or false: a publish step the Bypass gate
  // can't see as publishing asks.
  publishFree?: boolean
  // The custom tab action layer runs CEO mode's own check of every custom_tab_call where it runs (customTabs.ts wires
  // customTabActionsCore.ts's `ceo`), so the hook leaves the call to it: one card, his own click (the sixth review's
  // S6). Unset: the hook reads the action by its name, as before.
  tabActionsChecked?: boolean
}

const LOCAL_URL = /^[a-z][a-z0-9+.-]*:\/\/([^/?#@\s]*@)?(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|[^/:?#@\s]*\.localhost|[^/:?#@\s]*\.local|host\.docker\.internal)([:/?#]|$)/i
/** Whether an address is on this PC (localhost, 127.x, *.localhost, *.local) or not a network address at all. */
export const localAddress = (url: string): boolean =>
  LOCAL_URL.test(url) || !/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^(file|about|data|blob|chrome|edge|devtools|evani|vibedeck|chrome-extension):/i.test(url)

// ---- Sign-in and consent addresses opened by navigation (S8) ----

// An address that signs in, gives consent or confirms something just by being opened in his signed-in browser: an OAuth
// authorize or consent page (a provider he allowed before signs the app in with no click), a device sign-in, a magic or
// confirm link, an unsubscribe or invitation link.
const AUTHORIZE_PATH =
  /^https?:\/\/[^/?#]+\/(?:[^?#]*\/)?(oauth2?\/(v\d(\.\d)?\/)?(authorize|auth|consent|approve|token)|o\/oauth2|authorize|consent|login\/oauth|login\/device|device\/(activate|verify|code)|activate|magic(-?link)?|verify(-email)?|confirm(ation)?(-email)?|email\/(verify|confirm)|unsubscribe|invit(e|ation)s?\/[^?#]*(accept|join))(?:[/?#.]|$)/i
const AUTHORIZE_QUERY = /[?&#](client_id|response_type|redirect_uri|code_challenge|magic_token|confirmation_token|invite_token|login_token|otp)=/i
/** Whether opening this address in his signed-in browser could sign him in, consent or confirm something as him. */
export const signsInByOpening = (url: string): boolean => {
  const u = String(url ?? '')
  if (localAddress(u)) return false
  return AUTHORIZE_PATH.test(u) || AUTHORIZE_QUERY.test(u)
}

// ---- Claude Code's and Codex's own tools ----

// Steps that stay on this PC or inside Evani.App (files, searches, sub-agents, plans, schedules made in Evani.App,
// reading the web with no sign-in of his). The shell is read below.
export const NATIVE_SAFE: ReadonlySet<string> = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Glob', 'Grep', 'LS', 'TodoWrite', 'TodoRead',
  'Task', 'Agent', 'SendMessage', 'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList', 'TaskCreate', 'TaskUpdate', 'ToolSearch', 'Skill', 'SlashCommand',
  'WebSearch', 'WebFetch', 'BashOutput', 'KillShell', 'KillBash', 'Monitor', 'ScheduleWakeup', 'EnterPlanMode', 'ExitPlanMode',
  'AskUserQuestion', 'ListAgents', 'Workflow', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'CronList', 'PushNotification',
  'ReportFindings', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'StructuredOutput',
  // Claude Code's claude.ai pages: their own publish gate (publishGateCore.ts) and the hold check (ownerSteps.ts).
  'Artifact',
  // Codex's own (codexGuardCore.ts codexSteps): patches, plans, pictures, web search.
  'apply_patch', 'update_plan', 'view_image', 'web_search', 'image_genimagegen', 'image_gen.imagegen', 'image_gen__imagegen', 'image_gen/imagegen'
])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'shell', 'local_shell', 'exec_command', 'shell_command'])

// ---- Evani.App's own tools ----

// Outward, secret and exec tools whose own gate was reviewed (reviews 1 to 5): they pass here, their gate decides.
//   restart_and_update, pause_and_quit   their own card (Restart & update waits for his click, review 3's M1)
//   evani_publish, evani_publish_version, evani_commons_submit   the library publish route: his switch and his holds
//   request_model_use, cloud_media_start   the paid-model card (Evani credits only; a top-up is his) and its grant
//   key_get                               the key card (CEO_KEYS: only keys that can't spend, just this once)
//   run_as_admin                          his Settings switch and Windows' own prompt (and ceoMode.ts OWNER_TOOL)
//   mail_send, mail_delete_permanently, mail_trash, model_provider_remove, custom_tab_remove   his own click (OWNER_TOOL)
const OWN_GATED = new Set(['restart_and_update', 'pause_and_quit', 'evani_publish', 'evani_publish_version', 'evani_commons_submit', 'request_model_use', 'cloud_media_start', 'key_get', 'run_as_admin', 'mail_send', 'mail_delete_permanently', 'mail_trash', 'model_provider_remove', 'custom_tab_remove'])

function ownToolWhy(name: string, given: Record<string, unknown>, ctx: OutwardContext): OutwardStep | null {
  const spec = registryEntry('vibedeck', name)
  if (!spec) return { kind: 'outside', why: 'it is an Evani.App tool CEO mode doesn’t know yet, so it waits for you', detail: clip(`mcp__vibedeck__${name}`) }
  // A custom tab action is judged where it runs (customTabActionsCore.ts ceoActionWhy: its name, the tab's own words for
  // it, its kind, undo flag and cost), and an action that stays his gets one card there that only his own click answers
  // (the sixth review's S6: not a second card here first). Only when that check isn't wired is it read here, by name.
  if (name === 'custom_tab_call') return ctx.tabActionsChecked === true ? null : tabActionWhy(String(given.action ?? ''), '', ctx, undefined, String(given.tab ?? ''))
  if (spec.class === 'outward' || spec.class === 'secret' || spec.class === 'exec' || spec.class === 'lock')
    return OWN_GATED.has(name) ? null : { kind: 'outside', why: 'it acts outside Evani.App, and CEO mode leaves that tool to you', detail: clip(`mcp__vibedeck__${name}`) }
  return null
}

// ---- Custom tab actions (S2): by the action's name here; by its name and the tab's own description at the action ----

const TAB_SIGNIN = /(^|[^a-z])(login|log in|log_in|logon|signin|sign in|sign_in|signup|sign up|sign_up|register|authenticate|authori[sz]e|oauth|token|tokens|password|passwords|credential|credentials|api key|api_key|apikey|connect account)([^a-z]|$)/i
const TAB_SEND = /(^|[^a-z])(send|sends|post|posts|tweet|toot|mail|mails|email|emails|e-mail|message|messages|dm|sms|notify|announce|broadcast|invite|invites|reply|replies|comment|comments|share|shares|newsletter|campaign)([^a-z]|$)/i
const TAB_PUBLISH = /(^|[^a-z])(publish|publishes|deploy|deploys|release|releases|ship|launch|promote|go live|go_live|golive|upload|uploads|submit|submits|push live|make public|put live|sync to)([^a-z]|$)/i
const TAB_DELETE = /(^|[^a-z])(delete|deletes|remove|removes|wipe|wipes|purge|purges|destroy|destroys|erase|erases|clear all|reset all|drop)([^a-z]|$)/i

// Evani.App's own Commons tab's internal reports (the sixth review's S5), by exact tab id and action name, reviewed in
// resources/builtin-tabs/evani-commons/tab.json: a finished round, a review, a rescore, a packer's or adopter's report
// and a column note go only to that column's own reviewer or record inside Evani.App ("it goes to that column's own
// reviewer", "Changes nothing in the column"); none publishes, sends or spends. So they run while he holds something,
// and the column loop that makes the rounds REPO-09 sends keeps going. Commons sending itself keeps its own gate
// (REPO-09, the tab's switch, his approval queue) and its owner-only card (ceoMode.ts OWNER_ONLY). 'evani-commons' is
// src/shared/commons.ts COMMONS_TAB_ID (a reserved id: no other tab can take it).
const CORE_INTERNAL_REPORTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'evani-commons': new Set(['submit_round', 'submit_review', 'submit_rescore', 'commons_packaged', 'commons_adopted', 'column_note'])
}
/** Whether a custom tab action is one of Evani.App's own core tabs' reviewed internal reports (exact tab and action). */
export const coreInternalReport = (tabId: string, action: string): boolean =>
  Object.prototype.hasOwnProperty.call(CORE_INTERNAL_REPORTS, tabId) && CORE_INTERNAL_REPORTS[tabId].has(action)

/**
 * Why a custom tab action stays his in CEO mode (it signs in, sends, publishes while held or with his switch on,
 * deletes, or is a change the tab doesn't say can be undone), or null. `facts`: the action's own kind and undo flag,
 * known at the action (customTabActionsCore.ts); unknown at the hook, which reads the name only.
 */
export function tabActionWhy(name: string, description: string, ctx: Pick<OutwardContext, 'ownerHolds' | 'publishFree'>, facts?: { kind?: string; undoable?: boolean }, tabId?: string): OutwardStep | null {
  if (facts?.kind === 'read') return null
  if (tabId && coreInternalReport(tabId, name)) return null
  const words = `${String(name ?? '').replace(/[_-]+/g, ' ')} ${String(description ?? '')}`
  const detail = clip(`custom tab action ${name}`)
  if (TAB_SIGNIN.test(words)) return { kind: 'signin', why: 'the custom tab action signs in or uses a password or token of yours', detail }
  if (TAB_SEND.test(words)) return { kind: 'send', why: 'the custom tab action sends, posts or shares something for you', detail }
  if (TAB_PUBLISH.test(words)) {
    const held = ctx.ownerHolds === undefined || ctx.ownerHolds === null || ctx.ownerHolds.length > 0
    if (held) return { kind: 'hold', why: 'the custom tab action publishes or uploads something while you hold something in this project (or your holds can’t be read)', detail }
    if (ctx.publishFree !== true) return { kind: 'outside', why: 'the custom tab action publishes or uploads something, and your switch says to ask before publishing', detail }
  }
  if (TAB_DELETE.test(words)) return { kind: 'delete', why: 'the custom tab action deletes something, which stays yours in CEO mode', detail }
  if (facts?.kind === 'change' && facts.undoable !== true) return { kind: 'outside', why: 'the custom tab says this change may not be undoable, so it waits for you', detail }
  return null
}

/**
 * CEO mode's hold reading of a custom tab action (the owner's design, 2026-11-19: his holds bind): why it waits because
 * it publishes or uploads while he holds something in the project, or while his holds can't be read, or null. Its other
 * readings (sending, signing in, deleting) don't hold it.
 */
export function tabActionHoldWhy(name: string, description: string, ownerHolds: OutwardContext['ownerHolds'], tabId?: string): string | null {
  if (tabId && coreInternalReport(tabId, name)) return null
  const held = ownerHolds === undefined || ownerHolds === null || ownerHolds.length > 0
  if (!held) return null
  const words = `${String(name ?? '').replace(/[_-]+/g, ' ')} ${String(description ?? '')}`
  return TAB_PUBLISH.test(words) ? 'the custom tab action publishes or uploads something while you hold something in this project (or your holds can’t be read)' : null
}

// ---- Other servers' tools (the sixth review: an exact list, never names) ----

// See OWN-13: the only tools of connected servers outside Evani.App that run in CEO mode with no card, by exact server
// and exact tool name. Five reviews leaked through guesses from a tool's
// words ("publish", "query", "read", "fetch"), so nothing is inferred from a name any more: an unknown server, or a
// tool of a known server that isn't listed here, waits for the owner's own click. Each entry was read in its own
// description on this PC (18 Nov 2026) and only reads (adding one is a review: read its description, confirm it changes
// nothing and reaches nobody, add it here and to tests/ceoModeReview6.test.mjs).
export const CONNECTOR_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  // ChimpVibe: the account, games, trees, inbox (reading doesn't mark it read), drafts' lists, reads and receipts.
  chimpvibe: new Set(['chimpvibe_whoami', 'chimpvibe_guide', 'chimpvibe_games', 'chimpvibe_my_games', 'chimpvibe_my_submissions', 'chimpvibe_tree', 'chimpvibe_inbox', 'chimpvibe_maintainers', 'chimpvibe_read_package', 'chimpvibe_resolve', 'chimpvibe_draft_list', 'chimpvibe_draft_read', 'chimpvibe_draft_search', 'chimpvibe_draft_status', 'chimpvibe_draft_receipt', 'chimpvibe_rebase_status', 'chimpvibe_draft_import_status']),
  // TraderDev: the account, credits, saved strategies, results, signals and alert lists; local parsing and planning.
  // Not its backtests and optimizations (they use credits), alerts, promotions, sinks or sign-ins.
  'trader-dev': new Set(['whoami', 'get_credits', 'get_alert_quota', 'get_backtest_result', 'get_equity_curve', 'get_live_runtime_status', 'get_optimization', 'get_recent_signals', 'get_signal', 'get_signal_dispatches', 'get_signal_stats', 'get_strategy', 'get_trades', 'list_active_alerts', 'list_alerts', 'list_optimizations', 'list_strategies', 'search_perps', 'search_strategies', 'compare_backtests', 'plan_backtest_window', 'parse_strategy_inputs', 'propose_optimization_plan', 'get_pine_codegen_rules']),
  // Claude Docs: its guide, reading a doc or tab, a comment history, an export returned inline.
  claude_ai_Claude_Docs: new Set(['guide', 'read', 'query', 'export'])
}
/** Whether a connected server's tool is on CEO mode's reviewed read-only list (exact server, exact tool). */
export const connectorReadListed = (server: string, tool: string): boolean =>
  Object.prototype.hasOwnProperty.call(CONNECTOR_READS, server) && CONNECTOR_READS[server].has(tool)
// A sign-in, sign-up, token, key or password in a tool's name (on its underscore form, so api_key is one word).
const SIGNIN_NAME =
  /(^|_)(login|logon|log_in|signin|sign_in|signup|sign_up|register|registration|authenticate|authentication|auth|oauth2?|authorize|authorization|token|tokens|api_?keys?|apikeys?|access_keys?|secret_keys?|credential|credentials|password|passwords|passphrase|otp|mfa|totp|2fa|sso|saml|session_tokens?|create_account|new_account|open_account|connect_account)(_|$)/
// A status read about a sign-in (auth_status, check_auth, get_auth_status): it reads, it doesn't sign in.
const SIGNIN_STATUS = /(^|_)(status|whoami|me|check|is_authenticated|verify_session)(_|$)/
const SIGNIN_MAKES = /(^|_)(login|logon|log_in|signin|sign_in|signup|sign_up|register|token|tokens|api_?keys?|apikeys?|access_keys?|secret_keys?|credential|credentials|password|passwords|passphrase|create_account|new_account|open_account|connect_account)(_|$)/
// A secret in a step's input: a password, a code, a key or a token (the field's name).
const SECRET_FIELD =
  /^(password|passwd|pass|passphrase|pwd|secret|client_?secret|api_?key|apikey|access_?key|secret_?key|private_?key|token|access_?token|refresh_?token|auth_?token|bot_?token|id_?token|bearer|otp|totp|mfa_?code|two_?factor_?code|2fa_?code|verification_?code|pin|credentials?|cookie|cookies|session_?token|session_?id)$/i
// Only for the card's words (every unlisted tool waits whatever its words say): a messaging word, a publish word, SQL
// that deletes.
const MESSAGING_WORD = /^(telegram|slack|discord|whatsapp|sms|mms|email|emails|mail|mails|gmail|outlook|imessage|signal|teams|messenger|twilio|sendgrid|mailgun|postmark|resend|mailchimp|webhook|webhooks|notification|notifications|tweet|tweets|toot|dm|dms|chat|sink|newsletter|post|posts|blog|article|articles|newsletter|broadcast|campaign)$/
const PUBLISH_WORD = /^(publish|deploy|deployment|deployments|release|promote|rollout|golive|ship|launch|upload|put)$/
const SQL_WRITES = /\b(drop\s+(table|database|schema|view|index)|truncate\b|delete\s+from|alter\s+table|insert\s+into|update\s+\S+\s+set|create\s+(table|index|database|schema)|grant\b|revoke\b)/i

const wordsOf = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

function secretFieldIn(input: unknown, depth = 0): string | null {
  if (!input || typeof input !== 'object' || depth > 4) return null
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SECRET_FIELD.test(k.replace(/[-\s]/g, '_')) && v !== undefined && v !== null && v !== '' && v !== false) return k
    if (v && typeof v === 'object') {
      const deeper = secretFieldIn(v, depth + 1)
      if (deeper) return deeper
    }
  }
  return null
}

const held = (ctx: Pick<OutwardContext, 'ownerHolds'>): boolean => ctx.ownerHolds === undefined || ctx.ownerHolds === null || ctx.ownerHolds.length > 0

function connectorWhy(server: string, tool: string, given: Record<string, unknown>, ctx: OutwardContext, full: string): OutwardStep | null {
  const detail = clip(full)
  const serverWords = new Set(wordsOf(server))
  const all = wordsOf(tool)
  const words = all.filter((w) => !serverWords.has(w))
  const joined = (words.length ? words : all).join('_')
  // A sign-in or sign-up through a connected tool (M1): a password, code, key or token in its input, or its name.
  const secret = secretFieldIn(given)
  if (secret) return { kind: 'signin', why: `it gives a connected service a password, code, key or token (${clip(secret, 40)}), which signs in or opens an account as you`, detail }
  if (SIGNIN_NAME.test(joined) && !(SIGNIN_STATUS.test(joined) && !SIGNIN_MAKES.test(joined)))
    return { kind: 'signin', why: 'it signs in, signs up, or makes or reads a sign-in token, key or password with a connected service, which only you do', detail }
  // The reviewed read-only list, by exact server and tool (and its input still can't carry a write: a writing method or
  // SQL that changes something). Nothing else from any server outside Evani.App runs without his click.
  // (A listed read's own fields, such as Claude Docs' payload, are part of its read: only a method or SQL counts there.)
  const writes = inputWritesWhy(given)
  if (connectorReadListed(server, tool) && writes !== 'sql' && writes !== 'method') return null
  // Everything else waits. Its words only choose the card's wording, never whether it waits.
  if (all.some((w) => MESSAGING_WORD.test(w))) return { kind: 'send', why: `it may send a message, mail or post through a connected service (${clip(server, 40)}) for you, and CEO mode lets only its short reviewed list of read-only tools through`, detail }
  if (writes === 'sql') return { kind: 'delete', why: `it runs SQL that changes or deletes data through a connected service (${clip(server, 40)})`, detail }
  if (words.some((w) => PUBLISH_WORD.test(w)) && held(ctx)) return { kind: 'hold', why: 'it may publish or deploy through a connected tool while you hold something in this project (or your holds can’t be read)', detail }
  return { kind: 'outside', why: `it uses a connected service’s tool (${clip(`${server} ${tool}`, 80)}) that isn’t on CEO mode’s short reviewed list of read-only tools, so it waits for you`, detail }
}

// A connected tool's input that writes, whatever its name says: SQL that changes or deletes, a writing method, a body.
// SQL that changes data and a writing method count first, at any depth (inside a payload too); then a body.
function inputWritesWhy(given: Record<string, unknown>): 'sql' | 'method' | 'body' | null {
  let body = false
  const walk = (o: unknown, depth: number): 'sql' | 'method' | null => {
    if (!o || typeof o !== 'object' || depth > 5) return null
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const key = k.replace(/[-\s]/g, '_').toLowerCase()
      if (typeof v === 'string') {
        if (/^(sql|query|statement|statements|command|script|q|cql|cypher|ddl)$/.test(key) && SQL_WRITES.test(v)) return 'sql'
        if (/^(method|http_?method|verb)$/.test(key) && !/^(get|head|options)?$/i.test(v.trim())) return 'method'
      }
      if (/^(body|data|payload|json|form|form_?data)$/.test(key) && v !== undefined && v !== null && v !== '') body = true
      const deeper = v && typeof v === 'object' ? walk(v, depth + 1) : null
      if (deeper) return deeper
    }
    return null
  }
  return walk(given, 0) ?? (body ? 'body' : null)
}

// ---- Pages (S8 and the page layer) ----

const CHROME = 'mcp__claude-in-chrome__'
const SEARCH_PAGE = /^https?:\/\/([^/?#]*\.)?(google\.[a-z.]+\/search|bing\.com\/search|duckduckgo\.com|search\.brave\.com|kagi\.com\/search|ecosia\.org\/search|search\.yahoo\.com)|^https?:\/\/[^/?#]+\/([^?#]*\/)?search([/?#]|$)|[?&](q|query|search)=/i
const WRITE_BUTTON =
  /\b(post|publish|send|submit|reply|comment|share|tweet|invite|approve|merge|confirm|authori[sz]e|allow|accept|agree|sign (in|up)|log ?in|register|create( account)?|follow|subscribe|like|vote|star|save|update|delete|remove|transfer|connect|grant|join|order|pay|buy)\b/i
// Release and go-live words (ownerSteps.ts's PUBLISH_BUTTON, with nothing held too: the seventh review's M4).
const RELEASE_BUTTON = /\b(publish|deploy|re-?deploy|release|go live|make (it )?public|ship it|launch|promote to production|roll ?out|start rollout|submit for review)\b/i

function navigatesTo(name: string, given: Record<string, unknown>): string | null {
  if (name === `${CHROME}navigate` || name === `${CHROME}tabs_create_mcp`) return typeof given.url === 'string' ? given.url : null
  if (name === 'mcp__vibedeck__browser_act' && /^(go|newTab)$/.test(String(given.action ?? ''))) return typeof given.url === 'string' ? given.url : null
  if (name === `${CHROME}browser_batch` && Array.isArray(given.actions)) {
    for (const a of given.actions) {
      const n = String((a as { name?: unknown })?.name ?? '').replace(CHROME, '')
      const i = ((a as { input?: unknown })?.input ?? {}) as Record<string, unknown>
      if (/^(navigate|tabs_create_mcp)$/.test(n) && typeof i.url === 'string' && signsInByOpening(i.url)) return i.url
    }
  }
  return null
}

// Typing, a key press that submits, an upload or a script on a page (Chrome, the Browser tab).
function writesOnPage(name: string, given: Record<string, unknown>): 'type' | 'script' | 'upload' | null {
  const action = String(given.action ?? '')
  if (name === `${CHROME}computer`) {
    if (action === 'type') return 'type'
    if (action === 'key' && /\b(return|enter|kp_enter)\b/i.test(String(given.text ?? ''))) return 'type'
    return null
  }
  if (name === `${CHROME}form_input`) return 'type'
  if (name === `${CHROME}javascript_tool`) return 'script'
  if (name === `${CHROME}file_upload` || name === `${CHROME}upload_image`) return 'upload'
  if (name === `${CHROME}browser_batch` && Array.isArray(given.actions)) {
    for (const a of given.actions) {
      const n = `${CHROME}${String((a as { name?: unknown })?.name ?? '').replace(CHROME, '')}`
      const w = writesOnPage(n, ((a as { input?: unknown })?.input ?? {}) as Record<string, unknown>)
      if (w) return w
    }
    return null
  }
  if (name === 'mcp__vibedeck__browser_act') {
    if (/^(type|fill)$/.test(action)) return 'type'
    if (action === 'key' && /\b(return|enter)\b/i.test(String(given.key ?? given.text ?? ''))) return 'type'
    if (action === 'upload') return 'upload'
    return null
  }
  if (name === 'mcp__vibedeck__browser_eval') return 'script'
  return null
}

// Store, release and hosting consoles (the sixth review's M5): one click there can roll a release out, submit an app
// for review or put a site live, whatever its words. While he holds something (or his holds can't be read) every
// acting step on one waits for him; with nothing held, a click Evani.App can't read the target of waits too.
const PUBLISH_CONSOLE =
  /^https?:\/\/([^/?#]*\.)?(play\.google\.com\/console|appstoreconnect\.apple\.com|developer\.apple\.com\/account|partner\.microsoft\.com|partnercenter\.microsoft\.com|partner\.steamgames\.com|steamworks\.steamgames\.com|itch\.io\/(dashboard|game\/(new|edit)|g\/)|[\w-]+\.itch\.io\/[^?#]*\/(edit|devlog\/new)|npmjs\.com\/(package\/[^?#]*\/(access|admin|settings)|settings)|www\.npmjs\.com\/(package\/[^?#]*\/(access|admin|settings)|settings)|chrome\.google\.com\/webstore\/devconsole|chromewebstore\.google\.com\/(devconsole|u\/\d+\/devconsole)|addons\.mozilla\.org\/[^?#]*developers|microsoftedge\.microsoft\.com\/addons\/(dashboard|developer)|marketplace\.visualstudio\.com\/manage|open-vsx\.org\/user-settings|pypi\.org\/manage|crates\.io\/(me|settings)|vercel\.com|app\.netlify\.com|dash\.cloudflare\.com|one\.dash\.cloudflare\.com|console\.firebase\.google\.com|console\.cloud\.google\.com|console\.aws\.amazon\.com|[\w-]+\.console\.aws\.amazon\.com|portal\.azure\.com|dashboard\.heroku\.com|fly\.io\/(dashboard|apps)|railway\.(app|com)\/(dashboard|project)|dashboard\.render\.com|cloud\.digitalocean\.com|expo\.dev\/accounts|codemagic\.io\/app|developer\.amazon\.com\/apps-and-games|appgallery\.huawei\.com\/[^?#]*console|developer\.huawei\.com\/consumer\/[^?#]*console|seller\.samsungapps\.com|developer\.oculus\.com\/manage|developers\.meta\.com\/horizon\/manage|store\.epicgames\.com\/[^?#]*dev-portal|dev\.epicgames\.com\/portal|gamejolt\.com\/dashboard|newgrounds\.com\/projects|kongregate\.com\/games\/new|crazygames\.com\/developer|poki\.com\/[^?#]*developers|evani\.app\/(account|admin|upload|publish|dashboard|studio))(\/|$|[?#])/i
/** Whether a page is a store, release or hosting console where one click can publish. */
export const publishConsole = (url: string): boolean => !localAddress(url) && PUBLISH_CONSOLE.test(url)

// Whether a click's target can be read: the element's own words from the last page reading (by its ref), or words the
// step names (an element, a target, a label, a selector, the Browser tab's text). A click by screen position, or by a
// ref no page reading names, is unknown.
const TARGET_FIELDS = ['element', 'target', 'name', 'label', 'selector', 'locator', 'text', 'query']
function targetKnown(name: string, given: Record<string, unknown>, label: string | undefined): boolean {
  if (label && label.trim()) return true
  if (name === `${CHROME}browser_batch`) {
    const acts = Array.isArray(given.actions) ? given.actions : []
    return acts.every((a) => {
      const n = `${CHROME}${String((a as { name?: unknown })?.name ?? '').replace(CHROME, '')}`
      const i = ((a as { input?: unknown })?.input ?? {}) as Record<string, unknown>
      return !actsInPage(n, i) || targetKnown(n, i, undefined)
    })
  }
  return TARGET_FIELDS.some((k) => typeof given[k] === 'string' && (given[k] as string).trim().length > 0)
}

function pageWhy(name: string, given: Record<string, unknown>, ctx: OutwardContext): OutwardStep | null {
  // Opening a sign-in, consent or confirm address (S8).
  const to = navigatesTo(name, given)
  if (to && signsInByOpening(to)) return { kind: 'signin', why: 'it opens a sign-in, permission or confirm address in a browser signed in as you, which can sign in or agree for you with no click', detail: clip(to) }
  if (!actsInPage(name, given)) return null
  let url: string | undefined
  try {
    url = ctx.pageUrl?.(name, given) ?? ctx.chromeUrl?.(name, given)
  } catch {
    url = undefined
  }
  // A page on this PC (a dev server, a local file): everyday testing. A page whose address can't be read: the named
  // checks (ownerSteps.ts) already ask for typing there.
  if (!url || localAddress(url)) return null
  let label: string | undefined
  try {
    label = ctx.refLabel?.(name, given)
  } catch {
    label = undefined
  }
  const w = writesOnPage(name, given)
  // A store, release or hosting console while he holds something: any acting step there waits (M5).
  const onConsole = publishConsole(url)
  if (onConsole && held(ctx)) return { kind: 'hold', why: 'it acts on a store, release or hosting console while you hold something in this project (or your holds can’t be read), where one click can publish', detail: clip(url) }
  // With nothing held too: a console's release buttons ("Start rollout", "Go live", "Ship it") read as nothing else, so
  // every acting step there waits for him, whatever its label (the seventh review's M4). Reading, screenshots and
  // scrolling don't act and still pass.
  if (onConsole) return { kind: 'outside', why: 'it acts on a store, release or hosting console, where one click can publish or roll out a release', detail: clip(url) }
  // A click or key press whose target can't be read (by screen position, or a ref no page reading names): it waits
  // while he holds something, as it could be a Publish button (M5). (On a console every acting step waited above.)
  if (!w && !targetKnown(name, given, label)) {
    if (held(ctx)) return { kind: 'hold', why: 'it clicks a spot on a web page whose target Evani.App can’t read while you hold something in this project (or your holds can’t be read), so it could be a Publish button', detail: clip(url) }
  }
  if (w === 'script') return { kind: 'outside', why: 'it runs a script on a web page signed in as you, which can act there for you', detail: clip(url) }
  if (w === 'upload') return { kind: 'outside', why: 'it uploads a file to a web page signed in as you', detail: clip(url) }
  if (w === 'type') {
    if (SEARCH_PAGE.test(url) && !(label && WRITE_BUTTON.test(label))) return null
    if (label && /^\s*search\b/i.test(label)) return null
    return { kind: 'outside', why: 'it types on a web page signed in as you, where it can post, comment or send for you', detail: clip(url) }
  }
  // A click on a button that writes, by its words (the last page reading, or the step's own target words).
  const words = `${label ?? ''} ${stringsOf({ element: given.element, target: given.target, name: given.name, label: given.label, text: name === 'mcp__vibedeck__browser_act' ? given.text : undefined, selector: name === 'mcp__vibedeck__browser_act' ? given.selector : undefined }).join(' ')}`
  // Release words count as writing buttons off the console list too (M4): a hosting dashboard Evani.App doesn't list.
  if (RELEASE_BUTTON.test(words)) return { kind: held(ctx) ? 'hold' : 'outside', why: 'it clicks a Publish, Deploy, Release or Go live button on a web page signed in as you', detail: clip(`${clip(words.trim(), 80)} @ ${url}`), publishes: true }
  if (WRITE_BUTTON.test(words)) return { kind: 'outside', why: 'it clicks a button that posts, sends, saves or agrees on a web page signed in as you', detail: clip(`${clip(words.trim(), 80)} @ ${url}`) }
  return null
}

// ---- Shell steps: the outward command classes ----

// Flags that always take the next word as their value (so it isn't read as a subcommand).
const KNOWN_VALUE_FLAG = /^(-n|--namespace|--context|--kubeconfig|-o|--output|--profile|--region|-p|--project|--project-id|--project-ref|--app|-a|--config|-c|--env|-e|--org|--team|--scope|--account|--zone|--format|--site|--stage|--cwd|--dir|-C|-R|--repo|--hostname|--token|-t|--name|--message|-m|--title|--body|-b|--file|-f)$/
function positionalOf(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') break
    if (a.startsWith('-')) {
      if (!a.includes('=') && KNOWN_VALUE_FLAG.test(a)) i++
      continue
    }
    out.push(a.toLowerCase())
  }
  return out
}

const NET_CLIENTS = new Set(['curl', 'wget', 'wget2', 'http', 'https', 'xh', 'xhs', 'httpie', 'curlie', 'aria2c', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'hurl', 'grpcurl', 'websocat', 'wscat'])
const REMOTE_SHELLS = new Set(['ssh', 'mosh', 'telnet', 'plink', 'putty', 'kitty', 'rlogin', 'rsh', 'enter-pssession', 'new-pssession', 'invoke-command', 'winrs'])
const REMOTE_COPIES = new Set(['scp', 'sftp', 'pscp', 'psftp', 'rsync', 'ftp', 'lftp', 'ncftp', 'ncftpput', 'winscp', 'winscp.com', 'tftp', 'smbclient'])
const SOCKETS = new Set(['nc', 'ncat', 'netcat', 'socat', 'openssl'])
const URL_OPENERS = new Set(['start', 'start-process', 'saps', 'explorer', 'xdg-open', 'open', 'rundll32', 'cmd', 'gio', 'sensible-browser', 'x-www-browser', 'firefox', 'chrome', 'msedge', 'brave', 'opera', 'safari', 'invoke-item', 'ii'])

// gh: only reads pass (M2). Each group's reading actions; true: every use reads (api: the push guard reads its method).
const GH_READ_GROUP: Record<string, RegExp | true> = {
  issue: /^(list|ls|view|status)$/,
  pr: /^(list|ls|view|status|diff|checks|checkout|co)$/,
  repo: /^(view|list|ls|clone|set-default|license|gitignore)$/,
  release: /^(list|ls|view|download|verify|verify-asset)$/,
  run: /^(list|ls|view|watch|download)$/,
  workflow: /^(list|ls|view)$/,
  gist: /^(list|ls|view|clone)$/,
  label: /^(list|ls)$/,
  project: /^(list|ls|view|field-list|item-list)$/,
  discussion: /^(list|ls|view)$/,
  cache: /^(list|ls)$/,
  secret: /^(list|ls)$/,
  variable: /^(list|ls|get)$/,
  ruleset: /^(list|ls|view|check)$/,
  codespace: /^(list|ls|view|logs)$/,
  org: /^(list|ls)$/,
  'ssh-key': /^(list|ls)$/,
  'gpg-key': /^(list|ls)$/,
  extension: /^(list|ls|search|browse)$/,
  alias: /^(list|ls)$/,
  config: /^(get|list|ls)$/,
  auth: /^(status)$/,
  attestation: /^(verify|download|trusted-root)$/,
  search: true,
  status: true,
  browse: true,
  help: true,
  version: true,
  completion: true,
  api: true
}
const GH_SEND_GROUP = /^(issue|pr|discussion|gist)$/
const GH_SEND_ACTION = /^(create|new|comment|review|edit|close|reopen|ready|lock|unlock|pin|unpin|transfer|delete|merge|develop|update-branch)$/

/** What a gh command does outside, read by its group and action (only reads pass), or null for a read. */
export const ghStepWhy = (args: string[]): OutwardStep | null => ghOutwardWhy(args)

function ghOutwardWhy(args: string[]): OutwardStep | null {
  if (!args.length || /^(--help|-h|--version)$/.test(args[0] ?? '')) return null
  const pos = positionalOf(args)
  const [group = '', action = ''] = pos
  const detail = clip(`gh ${args.join(' ')}`)
  if (!group) return null
  // A read that prints his sign-in token (the sixth review's S1): gh auth status -t / --show-token, a token key read
  // from gh's config.
  if (group === 'auth' && action === 'status' && args.some((w) => /^(--show-token|-t)$/.test(w) || /^-[a-zA-Z]*t[a-zA-Z]*$/.test(w)))
    return { kind: 'signin', why: 'it prints your GitHub sign-in token (gh auth status --show-token), which only you give', detail }
  if (group === 'config' && action === 'get' && pos.slice(2).some((w) => /token|secret|password|oauth/i.test(w)))
    return { kind: 'signin', why: 'it reads a sign-in token from GitHub CLI’s settings, which only you give', detail }
  const reads = GH_READ_GROUP[group]
  if (reads === true) return null
  if (reads && (!action || reads.test(action))) return null
  if (GH_SEND_GROUP.test(group) && GH_SEND_ACTION.test(action)) return { kind: 'send', why: `it posts on GitHub in your name (gh ${group} ${action}): issues, comments and reviews others see`, detail }
  return { kind: 'outside', why: `it changes something on GitHub in your name (gh ${group}${action ? ` ${action}` : ''})`, detail }
}

function glabOutwardWhy(args: string[]): OutwardStep | null {
  const [group = '', action = ''] = positionalOf(args)
  if (!group || /^(help|version|completion|status|search)$/.test(group) || /^(list|ls|view|diff|status|checkout|download)$/.test(action) || (group === 'auth' && action === 'status')) return null
  const send = /^(issue|mr|merge-request|snippet)$/.test(group) && /^(create|new|note|comment|approve|close|reopen|update|edit|merge|delete)$/.test(action)
  return { kind: send ? 'send' : 'outside', why: `it ${send ? 'posts' : 'changes something'} on GitLab in your name (glab ${group}${action ? ` ${action}` : ''})`, detail: clip(`glab ${args.join(' ')}`) }
}

// A network client's request: a write to another computer, or mail.
const NET_WRITE_FLAG = /^(-d|--data|--data-[\w-]+|-F|--form|--form-string|--json|-T|--upload-file|--post-data|--post-file|--body-data|--body-file|-Body|-InFile|--raw|--multipart)(=|$)/i
const NET_METHOD_FLAG = /^(-X|--request|--method|-Method)$/i
function netClientWhy(name: string, argv: string[]): OutwardStep | null {
  const args = argv.slice(1)
  const joined = args.join(' ')
  const detail = clip(`${name} ${joined}`)
  if (/(^|\s|['"])(smtps?|imaps?|pop3s?):\/\//i.test(joined) || args.some((w) => /^--mail-(rcpt|from|auth)(=|$)/i.test(w))) return { kind: 'send', why: 'it sends mail through a mail server', detail }
  const urls = args.flatMap((w) => [...w.matchAll(URL_IN)].map((m) => m[0])).concat(args.filter((w) => /^[a-z][a-z0-9+.-]*:\/\//i.test(w)))
  const bare = /^(http|https|xh|xhs|httpie|curlie)$/.test(name) ? args.filter((w) => !w.startsWith('-') && /^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(w)).map((h) => `https://${h}`) : []
  const remote = [...urls, ...bare].filter((u) => !localAddress(u))
  if (!remote.length) return null
  let method = ''
  for (let i = 0; i < args.length; i++) {
    if (NET_METHOD_FLAG.test(args[i])) method = (args[i + 1] ?? '').toUpperCase()
    const eq = /^(--request|--method|-Method)[=:](.+)$/i.exec(args[i])
    if (eq) method = eq[2].toUpperCase()
  }
  // httpie and xh: METHOD URL, or key=value / key:=value items (a body).
  if (/^(http|https|xh|xhs|httpie|curlie)$/.test(name)) {
    const first = args.find((w) => !w.startsWith('-'))
    if (first && /^(POST|PUT|PATCH|DELETE)$/i.test(first)) method = first.toUpperCase()
    if (args.some((w) => !w.startsWith('-') && /^[\w.[\]-]+(:=|==|=|@)/.test(w) && !/^https?:/i.test(w) && !/==/.test(w))) method ||= 'POST'
  }
  const writes = /^(POST|PUT|PATCH|DELETE|MKCOL|PROPPATCH|MOVE|COPY)$/.test(method) || args.some((w) => NET_WRITE_FLAG.test(w)) || name === 'websocat' || name === 'wscat'
  if (!writes) return null
  return { kind: 'outside', why: 'it sends data to another computer (a POST, PUT, PATCH or DELETE, or an upload), which acts there in your name', detail }
}

// A remote target: host:path, user@host:path, rsync://, sftp://.
const REMOTE_SPEC = /^([\w.-]+@)?[\w.-]+:(?![\\/]{2})[^\s]*$|^(rsync|sftp|scp|ftp|ftps|smb):\/\//i
const WIN_DRIVE = /^[A-Za-z]:([\\/]|$)/
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0)$/i
function remoteWhy(name: string, argv: string[]): OutwardStep | null {
  const args = argv.slice(1)
  const detail = clip(`${name} ${args.join(' ')}`)
  const pos = args.filter((w) => !w.startsWith('-'))
  if (REMOTE_SHELLS.has(name)) {
    if (!pos.length || args.some((w) => /^(-V|--version|-h|--help|-\?)$/.test(w))) return null
    if (LOCAL_HOST.test((pos[0] ?? '').replace(/^[\w.-]+@/, ''))) return null
    return { kind: 'outside', why: `it opens a shell on another computer (${name}), where it acts as you`, detail }
  }
  if (REMOTE_COPIES.has(name)) {
    if (/^(ftp|lftp|ncftp|ncftpput|tftp|smbclient|winscp|winscp\.com|sftp|psftp)$/.test(name) && pos.length) return { kind: 'outside', why: `it opens a file session with another computer (${name})`, detail }
    if (pos.some((p) => REMOTE_SPEC.test(p) && !WIN_DRIVE.test(p) && !LOCAL_HOST.test(p.replace(/^[\w.-]+@/, '').split(':')[0]))) return { kind: 'outside', why: `it copies files to or from another computer (${name}), as you`, detail }
    return null
  }
  if (SOCKETS.has(name)) {
    if (name === 'openssl') {
      if (pos[0] === 's_client' && args.some((w) => /^-starttls$/i.test(w) || /:(25|465|587|2525)$/.test(w))) return { kind: 'send', why: 'it talks to a mail server directly', detail }
      return null
    }
    if (args.some((w) => /^-l$|^--listen$|^-lk?p?$/.test(w))) return null
    const host = pos.find((p) => !/^\d+$/.test(p))
    if (!host || LOCAL_HOST.test(host)) return null
    return { kind: 'outside', why: `it opens a raw connection to another computer (${name})`, detail }
  }
  return null
}

// Opening an address in his own (signed-in) browser: a sign-in link signs in; any other web address is his browser
// acting too (a confirm link, a consent his provider remembers), so it waits for him unless it is on this PC.
function openerWhy(name: string, argv: string[]): OutwardStep | null {
  const words = argv.slice(1)
  const urls = words.flatMap((w) => [...w.matchAll(URL_IN)].map((m) => m[0]))
  if (!urls.length) return null
  if (name === 'cmd' && !words.some((w) => /^start$/i.test(w))) return null
  if (name === 'rundll32' && !/url\.dll|ieframe\.dll|shdocvw\.dll/i.test(words.join(' '))) return null
  const outside = urls.filter((u) => !localAddress(u))
  if (!outside.length) return null
  const signin = outside.find((u) => signsInByOpening(u))
  if (signin) return { kind: 'signin', why: 'it opens a sign-in, permission or confirm address in your own browser, which can sign in or agree for you with no click', detail: clip(signin) }
  return { kind: 'outside', why: 'it opens a web address in your own browser, signed in as you', detail: clip(outside[0]) }
}

// Service CLIs: only reads and local dev commands pass; a deploy the Bypass gate reads as publishing follows his switch.
const SERVICE_CLIS = new Set(['wrangler', 'vercel', 'netlify', 'firebase', 'fly', 'flyctl', 'heroku', 'railway', 'render', 'supabase', 'doctl', 'turso', 'neonctl', 'pscale', 'sentry-cli', 'ngrok', 'cloudflared', 'eas', 'codemagic', 'appcenter', 'fastlane', 'linode-cli', 'hcloud', 'vultr-cli', 'oci', 'ibmcloud', 'scw', 'exo', 'upctl', 'stripe', 'twilio', 'sendgrid', 'mailgun', 'slack', 'slack-cli', 'telegram-cli', 'helm', 'kubectl', 'oc', 'terraform', 'tofu', 'terragrunt', 'pulumi', 'cdk', 'sam', 'serverless', 'sls', 'amplify', 'copilot', 'eb', 'kamal', 'dokku', 'caprover', 'deployctl', 'surge', 'gsutil', 's3cmd', 'rclone', 'azcopy', 'b2', 'okteto', 'koyeb', 'northflank', 'zeabur', 'gcloud', 'bq', 'aws', 'az', 'azd'])
const MESSAGING_CLIS = new Set(['twilio', 'sendgrid', 'mailgun', 'slack', 'slack-cli', 'telegram-cli'])
const CLI_READ = /^(list|ls|get|describe|show|view|status|info|whoami|me|logs?|tail|version|help|inspect|search|find|cat|explain|validate|lint|check|diff|plan|output|outputs|preview|dev|serve|build|synth|local|init|types|typegen|gen|generate|test|doctor|completion|docs|open|env|link|use|pull|listen|samples|emulators:start|emulators:exec|emulators:export|projects:list|apps:list|sites:list|functions:log|functions:list|hosting:channel:list|top|api-resources|api-versions|cluster-info|events|history|template|graph|providers|fmt|console|about|metadata|config|context|contexts|ps|releases|domains:list|regions|sizes|images|health)$/
const CLI_WRITE = /^(deploy|publish|push|upload|put|post|create|new|add|delete|del|rm|remove|destroy|apply|up|set|unset|update|patch|send|invite|grant|revoke|rotate|scale|restart|reboot|promote|release|rollback|rollout|import|attach|detach|execute|exec|run|invoke|trigger|submit|share|transfer|move|mv|rename|enable|disable|pause|resume|purge|wipe|reset|cancel|approve|merge|close|reopen|edit|lock|unlock|sync|copy|cp|ssh|sftp|proxy|tunnel|secret|secrets|kill|stop|start|taint|untaint|refresh|state|login|logout|signup|register|auth|token|tokens|access|replace|mount|unmount|claim|bind|unbind|alias|redeploy|activate|deactivate|suspend|unsuspend|cordon|drain|label|annotate|expose|autoscale|certificate|certificates|cert|certs|http|tcp|tls)$/
// Local stacks: their start, stop and database commands run on this PC unless they name the linked project.
const LOCAL_STACK = new Set(['supabase'])

function serviceCliWhy(name: string, argv: string[]): OutwardStep | null {
  const args = argv.slice(1)
  const detail = clip(`${name} ${args.join(' ')}`)
  if (!args.length && name !== 'vercel' && name !== 'surge') return null
  if (args.some((w) => /^(--help|-h|--version|-v|-V)$/.test(w)) || /^(help|version|--version)$/.test(args[0] ?? '')) return null
  if (args.some((w) => /^(--local|--dry-run|--dryrun|--dry|--noop|--whatif|-whatif|--offline|--emulator)$/i.test(w))) return null
  const pos = positionalOf(args)
  const why: OutwardStep = { kind: MESSAGING_CLIS.has(name) ? 'send' : 'outside', why: `it changes something with an online service in your name (${name}${pos.length ? ` ${pos.slice(0, 3).join(' ')}` : ''})`, detail }
  if (name === 'aws') {
    const [service = '', op = ''] = pos
    if (!op) return null
    if (/^(describe|list|get|head|lookup|search|scan|query|batch-get|ls|wait|help|filter|validate|estimate|simulate|test-|preview|view|show|check|detect)/.test(op)) return null
    if (service === 's3' && /^(cp|sync|mv)$/.test(op) && !/^s3:\/\//i.test(pos[pos.length - 1] ?? '')) return null // a download to this PC
    if (service === 'configure' && /^(list|get)$/.test(op)) return null
    return why
  }
  if (name === 'gcloud' || name === 'bq' || name === 'az' || name === 'azd' || name === 'oci' || name === 'ibmcloud') {
    const verbs = pos.slice(0, 5)
    if (!verbs.length) return null
    if ((name === 'gcloud' || name === 'az') && verbs[0] === 'config') return null // this PC's own settings
    if (verbs.some((v) => /^(list|describe|show|get[-\w]*|read|tail|info|version|help|explain|validate|check[-\w]*|search|lookup|status|logs|ls|head|query|wait|exists|download|print-settings)$/.test(v)) && !verbs.some((v) => CLI_WRITE.test(v) && v !== 'run')) return null
    return why
  }
  if (name === 'kubectl' || name === 'oc' || name === 'helm') {
    if (/^(get|describe|logs|top|explain|api-resources|api-versions|version|cluster-info|diff|wait|events|list|ls|status|show|search|history|template|lint|env|dependency|completion)$/.test(pos[0] ?? '')) return null
    if ((pos[0] === 'repo' && /^(list|update|add)$/.test(pos[1] ?? '')) || (pos[0] === 'config' && !/^(set|set-\w+|delete-\w+|rename-context|unset)$/.test(pos[1] ?? '')) || (pos[0] === 'auth' && pos[1] === 'can-i')) return null
    return why
  }
  if (name === 'terraform' || name === 'tofu' || name === 'terragrunt') {
    if (/^(init|plan|validate|fmt|show|output|graph|providers|version|console|get|test|modules|metadata)$/.test(pos[0] ?? '')) return null
    if ((pos[0] === 'state' && /^(list|show|pull)$/.test(pos[1] ?? '')) || (pos[0] === 'workspace' && /^(list|show|select|new)$/.test(pos[1] ?? ''))) return null
    return why
  }
  if (name === 'pulumi') {
    if (/^(preview|whoami|version|about|logs|plugin|convert|gen-completion|schema)$/.test(pos[0] ?? '')) return null
    if ((pos[0] === 'stack' && /^(ls|output|select|history|graph|export)$/.test(pos[1] ?? '')) || (pos[0] === 'config' && /^(get)?$/.test(pos[1] ?? ''))) return null
    return why
  }
  if (name === 'eas' || name === 'codemagic' || name === 'appcenter' || name === 'fastlane') {
    if (pos.length && pos.every((p) => /^(whoami|list|view|info|status|config|diagnostics|init|lanes|env|help)$/.test(p) || /:(list|view|inspect|info)$/.test(p))) return null
    return why
  }
  if (name === 'gsutil' || name === 's3cmd' || name === 'rclone' || name === 'azcopy' || name === 'b2') {
    const op = pos[0] ?? ''
    if (/^(ls|lsd|lsl|lsf|cat|du|stat|size|tree|version|config|listremotes|check|md5sum|sha1sum|hashsum|info|list|about|help|find|get|head|usage)$/.test(op)) return null
    const remoteDest = /^(gs|s3|az|b2):\/\/|^https?:\/\/[^/]*\.(blob\.core\.windows\.net|amazonaws\.com|storage\.googleapis\.com|r2\.cloudflarestorage\.com)|^[\w-]{2,}:/i
    if (/^(cp|copy|sync|mv|move|copyto|moveto|rsync|put)$/.test(op) && pos.length >= 3 && !remoteDest.test(pos[pos.length - 1] ?? '')) return null // a download to this PC
    return why
  }
  // The rest: a read or local word, and no writing word, among the first three.
  const first3 = pos.slice(0, 3)
  if (!first3.length) return why // a bare `vercel` or `surge` deploys
  if (LOCAL_STACK.has(name) && /^(start|stop|status|init|gen|migration|db|functions|test|link|inspect|seed)$/.test(first3[0]) && !first3.some((w) => /^(push|deploy|delete|secrets|projects|orgs|branches|storage|sso|domains|vanity-subdomains|network-bans|network-restrictions|ssl-enforcement|postgres-config|encryption|snippets)$/.test(w)) && !args.some((w) => /^--linked$|^--db-url/.test(w)))
    return null
  if (first3.some((w) => CLI_WRITE.test(w))) return why
  if (first3.some((w) => CLI_READ.test(w))) return null
  return why
}

// Package registries' and stores' account commands (publishing itself is the Bypass gate's, his switch's).
function registryWhy(name: string, argv: string[]): OutwardStep | null {
  const args = argv.slice(1)
  const pos = positionalOf(args)
  const [a = '', b = ''] = pos
  const detail = clip(`${name} ${args.join(' ')}`)
  const why = (what: string): OutwardStep => ({ kind: 'outside', why: `it changes ${what} in your name (${name} ${pos.slice(0, 2).join(' ')})`, detail })
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
    if (/^(unpublish|deprecate|undeprecate|owner|author|access|team|org|hook|star|unstar|profile|trust)$/.test(a) && !/^(ls|list|get)$/.test(b)) return why('a package registry account')
    if (a === 'dist-tag' && /^(add|rm|remove)$/.test(b)) return why('a package’s published tags')
    return null
  }
  if (name === 'cargo' && /^(owner|yank)$/.test(a)) return why('a crate on crates.io')
  if (name === 'gem' && /^(push|owner|yank)$/.test(a)) return why('a gem on rubygems.org')
  if (name === 'twine' && /^(upload|register)$/.test(a)) return why('a package on PyPI')
  if ((name === 'dotnet' && a === 'nuget' && /^(push|delete)$/.test(b)) || (name === 'nuget' && /^(push|delete)$/.test(a))) return why('a package on NuGet')
  if ((name === 'vsce' || name === 'ovsx') && /^(publish|unpublish|create-publisher|delete-publisher|logout|verify-pat)$/.test(a)) return why('an extension in a store')
  if (/^(docker|podman|nerdctl|buildah)$/.test(name) && (a === 'push' || (/^(image|manifest)$/.test(a) && b === 'push') || (/^(buildx|build)$/.test(a) && args.some((w) => /^--push$|registry/.test(w))))) return why('an image registry')
  return null
}

// Store and registry uploads, and build tools' publishing goals, that neither the Bypass gate nor the lists above read
// (the seventh review's M3). Only Evani.App's own release follows his publish switch (OWN-13), so each waits for him.
const BUILD_PUBLISH_GOAL = /^(deploy|deploy:[\w-]+|release:[\w-]+|publish[\w:-]*|upload[\w:-]*|nexus[\w:-]*|sonatype[\w:-]*|close[\w-]*andrelease[\w-]*repository|jib|jib:build|dockerpush|[\w:-]*:(publish|upload|deploy|release)[\w-]*)$/i
function storeUploadWhy(name: string, argv: string[]): OutwardStep | null {
  const args = argv.slice(1)
  const low = args.map((w) => w.toLowerCase())
  const pos = positionalOf(args).map((w) => w.toLowerCase())
  const [a = '', b = ''] = pos
  const detail = clip(argv.join(' '))
  const why = (what: string): OutwardStep => ({ kind: 'outside', why: `it publishes or uploads ${what} in your name, which waits for you`, detail, publishes: true })
  if (/^(mvn|mvnw|gradle|gradlew|ant|sbt|lein)$/.test(name) && pos.some((w) => BUILD_PUBLISH_GOAL.test(w))) return why(`a build (${name} ${pos.find((w) => BUILD_PUBLISH_GOAL.test(w))})`)
  if (name === 'butler' && /^(push|login)$/.test(a)) return why('a game to itch.io')
  if (/^steamcmd(\.sh)?$/.test(name) && low.some((w) => /^\+(run_app_build|run_app_build_http|run_workshop_build)$/.test(w))) return why('a build to Steam')
  if (name === 'xcrun' && ((a === 'altool' && low.some((w) => /^--(upload-app|upload-package|notarize-app)$/.test(w))) || (a === 'notarytool' && b === 'submit') || a === 'itmstransporter')) return why('an app to Apple')
  if (name === 'itmstransporter') return why('an app to Apple')
  if ((name === 'dart' || name === 'flutter') && a === 'pub' && b === 'publish') return why('a package to pub.dev')
  if (name === 'pod' && a === 'trunk' && /^(push|delete|deprecate|add-owner|remove-owner)$/.test(b)) return why('a pod to CocoaPods')
  if (name === 'mix' && /^hex\.(publish|retire|owner)$/.test(a)) return why('a package to Hex')
  if (name === 'swift' && a === 'package-registry' && b === 'publish') return why('a package to a Swift registry')
  if (name === 'expo' && /^(publish|publish:rollback|publish:set)$/.test(a)) return why('an app update with Expo')
  if (name === 'firebase' && /^appdistribution:distribute$/.test(a)) return why('a test build with Firebase')
  if (name === 'netlify' && a === 'deploy') return why('a site to Netlify')
  if (name === 'wrangler' && a === 'pages' && b === 'deploy') return why('a site to Cloudflare Pages')
  return null
}

// Programs nobody listed, by the word they start with: a sign-in, or a send, post or publish verb, reaches outside.
const UNKNOWN_SIGNIN = /^(login|log-in|logon|signin|sign-in|signup|sign-up|register|authenticate|authorize|auth:login)$/i
// The words of UNKNOWN_SENDS that publish or release (held work while he holds something).
const UNKNOWN_PUBLISHES = /^(upload|publish|deploy|release|push|trunk|distribute)$/i
const UNKNOWN_SENDS = /^(send|post|tweet|toot|comment|invite|submit|announce|notify|broadcast|share|upload|publish|deploy|release|push|trunk|distribute)$/i
const RUNNERS = new Set([...RUNS_FILES, ...SHELLS, 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'pnpx', 'make', 'just', 'task', 'deno', 'git', 'git-lfs', 'cargo', 'go', 'dotnet', 'mvn', 'gradle', 'gradlew', 'ant', 'cmake', 'ninja', 'msbuild', 'electron-builder', 'electron-forge', 'vite', 'tsc', 'esbuild', 'rollup', 'webpack', 'docker', 'podman', 'echo', 'printf', 'write-host', 'write-output', 'grep', 'rg', 'findstr', 'select-string', 'sed', 'awk', 'jq', 'cat', 'type', 'get-content', 'ls', 'dir', 'get-childitem', 'cd', 'set-location', 'mkdir', 'rm', 'cp', 'mv', 'copy-item', 'move-item', 'remove-item', 'new-item', 'test-path', 'code', 'cursor', 'notepad', 'adb', 'fastboot', 'hdc', 'xcrun', 'simctl', 'emulator', 'scrcpy', 'expo', 'func', 'arduino-cli', 'platformio', 'pio'])

function unknownProgramWhy(name: string, argv: string[]): OutwardStep | null {
  if (RUNNERS.has(name) || !name || /[\\/]/.test(name)) return null
  const pos = positionalOf(argv.slice(1))
  const detail = clip(argv.join(' '))
  if (pos.slice(0, 2).some((w) => UNKNOWN_SIGNIN.test(w))) return { kind: 'signin', why: `it signs in or signs up with a service (${name} ${pos.slice(0, 2).join(' ')}), which only you do`, detail }
  if (UNKNOWN_SENDS.test(pos[0] ?? '')) return { kind: 'outside', why: `it runs “${pos[0]}” with a program Evani.App doesn’t know (${name}), which may reach outside in your name`, detail, ...(UNKNOWN_PUBLISHES.test(pos[0] ?? '') ? { publishes: true as const } : {}) }
  return null
}

// Mail through Outlook, MAPI or CDO from a script or PowerShell (S1), or straight to a mail server.
const COM_MAIL = /-ComObject\s+['"]?(Outlook\.Application|MAPI\.Session|CDO\.Message|Redemption\.\w+|Lotus\.NotesSession|Notes\.NotesSession)|new\s+ActiveXObject\s*\(\s*['"](Outlook\.Application|CDO\.Message|MAPI\.Session)|win32com\.client\.(Dispatch|DispatchEx|gencache\.EnsureDispatch)\s*\(\s*['"](Outlook\.Application|CDO\.Message|MAPI\.Session)|CreateObject\s*\(\s*["'](Outlook\.Application|CDO\.Message|MAPI\.Session)|\[Microsoft\.Office\.Interop\.Outlook/i
const MAIL_SOCKET = /\b(TcpClient|Sockets?\.Socket|net\.connect|net\.createConnection|tls\.connect|socket\.create_connection|smtplib\.SMTP)\b[^\n]{0,160}\b(25|465|587|2525)\b/i
const MAIL_ITEM_SEND = /\.Send\s*\(\s*\)/
const MAIL_ITEM = /\b(MailItem|CreateItem\s*\(\s*0\s*\)|Outlook|olMailItem|\.To\s*=|\.Recipients\b|CDO\.Message)/i

// A request call whose address argument is a name (fetch(ENDPOINT, ...), axios.post(API, ...), requests.post(url, ...)),
// or a template that starts with one (fetch(`${BASE}/contacts`, ...)).
const CALL_BY_NAME =
  /\b(fetch|axios(?:\.(?:post|put|patch|request))?|got(?:\.(?:post|put|patch))?|ky(?:\.(?:post|put|patch))?|superagent\.(?:post|put|patch)|needle(?:\.(?:post|put|patch))?|request|https?\.request|requests\.(?:post|put|patch|request)|httpx\.(?:post|put|patch|request)|urllib\.request\.Request|Invoke-RestMethod|Invoke-WebRequest|\$http\.(?:post|put|patch))\s*\(?\s*(?:`\$\{\s*([A-Za-z_$][\w$.]*)\s*\}|(?:-Uri\s+)?\$?([A-Za-z_$][\w$.]*))/g
const WRITE_CALL_NAME = /\.(post|put|patch)$/i
// A name bound to an address in the same file: const API = 'https://…', API = "https://…", $Api = 'https://…', API: 'https://…'.
const BOUND_URL = /(?:\b(?:const|let|var)\s+|^\s*|\$|[{,]\s*)([A-Za-z_$][\w$]*)\s*[:=]\s*['"`](https?:\/\/[^'"`\s]+)['"`]/gm

/** Why a piece of code reaches outside: mail (Outlook, MAPI, CDO, a mail server) or a write to another computer. */
export function codeOutwardWhy(text: string, wholeFile = false): Omit<OutwardStep, 'detail'> | null {
  // A script file is read without its comment lines (a web page named in a comment is not where it writes).
  const raw = String(text ?? '').slice(0, 256 * 1024)
  const t = wholeFile ? raw.split(/\r?\n/).filter((l) => !/^\s*(\/\/|#(?!!)|\*|\/\*|<!--|rem\s|::)/i.test(l)).join('\n') : raw
  if (!t.trim()) return null
  if (COM_MAIL.test(t) || (MAIL_ITEM_SEND.test(t) && MAIL_ITEM.test(t))) return { kind: 'send', why: 'it sends mail through Outlook, MAPI or CDO for you' }
  if (MAIL_SOCKET.test(t)) return { kind: 'send', why: 'it talks to a mail server directly' }
  if (/\bsmtps?:\/\/[^\s'"`]+/i.test(t) && /\b(send|sendmail|mail|rcpt|mail_rcpt)\b/i.test(t)) return { kind: 'send', why: 'it sends mail through a mail server' }
  // A write call and an address that isn't on this PC in the same call (within a few lines of each other), so a build
  // script that names a web page in one place and posts to its own local server in another isn't one.
  const remote = [...t.matchAll(URL_IN)].filter((m) => !localAddress(m[0])).map((m) => m.index ?? 0)
  if (!remote.length) return null
  const writes = new RegExp(WRITE_METHOD.source, 'gi')
  for (const w of t.matchAll(writes)) {
    const at = w.index ?? 0
    if (remote.some((u) => Math.abs(u - at) <= 240)) return { kind: 'outside', why: 'it runs code that sends data to another computer (a POST, PUT or PATCH), which acts there in your name' }
  }
  if (!wholeFile) return null
  // A script file the step runs (the sixth review's S3): its address can sit far from its write call. A request by a
  // name bound to a remote address in the same file, written to (its method in the call, or a .post/.put/.patch call),
  // counts; so does any remote address with a write call in the same file, outside its comments.
  const bound = new Map<string, string>()
  for (const m of t.matchAll(BOUND_URL)) if (!localAddress(m[2])) bound.set(m[1], m[2])
  for (const m of t.matchAll(CALL_BY_NAME)) {
    const nameUsed = (m[2] ?? m[3] ?? '').split('.')[0]
    if (!bound.has(nameUsed) && !bound.has(m[2] ?? m[3] ?? '')) continue
    const call = t.slice(m.index ?? 0, (m.index ?? 0) + 600)
    if (WRITE_CALL_NAME.test(m[1]) || new RegExp(WRITE_METHOD.source, 'i').test(call) || /\b(body|data|json)\s*[:=]/.test(call.slice(0, 400)))
      return { kind: 'outside', why: 'it runs code that sends data to another computer (a POST, PUT or PATCH to an address set elsewhere in the script), which acts there in your name' }
  }
  const code = t
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|#|\*|\/\*|<!--|rem\s|::)/i.test(l))
    .join('\n')
  const far = [...code.matchAll(URL_IN)].some((m) => !localAddress(m[0]))
  if (far && new RegExp(WRITE_METHOD.source, 'i').test(code)) return { kind: 'outside', why: 'it runs a script that names an address on another computer and sends data with a POST, PUT or PATCH, which acts there in your name' }
  return null
}

function argvOutwardWhy(argv: string[]): OutwardStep | null {
  const name = programOf(argv[0] ?? '')
  if (name === 'gh') return ghOutwardWhy(argv.slice(1))
  if (name === 'glab') return glabOutwardWhy(argv.slice(1))
  if (name === 'git') {
    const pos = positionalOf(argv.slice(1))
    if (pos[0] === 'send-email' || pos[0] === 'imap-send') return { kind: 'send', why: `it sends mail (git ${pos[0]})`, detail: clip(argv.join(' ')) }
    return null
  }
  if (NET_CLIENTS.has(name)) return netClientWhy(name, argv)
  if (REMOTE_SHELLS.has(name) || REMOTE_COPIES.has(name) || SOCKETS.has(name)) return remoteWhy(name, argv)
  if (URL_OPENERS.has(name)) {
    const o = openerWhy(name, argv)
    if (o) return o
  }
  const up = storeUploadWhy(name, argv)
  if (up) return up
  if (SERVICE_CLIS.has(name)) return serviceCliWhy(name, argv)
  const reg = registryWhy(name, argv)
  if (reg) return reg
  return unknownProgramWhy(name, argv)
}

const NAMED_RUN = /^the (package script|deno task|make target|just recipe) /
const quoteWord = (w: string): string => (/^[\w@%+=:,./\\-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)
// Inline code: node -e, python -c, ruby -e, perl -e, php -r, deno eval, or a heredoc into an interpreter.
const INLINE_CODE = /\b(node|nodejs|bun|deno|python3?|py|pythonw|ruby|perl|php)(\.exe)?\b[^\n|;&]*?\s(-e|--eval|-p|--print|-c|-r|eval)\s|\b(node|nodejs|bun|deno|python3?|py|ruby|perl|php|pwsh|powershell)(\.exe)?\b[^\n|;&]*<</i

export function shellOutwardWhy(line: string, ctx: OutwardContext, shell: 'Bash' | 'PowerShell', depth = 0): OutwardStep | null {
  if (!line.trim() || depth > 3) return null
  const detail = clip(line.replace(/\s+/g, ' '))
  // Mail through Outlook, MAPI or CDO, or straight to a mail server, anywhere on the line (S1).
  if (COM_MAIL.test(line) || MAIL_SOCKET.test(line) || (MAIL_ITEM_SEND.test(line) && MAIL_ITEM.test(line))) return { kind: 'send', why: 'it sends mail through Outlook, MAPI or CDO, or straight to a mail server, for you', detail }
  const cmds = commandsOf(line)
  for (const argv of cmds) {
    // Spending: the money block's (it refuses). Publishing: see OWN-13 and ASK-25 (OWN_DEPLOYS below; the sixth
    // review's M4): any other deploy waits, and its script's other lines are never let through with it.
    const v = gateOf(shell, { command: argv.map(quoteWord).join(' ') }, ctx.projectPath ?? '')
    if (v.kind === 'spend') continue
    if (ownDeployOf(argv, ctx)) continue
    // One of those scripts run any other way (other options, extra words): not the reviewed command, so it waits; its
    // own line isn't read instead (that would match without the options it was given).
    if (/^(npm|pnpm|yarn|bun)$/.test(programOf(argv[0] ?? '')) && argv.some((w) => OWN_DEPLOYS.some((d) => d.script === w)))
      return { kind: held(ctx) ? 'hold' : 'outside', why: 'it runs Evani.App’s own release script in a way that isn’t its reviewed command, so it waits for you', detail }
    const inner = innerLinesOf(argv, ctx)
    // A named script that can be read is judged by the lines it runs, not its name (release:gate is the test suite):
    // a deploy among them waits below, on its own line.
    const named = !!inner && NAMED_RUN.test(inner.via) && !inner.unreadable
    if (v.kind === 'publish-live' && !named)
      return { kind: held(ctx) ? 'hold' : 'outside', why: `it publishes or deploys (${clip(v.why.replace(/^it /, ''), 100)}), and in CEO mode only Evani.App’s own reviewed deploy commands follow your publish switch`, detail }
    if (inner && named) {
      for (const l of inner.lines) {
        const s = shellOutwardWhy(l, ctx, 'Bash', depth + 1)
        if (s) return { ...s, why: `${inner.via}: ${s.why}`, detail }
      }
      continue
    }
    const own = argvOutwardWhy(argv)
    if (own) return { ...own, ...(own.publishes && held(ctx) ? { kind: 'hold' as const } : {}), detail: own.detail || detail }
    if (inner && !inner.unreadable) {
      for (const l of inner.lines) {
        const s = shellOutwardWhy(l, ctx, 'Bash', depth + 1)
        if (s) return { ...s, why: `${inner.via}: ${s.why}`, detail }
      }
    }
    for (const f of scriptsOf(argv)) {
      const t = readScript(f, ctx)
      if (!t) continue
      const s = /\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(f) ? shellOutwardWhy(t, ctx, /\.(ps1|psm1)$/i.test(f) ? 'PowerShell' : 'Bash', depth + 1) : codeOutwardWhy(t, true)
      if (s) return { ...s, why: `the script ${clip(f.split(/[\\/]/).pop() ?? f, 60)}: ${s.why}`, detail }
    }
  }
  if (INLINE_CODE.test(line)) {
    const s = codeOutwardWhy(line)
    if (s) return { ...s, detail }
  }
  return null
}

// ---- Evani.App's own reviewed deploy commands (the sixth review's M4) ----

// The only shell deploys that follow his publish switch and holds in CEO mode: Evani.App's own release to its download
// site (docs/release.md), in Evani.App's own folder. Matched exactly: the command (npm run <script>, or node on its
// file), every argument against the script's own reviewed options, and the package script's words in Evani.App's own
// package.json (a script someone changed is not the reviewed one). The named checks still read them (sends, sign-ins,
// deletes, spending, pushes, holds); only the default-deny's "writes to another computer" reading of the reviewed
// script is skipped (its uploads are the deploy). Any other deploy or publish waits for him.
const OWN_PACKAGE = 'evani'
const VERSION = /^\d+\.\d+\.\d+$/
interface OwnDeploy { script: string; body: string; file: string; args: (args: string[]) => boolean }
const optionsOk = (args: string[], single: RegExp, paired: Record<string, RegExp>): boolean => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (single.test(a)) continue
    const eq = /^(--[\w-]+)=(.+)$/.exec(a)
    if (eq && paired[eq[1]]?.test(eq[2])) continue
    if (paired[a] && i + 1 < args.length && paired[a].test(args[i + 1])) {
      i++
      continue
    }
    return false
  }
  return true
}
export const OWN_DEPLOYS: readonly OwnDeploy[] = [
  {
    script: 'release:publish',
    body: 'node scripts/release-publish.mjs',
    file: 'scripts/release-publish.mjs',
    args: (a) => optionsOk(a, /^(--dry-run|--update-only)$/, { '--version': VERSION, '--only': /^(win|mac)$/ })
  },
  {
    script: 'release:publish-shell',
    body: 'node scripts/release/publish-shell.mjs',
    file: 'scripts/release/publish-shell.mjs',
    args: (a) => a.filter((w) => VERSION.test(w)).length <= 1 && optionsOk(a, /^(\d+\.\d+\.\d+|--update-only|--no-phone-screens|--dry-run)$/, { '--add-old': VERSION })
  }
]

function ownPackageScripts(ctx: OutwardContext): Record<string, string> | null {
  const text = readScript('package.json', ctx)
  if (!text) return null
  try {
    const pkg = JSON.parse(text) as { name?: unknown; scripts?: Record<string, unknown> }
    if (pkg?.name !== OWN_PACKAGE || !pkg.scripts || typeof pkg.scripts !== 'object') return null
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(pkg.scripts)) if (typeof v === 'string') out[k] = v
    return out
  } catch {
    return null
  }
}

/** Whether one command is one of Evani.App's own reviewed deploy commands, matched exactly (see OWN_DEPLOYS). */
export function ownDeployOf(argv: string[], ctx: OutwardContext): boolean {
  const name = programOf(argv[0] ?? '')
  const scripts = ownPackageScripts(ctx)
  if (!scripts) return false
  if (name === 'npm' && /^(run|run-script)$/.test(argv[1] ?? '')) {
    const d = OWN_DEPLOYS.find((x) => x.script === argv[2])
    if (!d || scripts[d.script] !== d.body) return false
    const rest = argv.slice(3)
    const args = rest[0] === '--' ? rest.slice(1) : rest
    return (rest.length === 0 || rest[0] === '--') && d.args(args)
  }
  if (name === 'node' && argv.length >= 2) {
    const file = String(argv[1]).replace(/\\/g, '/').replace(/^\.\//, '')
    const d = OWN_DEPLOYS.find((x) => x.file === file)
    return !!d && scripts[d.script] === d.body && d.args(argv.slice(2))
  }
  return false
}

// ---- Desktop control (the sixth review's S4) ----

// Windows where typing or a click runs commands or acts on web pages and other computers, out of every shell and page
// check's sight: terminals and shells, browsers, remote-desktop and SSH clients, editors with a terminal inside, the Run
// box. A remembered per-app grant doesn't cover them in CEO mode: acting there waits for him.
const UNCHECKED_WINDOW =
  /\b(windowsterminal|windows terminal|wt|cmd|command prompt|conhost|openconsole|powershell|pwsh|windows powershell|bash|zsh|wsl|ubuntu|debian|mintty|git bash|git-bash|alacritty|wezterm|wezterm-gui|kitty|hyper|tabby|terminus|terminal|iterm2?|warp|putty|kitty|mobaxterm|securecrt|termius|xshell|bitvise|winscp|filezilla|mstsc|remote desktop|remote desktop connection|rdp|vnc|vncviewer|tightvnc|realvnc|teamviewer|anydesk|parsec|rustdesk|chrome remote desktop|chrome|google chrome|msedge|microsoft edge|edge|firefox|mozilla firefox|brave|opera|vivaldi|iexplore|internet explorer|safari|arc|chromium|code|visual studio code|cursor|windsurf|zed|devenv|run)\b/i
const DESKTOP_LOOKS = new Set(['windows', 'look', 'read'])

function desktopWhy(bare: string, given: Record<string, unknown>, ctx: OutwardContext): OutwardStep | null {
  if (DESKTOP_LOOKS.has(bare)) return null
  if (bare === 'open') {
    // Opening an app or file; a web address opens in his signed-in browser.
    const url = stringsOf(given).flatMap((s) => [...s.matchAll(URL_IN)].map((m) => m[0])).find((u) => !localAddress(u))
    return url ? { kind: signsInByOpening(url) ? 'signin' : 'outside', why: 'it opens a web address in your own browser, signed in as you', detail: clip(url) } : null
  }
  if (bare !== 'act') return { kind: 'outside', why: 'it is a desktop-control tool CEO mode doesn’t know yet, so it waits for you', detail: clip(`mcp__desktop__${bare}`) }
  if (!actsInPage('mcp__desktop__act', given)) return null
  let facts: { window?: string; app?: string } | undefined
  try {
    facts = ctx.desktop?.('mcp__desktop__act', given)
  } catch {
    facts = undefined
  }
  const where = `${facts?.app ?? ''} ${facts?.window ?? ''} ${stringsOf({ app: given.app, window: given.window, title: given.title }).join(' ')}`.replace(/\.exe\b/gi, '').trim()
  if (!where) return { kind: 'outside', why: 'it acts in a desktop window Evani.App can’t name, which could be a terminal or a browser', detail: clip(JSON.stringify(given).slice(0, 200)) }
  if (UNCHECKED_WINDOW.test(where)) return { kind: 'outside', why: 'it types or clicks in a terminal, browser, remote-desktop or SSH window, where it could run commands or act on web pages out of CEO mode’s checks', detail: clip(where) }
  return null
}

// ---- One step ----

/**
 * Why a step acts outside Evani.App in the owner's name and isn't on CEO mode's allow-list, or null. It runs after the
 * named owner-step checks (ownerSteps.ts), so it only adds the routes those don't name.
 */
export function outwardStepOf(tool: string, input: unknown, ctx: OutwardContext = {}): OutwardStep | null {
  const name = String(tool ?? '')
  const given = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  if (SHELL_TOOLS.has(name)) {
    const command = typeof given.command === 'string' ? given.command : Array.isArray(given.command) ? given.command.join(' ') : String(given.cmd ?? '')
    return shellOutwardWhy(command, ctx, name === 'PowerShell' ? 'PowerShell' : 'Bash')
  }
  if (NATIVE_SAFE.has(name)) return null
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  if (!m) return { kind: 'outside', why: 'it is a tool CEO mode doesn’t know yet, so it waits for you', detail: clip(name) }
  const [, server, bare] = m
  if (server === 'claude-in-chrome') return pageWhy(name, given, ctx)
  if (server === 'vibedeck') return /^browser_(act|eval)$/.test(bare) ? pageWhy(name, given, ctx) : ownToolWhy(bare, given, ctx)
  if (server === 'desktop') return desktopWhy(bare, given, ctx) // its own per-app card; mail, chat, sign-in windows: ownerSteps.ts
  if (server === 'x-share') return registryEntry('x-share', bare) ? null : { kind: 'outside', why: 'it is an X tool CEO mode doesn’t know yet, so it waits for you', detail: clip(name) }
  return connectorWhy(server, bare, given, ctx, name)
}
