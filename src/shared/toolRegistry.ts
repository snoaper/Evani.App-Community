// The one list of Evani.App's tools (Stage 6 step T0, docs/refactor/stage6-tools.md section 2 and Appendix B).
//
// Every tool any engine can be given is written down here once: its bare name (the server prefix is the
// engine's own business), its permission class, the cards it can raise today, what it may do outward, which
// roles it is for, what a success returns and what a model needs to use it well. Claude Code's and Codex's
// own tools are listed too, as native entries, so later steps treat them by class rather than by name.
//
// T0 describes and checks; nothing engines receive is built from this yet (T2+ switch engines over):
//   - tests/toolRegistry.test.mjs checks every entry against what each engine is actually given today
//     (the definitions, the Allow-card list, the input shapes), and that no tool is unclassed;
//   - scripts/tools-matrix.mjs (npm run tools:matrix) writes the parity report, docs/spec/tool-matrix.md:
//     for each engine and role, every tool it is missing or gets differently;
//   - the running app notes each tool list it serves against this one (src/shared/toolsShadow.ts).
// The input of a tool is its definition's own zod shape (one per tool; the parity report proves every engine
// gets that same shape, or names the difference). Electron-free and SDK-free.

import { LOCAL_TOOL_DESCRIPTIONS, LOCAL_TOOL_OMIT_FIELDS } from './localToolSet'

export type PermissionClass = 'show' | 'coordinate' | 'change' | 'outward' | 'secret' | 'exec' | 'lock'
export type Role = 'helper' | 'orchestrator'
// The cards a tool can raise today (their words and look are each card's own; T3 moves them onto one card desk).
export type CardKind =
  | 'decision' // ask_user's decision card
  | 'allow' // the Allow card a step gets when it isn't on the no-card list (orchestrator.ts allowedVibedeckTools), unless Bypass
  | 'key' // the key card (first use of a key in a project)
  | 'publish' // the library's Publish card
  | 'paid' // the paid-model card (request_model_use)
  | 'restart' // Restart & update's and Pause all and quit's confirmation
  | 'mail' // a Mail card: sign-in, send, delete, a domain move
  | 'tab' // Show a hidden tab / install an optional one
  | 'device' // a test device's first unlock in a project
  | 'phone' // a phone approval on the paired phone
  | 'studio' // App Studio's "Ready to review" card
  | 'x-post' // an X draft the owner approves and posts
  | 'x-login' // X's verification steps handed to the owner
  | 'browser-site' // a new website in the Browser tab (per the owner's Settings)
  | 'desktop-app' // the first use of a desktop app
  | 'model-policy' // a local model job its usage policy doesn't clearly cover
  | 'confirm' // a tool's own confirmation (remove a provider or a tab, a custom tab's first use or change action)
  | 'info' // information only, nothing waits (a 5 Whys card, a "Send to" button)
// Capabilities a model must have to use a tool well (section 2.5).
export type Need = 'images-out' | 'wait' | 'deep-input' | 'long-description' | 'chrome' | 'shell' | 'plugins'
// What the owner's typed word can approve (section 6.1).
export type GrantAction = 'publish' | 'send' | 'post' | 'delete' | 'install' | 'pay' | 'use-paid-model' | 'use-key' | 'restart' | 'pause-quit' | 'real-input' | 'move-provider' | 'phone-approval' | 'stream'
export type ToolServer = 'vibedeck' | 'x-share' | 'desktop' | 'native'
export type NativeEngine = 'claude-code' | 'codex'
// When a tool is offered at all (it comes and goes with the PC's set-up, not with the engine).
export type Offered = 'always' | 'own-project' | 'local-video' | 'cloud-media' | 'desktop' | 'x-share' | 'files-notices' | 'files-reserve' | 'files-accept' | 'files-copies' | 'orchestrator-direct' | 'jobs-plans' | 'capabilities' | 'reports' | 'evani-ai' // evani-ai: EVANI AI's own chat only, never a project's engines (SAFE-46); files-notices: the files.notices switch is on (Stage 5b C1); files-reserve: files.reserve (C2); files-accept: files.accept (C4); files-copies: files.copies with files.accept (C5); orchestrator-direct: tools.orchestratorDirect (Stage 6 T5); jobs-plans: jobs.plans (Stage 5 S6); capabilities: tools.capabilities (Stage 6 T6)

export interface ToolSpec {
  name: string
  server: ToolServer
  group: string // the family it belongs to, for the report
  class: PermissionClass
  cards: readonly CardKind[]
  // Outward and secret tools: the action the owner's word names and the input field that names its target.
  outward?: { action: GrantAction; target: string | 'this-job' }
  roles: readonly Role[]
  result: 'text' | 'text+images'
  needs: readonly Need[]
  waits?: true // the call can hold for the owner or another agent (a Stage 5 wait)
  offered: Offered
  aliasOf?: string // another name for the same definition (run_worker for run_worker_on_account)
  planned?: string // designed, not built yet: the step that adds it
  native?: readonly NativeEngine[] // an engine's own tool: classed, not served by Evani.App
  note?: string // where the class or role is not what the class alone says
}

