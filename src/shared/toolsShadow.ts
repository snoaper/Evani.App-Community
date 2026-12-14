// The registry in the shadow (Stage 6 T0, docs/refactor/stage6-tools.md 8.1): each time the app serves a tool list
// (a Claude Code session's `vibedeck` server, its local cut, the OpenAI endpoint's tools/list), the names are compared
// with the one list (toolRegistry.ts) and one line goes to logs/tools-shadow.jsonl: which engine and role, how many
// tools, any tool the one list doesn't class, and the role's tools that list leaves out. Names only: no inputs, texts
// or secrets. It only observes: the list served is never changed (tests/toolRegistry.test.mjs proves it), and the
// same list is noted once per run. With no sink set (tests, the stand-in world) nothing is written.
// Electron-free: index.ts sets the sink that appends the line (src/main/toolsShadowLog.ts).

import { TOOL_REGISTRY, forRole, toolKey, type Role, type ToolServer } from './toolRegistry'

export type ShadowEngine = 'claude-code' | 'local' | 'codex'
// A Claude Code session's server serves its orchestrator and the workers that inherit it: 'session'.
export type ShadowRole = Role | 'session'

export interface ShadowLine {
  at: string
  engine: ShadowEngine
  role: ShadowRole
  server: ToolServer
  served: number
  unclassed: string[] // served, but not in the one list
  missing: string[] // the one list gives this role, offered always, not served
}

/** How a served list differs from the one list for that role (names only). */
export function listingDifferences(server: ToolServer, role: ShadowRole, names: readonly string[]): Pick<ShadowLine, 'unclassed' | 'missing'> {
  const key = (name: string) => toolKey({ server, name })
  const known = new Set(TOOL_REGISTRY.map(toolKey))
  const served = new Set(names.map(key))
  const unclassed = [...served].filter((k) => !known.has(k)).sort()
  const missing = TOOL_REGISTRY.filter((t) => t.server === server && !t.native && !t.planned && !t.aliasOf && t.class !== 'lock' && t.offered === 'always' && (role === 'session' ? t.roles.length > 0 : forRole(t, role)))
    .map(toolKey)
    .filter((k) => !served.has(k))
    .sort()
  return { unclassed, missing }
}

// Stage 6 T2 (src/main/gateChainCore.ts): where the one chain of checks and today's checks decide a step differently.
// The step's tool name and the two decisions only (which check refused or asked): no input, text or secret.
export interface ChainNote {
  at: string
  kind: 'chain'
  engine: string
  role: string
  tool: string
  old: { decision: string; by?: string }
  chain: { decision: string; by?: string }
  ms: number
}

// Stage 6 T3 (src/main/cardDeskCore.ts): where the one card desk would handle a card differently from today (a card
// where today hands the step back, an earlier answer of the job's where today asks again …). Names only.
export interface DeskShadowNote {
  at: string
  kind: 'desk'
  engine: string
  role: string
  tool: string
  today: string
  desk: string
}

// Stage 6 T5 (src/main/orchestratorDirectCore.ts): where the orchestrator's role policy by class, or a thread tool reading
// the job record, would answer differently from today's name list and refusals. Names only.
export interface DirectShadowNote {
  at: string
  kind: 'direct'
  engine: string
  role: string
  tool: string
  today: string
  direct: string
}

// Stage 6 T6 (src/main/capabilitySessions.ts, workerAccount.ts, handOffTool.ts): where a session's sized tool set, the start
// check's model or a picture's description would differ from today's fixed local cut, start and result. Names and counts only.
export interface CapabilityShadowNote {
  at: string
  kind: 'capabilities'
  engine: string
  role: string
  what: 'tools' | 'start' | 'picture'
  today: string
  sized: string
}

// Stage 6 T7 (src/main/startPacketMode.ts, the starts): where the one rulebook's rules or a start's packet would differ from
// today's prompt: the rule ids today's text lacks and how many characters of it no rule carries, or what a start's packet
// would add (its parts' names only). Never a word of the work, a rule's text or a key.
export interface PacketShadowNote {
  at: string
  kind: 'packet'
  engine: string
  role: string
  what: 'rules' | 'start'
  today: string
  packet: string
}

// Stage 6 T9 (src/main/codexHelperLive.ts, workerAccount.ts): where an OpenAI helper on the long-lived Codex runtime would
// differ from `codex exec`: its pause's words, a message steered at its next step instead of its next Evani tool result, a
// resume in the same conversation instead of `exec resume`, the two update tools. Names and fixed labels only.
export interface CodexRuntimeShadowNote {
  at: string
  kind: 'codexRuntime'
  what: 'pause' | 'message' | 'resume' | 'tools' | 'start'
  today: string
  runtime: string
}

// Stage 6 T8 (src/main/oneStartCore.ts, the starts): where the one start tool would start a helper beside where today's two
// tools did: the tool it was called by and both outcomes, as fixed names (never a word of the work, a worker's brief or an id).
export interface StartShadowNote {
  at: string
  kind: 'start'
  engine: string
  role: 'orchestrator' | 'helper'
  tool: 'agent' | 'run_worker'
  today: string
  oneStart: string
}

// Stage 6 T10 (src/main/reportDesk.ts): a report today's path read as prose, or sent back to be restated for its shape, with what
// the one form would have carried: its parts counted (the three plain lines, files, own criteria, a decision, checks named) and a fixed
// label for what happened today. Never a word of the report.
export interface ReportsShadowNote {
  at: string
  kind: 'reports'
  engine: string
  what: 'read' | 'restate'
  today: string // 'prose report' | 'restate: acceptance' | 'restate: decision'
  form: string // 'form: 3 lines, 4 files, 2 criteria, decision, checks'
}

