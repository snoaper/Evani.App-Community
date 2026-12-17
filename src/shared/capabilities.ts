// Stage 6 T6 (docs/refactor/stage6-tools.md 2.5 and 4.6): what each model can really do, made by Evani.App, never
// claimed by the model. One record per engine and model, from what Evani.App already knows about it: the model family
// for Claude and OpenAI (Codex), the admission test for a model of the owner's own (modelProvidersCore.ts: verified tool
// calls, pictures, the context the server really runs it with), Evani Cloud's admission (language, orchestration,
// pictures, input limit) and its live tool test (2026-10-28, docs/spec/models.md). The record sizes a session's tools
// (toolSizing.ts), decides where a helper starts (the start check below) and what goes through hand_off.
//
// Electron-free and SDK-free: pure records and plain words. The switch is tools.capabilities (main/capabilityMode.ts).

import type { ModelProviderCaps } from './modelProviders'
import { contextWindowFor } from './context'

export type Engine = 'claude' | 'codex' | 'local' | 'cloud'
// What a task can need from a model (beyond tools by name): the capabilities of section 2.5 a start can check.
export type CapNeed = 'tools' | 'images-in' | 'chrome' | 'plugins' | 'shell' | 'orchestrate'

export interface Capabilities {
  engine: Engine
  model: string
  label: string // the model's name as the owner sees it
  tools: boolean // verified tool calls
  toolsWhy?: string // why not, in plain words
  imagesIn: boolean // pictures in the brief and in tool results
  context: number // tokens (0: not known)
  wait: boolean // a tool call may hold for the owner
  steer: boolean // messages mid-run (Codex: T9)
  pause: boolean // paused at a safe step and resumed in the same conversation (Codex: T9)
  chrome: boolean // Claude in Chrome: Claude's own extension, Claude accounts only
  plugins: boolean // Claude Code plugins from the MCP tab
  web: boolean | 'unverified'
  shell: boolean
  orchestrate: boolean
  orchestrateWhy?: string
  discovery: 'tool-search' | 'named' | 'list' // how it finds a tool it wasn't shown up front (2.9)
  proven?: LiveTest // a live tool test of this exact model
  source: string // where the record comes from, in a few words
}

export interface LiveTest {
  at: string
  result: 'works' | 'fails'
  note: string
}

// The orchestrator's bar (section 5.5; Stage 6 T5 set it for models of the owner's own): verified tool calls and a
// context that holds the orchestrator's packet, its tools and working room.
export const ORCHESTRATOR_MIN_CONTEXT = 64_000

// The live tool test of every Evani Cloud chat model (the owner's yes to Q-MODELS-07 (a), 2026-10-28; DeepSeek V4.1 Flash
// on 2026-10-19): the first conformance records (T11 stores later ones). GPT-OSS 120B and Qwen3-Coder 480B fail at their
// first request (Evani Cloud accepts it, its call to the hosting service isn't confirmed, and the job is left "unknown"),
// so no helper is started on them until a new test passes: a job is never left failing at its first step.
export const CLOUD_LIVE_TESTS: Readonly<Record<string, LiveTest>> = {
  'deepseek-v4-1-flash': { at: '2026-10-19', result: 'works', note: 'a gateway check with 160 tools' },
  'glm-5-3-flash': { at: '2026-10-28', result: 'works', note: 'the worker tool test, 6 of 6 steps' },
  'gpt-oss-120b': { at: '2026-10-28', result: 'fails', note: 'its first request fails at Evani Cloud (“Evani could not confirm completion”)' },
  'minimax-m3': { at: '2026-10-28', result: 'works', note: 'the worker tool test, 6 of 6 steps' },
  'muse-spark-open-816b': { at: '2026-10-28', result: 'works', note: 'the worker tool test, 6 of 6 steps' },
  'glm-5-3': { at: '2026-10-28', result: 'works', note: 'the worker tool test, 6 of 6 steps' },
  'qwen3-coder-480b': { at: '2026-10-28', result: 'fails', note: 'its first request fails at Evani Cloud (“Evani could not confirm completion”)' },
  'kimi-k3': { at: '2026-10-28', result: 'works', note: 'the worker tool test, 6 of 6 steps' }
}
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')
const LIVE_BY_SQUASHED = new Map(Object.entries(CLOUD_LIVE_TESTS).map(([id, t]) => [squash(id), t]))
// The labels the catalogue shows (cloudTogether.ts): "GPT-OSS 120B", "Qwen3-Coder 480B A35B".
const LABEL_ALIASES: Readonly<Record<string, string>> = { gptoss120b: 'gpt-oss-120b', qwen3coder480ba35b: 'qwen3-coder-480b', qwen3coder480b: 'qwen3-coder-480b', musesparkopen816b: 'muse-spark-open-816b', glm53flash: 'glm-5-3-flash', glm53: 'glm-5-3', kimik3: 'kimi-k3', minimaxm3: 'minimax-m3', deepseekv41flash: 'deepseek-v4-1-flash' }
/** The live tool test of an Evani Cloud model, by its id or its label. */
export function cloudLiveTest(idOrLabel: string | undefined): LiveTest | undefined {
  const s = squash(String(idOrLabel ?? ''))
  if (!s) return undefined
  return LIVE_BY_SQUASHED.get(s) ?? (LABEL_ALIASES[s] ? CLOUD_LIVE_TESTS[LABEL_ALIASES[s]] : undefined)
}
/** An Evani Cloud model's one key, by its id or its label (Stage 6 T11's conformance records): its id in CLOUD_LIVE_TESTS when
 * known, else its id in plain letters and digits. */