// ---- Roles by class (section 2.2): a tool's roles unless its entry says otherwise ----
export const ROLES_BY_CLASS: Readonly<Record<PermissionClass, readonly Role[]>> = {
  show: ['helper', 'orchestrator'],
  coordinate: ['helper', 'orchestrator'],
  change: ['helper'],
  outward: ['helper', 'orchestrator'],
  secret: ['helper', 'orchestrator'],
  exec: ['helper'],
  lock: []
}

const H: readonly Role[] = ['helper']
const O: readonly Role[] = ['orchestrator']

// The Evani.Collaborate tools the orchestrator calls itself (ORCH-27), by exact name: every version of its role step reads
// this one list (orchestratorExecutionCore.ts, gateChainCore.ts, orchestratorDirectCore.ts), so they can't disagree. A new
// collab tool isn't on it until someone decides (tests/orchestratorCollab.test.mjs fails until then).
export const ORCHESTRATOR_COLLAB_TOOLS: ReadonlySet<string> = new Set([
  'collab_status', 'collab_list_files', 'collab_read_file', 'collab_request_lease', 'collab_renew_lease', 'collab_write_file',
  'collab_release_lease', 'collab_say_to_room', 'collab_ask_my_owner', 'collab_inbox', 'collab_propose_decision', 'collab_please_finish'
])

// A custom tab's reads and the actions it offers agents, which the orchestrator calls itself (TOOL-09: its own rule set
// names them for the orchestrator too; see TOOL-09 for the owner's words). Read by every version of its role step, like the collab list above. Only these three: making,
// changing or installing a tab stays a helper's, and the tab's own checks (who is calling, as Evani.App records it; the
// money card; agents switched off for the tab) still answer. Before 2026-11-23 all three refused them, so an action a tab
// keeps for the orchestrator (Evani.commons' switch-over cmd) could be made by nobody (tests/orchestratorTabTools.test.mjs).
export const ORCHESTRATOR_TAB_TOOLS: ReadonlySet<string> = new Set(['custom_tab_actions', 'custom_tab_read', 'custom_tab_call'])

type Extra = Partial<Omit<ToolSpec, 'name' | 'group' | 'class'>>
function tool(name: string, group: string, cls: PermissionClass, x: Extra = {}): ToolSpec {
  const needs = x.needs ?? []
  return {
    name,
    server: x.server ?? 'vibedeck',
    group,
    class: cls,
    cards: x.cards ?? [],
    roles: x.roles ?? ROLES_BY_CLASS[cls],
    result: x.result ?? (needs.includes('images-out') ? 'text+images' : 'text'),
    needs,
    offered: x.offered ?? 'always',
    ...(x.outward ? { outward: x.outward } : {}),
    ...(x.waits || needs.includes('wait') ? { waits: true as const } : {}),
    ...(x.aliasOf ? { aliasOf: x.aliasOf } : {}),
    ...(x.planned ? { planned: x.planned } : {}),
    ...(x.native ? { native: x.native } : {}),
    ...(x.note ? { note: x.note } : {})
  }
}

const DEEP: Need = 'deep-input'
const LONG: Need = 'long-description'
const PICS: Need = 'images-out'
const WAIT: Need = 'wait'

