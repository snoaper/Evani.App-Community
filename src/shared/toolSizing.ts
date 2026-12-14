// Stage 6 T6 (docs/refactor/stage6-tools.md 4.6, Q-TOOLS-01 (c), MODELS-026): a session's tools, sized to what its model
// can hold, from the one list. Claude, OpenAI and Evani Cloud find tools on demand (tool search, named tools), so they
// get every tool their role has. A model of the owner's own gets its whole list in every request, so its tools are
// measured against its context (the admission test's figure): the whole set when it fits with room to work; otherwise
// the helper core (today's local set, hand_off, ask_orchestrator, request_tab), the tools its brief names, and then
// whole families of tools, most useful first, while they fit. Every tool left out is named in its tool note, with the one
// way to get that step done (hand_off): the limit is never hidden from the model, and nothing is cut silently.
//
// Measured on 2026-10-29 (tests/toolSizing.test.mjs keeps it honest): Evani.App's whole list is about 40k tokens
// (123 tools), the local core about 8k, and Claude Code's own instructions and tools about 22k: so the whole set needs
// about 62k before any work, and fits from about 100k of context. Electron-free.

import { z } from 'zod'
import { LOCAL_TOOL_CORE } from './localToolSet'
import { TOOL_REGISTRY } from './toolRegistry'
import type { Capabilities } from './capabilities'

// Claude Code's own instructions and tools, after the rarely needed ones a local session leaves out (localToolSet.ts).
export const BASE_SESSION_TOKENS = 22_000
// The room a session needs on top to read files, think and answer: a third of its context, at least 16k.
export const workRoom = (context: number): number => Math.max(16_000, Math.round(context * 0.35))
// What a model's Evani tools may weigh (tokens); negative: not even the core fits (localToolSet.ts warns about that).
export const toolBudget = (context: number): number => context - BASE_SESSION_TOKENS - workRoom(context)

// The helper core every model keeps, whatever its size: the worker's own loop (today's local set), and the three ways it
// never gets stuck: hand a step to a model that can (hand_off), ask the orchestrator, ask for a hidden tab.
export const HELPER_CORE: readonly string[] = [...new Set([...LOCAL_TOOL_CORE, 'hand_off', 'ask_orchestrator', 'request_tab', 'submit_report'])]

// Families of tools, most useful to a helper first (the registry's `group`); a family joins whole or not at all.
export const GROUP_ORDER: readonly string[] = ['status', 'keys', 'next-steps', 'plan', 'cards', 'agents', 'show', 'threads', 'jobs', 'tabs', 'devices', 'library', 'browser', 'models', 'mail', 'evani-dev', 'files', 'passwords', 'custom-tabs', 'motion', 'media', 'research', 'x', 'phone', 'collab', 'app', 'orchestrator']
const groupOf = new Map(TOOL_REGISTRY.filter((t) => t.server === 'vibedeck').map((t) => [t.name, t.group]))

export interface ToolDef {
  name: string
  description: string
  inputSchema?: unknown
}

// ---- What a tool weighs in a request ----

const weights = new WeakMap<object, number>()
/** About how many tokens a tool's definition takes in a request (its name, description and input schema, as JSON / 4). */
export function toolWeight(t: ToolDef): number {
  const hit = weights.get(t)
  if (hit !== undefined) return hit
  let schema = ''
  try {
    const s = t.inputSchema as { _zod?: unknown; shape?: unknown } | undefined
    const obj = !s ? null : s._zod ? (s as unknown as z.ZodType) : z.object((s.shape ?? s) as z.ZodRawShape)
    schema = obj ? JSON.stringify(z.toJSONSchema(obj, { io: 'input', unrepresentable: 'any' })) : ''
  } catch {
    schema = JSON.stringify(Object.keys((t.inputSchema as object) ?? {}))
  }
  const w = Math.round((t.name.length + (t.description?.length ?? 0) + schema.length + 30) / 4)
  weights.set(t, w)
  return w
}

// ---- The sized set ----

export type Tier = 'whole' | 'sized' | 'core'
export interface SizedSet {
  tier: Tier
  keep: string[] // the names it gets
  left: string[] // the names left out (named in its note)
  weight: number // tokens its tools take
  budget: number
}