export function cloudModelKey(idOrLabel: string | undefined): string {
  const s = squash(String(idOrLabel ?? ''))
  if (!s) return ''
  return Object.keys(CLOUD_LIVE_TESTS).find((id) => squash(id) === s) ?? LABEL_ALIASES[s] ?? s
}

const k = (n: number) => `${Math.round(n / 1000)}k`

export interface RecordInput {
  engine: Engine
  model: string
  label?: string
  // Claude: whether Claude in Chrome is on for the project (chrome.ts chromeEnabled); it is Claude's own extension, so
  // only a session on a Claude account ever has it.
  chromeOn?: boolean
  // A model of the owner's own or an Evani Cloud model: its admission record (ModelProviderCaps).
  caps?: Pick<ModelProviderCaps, 'tools' | 'images' | 'contextTokens'>
  // OpenAI (Codex): what the account's model list says the model takes, when it says (model/list input modalities).
  inputs?: readonly string[]
  // Only an attached app-server helper has live steer and pause controls.
  // A candidate or a saved model ID alone cannot establish that.
  codexRuntime?: boolean
  // Evani Cloud: its live test, when another source than CLOUD_LIVE_TESTS has one (tests). Stage 6 T11 (tools.conformanceGate
  // on, conformanceRouting.ts): the newest live conformance record of the model's family on every engine; null means the
  // records hold none (Evani Cloud then no longer reads the hand-written list, which seeded them).
  proven?: LiveTest | null
}

// Stage 6 T11: a live conformance run on a Claude, OpenAI or own-server model. A failed one moves the family's helpers to a model
// that can (T6's start check reads `tools`); a newer passing one brings it back. Without one the record is as before.
function withLiveRun(c: Capabilities, proven: LiveTest | null | undefined): Capabilities {
  if (!proven) return c
  if (proven.result === 'works') return { ...c, proven, source: `${c.source} and its live conformance run (${proven.at})` }
  return { ...c, tools: false, toolsWhy: `${c.label} doesn’t work in Evani.App yet: ${proven.note} (its live conformance run on ${proven.at})`, orchestrate: false, orchestrateWhy: 'its live conformance run failed', proven, source: `${c.source} and its live conformance run (${proven.at})` }
}

/** The capability record of one model on one engine. Never from the model's own words. */
export function capabilitiesOf(i: RecordInput): Capabilities {
  const label = i.label || i.model
  if (i.engine === 'claude') {
    return withLiveRun({ engine: 'claude', model: i.model, label, tools: true, imagesIn: true, context: contextWindowFor(i.model), wait: true, steer: true, pause: true, chrome: i.chromeOn === true, plugins: true, web: true, shell: true, orchestrate: true, discovery: 'tool-search', source: 'Claude, by model family' }, i.proven)
  }
  if (i.engine === 'codex') {
    const imagesIn = i.inputs ? i.inputs.some((x) => /image/i.test(x)) : true
    const live = i.codexRuntime === true
    return withLiveRun({
      engine: 'codex', model: i.model, label, tools: true, imagesIn, context: 272_000,
      wait: true, steer: live, pause: live, chrome: false, plugins: false, web: true, shell: true,
      orchestrate: true, discovery: 'named', source: i.inputs ? 'OpenAI, by the account’s model list' : 'OpenAI, by model family'
    }, i.proven)
  }
  const caps = i.caps ?? { tools: null, images: false }
  const context = Number.isFinite(caps.contextTokens) && (caps.contextTokens as number) > 0 ? Number(caps.contextTokens) : 0
  if (i.engine === 'cloud') {
    const proven = i.proven === null ? undefined : i.proven ?? cloudLiveTest(i.model) ?? cloudLiveTest(i.label)
    const failed = proven?.result === 'fails'
    const tools = caps.tools !== false && !failed
    const ctx = context || 500_000
    return {
      engine: 'cloud', model: i.model, label, tools, ...(failed ? { toolsWhy: `${label} doesn’t work in Evani.App yet: ${proven!.note} (its live test on ${proven!.at})` } : caps.tools === false ? { toolsWhy: `${label} isn’t admitted for agent work` } : {}),
      imagesIn: caps.images === true, context: ctx, wait: true, steer: true, pause: true, chrome: false, plugins: true, web: 'unverified', shell: true,
      orchestrate: tools && ctx >= ORCHESTRATOR_MIN_CONTEXT, ...(!tools ? { orchestrateWhy: failed ? `its live test failed` : 'it isn’t admitted for agent work' } : {}),
      discovery: 'tool-search', ...(proven ? { proven } : {}), source: proven ? `Evani Cloud admission and its live test (${proven.at})` : 'Evani Cloud admission'
    }
  }
  // A model of the owner's own (Ollama, LM Studio, any server): its admission test.
  const tools = caps.tools === true
  const orchestrate = tools && context >= ORCHESTRATOR_MIN_CONTEXT
  return withLiveRun({
    engine: 'local', model: i.model, label, tools, ...(!tools ? { toolsWhy: caps.tools === false ? `${label} can’t make tool calls` : `${label}’s tool calls haven’t been verified (re-test it in Settings › Models)` } : {}),
    imagesIn: caps.images === true, context, wait: true, steer: true, pause: true, chrome: false, plugins: true, web: 'unverified', shell: true,
    orchestrate, ...(!orchestrate ? { orchestrateWhy: !tools ? 'its tool calls aren’t verified' : `its ${context ? k(context) : 'unknown'} context can’t hold the orchestrator’s tools` } : {}),
    discovery: 'list', source: 'its admission test'
  }, i.proven)
}