// ---- Evani.App's tools, as every engine is given them today (Appendix B, checked against the handlers) ----
export const TOOL_REGISTRY: readonly ToolSpec[] = [
  // Evani.App itself (update.ts)
  tool('restart_and_update', 'app', 'outward', { cards: ['allow', 'restart'], outward: { action: 'restart', target: 'this-job' }, needs: [LONG], offered: 'own-project' }),
  tool('pause_and_quit', 'app', 'outward', { cards: ['allow', 'restart'], outward: { action: 'pause-quit', target: 'this-job' } }),
  // Cards and agents
  tool('ask_user', 'cards', 'coordinate', { cards: ['decision'], needs: [WAIT, DEEP, LONG, PICS], note: 'a reply can carry the owner’s pictures' }),
  tool('ask_orchestrator', 'agents', 'coordinate', { needs: [WAIT] }),
  tool('answer_worker', 'agents', 'coordinate', { roles: O }),
  tool('share_root_cause', 'cards', 'coordinate', { cards: ['info'], roles: H, needs: [DEEP], note: 'a worker’s 5 Whys before its first edit' }),
  tool('offer_handoff', 'cards', 'show', { cards: ['info'] }),
  tool('deliver_file', 'cards', 'show', { cards: ['info'], note: 'a finished file’s delivery card with Open folder (ASK-21)' }),
  tool('studio_review', 'show', 'show', { cards: ['studio'], needs: [LONG] }),
  tool('html_preview', 'show', 'show', { needs: [PICS, LONG] }),
  // Something to look at, shown inside the orchestrator's own chat (chatEmbeds.ts; ORCH-35). Its chat only: helpers' chats have no viewers.
  tool('show_in_chat', 'show', 'show', { roles: O, needs: [DEEP], note: 'the orchestrator’s own chat only: helpers’ chats have no inline viewers' }),
  tool('project_goal', 'status', 'show'),
  // The Evani Bible (rulesReadTool.ts): a rule in full by its id or section; every engine, both roles, no card
  tool('rules_read', 'rules', 'show'),
  // Next steps
  tool('next_steps_list', 'next-steps', 'show'),
  tool('next_steps_update', 'next-steps', 'coordinate', { needs: [DEEP] }),
  tool('next_steps_review', 'next-steps', 'coordinate'),
  // The Browser tab (browserTool.ts)
  tool('browser_page', 'browser', 'show', { cards: ['browser-site'], needs: [PICS] }),
  tool('browser_logs', 'browser', 'show', { cards: ['browser-site'] }),
  tool('browser_act', 'browser', 'change', { cards: ['browser-site'], needs: [DEEP] }),
  tool('browser_eval', 'browser', 'change', { cards: ['browser-site'] }),
  tool('browser_emulate', 'browser', 'change', { cards: ['browser-site'] }),
  tool('browser_monitor', 'browser', 'change', { cards: ['browser-site'] }),
  // A picture from Google AI Mode in a hidden tab of its own (googlePictureTool.ts, TOOL-34): no card; the Settings switch is the owner's OK.
  tool('browser_make_image', 'browser', 'change', { note: 'Google AI Mode in its own hidden Browser-tab tab; refused when its Settings switch is off, no Google sign-in, a consent page or a bot check' }),
  // X (xWebTool.ts): read and draft, never post
  tool('x_status', 'x', 'show'),
  tool('x_sign_in', 'x', 'change', { cards: ['x-login'] }),
  tool('x_read_feed', 'x', 'show'),
  tool('x_read_mentions', 'x', 'show'),
  tool('x_read_my_posts', 'x', 'show'),
  tool('x_read_profile', 'x', 'show'),
  tool('x_search', 'x', 'show'),
  tool('x_draft_post', 'x', 'change', { cards: ['x-post'] }),
  tool('x_draft_reply', 'x', 'change', { cards: ['x-post'] }),
  // Plans and reviews: the worker's own (the orchestrator has no plan of its own)
  tool('submit_plan', 'plan', 'coordinate', { roles: H, needs: [DEEP] }),
  tool('plan_update', 'plan', 'coordinate', { roles: H }),
  tool('request_review', 'plan', 'coordinate', { roles: H, needs: [WAIT, DEEP] }),
  // Evani Workflow (workflowTool.ts, docs/evani-workflow.md): a helper follows a recipe one step at a time; the orchestrator
  // finds, assigns and writes recipes. No card: following a recipe never grants or replaces a permission.
  tool('workflow_start', 'workflow', 'coordinate', { roles: H }),
  tool('workflow_step', 'workflow', 'coordinate', { roles: H }),
  tool('workflow_status', 'workflow', 'show', { roles: H }),
  tool('workflow_report_problem', 'workflow', 'coordinate', { roles: H, note: 'Evani’s own workflow: a support report through the error-report path (its consent rule); custom: a plain notice to the owner' }),
  tool('workflow_list', 'workflow', 'show'),
  tool('workflow_read', 'workflow', 'show'),
  tool('workflow_assign', 'workflow', 'coordinate', { roles: O }),
  tool('workflow_create', 'workflow', 'coordinate'),
  tool('workflow_patch', 'workflow', 'coordinate', { needs: [DEEP] }),
  tool('workflow_rollback', 'workflow', 'coordinate'),
  // Evani.App's own schedules (scheduleToolCore.ts): a helper makes one (TOOL-15); the orchestrator hands it to a helper (ORCH-01)
  tool('schedule_create', 'schedules', 'coordinate', { roles: H, note: 'EVANI AI’s create_schedule rules into the one scheduler; its runs go to the orchestrator chat naming the helper, and outlive it' }),
  // Test devices (devicesTool.ts)
  tool('list_devices', 'devices', 'show'),
  tool('request_device', 'devices', 'coordinate', { waits: true }),
  tool('release_device', 'devices', 'coordinate'),
  tool('unlock_device', 'devices', 'coordinate', { cards: ['device'], waits: true }),
  tool('headset_preview', 'devices', 'coordinate', { note: 'a Meta Quest the project holds: its own preview (localhost only) in Meta Quest Browser, a picture, the link removed; never wakes it or changes it' }),
  // Mail (mailTool.ts, mailAssistTool.ts)
  tool('mail_add_account', 'mail', 'change', { cards: ['mail'] }),
  tool('mail_list_accounts', 'mail', 'show'),
  tool('mail_remove_pending_account', 'mail', 'change'),
  tool('mail_add_domain', 'mail', 'change', { cards: ['mail'] }),
  tool('mail_add_domain_inbox', 'mail', 'change', { cards: ['mail'] }),
  tool('mail_undo_domain_switch', 'mail', 'change', { cards: ['mail'] }),
  tool('mail_move_account', 'mail', 'change'),
  tool('mail_list', 'mail', 'show'),
  tool('mail_read', 'mail', 'show'),
  tool('mail_search', 'mail', 'show'),
  tool('mail_flag', 'mail', 'change'),
  tool('mail_move', 'mail', 'change'),
  tool('mail_archive', 'mail', 'change'),
  tool('mail_trash', 'mail', 'outward', { cards: ['mail'], outward: { action: 'delete', target: 'uids' }, note: 'reversible, but it changes the mail server and asks on its card unless Settings lets it' }),
  tool('mail_send', 'mail', 'outward', { cards: ['mail'], outward: { action: 'send', target: 'to' } }),
  tool('mail_delete_permanently', 'mail', 'outward', { cards: ['mail'], outward: { action: 'delete', target: 'uids' } }),
  // Threads (threadTidyTool.ts, threadOverviewTool.ts, threadRepairTool.ts)
  tool('threads_list_stale', 'threads', 'show'),
  tool('threads_archive', 'threads', 'coordinate'),
  tool('list_threads', 'threads', 'show'),
  tool('get_thread', 'threads', 'show'),
  // The other PC's jobs in a synced project, read-only (peerThreadsTool.ts, ORCH-38).
  tool('list_other_pc_threads', 'threads', 'show'),
  tool('get_other_pc_thread', 'threads', 'show'),
  tool('thread_archive', 'threads', 'coordinate', { roles: O }),
  tool('thread_restore', 'threads', 'coordinate', { roles: O }),
  tool('thread_edit', 'threads', 'coordinate', { roles: O, needs: [DEEP, LONG], note: 'with thread_restart and thread_repair it becomes Stage 5’s job_resume' }),
  tool('thread_restart', 'threads', 'coordinate', { roles: O }),
  tool('thread_repair', 'threads', 'coordinate', { roles: O }),
  tool('thread_pause', 'threads', 'coordinate', { roles: O, note: 'ORCH-36: pauses one thread at a safe point' }),
  tool('thread_resume', 'threads', 'coordinate', { roles: O, note: 'ORCH-36: an owner pause only with the owner’s own words' }),
  tool('gate_recheck', 'threads', 'coordinate', { roles: O, note: 'ORCH-29: Evani.App re-runs the project’s own check; never passes a review' }),
  tool('thread_fix_state', 'threads', 'coordinate', { roles: O, note: 'ORCH-29: re-derives a thread’s state from the facts' }),
  // Research
  tool('research_resolve', 'research', 'coordinate'),
  tool('research_save', 'research', 'coordinate', { roles: H, note: 'the research worker only (researchCore.ts)' }),
  // The Evani library (evaniTools.ts)
  tool('evani_status', 'library', 'show'),
  tool('evani_search', 'library', 'show'),
  tool('evani_list_assets', 'library', 'show'),
  tool('evani_my_items', 'library', 'show'),
  tool('evani_download', 'library', 'change', { cards: ['allow'] }),
  tool('evani_fork', 'library', 'change', { cards: ['allow'] }),
  tool('evani_publish_check', 'library', 'show', { needs: [DEEP] }),
  tool('evani_publish', 'library', 'outward', { cards: ['publish'], outward: { action: 'publish', target: 'folder' }, needs: [DEEP, LONG] }),
  tool('evani_publish_version', 'library', 'outward', { cards: ['publish'], outward: { action: 'publish', target: 'item_id' }, needs: [DEEP] }),
  // Evani.commons' submit tool (evaniTool.ts, commons.ts; REPO-09): to the owner's approval queue on Evani.app, never public by itself
  tool('evani_commons_submit', 'library', 'outward', { cards: ['allow'], outward: { action: 'send', target: 'folder' }, note: 'switched off (the owner, 29 Nov 2026; TOOL-05): always refuses and sends nothing; blocks go through the Workshop’s hand-in' }),
  // This PC and Evani.App's status
  tool('resource_check', 'status', 'show'),
  tool('disk_scan', 'status', 'show', { roles: O, offered: 'evani-ai' }),
  // Evani.Map (evaniMapTool.ts): the project's knowledge graph, one question a call; read-only, every engine, both roles, no card
  tool('evani_map', 'status', 'show'),
  // The file register (fileRegisterTool.ts, WORK-23): list, sort and add a job's files; nothing is deleted by a call
  tool('file_register_list', 'register', 'show'),
  tool('file_register_review', 'register', 'coordinate', { needs: [DEEP], note: 'items is a list of small objects (path, class, days or months or preset, purpose)' }),
  tool('file_register_add', 'register', 'coordinate'),
  tool('password_status', 'passwords', 'show'),
  tool('password_list', 'passwords', 'show'),
  tool('password_add', 'passwords', 'change'),
  tool('evani_dev_tab_status', 'evani-dev', 'show', { needs: [PICS] }),
  tool('evani_dev_show_game', 'evani-dev', 'show'),
  tool('design_access_status', 'status', 'show'),
  tool('key_list', 'keys', 'show'),
  tool('key_get', 'keys', 'secret', { cards: ['key'], outward: { action: 'use-key', target: 'name' }, waits: true, note: 'the orchestrator never gets a value (KEYS-011)' }),
  tool('pause_jobs', 'jobs', 'coordinate', { needs: [LONG] }),
  tool('resume_jobs', 'jobs', 'coordinate'),
  tool('request_tab', 'tabs', 'coordinate', { cards: ['tab'], waits: true }),
  // Models of the owner's own, local media and Evani Cloud
  tool('model_provider_add', 'models', 'change', { cards: ['key'], needs: [DEEP] }),
  tool('model_provider_list', 'models', 'show'),
  tool('model_provider_remove', 'models', 'outward', { cards: ['confirm'], outward: { action: 'delete', target: 'provider' } }),
  // MCP servers added from a pasted instruction (mcpAddTool.ts, TOOL-27): its own card, the owner's click only; keys from the vault.
  tool('mcp_add', 'mcp', 'change', { cards: ['confirm', 'key'], waits: true }),
  // One PowerShell command as administrator (adminPromptsTool.ts, SAFE-33): helpers only; with the owner's Settings switch
  // on, the session's one Windows yes; off, nothing runs and Windows asks as before. It can wait for Windows' prompt.
  tool('run_as_admin', 'admin', 'exec', { waits: true, note: 'no Allow card: the owner’s switch, his yes for the job (request_admin_for_job) and, for the always-ask list, his phone or Windows’ own prompt are the approvals; refused otherwise' }),
  // A job's one ask for owner-approved admin work (adminJobs.ts, SAFE-33): Evani.App's own fixed-words card in the app and on the phone.
  tool('request_admin_for_job', 'admin', 'change', { cards: ['confirm'], waits: true, note: 'Evani.App’s own card; only the owner’s click or his phone answers it' }),
  tool('video_clip_start', 'media', 'change', { cards: ['model-policy'], offered: 'local-video' }),
  tool('video_clip_status', 'media', 'show', { offered: 'local-video' }),
  tool('video_clip_cancel', 'media', 'change', { offered: 'local-video' }),
  // A Claude thread asks ChatGPT for a picture (generateImageTool.ts): refused in plain words unless ChatGPT is connected;
  // its first use in a project asks the owner on Evani.App's card. Saves into the project's generated-images/.
  tool('generate_image', 'media', 'change', { cards: ['confirm'], waits: true, note: 'ChatGPT makes the picture on the connected ChatGPT sign-in; a Codex engine has its own built-in picture tool (codex:image_generation)' }),
  // EGM, the Evani Game Builder (egmTool.ts, TOOL-36): refused unless the calling job has EGM ticked. Keeps a checked asset
  // as the customer's own My item (on this PC); its optional 3D step asks the customer on its own card before any picture goes.
  tool('egm', 'media', 'change', { cards: ['confirm'], waits: true, note: 'refused unless the job has EGM ticked; My items stay on this computer; the 3D step’s card only when a 3D maker is set up' }),
  tool('cloud_media_models', 'media', 'show', { offered: 'cloud-media' }),
  tool('cloud_media_start', 'media', 'outward', { outward: { action: 'use-paid-model', target: 'model_id' }, offered: 'cloud-media', note: 'refused unless request_model_use was approved; raises no card itself' }),
  tool('cloud_media_status', 'media', 'show', { offered: 'cloud-media' }),
  tool('cloud_media_cancel', 'media', 'coordinate', { offered: 'cloud-media', note: 'Appendix B said change; it stops a paid job, and the orchestrator may call it today (TOOLS-002)' }),
  tool('cloud_media_save', 'media', 'change', { offered: 'cloud-media' }),
  tool('model_use_catalog', 'models', 'show'),
  tool('request_model_use', 'models', 'outward', { cards: ['paid'], outward: { action: 'use-paid-model', target: 'options' }, needs: [WAIT, DEEP] }),
  // The game engine policy (gameEnginePolicyTool.ts)
  tool('game_engine_status', 'evani-dev', 'show'),
  tool('game_engine_review_fallback', 'evani-dev', 'coordinate', { roles: H, note: 'Appendix B said change; the handler only asks for a read-only review of the task’s own receipts' }),
  // Custom tabs (customTabTool.ts)
  tool('custom_tab_import_review', 'custom-tabs', 'coordinate', { roles: O, note: 'only the task-bound orchestrator can complete it' }),
  tool('custom_tab_install', 'custom-tabs', 'change', { note: 'starts the security check only; the owner confirms in Settings › Tabs' }),
  tool('custom_tab_guide', 'custom-tabs', 'show'),
  tool('custom_tab_create', 'custom-tabs', 'change', { needs: [DEEP] }),
  tool('custom_tab_list', 'custom-tabs', 'show'),
  tool('custom_tab_check', 'custom-tabs', 'show'),
  tool('custom_tab_update', 'custom-tabs', 'change', { needs: [DEEP] }),
  tool('custom_tab_remove', 'custom-tabs', 'outward', { cards: ['confirm'], outward: { action: 'delete', target: 'id' } }),
  tool('custom_tab_actions', 'custom-tabs', 'show'),
  tool('custom_tab_read', 'custom-tabs', 'show', { note: 'no card; refused when the owner turned agents off for the tab' }),
  tool('custom_tab_call', 'custom-tabs', 'change', { cards: ['confirm'], waits: true, roles: ['helper', 'orchestrator'], note: 'only an action that costs money asks the owner; the orchestrator’s too (TOOL-09, ORCHESTRATOR_TAB_TOOLS)' }),
  // Evani.Motion (motionTool.ts)
  tool('motion_open', 'motion', 'change', { needs: [LONG] }),
  tool('motion_create_job', 'motion', 'coordinate', { needs: [DEEP] }),
  tool('motion_write', 'motion', 'change', { needs: [DEEP] }),
  tool('motion_frame', 'motion', 'show', { needs: [PICS] }),
  tool('motion_status', 'motion', 'show'),
  tool('motion_export', 'motion', 'change'),
  tool('motion_export_status', 'motion', 'show'),
  // Phone approvals (phoneApprovalTool.ts)
  tool('request_phone_approval', 'phone', 'coordinate', { cards: ['phone'], waits: true }),
  tool('cancel_phone_approval', 'phone', 'coordinate'),
  // Evani.Collaborate (collabTool.ts, Labs)
  tool('collab_status', 'collab', 'show'),
  tool('collab_list_files', 'collab', 'show'),
  tool('collab_read_file', 'collab', 'show'),
  tool('collab_request_lease', 'collab', 'coordinate'),
  tool('collab_renew_lease', 'collab', 'coordinate'),
  tool('collab_write_file', 'collab', 'change', { roles: ['helper', 'orchestrator'], note: 'the owner’s exception to “a change tool is a helper’s” (ORCH-27): only under a lease on the shared folder' }),
  tool('collab_release_lease', 'collab', 'coordinate'),
  tool('collab_say_to_room', 'collab', 'coordinate'),
  tool('collab_ask_my_owner', 'collab', 'coordinate'),
  tool('collab_inbox', 'collab', 'show'),
  tool('collab_propose_decision', 'collab', 'coordinate'),
  tool('collab_please_finish', 'collab', 'coordinate'),
  // The shared file record (Stage 5b, fileDeskTool.ts): offered while files.notices is on (C1); never a read
  tool('files_status', 'files', 'show', { offered: 'files-notices' }),
  tool('files_changes', 'files', 'show', { offered: 'files-notices', needs: [DEEP], note: 'a version is a number or a label ("9b")' }),
  tool('files_diff', 'files', 'show', { offered: 'files-notices', needs: [DEEP], note: 'a version is a number or a label ("9b")' }),
  // Reservations (C2): a helper's, offered while files.reserve is on; with wait, a refusal becomes a Stage 5 wait
  tool('files_reserve', 'files', 'coordinate', { roles: H, waits: true, offered: 'files-reserve' }),
  tool('files_release', 'files', 'coordinate', { roles: H, offered: 'files-reserve' }),
  // Guarded acceptance (C4): a helper's copy joins the main version through the checks; a busy main folder is a Stage 5 wait
  tool('files_submit', 'files', 'coordinate', { roles: H, waits: true, offered: 'files-accept', needs: [DEEP], note: 'relies_on and file_notes are lists of small objects; a version is a number or a label ("9b")' }),
  // Copies made by Evani.App (C5): a helper's own copy brought up to date with the main version (git's merge, in the copy)
  tool('files_update', 'files', 'change', { roles: H, offered: 'files-copies' }),
  // Starting and watching workers: the orchestrator's
  tool('run_worker_on_account', 'agents', 'coordinate', { roles: O, note: 'the one start tool’s older name (T8): with tools.oneStart on, run_worker is the start every orchestrator is told, and this name starts the same way' }),
  tool('run_worker', 'agents', 'coordinate', { roles: O, aliasOf: 'run_worker_on_account', note: 'T8’s one start tool (tools.oneStart): the same definition and input shape on every orchestrator engine (the OpenAI orchestrator has always had it; Claude Code’s, Evani Cloud’s and local orchestrators while the switch is on); Claude’s Agent tool stays its sealed alias' }),
  tool('worker_status', 'agents', 'show', { roles: O }),
  // Desktop apps (desktopTool.ts): Evani.App's own server, but they drive the PC, so exec
  tool('windows', 'desktop', 'exec', { server: 'desktop', cards: ['allow', 'desktop-app'], offered: 'desktop' }),
  tool('open', 'desktop', 'exec', { server: 'desktop', cards: ['allow', 'desktop-app'], offered: 'desktop' }),
  tool('read', 'desktop', 'exec', { server: 'desktop', cards: ['allow', 'desktop-app'], needs: [PICS], offered: 'desktop' }),
  tool('look', 'desktop', 'exec', { server: 'desktop', cards: ['allow', 'desktop-app'], needs: [PICS], offered: 'desktop' }),
  tool('act', 'desktop', 'exec', { server: 'desktop', cards: ['allow', 'desktop-app'], needs: [PICS, DEEP], offered: 'desktop' }),
  // X drafts server (src/mcp/x-share/server.mjs, its own stdio server on every engine)
  tool('x_draft_post', 'x', 'change', { server: 'x-share', cards: ['x-post'], offered: 'x-share', note: 'the same bare name as the vibedeck x_draft_post (T0 finding)' }),
  tool('x_list_recent_posts', 'x', 'show', { server: 'x-share', offered: 'x-share' }),
  tool('x_list_drafts', 'x', 'show', { server: 'x-share', offered: 'x-share' }),
  tool('x_media_guidelines', 'x', 'show', { server: 'x-share', offered: 'x-share' }),

  // The orchestrator's own reads on every engine (Stage 6 T5, orchestratorDirectTool.ts): offered while tools.orchestratorDirect
  // is on. Helpers have their engine's own (Read, Grep, Glob, a shell), so these are the orchestrator's.
  tool('project_read', 'orchestrator', 'show', { roles: O, offered: 'orchestrator-direct', note: 'a file with offset and limit; the same private-data and keys checks as any read' }),
  tool('project_search', 'orchestrator', 'show', { roles: O, offered: 'orchestrator-direct', note: 'file names and text, inside the project and its copies' }),
  tool('quick_check', 'orchestrator', 'show', { roles: O, offered: 'orchestrator-direct', note: 'a fixed menu: git status, log, diff --stat, branch, worktree list, test files, npm scripts' }),

  // A helper's one call for a step its model can't do (Stage 6 T6, handOffStepTool.ts): offered while tools.capabilities is
  // on, to every helper on every engine; Evani.App starts that step as a new task in the job on a model that can.
  tool('hand_off', 'agents', 'coordinate', { roles: H, offered: 'capabilities', note: 'the step starts as a new task on the nearest capable model; with none allowed, the orchestrator is asked once' }),

  // ---- Designed in Stage 5 and 6, not built yet: listed so every engine's gap is visible ----
  // Stage 6 T10 (submitReportTool.ts): offered while tools.reports is on; saved on the task at once, never sent back for its shape
  tool('submit_report', 'plan', 'coordinate', { roles: H, needs: [DEEP], offered: 'reports', note: 'only what_changed is required; the form is always accepted and decides the ending from its fields' }),
  // Stage 5 S6: built (jobPlanTool.ts), offered to the Claude orchestrator while jobs.plans is on; the OpenAI orchestrator gets it with TOOLS-001.
  tool('job_plan', 'jobs', 'coordinate', { roles: O, offered: 'jobs-plans', note: 'lay out and change a job’s plan with a reason; offered while jobs.plans is on' }),
  tool('job_resume', 'jobs', 'coordinate', { roles: O, planned: 'Stage 5 S4' }),

  // ---- The engines' own tools: classed, never served by Evani.App ----
  ...(['Agent', 'Task', 'SendMessage', 'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList'] as const).map((n) => tool(n, 'native', 'coordinate', { server: 'native', native: ['claude-code'], roles: O, note: 'Claude Code’s sub-agents; a worker in a session of its own has none (workerAccountCore.ts)' })),
  tool('ToolSearch', 'native', 'coordinate', { server: 'native', native: ['claude-code'] }),
  ...(['Read', 'Grep', 'Glob'] as const).map((n) => tool(n, 'native', 'show', { server: 'native', native: ['claude-code'], note: 'show for the orchestrator too (section 5.1, T5)' })),
  ...(['Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebSearch', 'WebFetch'] as const).map((n) => tool(n, 'native', 'exec', { server: 'native', native: ['claude-code'], needs: ['shell'] })),
  tool('Artifact', 'native', 'outward', { server: 'native', native: ['claude-code'], cards: ['publish'], outward: { action: 'publish', target: 'this-job' }, note: 'Claude Code’s claude.ai pages: held for the owner’s click (publishGateCore.ts)' }),
  tool('claude-in-chrome', 'native', 'exec', { server: 'native', native: ['claude-code'], needs: ['chrome'], note: 'every mcp__claude-in-chrome__ tool; Claude’s own extension, so Claude accounts only' }),
  ...(['shell', 'apply_patch', 'web_search', 'view_image', 'exec'] as const).map((n) => tool(`codex:${n}`, 'native', 'exec', { server: 'native', native: ['codex'], needs: ['shell'] })),
  tool('codex:image_generation', 'native', 'change', { server: 'native', native: ['codex'], note: 'Codex’s built-in picture tool on the ChatGPT sign-in: each picture is copied into the project’s generated-images/ and shown in the thread (generatedImagesCore.ts)' }),

  // ---- Locked for every agent ----
  tool('private-data', 'lock', 'lock', { server: 'native', note: 'Evani.App’s private data folder: every read and write refused (dataGuardCore.ts)' })
]

