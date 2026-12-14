// The one rulebook (Stage 6 T7, docs/refactor/stage6-tools.md 3.3): every rule a helper or an orchestrator is given, on
// every engine, in one ordered list, each with an id, which roles get it, and (only where a tool or ability is really
// missing) which capability it needs. An engine leaves a rule out only when its session lacks that capability, and the
// render says which rules were left out and why (CHAT-005, WORKERS-002). Stage 9 shortens the rulebook; Stage 6 only makes
// it one.
//
// Today's texts were spread over orchestrator.ts (workerAgents, helperRulesPrompt), codexRunCore.ts (codexWorkerPrompt)
// and codexSharedTools.ts (codexWorkerToolNotes). The list here is their union in today's Claude order: a rule both had
// is one rule with one text; a Codex-only rule is kept where it says something true for every engine (`refusals`,
// `devices`: Claude gets them too) and capability-gated where it doesn't (a sandbox, apply_patch, no messages mid-run, no
// background commands); a rule only Claude had now reaches every engine (the owner rule, the folder rule, the keys line
// and the safety guide in full: SETTINGS-014, KEYS-015). The words themselves are the owners' constants: the main side
// (orchestrator.ts ruleTexts) fills each id's text, so the list and the words each have one source.
//
// Since the Evani Bible's piece 6 (T13d, with stage 9a) this list is how every prompt gets its rules: the Bible's renderer
// (src/shared/bible/render.ts) renders each rule a session gets as its core line, for Claude helpers, the Motion AI, Codex
// helpers and local models alike; the orchestrator's own rules are render.ts ORCHESTRATOR_CORE. renderRules below gives the
// rules' full words (rules_read's detail, the report's word counts). The old hand-built texts and the shadow that compared
// them (helperRulesPrompt, codexWorkerPrompt, codexWorkerToolNotes, noteRulesShadow, compareRules) are retired.
//
// Pure (no node, no Electron). Tests: tests/startPacketT7.test.mjs, tests/bibleSwitch.test.mjs. Wiring: orchestrator.ts.

export type RuleEngine = 'claude-code' | 'codex'
export type RuleRole = 'helper' | 'orchestrator'

/** What a session can do, made by Evani.App from its engine and run (never claimed by the model). */
export interface RuleSession {
  engine: RuleEngine
  role: RuleRole
  steer: boolean // a message reaches it mid-run (Claude Code: at its next step; codex exec: no)
  background: boolean // it can run a command in the background and be told when it ends (run_in_background, Monitor)
  searchTools: boolean // it has Grep, Glob and Read
  stepDescriptions: boolean // its shell steps carry a plain description that becomes the Allow card's question
  readsClaudeMd: boolean // its engine loads CLAUDE.md and the project's own rules by itself
  patchTool: boolean // it edits files with apply_patch
  ownCards: boolean // its own shell steps raise Evani.App's cards and wait (Claude; OpenAI once the card desk drives)
  evaniTools: boolean // Evani.App's tools are among its tools
  review: boolean // request_review (QQloop) is among them
  shell: 'hooked' | 'sandbox' | 'free' // Evani.App's hooks hold its writes to the folder; Codex's Windows sandbox; neither
  claudeBundle: boolean // it runs on a Claude account in the owner's bundle
  chrome: boolean // Claude in Chrome is on for it
}

/** The capability names a rule can need, in plain words for the "left out" list. */
export const NEEDS: Record<string, string> = {
  steer: 'messages reach it while it works',
  'no-steer': 'it gets no messages while it works',
  background: 'background commands',
  'no-background': 'no background commands',
  searchTools: 'the Grep, Glob and Read tools',
  'no-searchTools': 'no Grep, Glob and Read tools',
  stepDescriptions: 'a plain description on each shell step',
  'no-readsClaudeMd': 'an engine that does not load the project’s rules by itself',
  patchTool: 'the apply_patch tool',
  ownCards: 'shell steps that raise Evani.App’s own cards',
  'no-ownCards': 'shell steps that cannot raise a card themselves',
  evaniTools: 'Evani.App’s tools',
  'no-evaniTools': 'no Evani.App tools',
  review: 'the request_review tool',
  sandbox: 'Codex’s Windows sandbox',
  free: 'an unsandboxed shell with no folder hooks',
  claudeBundle: 'a Claude account in the owner’s bundle',
  chrome: 'Claude in Chrome',
  autoCheck: 'Claude Code’s automatic check of each step (auto mode)'
}

/**
 * One rule. `text`: the id of its words in the text map (orchestrator.ts ruleTexts; the same id unless it shares one).
 * `join`: how today's prompt glued it to the next rule (most end with one space; the folder rule ends bare; the keys line
 * starts with a space; the Chrome, Desktop and safety-guide blocks bring their own line breaks). `needs`: the capability
 * keys it needs (all of them), or `variant` for one rule whose words depend on a capability (one rule, two wordings).
 */