// ---- What a task needs ----

// A brief that names Claude in Chrome (Claude's own browser extension), not Evani.App's Browser tab.
const CHROME = /claude[\s-]*in[\s-]*chrome|mcp__claude-in-chrome|\bchrome (?:extension|browser)\b|\bin (?:the )?(?:user'?s |owner'?s |real )?chrome\b/i
// A tool named in a brief: snake_case names of Evani.App's tools (the caller passes the names that exist).
export interface TaskInput {
  role?: 'helper' | 'orchestrator'
  task?: string
  prompt?: string
  pictures?: boolean // the brief brings pictures the task needs (workerImagesCore.ts taskNeedsImages)
  toolNames?: readonly string[] // the registry's served names, to read tools named in the brief
}
export interface TaskNeeds {
  needs: CapNeed[]
  tools: string[] // Evani.App tools the brief names
}
export function taskNeeds(t: TaskInput): TaskNeeds {
  const text = `${t.task ?? ''}\n${t.prompt ?? ''}`
  const needs = new Set<CapNeed>(['tools'])
  if (t.pictures) needs.add('images-in')
  if (CHROME.test(text)) needs.add('chrome')
  if (t.role === 'orchestrator') needs.add('orchestrate')
  const tools = (t.toolNames ?? []).filter((n) => n.includes('_') && new RegExp(`(?:^|[^a-z0-9_])${n}(?:[^a-z0-9_]|$)`).test(text))
  return { needs: [...needs], tools: [...new Set(tools)] }
}

// ---- What a model lacks, in plain words ----

export interface Missing {
  need: CapNeed | 'tool'
  tool?: string
  why: string // "<label> can't see pictures"
  want: string // what the task needs, for the line: "the task has pictures"
}
const WANT: Readonly<Record<CapNeed, string>> = {
  tools: 'the task needs tool calls',
  'images-in': 'the task has pictures',
  chrome: 'the task needs Claude in Chrome',
  plugins: 'the task needs a Claude Code plugin',
  shell: 'the task runs commands',
  orchestrate: 'it would run the project'
}
export function missingFor(n: TaskNeeds, c: Capabilities, sized?: (tool: string) => boolean): Missing[] {
  const out: Missing[] = []
  for (const need of n.needs) {
    if (need === 'tools' && !c.tools) out.push({ need, why: c.toolsWhy ?? `${c.label} can’t make tool calls`, want: WANT.tools })
    if (need === 'images-in' && !c.imagesIn) out.push({ need, why: `${c.label} can’t see them`, want: WANT['images-in'] })
    if (need === 'chrome' && !c.chrome) out.push({ need, why: `Claude in Chrome is Claude’s own extension, so ${c.label} can’t use it`, want: WANT.chrome })
    if (need === 'plugins' && !c.plugins) out.push({ need, why: `${c.label} doesn’t run Claude Code plugins`, want: WANT.plugins })
    if (need === 'shell' && !c.shell) out.push({ need, why: `${c.label} has no shell`, want: WANT.shell })
    if (need === 'orchestrate' && !c.orchestrate) out.push({ need, why: `${c.label} can help but can’t run the project: ${c.orchestrateWhy ?? 'it doesn’t pass the orchestrator’s bar'}`, want: WANT.orchestrate })
  }
  // A tool the brief names that the model's sized set leaves out even with the brief's own tools first (toolSizing.ts).
  if (sized && c.tools) for (const tool of n.tools) if (!sized(tool)) out.push({ need: 'tool', tool, why: `${c.label}’s ${c.context ? k(c.context) : 'small'} context can’t hold ${tool} with its other tools`, want: `the task uses ${tool}` })
  return out
}