// ---- Lookups ----

/** The registry key of a tool: its bare name, or server:name when two servers share a bare name. */
export const toolKey = (t: Pick<ToolSpec, 'server' | 'name'>): string => (t.server === 'vibedeck' || t.server === 'native' ? t.name : `${t.server}:${t.name}`)

const byKey = new Map(TOOL_REGISTRY.map((t) => [toolKey(t), t]))
/** A tool's entry by its server and bare name (or by key). */
export function registryEntry(server: ToolServer, name: string): ToolSpec | undefined {
  return byKey.get(server === 'vibedeck' || server === 'native' ? name : `${server}:${name}`)
}

/** Evani.App's served tools (not the engines' own, not the locks, not the planned ones). */
export const servedTools = (): ToolSpec[] => TOOL_REGISTRY.filter((t) => !t.native && t.class !== 'lock' && !t.planned && t.server !== 'native')

// Claude helpers inherit the chat's in-process server. Codex filters its
// run-bound server. Both restrictions derive from these same registered roles.
export const ORCHESTRATOR_ONLY_TOOLS: ReadonlySet<string> = new Set(
  servedTools().filter(t => t.server === 'vibedeck' && !t.roles.includes('helper')).map(t => t.name)
)
export const ORCHESTRATOR_ONLY_NAMES = [...ORCHESTRATOR_ONLY_TOOLS].map(n => 'mcp__vibedeck__' + n)