// Stage 6 T11 (src/main/conformanceRouting.ts, conformanceSmoke.ts): where the saved conformance records would move a helper's
// start (the model's family moved, or brought back), and the post-update smoke's result per engine in the shadow. Names, a
// family and counts only.
export interface ConformanceShadowNote {
  at: string
  kind: 'conformance'
  engine: string
  what: 'start' | 'smoke'
  today: string // 'starts on claude/opus' | 'check passes'
  records: string // 'moved: its live run failed (2026-10-30)' | 'smoke: 5 of 6 jobs on local'
}

// Stage 6 T12 (src/main/modelProviders.ts providerSession): a model of the owner's own saved as speaking only OpenAI's chat
// format, started while tools.formatBridge is shadow: the bridge would have carried it. The provider's id and a fixed label only.
export interface FormatBridgeShadowNote {
  at: string
  kind: 'formatBridge'
  provider: string // its id ("mp-1a2b3c4d"), never its address, key or model
  what: 'session' | 'check'
  today: string // 'its own address (Anthropic format)'
  bridge: string // 'through the format bridge (OpenAI chat format)'
}

type AnyNote = ShadowLine | ChainNote | DeskShadowNote | DirectShadowNote | CapabilityShadowNote | PacketShadowNote | CodexRuntimeShadowNote | StartShadowNote | ReportsShadowNote | ConformanceShadowNote | FormatBridgeShadowNote
let sink: ((line: AnyNote) => void) | null = null
const noted = new Set<string>()
const chainNoted = new Map<string, number>()
const CHAIN_NOTE_EVERY_MS = 60 * 60_000

/** index.ts: where the lines go (null: nowhere). Clears what was noted. */
export function setToolsShadowSink(fn: ((line: AnyNote) => void) | null): void {
  sink = fn
  noted.clear()
  chainNoted.clear()
}

/** One difference between the chain and today's checks; the same difference at most once an hour. Never throws. */
export function noteChainDifference(line: ChainNote): void {
  if (!sink) return
  try {
    const key = [line.engine, line.role, line.tool, line.old.decision, line.old.by, line.chain.decision, line.chain.by].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a step.
  }
}

/** One difference between the card desk and today's cards; the same difference at most once an hour. Never throws. */
export function noteDeskDifference(line: DeskShadowNote): void {
  if (!sink) return
  try {
    const key = ['desk', line.engine, line.role, line.tool, line.today, line.desk].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a card.
  }
}

/** One difference between T5's answers and today's; the same difference at most once an hour. Never throws. */
export function noteDirectDifference(line: DirectShadowNote): void {
  if (!sink) return
  try {
    const key = ['direct', line.engine, line.role, line.tool, line.today, line.direct].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a step.
  }
}

/** One difference between T6's capabilities and today's; the same difference at most once an hour. Never throws. */
export function noteCapabilityDifference(line: CapabilityShadowNote): void {
  if (!sink) return
  try {
    const key = ['capabilities', line.engine, line.role, line.what, line.today, line.sized].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a session.
  }
}

/** One difference between T7's packet and today's start; the same difference at most once an hour. Never throws. */
export function notePacketDifference(line: PacketShadowNote): void {
  if (!sink) return
  try {
    const key = ['packet', line.engine, line.role, line.what, line.today, line.packet].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a start.
  }
}

/** One difference between T9's runtime and `codex exec`; the same difference at most once an hour. Never throws. */
export function noteCodexRuntimeDifference(line: CodexRuntimeShadowNote): void {
  if (!sink) return
  try {
    const key = ['codexRuntime', line.what, line.today, line.runtime].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a helper.
  }
}

/** One difference between T8's one start tool and today's two; the same difference at most once an hour. Never throws. */
export function noteStartDifference(line: StartShadowNote): void {
  if (!sink) return
  try {
    const key = ['start', line.engine, line.role, line.tool, line.today, line.oneStart].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a start.
  }
}

/** One report T10's form would have carried differently; the same kind of difference at most once an hour. Never throws. */
export function noteReportsDifference(line: ReportsShadowNote): void {
  if (!sink) return
  try {
    const key = ['reports', line.engine, line.what, line.today, line.form].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a report.
  }
}

/** One place T11's records would decide differently from today; the same difference at most once an hour. Never throws. */
export function noteConformanceDifference(line: ConformanceShadowNote): void {
  if (!sink) return
  try {
    const key = ['conformance', line.engine, line.what, line.today, line.records].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a start or a check.
  }
}

/** One start the format bridge would have carried; the same provider and kind at most once an hour. Never throws. */
export function noteFormatBridgeDifference(line: FormatBridgeShadowNote): void {
  if (!sink) return
  try {
    const key = ['formatBridge', line.provider, line.what].join('|')
    const now = Date.parse(line.at) || Date.now()
    const last = chainNoted.get(key)
    if (last !== undefined && now - last < CHAIN_NOTE_EVERY_MS) return
    chainNoted.set(key, now)
    sink(line)
  } catch {
    // The shadow never gets in the way of a session.
  }
}

/** Note one served list. Never throws, never changes the list; the same list once per run. */
export function noteToolListing(engine: ShadowEngine, role: ShadowRole, server: ToolServer, names: readonly string[]): void {
  if (!sink) return
  try {
    const signature = `${engine}|${role}|${server}|${[...names].sort().join(',')}`
    if (noted.has(signature)) return
    noted.add(signature)
    sink({ at: new Date().toISOString(), engine, role, server, served: names.length, ...listingDifferences(server, role, names) })
  } catch {
    // The shadow never gets in the way of a session.
  }
}