export interface Rule {
  id: string
  roles: readonly RuleRole[]
  scope: 'worker' | 'every-agent' // every-agent: also the rules a helper session with a worker's tools gets (helperRulesPrompt)
  needs?: readonly string[]
  variant?: (s: RuleSession) => string // the text id to use for this session
  join?: 'space' | 'bare' | 'lead-space'
}

export const has = (s: RuleSession, need: string): boolean => {
  const not = need.startsWith('no-')
  const key = not ? need.slice(3) : need
  // autoCheck: only Claude Code has a mode whose own check allows or refuses each step (auto mode's classifier).
  const v = key === 'sandbox' ? s.shell === 'sandbox' : key === 'free' ? s.shell === 'free' : key === 'autoCheck' ? s.engine === 'claude-code' : !!(s as unknown as Record<string, unknown>)[key]
  return not ? !v : v
}

const H: readonly RuleRole[] = ['helper']

// The helper rulebook, in order. The ids are stable: the shadow log and the tests name rules by them.
export const HELPER_RULES: readonly Rule[] = [
  { id: 'identity', roles: H, scope: 'worker' },
  { id: 'habits', roles: H, scope: 'worker' },
  { id: 'request-scope', roles: H, scope: 'every-agent' },
  { id: 'proportional-work', roles: H, scope: 'every-agent' },
  { id: 'verified-result', roles: H, scope: 'every-agent' },
  { id: 'ui-theme', roles: H, scope: 'every-agent' },
  { id: 'project-rules', roles: H, scope: 'worker', needs: ['no-readsClaudeMd'] },
  { id: 'addins', roles: H, scope: 'worker' },
  { id: 'plan', roles: H, scope: 'worker', needs: ['review'] }, // submit_plan is served with request_review (Codex: its endpoint)
  { id: 'report', roles: H, scope: 'worker' }, // the report rule, then the project map's line when the project has one
  { id: 'bundle', roles: H, scope: 'worker', needs: ['claudeBundle'] },
  { id: 'qq-builder', roles: H, scope: 'worker', needs: ['review'] },
  { id: 'merge-on-green', roles: H, scope: 'worker' }, // helpers merge on green, no approval (src/shared/mergeOnGreen.ts)
  { id: 'merge-line', roles: H, scope: 'worker' }, // MERGE-04: hand a green branch in, where the project has a merge line (empty otherwise)
  { id: 'owner-rule', roles: H, scope: 'every-agent' },
  { id: 'outward-by-card', roles: H, scope: 'every-agent', needs: ['no-ownCards'] },
  { id: 'app-name', roles: H, scope: 'every-agent' },
  { id: 'rules-home', roles: H, scope: 'every-agent' }, // RULES-01: every rule lives in the Evani Bible
  { id: 'ask', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'card-reading', roles: H, scope: 'every-agent', needs: ['evaniTools'] }, // ASK-19: reading a decision depends on opens from its card
  { id: 'card-change', roles: H, scope: 'every-agent' }, // ASK-22: an update or deploy approval says what changes, with a before and after
  { id: 'no-cost-route', roles: H, scope: 'every-agent' }, // ASK-27: only spending money needs a card; a free route that completes the job is taken, with one line
  { id: 'publish-switch', roles: H, scope: 'every-agent', needs: ['ownCards'] }, // ASK-25: on Bypass with publish asks off, publish without asking (empty otherwise)
  { id: 'step-descriptions', roles: H, scope: 'every-agent', needs: ['stepDescriptions'] },
  { id: 'ask-wait', roles: H, scope: 'every-agent', needs: ['evaniTools', 'no-steer'] },
  { id: 'ask-orchestrator', roles: H, scope: 'every-agent', needs: ['evaniTools'], variant: (s) => (s.steer ? 'ask-orchestrator' : 'ask-orchestrator-waits') },
  { id: 'hub', roles: H, scope: 'every-agent', needs: ['evaniTools'], variant: (s) => (s.steer ? 'hub' : 'hub-no-steer') },
  { id: 'resource', roles: H, scope: 'every-agent' },
  { id: 'gpu', roles: H, scope: 'every-agent' },
  { id: 'gpu-bounded', roles: H, scope: 'every-agent' }, // SAFE-17: use the graphics card, one heavy GPU job at a time
  { id: 'work-habits', roles: H, scope: 'every-agent', variant: (s) => (s.background && s.searchTools ? 'work-habits' : 'work-habits-foreground') },
  { id: 'sandbox-limits', roles: H, scope: 'worker', needs: ['sandbox'] },
  { id: 'free-limits', roles: H, scope: 'worker', needs: ['free'] },
  { id: 'refusals', roles: H, scope: 'worker' },
  { id: 'patch-edits', roles: H, scope: 'worker', needs: ['patchTool'] },
  { id: 'devices', roles: H, scope: 'worker', needs: ['evaniTools'] },
  { id: 'shared-tools', roles: H, scope: 'every-agent' },
  { id: 'discovery', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'slash-tags', roles: H, scope: 'every-agent' },
  { id: 'mail', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'evani', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'evani-reuse', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'evani-dev-games', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'scene-fidelity', roles: H, scope: 'every-agent' }, // TOOL-48
  { id: 'original-objects', roles: H, scope: 'every-agent' }, // TOOL-31: new objects in an existing category look original, compared side by side before done
  { id: 'tms-sheet-route', roles: H, scope: 'every-agent' }, // TOOL-33: a TMS reference sheet is made by ChatGPT, then Google, then Claude; none: no TMS
  { id: 'tms-skill', roles: H, scope: 'every-agent' }, // TOOL-32: detailed object building (TMS) is ticked by the prompt engineer; code for Evani.dev unless the user names Blender
  { id: 'style-references', roles: H, scope: 'every-agent' }, // TOOL-38: a picture or asset in an Evani style uses its evani.app/styles picture as image input and reference; reviews score style fidelity
  { id: 'closeup-match', roles: H, scope: 'every-agent' }, // TOOL-45: building from Evani assets, close-up crops match the reference before hand-in
  { id: 'commons-register', roles: H, scope: 'every-agent' }, // TOOL-43: every Evani.commons item a project uses is in its evani-commons.lock with its revision
  { id: 'google-pictures', roles: H, scope: 'every-agent' }, // TOOL-34: pictures with Google AI Mode in the Browser tab, no card; stops on sign-in, consent or a bot check
  { id: 'real-input', roles: H, scope: 'every-agent' },
  { id: 'no-visible-console', roles: H, scope: 'every-agent' }, // SAFE-16: nothing a helper starts shows a window
  { id: 'admin-prompts', roles: H, scope: 'every-agent', needs: ['evaniTools'] }, // SAFE-33: admin commands through run_as_admin; per-user installs and 127.0.0.1 servers first
  { id: 'auto-check-ask-first', roles: H, scope: 'every-agent', needs: ['autoCheck'] }, // SAFE-29: a step an automatic check blocks goes to the owner, never round the check (Claude Code's auto mode; Codex has no such check)
  { id: 'fix-dont-ask', roles: H, scope: 'every-agent' },
  { id: 'layout-widths', roles: H, scope: 'every-agent' },
  { id: 'key-list-first', roles: H, scope: 'every-agent', variant: (s) => (s.evaniTools ? 'key-list-first' : 'key-list-first-no-tools') },
  { id: 'key-request', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'tab-access', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'custom-tabs', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'custom-tab-actions', roles: H, scope: 'every-agent', needs: ['evaniTools'] },
  { id: 'local-tools', roles: H, scope: 'every-agent' },
  { id: 'disk', roles: H, scope: 'every-agent' },
  { id: 'pictures-in-chat', roles: H, scope: 'every-agent' }, // WORK-18: each picture in the helper's own chat, with its progress note
  { id: 'build-tools', roles: H, scope: 'every-agent' }, // WORK-21: a small missing tool may be built, after looking first
  { id: 'file-review', roles: H, scope: 'worker', needs: ['evaniTools'] }, // WORK-23: the file register's end-of-job review
  { id: 'workflows', roles: H, scope: 'every-agent', needs: ['evaniTools'] }, // WORK-24: use a fitting workflow, save new ones, adapt a copy of a certified one
  { id: 'cloud-first', roles: H, scope: 'every-agent' },
  { id: 'openai-pictures', roles: H, scope: 'every-agent' }, // TOOL-24: OpenAI pictures on the signed-in subscription first
  { id: 'collab-secrets', roles: H, scope: 'every-agent', needs: ['evaniTools'] }, // TOOL-25: a secret in a shared folder asks the owner the first time only
  { id: 'no-separate-installer', roles: H, scope: 'every-agent' }, // REPO-42: updates reach the owner's PCs only through Restart & update (see REPO-42)
  { id: 'folder', roles: H, scope: 'every-agent', join: 'bare' },
  { id: 'keys', roles: H, scope: 'every-agent', join: 'lead-space' },
  { id: 'chrome', roles: H, scope: 'every-agent', needs: ['chrome'], join: 'bare' },
  { id: 'desktop', roles: H, scope: 'every-agent', join: 'bare' },
  { id: 'safety-guide', roles: H, scope: 'every-agent', join: 'bare' }
]