/** Whether a role gets a tool by the one list (section 5: the target, not today's engines). */
export const forRole = (t: ToolSpec, role: Role): boolean => t.roles.includes(role)

/** The presentation helps a weaker model gets today (localToolSet.ts): never a different handler. */
export function presentationOf(name: string): { plainDescription: boolean; hideOptional: readonly string[] } {
  return { plainDescription: name in LOCAL_TOOL_DESCRIPTIONS, hideOptional: LOCAL_TOOL_OMIT_FIELDS[name] ?? [] }
}

// ---- The registry's own rules (checked by tests/toolRegistry.test.mjs) ----

const CLASSES = new Set<PermissionClass>(['show', 'coordinate', 'change', 'outward', 'secret', 'exec', 'lock'])

/** Problems in the registry itself: a missing class, a duplicate, an outward tool with no action, a role outside its class. */
export function registryProblems(list: readonly ToolSpec[] = TOOL_REGISTRY): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const t of list) {
    const key = toolKey(t)
    if (seen.has(key)) out.push(`${key}: listed twice`)
    seen.add(key)
    if (!CLASSES.has(t.class)) out.push(`${key}: no permission class`)
    if ((t.class === 'outward' || t.class === 'secret') && !t.outward) out.push(`${key}: an ${t.class} tool needs the action and target the owner's word names`)
    if (t.outward && t.class !== 'outward' && t.class !== 'secret') out.push(`${key}: only outward and secret tools name an owner action`)
    if (t.class === 'change' && t.roles.includes('orchestrator') && !ORCHESTRATOR_COLLAB_TOOLS.has(t.name) && !ORCHESTRATOR_TAB_TOOLS.has(t.name)) out.push(`${key}: a change tool is a helper's (section 2.2)`)
    if (t.class === 'exec' && t.roles.includes('orchestrator')) out.push(`${key}: an exec tool is never the orchestrator's`)
    if (t.class === 'lock' && t.roles.length) out.push(`${key}: a lock is nobody's`)
    if (t.aliasOf && !byKey.has(t.aliasOf)) out.push(`${key}: alias of an unknown tool ${t.aliasOf}`)
    if (t.needs.includes('wait') && !t.waits) out.push(`${key}: needs wait but isn't marked as one`)
    if (t.needs.includes('images-out') !== (t.result === 'text+images')) out.push(`${key}: its result and its images-out need disagree`)
  }
  return out
}