/**
 * The tools a session on this model gets. `tools`: everything its role has (the session's whole list). `also`: tools kept
 * besides the core (the orchestrator's own set). `brief`: tools its brief names, kept first after the core.
 */
export function sizeToolSet(tools: readonly ToolDef[], c: Pick<Capabilities, 'engine' | 'context' | 'tools'>, o: { also?: readonly string[]; brief?: readonly string[] } = {}): SizedSet {
  const all = tools.map((t) => t.name)
  const total = tools.reduce((s, t) => s + toolWeight(t), 0)
  const budget = c.engine === 'local' ? toolBudget(c.context || 0) : Infinity
  // Tool search or named tools find the rest on demand: every tool, nothing to weigh.
  if (c.engine !== 'local' || total <= budget) return { tier: 'whole', keep: all, left: [], weight: total, budget }
  const keep = new Set<string>()
  let weight = 0
  const add = (t: ToolDef) => { if (!keep.has(t.name)) { keep.add(t.name); weight += toolWeight(t) } }
  const byName = new Map(tools.map((t) => [t.name, t]))
  for (const n of [...HELPER_CORE, ...(o.also ?? []), ...(o.brief ?? [])]) { const t = byName.get(n); if (t) add(t) }
  let grew = false
  const rest = tools.filter((t) => !keep.has(t.name))
  const families = new Map<string, ToolDef[]>()
  for (const t of rest) {
    const g = groupOf.get(t.name) ?? 'other'
    families.set(g, [...(families.get(g) ?? []), t])
  }
  const order = [...GROUP_ORDER, ...[...families.keys()].filter((g) => !GROUP_ORDER.includes(g))]
  for (const g of order) {
    const family = families.get(g)
    if (!family) continue
    const w = family.reduce((s, t) => s + toolWeight(t), 0)
    if (weight + w > budget) continue
    for (const t of family) add(t)
    grew = true
  }
  return { tier: grew ? 'sized' : 'core', keep: all.filter((n) => keep.has(n)), left: all.filter((n) => !keep.has(n)), weight, budget }
}

/** Whether a sized set (for this model and its role's list) would have a tool, with the brief's tools kept first. */
export function sizedHas(tools: readonly ToolDef[], c: Pick<Capabilities, 'engine' | 'context' | 'tools'>, tool: string, o: { also?: readonly string[] } = {}): boolean {
  if (c.engine !== 'local') return true
  if (!tools.some((t) => t.name === tool)) return true // not in its role's list at all: not a sizing question
  return sizeToolSet(tools, c, { ...o, brief: [tool] }).keep.includes(tool)
}

// ---- What the model is told ----

const k = (n: number) => `${Math.round(n / 1000)}k`
const MAX_NAMED = 140

/** The tool note of a sized session: what it has, what else Evani.App has, and how to get that step done (hand_off). */
export function sizedToolNote(set: SizedSet, c: Pick<Capabilities, 'label' | 'context' | 'imagesIn'>): string {
  const lines = ['<evani_tool_size>']
  if (set.tier === 'whole') lines.push(`You have every Evani.App tool your role has (${set.keep.length}).`)
  else {
    const names = set.left.slice(0, MAX_NAMED).join(', ')
    lines.push(`Your tools are sized to your model (${c.label}, ${c.context ? `${k(c.context)} context` : 'context not known'}): you have ${set.keep.length} of Evani.App’s tools, the ones this job needs most.`,
      `Evani.App also has: ${names}${set.left.length > MAX_NAMED ? ` and ${set.left.length - MAX_NAMED} more` : ''}.`,
      'For a step that needs one of those, call hand_off with needs (the tool or ability, e.g. "evani_publish" or "Claude in Chrome") and step (what to do, in plain words): Evani.App starts that step as a new task on a model that has it, in this same job, and you carry on with the rest. Never write that a step is blocked.')
  }
  if (!c.imagesIn) lines.push('You can’t see pictures: a picture a tool returns comes to you as a short description with the file’s path. For a step that needs to judge a picture yourself, call hand_off with needs "pictures".')
  lines.push('</evani_tool_size>')
  return lines.join('\n')
}

export { withSizedToolNote } from './localToolSet'