// ---- The nearest model that can ----

export interface Candidate {
  caps: Capabilities
  // Where it runs, for the start: the caller's own (an account id, a Cloud model, a worker type).
  ref: Record<string, string>
  allowed: boolean // within the owner's switches (Auto, or the owner's own pick) and the account policy
  sized?: (tool: string) => boolean // whether its sized set has a tool (missing: every tool)
}

// How near a candidate is to the model that was asked for: the same server first (another of the owner's own models,
// another Evani Cloud model, another OpenAI model), then the owner's subscriptions (Claude, then OpenAI), then Evani
// Cloud's Auto models (they spend credits, which Auto allows). Lower is nearer.
export function distance(from: Capabilities, to: Capabilities): number {
  if (from.engine === to.engine) return 0
  const order: Record<Engine, Engine[]> = {
    local: ['local', 'claude', 'codex', 'cloud'],
    cloud: ['cloud', 'claude', 'codex', 'local'],
    codex: ['codex', 'claude', 'cloud', 'local'],
    claude: ['claude', 'codex', 'cloud', 'local']
  }
  return order[from.engine].indexOf(to.engine)
}

/**
 * The nearest allowed model with everything the task needs, or null. The list order breaks ties (the caller's own order).
 * The model asked for counts too (distance 0) when it has everything: a hand-off of a step it could do itself goes to a
 * fresh helper of its own kind; at a start it never qualifies, since it lacks what was missing.
 */
export function nearestCapable(from: Capabilities, n: TaskNeeds, candidates: readonly Candidate[]): Candidate | null {
  let best: Candidate | null = null
  let bestD = Infinity
  for (const c of candidates) {
    if (!c.allowed) continue
    if (missingFor(n, c.caps, c.sized).length) continue
    const d = distance(from, c.caps)
    if (d < bestD) { best = c; bestD = d }
  }
  return best
}

// ---- The lines the owner and the orchestrator read ----

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)


/** "Started on Sonnet instead of Qwen 3B: the task has pictures and Qwen 3B can't see them." */
export function startedInsteadLine(to: Capabilities, from: Capabilities, missing: readonly Missing[]): string {
  return `Started on ${to.label} instead of ${from.label}: ${list(missing.map((m) => `${m.want} and ${m.why}`))}.`
}

/** Before anything starts, when no allowed model can: the orchestrator is told, and may ask the owner one decision. */
export function noCapableLine(from: Capabilities, missing: readonly Missing[]): string {
  return `Nothing was started: ${list(missing.map((m) => `${m.want} and ${m.why}`))}, and no other model you allow here can do it. Ask the owner one short decision (switch on a model that can, or change the task), or give the task to a helper that can.`
}

// ---- hand_off: what a step needs, in the helper's own words ----

/** The capability a hand_off's `needs` names ("pictures", "Claude in Chrome", "evani_publish"…), read plainly. */
export function handOffNeeds(text: string, toolNames: readonly string[] = []): TaskNeeds {
  const t = String(text ?? '')
  const needs = new Set<CapNeed>(['tools'])
  if (/\b(?:pictures?|images?|screenshots?|photos?|vision)\b/i.test(t)) needs.add('images-in')
  if (CHROME.test(t) || /^\s*chrome\s*$/i.test(t)) needs.add('chrome')
  if (/\bplugins?\b/i.test(t)) needs.add('plugins')
  if (/\b(?:shell|terminal|command line)\b/i.test(t)) needs.add('shell')
  const tools = toolNames.filter((n) => new RegExp(`(?:^|[^a-z0-9_])${n}(?:[^a-z0-9_]|$)`).test(t))
  return { needs: [...needs], tools }
}

/** One plain line for what a step needs: "needs Claude in Chrome". */
export function needsWords(n: TaskNeeds): string {
  const words: string[] = []
  if (n.needs.includes('images-in')) words.push('to see pictures')
  if (n.needs.includes('chrome')) words.push('Claude in Chrome')
  if (n.needs.includes('plugins')) words.push('a Claude Code plugin')
  if (n.needs.includes('shell')) words.push('a shell')
  for (const t of n.tools) words.push(t)
  return words.length ? `needs ${list(words)}` : 'needs a model that can'
}