/** The words for each text id, made by the main side for one project and session. Missing or empty: the rule says nothing. */
export type RuleTexts = Readonly<Record<string, string | undefined>>

export interface RenderedRules {
  text: string
  ids: string[] // the rules given, in order (the ones whose words were empty are not counted)
  left: { id: string; why: string }[] // the rules this session left out, and the capability each needs
}

/**
 * The rules for one session, as one text. `scope` 'every-agent': only the rules every agent working in a project gets
 * (the helper session's part, helperRulesPrompt); 'worker' (the default): all of them.
 */
export function renderRules(session: RuleSession, texts: RuleTexts, o: { scope?: 'worker' | 'every-agent'; rules?: readonly Rule[] } = {}): RenderedRules {
  let text = ''
  const ids: string[] = []
  const left: { id: string; why: string }[] = []
  for (const r of o.rules ?? HELPER_RULES) {
    if (!r.roles.includes(session.role)) continue
    if (o.scope === 'every-agent' && r.scope !== 'every-agent') continue
    const missing = (r.needs ?? []).filter((n) => !has(session, n))
    if (missing.length) { left.push({ id: r.id, why: missing.map((n) => NEEDS[n] ?? n).join(', ') }); continue }
    const words = texts[r.variant?.(session) ?? r.id]
    if (!words) continue
    ids.push(r.id)
    text += r.join === 'bare' ? words : r.join === 'lead-space' ? ` ${words}` : `${words} `
  }
  return { text, ids, left }
}

