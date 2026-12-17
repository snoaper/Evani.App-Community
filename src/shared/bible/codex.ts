// Topic words. See types.ts.
import { ASK_ORCHESTRATOR_FULL_NAME } from './names'
import { EVANI_SHOTS_PATTERN, EVANI_TMP_PATTERN } from '../evaniDir'
import { entry, ref, type BibleEntry } from './types'
import { HUB_CODEX_NOTE } from './cards'
import { CODEX_WORK_HABITS_RULE } from './work'

// ---- from src/main/codexSharedTools.ts ----

export const CODEX_ASK_WAIT_NOTE =
  'You can’t be sent a message while you work, so when you need the user’s answer to carry on, call ask_user with wait=true: the answer comes back as its result. An answer that comes later goes to the orchestrator instead.'

export const CODEX_ASK_ORCHESTRATOR_NOTE =
  `When you are stuck or need a decision, a permission or information the orchestrator can give, call ${ASK_ORCHESTRATOR_FULL_NAME} with a short, specific message. ` +
  'You can’t be sent a message while you work, so the call waits for the answer (up to 5 minutes, at most 3 waits per request; nothing is used while it waits) and returns it as its result. One request per need.'

// ---- from src/main/codexRunCore.ts ----

export const codexLimitsWords = (tempSet: string): { sandbox: string; free: string } => ({
    sandbox: `Your commands run in a sandbox on this PC: they can create or change files only inside the project folder (and folders the user allowed), Evani.App’s private data, keys and credential files can’t be read, and programs a command starts in the background stop when that command ends. Put scratch files in a ${EVANI_TMP_PATTERN} folder inside the project and screenshots in ${EVANI_SHOTS_PATTERN} (.evani ignores itself in git). If a step fails with "Access is denied", don’t try another way round it: say so in your report. ` +
      `The sandbox’s own temp folder refuses renames, so tests and builds fail there: start every test, build or install command with ${tempSet} (for example: ${tempSet} npm test). That folder is ready for you. ` +
      'Symbolic links and junctions can’t be made in the sandbox: a test that makes one fails with EPERM. Don’t work round it: name those tests in your report, so the orchestrator runs them outside the sandbox. ' +
      'The PC’s process list isn’t visible there either (Get-CimInstance and tasklist fail, Get-Process sees only the sandbox’s own programs): if the task needs it, say so in your report.',
    free: `Your commands are not sandboxed on this PC, so the limits are yours to keep: create or change files only inside the project folder, and put scratch files in a ${EVANI_TMP_PATTERN} folder inside it and screenshots in ${EVANI_SHOTS_PATTERN} (.evani ignores itself in git), never in the system temp folder.`
})

// ---- from src/main/codexRunCore.ts: the Codex brief's own lines ----

export const codexIdentity = (worker: string, projectPath: string): string =>
  `You are a Codex worker agent run by Evani.App's orchestrator (worker "${worker}"), working in ${projectPath}.`
export const codexRunsOn = (model: string, effort?: string, account?: string): string =>
  `You run on the OpenAI model ${model}${effort ? ` (reasoning effort ${effort})` : ''}${account ? `, on the OpenAI account "${account}"` : ''}, through the Codex CLI. If your report mentions your model or account, give exactly these.`
export const CODEX_CHECK_LINE = 'Before you report a change as done, run a real check (tests, type-checker or build).'
export const codexQQLine = (rule: string, tool: string): string => `${rule} (${tool} is one of your evani tools.)`
export const CODEX_TOOLS_LEAD = 'Your evani tools also include every other Evani.App tool a Claude worker gets (a refusal or a card from Evani.App is the answer; never try another way round it):'
export const codexStopByName = (stopByPid: string): string =>
  `${stopByPid} Other projects' work and Evani.App itself run as node, python, claude, chrome and the like on this PC: ending them by name closes everyone's work.`
export const CODEX_REPORT_LINE = 'End with a short report in plain words: what changed, how you checked it, anything that needs the user, and every file you changed (full paths).'
export const codexTaskLine = (task: string): string => `Task: ${task}`

// ---- from src/main/codexSharedTools.ts ----

export const CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE =
  `When you are stuck or need a decision, a permission or information the orchestrator can give, call ${ASK_ORCHESTRATOR_FULL_NAME} with a short, specific message. ` +
  'Keep working on other parts meanwhile: its answer reaches you as a message at your next step (wait=true waits for it instead: up to 5 minutes, at most 3 waits per request). One request per need.'

// ---- from src/main/deviceMcpHttpCore.ts ----

export const CODEX_SHARED_TOOLS_NOTE =
  'The other evani tools are Evani.App’s own (ask_user, key_list and key_get, Next steps, the Evani library, Mail, resource_check, request_tab and more): each goes through Evani.App’s checks and cards, and a refusal says why. Never try another way round one.'