// ---- The orchestrator: one body for every engine, and the start words of each engine (CHAT-005) ----

/**
 * How the orchestrator starts a helper on each engine. With Stage 6 T8's one start tool on (`oneStart`, oneStartMode.ts):
 * run_worker on every engine. Before it (T7): Claude Code's own Agent tool, which Evani.App starts in a session of its own
 * when that's where the helper runs (gateChainCore.ts startForRedirect), or the OpenAI orchestrator's run_worker. Every
 * Evani.App notice that tells an orchestrator to start a helper uses these words.
 */
export function startWords(engine: RuleEngine, oneStart = false): { tool: string; call: string } {
  return oneStart || engine === 'codex' ? { tool: 'run_worker', call: 'call run_worker' } : { tool: 'the Agent tool', call: 'call the Agent tool' }
}

/**
 * A notice written for Claude's orchestrator ("call the Agent tool …"), in the words of the engine that gets it; with T8's
 * one start tool on (`oneStart`), run_worker for every engine (no engine branch).
 */
export function noticeFor(engine: RuleEngine, text: string, oneStart = false): string {
  if (engine !== 'codex' && !oneStart) return text
  return text
    .replace(/\bcall the Agent tool\b/g, 'call run_worker')
    .replace(/\bwith the Agent tool\b/g, 'with run_worker')
    .replace(/\b[Uu]se the Agent tool\b/g, (m) => (m[0] === 'U' ? 'Use run_worker' : 'use run_worker'))
    .replace(/\bthe Agent tool\b/g, 'run_worker')
}

/** The orchestrator's rules only one engine has, each with the capability it stands for. Text ids as for the helpers. */
export interface OrchestratorSession {
  engine: RuleEngine
  nativeRoster: boolean // its own start tool lists the worker types (Claude Code's Agent tool)
  nativeLaunchers: boolean // the engine has collaboration launchers of its own Evani.App doesn't use (Codex)
  workerStatus: boolean // worker_status is among its tools (the OpenAI orchestrator's own)
  pauseRestart: boolean // pause_and_quit and restart_and_update are among its tools
}
export const ORCHESTRATOR_RULES: readonly { id: string; when: (s: OrchestratorSession) => boolean; why: string }[] = [
  { id: 'orch-start-tool', when: (s) => s.engine === 'codex', why: 'its start tool is run_worker, not Claude Code’s Agent tool' },
  { id: 'orch-native-launchers', when: (s) => s.nativeLaunchers, why: 'collaboration launchers of its own engine' },
  { id: 'orch-worker-status', when: (s) => s.workerStatus, why: 'the worker_status tool' },
  { id: 'orch-no-pause-restart', when: (s) => !s.pauseRestart, why: 'no pause_and_quit or restart_and_update' },
  { id: 'orch-roster', when: (s) => !s.nativeRoster, why: 'a start tool that does not list the worker types' },
  { id: 'discovery', when: (s) => s.engine === 'codex', why: 'tools that are found by search' }
]
export function renderOrchestratorRules(s: OrchestratorSession, texts: RuleTexts): { text: string; ids: string[] } {
  const ids: string[] = []
  const lines: string[] = []
  for (const r of ORCHESTRATOR_RULES) {
    const words = r.when(s) ? texts[r.id] : undefined
    if (!words) continue
    ids.push(r.id)
    lines.push(words)
  }
  return { text: lines.join('\n'), ids }
}