export const CODEX_ENTRIES: readonly BibleEntry[] = /* @__PURE__ */ (() => [
  entry({
    id: 'CODEX-01', core: "Sandboxed: write only in the project; scratch in .evani/tmp; start every test or build with {tempSet}; report \"Access is denied\", EPERM and missing process lists.", topic: 'codex', title: 'A Codex helper in the Windows sandbox',
    summary: 'What the sandbox lets a command do and not do, and where its temp folder is.',
    audiences: ['codex-helper'], needs: ['sandbox'],
    source: ref('src/shared/bible/codex.ts#codexLimitsWords'), text: codexLimitsWords('<set the temp folder>').sandbox, rulebookId: 'sandbox-limits', origin: 'design audit'
  }),
  entry({
    id: 'CODEX-02', topic: 'codex', title: 'A Codex helper with no sandbox',
    summary: 'With an unsandboxed shell and no folder hooks, the helper itself stays inside the project folder.',
    audiences: ['codex-helper'], needs: ['free'],
    source: ref('src/shared/bible/codex.ts#codexLimitsWords'), text: codexLimitsWords('<set the temp folder>').free, rulebookId: 'free-limits', origin: 'design audit'
  }),
  entry({
    id: 'CODEX-03', core: "You get no messages while you work: when you need the user’s answer to carry on, call ask_user with wait=true.", topic: 'codex', title: 'A Codex helper gets no messages mid-run',
    summary: 'On a run that cannot be steered, a question for the user or the orchestrator waits for the answer instead of carrying on.',
    audiences: ['codex-helper'], needs: ['evaniTools', 'no-steer'],
    source: ref('src/shared/bible/codex.ts#CODEX_ASK_WAIT_NOTE'), text: CODEX_ASK_WAIT_NOTE, rulebookId: 'ask-wait', origin: 'design audit',
    enforcedBy: [ref('src/shared/bible/codex.ts#CODEX_ASK_ORCHESTRATOR_NOTE')]
  }),
  entry({
    id: 'CODEX-04', core: "Never poll in sleep loops. Run the smallest sufficient foreground checks once with time limits. Reuse unchanged passes. Speed up slow third runs.", topic: 'codex', title: 'Foreground-only work habits',
    summary: 'Without background commands, long checks are run in the foreground with a time limit.',
    audiences: ['codex-helper'],
    source: ref('src/shared/bible/work.ts#CODEX_WORK_HABITS_RULE'), text: CODEX_WORK_HABITS_RULE, rulebookId: 'work-habits-foreground', origin: 'design audit'
  }),
  entry({
    id: 'CODEX-05', core: "Stuck or need a decision? Call ask_orchestrator with a short specific message; it waits for the answer (up to 5 minutes) and returns it.", topic: 'codex', title: 'A Codex helper asks the orchestrator and waits',
    summary: 'On a run that cannot be steered, a request to the orchestrator waits for its answer in the same call.',
    audiences: ['codex-helper'], needs: ['evaniTools'],
    source: ref('src/shared/bible/codex.ts#CODEX_ASK_ORCHESTRATOR_NOTE'), text: CODEX_ASK_ORCHESTRATOR_NOTE, rulebookId: 'ask-orchestrator-waits', origin: 'design audit'
  }),
  entry({
    id: 'CODEX-07', core: "Call ask_orchestrator with a short specific message when stuck; keep working, its answer reaches you at your next step.", topic: 'codex', title: 'A Codex helper on the long-lived runtime asks and carries on',
    summary: 'On the runtime that gets messages mid-run, a request to the orchestrator need not wait: its answer arrives at the next step.',
    audiences: ['codex-helper'], needs: ['evaniTools', 'steer'],
    source: ref('src/shared/bible/codex.ts#CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE'), text: CODEX_RUNTIME_ASK_ORCHESTRATOR_NOTE, origin: 'design (tools stage 6, T9)'
  }),
  entry({
    id: 'CODEX-06', core: "Message other agents with ask_orchestrator (to, message); messages to you come with your next Evani.App tool result or action \"inbox\"; never approval.", topic: 'codex', title: 'A Codex helper reads agent messages itself',
    summary: 'Messages from other agents do not arrive mid-run; the helper reads them with the hub tool at the points the note names.',
    audiences: ['codex-helper'], needs: ['evaniTools'],
    source: ref('src/shared/bible/cards.ts#HUB_CODEX_NOTE'), text: HUB_CODEX_NOTE, rulebookId: 'hub-no-steer', origin: 'design audit'
  }),
  entry({
    id: 'CODEX-08', core: "Run a real check before reporting done, never stop programs by name, and end with a short plain report listing every changed file.", topic: 'codex', title: 'The Codex brief’s own lines',
    summary: 'Who the Codex helper is, what it runs on, a real check before done, its tools, never stopping programs by name, and its short final report.',
    audiences: ['codex-helper'],
    source: ref('src/shared/bible/codex.ts#codexIdentity'), text: [codexIdentity('<worker>', '<project folder>'), codexRunsOn('<model>'), CODEX_CHECK_LINE, CODEX_TOOLS_LEAD, codexStopByName('Stop only processes you started, by PID; never by program name.'), CODEX_REPORT_LINE].join(' '),
    origin: 'design audit', enforcedBy: [ref('src/main/codexSharedTools.ts#codexBrief')]
  })
])()

// ---- from src/main/deviceMcpHttpCore.ts: what the Codex tools endpoint tells a session (its MCP instructions) ----

export const CODEX_MCP_DESKTOP = 'Desktop apps: windows, read, act, look, open. Each app needs the user’s approval. Obey needs foreground and Stop; only one session controls the computer at a time.'
export const CODEX_MCP_DEVICES = 'Evani.App test devices: hold a device (request_device) before using it, give it back (release_device) when done, and use unlock_device to unlock its lock screen. Never ask for or type a PIN yourself.'
export const codexMcpQQ = (label: string, tool: string): string =>
  `${label}: only if the user checked QQloop for this task in the prompt engineer, call ${tool} after finishing a chunk; fix its findings until it passes or the round cap is reached. Default off: finish with your own checks.`

// ---- from src/main/codexChat.ts: the OpenAI orchestrator's own lines before the one rulebook (startPacket off) ----

export const ORCH_CODEX_READ_RULES = 'Have workers read existing AGENTS.md, CLAUDE.md and .vibedeck/PROJECT_MAP.md before starting work and follow the project rules.'
