// Evani Workflow (docs/evani-workflow.md): reusable step-by-step recipes a helper follows one step at a time.
//
// A recipe is one small JSON document: boxes (steps, decisions, ends) joined by arrows, a decision's arrows named by
// its answers. Each box has two sides: a plain front (what happens, what the helper decides: words for people, no
// code) and a technical payload behind it (instructions, commands, references, MUST / SHOULD / MAY constraints, a
// troubleshooting note) that only the helper doing the step receives.
//
// The payload's shape is adapted from Strands Agent SOPs (AWS, https://github.com/strands-agents/agent-sop,
// Apache-2.0 licence: src/shared/LICENSE-agent-sop, NOTICE-agent-sop): an overview, the parameters a helper must know
// before it starts (`needs`), numbered steps with RFC 2119 constraints where every negative constraint says why, and a
// troubleshooting note. Reshaped here into a graph with named decisions and two sides per step.
//
// This file holds the format, its checks (checkRecipe), the walker that keeps a helper's place (startRun, stepRun:
// the app keeps the order, not the helper's memory), the dry run that proves every path reaches an end, and the patch
// that corrects one box. Pure: no Electron, no node, no files. Store and tools: src/main/workflowCore.ts.

import { z } from 'zod'

export const WORKFLOW_SCHEMA = 1
export const MAX_NODES = 40
export const MAX_BACK_EDGES = 3 // retry arrows back to an earlier box, each taken at most RETRY_MAX times in a run
export const RETRY_MAX = 3
export const ID_MAX = 40
export const TITLE_MAX = 60
export const SAYS_MAX = 220
export const SUMMARY_MAX = 300
export const LABEL_MAX = 30
export const LINE_MAX = 500 // one command, reference or constraint
export const INSTRUCTIONS_MAX = 4000
export const PAYLOAD_MAX = 9000 // one box's whole payload, in characters
export const RECIPE_MAX = 120_000 // the whole recipe, in characters
export const HISTORY_KEEP = 5 // older versions kept for rollback
export const CHANGELOG_KEEP = 30
export const WHY_MAX = 300

const ID_RE = /^[a-z0-9][a-z0-9-]*$/

const id = z.string().min(1).max(ID_MAX).regex(ID_RE, 'short ids: lower-case letters, digits and dashes')
const line = z.string().min(1).max(LINE_MAX)

export const outcomeSchema = z.object({ key: id, label: z.string().min(1).max(LABEL_MAX) }).strict()

export const payloadSchema = z.object({
  instructions: z.string().min(1).max(INSTRUCTIONS_MAX),
  commands: z.array(line).max(20).optional(),
  refs: z.array(line).max(20).optional(),
  constraints: z.array(line).max(25).optional(),
  troubleshooting: z.string().min(1).max(1500).optional()
}).strict()

// A box's step type (the Workflows tab draws each with its own shape: research a circle with a dot, plan a diamond,
// build a square, test a triangle, review a hexagon, fix a plus, release a star, step a pill). The same words as a
// helper's milestones (src/shared/milestones.ts), with "step" for any other. Optional: left out, it is "step", so every
// older recipe still loads. An end box ignores it (drawn as a Finish pill).
export const STEP_TYPES = ['research', 'plan', 'build', 'test', 'review', 'fix', 'release', 'step'] as const
export type StepType = (typeof STEP_TYPES)[number]
export const stepTypeSchema = z.enum(STEP_TYPES)

// A handover marker: the owner's go-ahead is needed here, because the step's work (on a box), or going on along an
// arrow (on an arrow), falls under an existing rule that needs his yes. It names that rule's kind. A workflow never
// raises a card by itself (WORK-22): the marker only shows where; the helper raises that card under that rule as it
// would anyway, and while the card is open the step shows "Waiting for you". Optional.
export const HANDOVER_KINDS = ['publish', 'deploy', 'delete', 'spend', 'restart', 'install', 'send'] as const
export type HandoverKind = (typeof HANDOVER_KINDS)[number]
export const handoverSchema = z.enum(HANDOVER_KINDS)

export const nodeSchema = z.object({
  id,
  kind: z.enum(['step', 'decision', 'end']),
  type: stepTypeSchema.optional(),
  front: z.object({ title: z.string().min(1).max(TITLE_MAX), says: z.string().min(1).max(SAYS_MAX) }).strict(),
  payload: payloadSchema,
  outcomes: z.array(outcomeSchema).min(2).max(5).optional(),
  handover: handoverSchema.optional()
}).strict()

export const edgeSchema = z.object({ from: id, to: id, outcome: id.optional(), handover: handoverSchema.optional() }).strict()

// A box's step type, "step" when the recipe leaves it out.
export const stepTypeOf = (n: { type?: StepType }): StepType => n.type ?? 'step'

// Where a workflow comes from (the owner, 2026-11-15: "make generic workflows that Evani are certified. And then people
// can make their own as well"):
//   certified  made and checked by Evani, built into the app (resources/workflows), the same for everybody: generic, its
//              inputs filled in by the helper that uses it; never edited, changed only with an app update
//   custom     the owner's own (his eleven, "very custom to me"), kept in his project and added to his Custom list
//   user       made for a user by the AI at his request (workflow_create) or by copying one
// Older recipes: "evani" (the name before 2026-11-15) reads as certified, and a recipe without the field as custom.
export const ORIGINS = ['certified', 'custom', 'user'] as const
export type Origin = (typeof ORIGINS)[number]
export const originSchema = z.preprocess((v) => (v === 'evani' ? 'certified' : (v ?? 'custom')), z.enum(ORIGINS))
export const normalOrigin = (v: unknown): Origin => (v === 'evani' || v === 'certified' ? 'certified' : v === 'user' ? 'user' : 'custom')
// The word the Workflows tab shows: "Evani certified", or "Custom" for the owner's own and the ones made for him.
export const originBadge = (o: Origin): string => (o === 'certified' ? 'Evani certified' : 'Custom')

// What a helper must know before it starts (the SOP's parameters): snake_case names. A certified workflow's needs are its
// inputs: the helper fills them in at workflow_start, and a start that leaves a required one empty is refused. kind says
// what the helper fills in: a target (a site, a service's project name, a device), an account (by its label), a project,
// a file or folder, a secret (a key's or password's NAME, never its value), or plain text.
export const NEED_KINDS = ['text', 'target', 'account', 'project', 'file', 'secret'] as const
export type NeedKind = (typeof NEED_KINDS)[number]
export const needSchema = z.object({
  name: z.string().min(1).max(ID_MAX).regex(/^[a-z][a-z0-9_]*$/, 'snake_case names'),
  required: z.boolean(),
  about: z.string().min(1).max(LINE_MAX),
  kind: z.enum(NEED_KINDS).optional()
}).strict()

export const recipeSchema = z.object({
  schema: z.literal(WORKFLOW_SCHEMA),
  id,
  title: z.string().min(1).max(TITLE_MAX),
  version: z.number().int().min(1),
  origin: originSchema,
  visibility: z.enum(['hidden', 'shown']),
  summary: z.string().min(1).max(SUMMARY_MAX),
  needs: z.array(needSchema).max(10).optional(),
  // What the helper hands back at the end, in plain words (a certified workflow's expected output).
  output: z.string().min(1).max(SUMMARY_MAX).optional(),
  // How a job is matched to it (clearWorkflowMatch): anyOf, words of which at least one must be in a job's focus before
  // it counts as a clear match (a title of everyday words, like "better", otherwise fits jobs it isn't for). Optional.
  match: z.object({ anyOf: z.array(z.string().min(2).max(40)).min(1).max(12) }).strict().optional(),
  start: id,
  nodes: z.array(nodeSchema).min(2).max(MAX_NODES),
  edges: z.array(edgeSchema).min(1).max(MAX_NODES * 5),
  changelog: z.array(z.object({ version: z.number().int().min(1), why: z.string().min(1).max(WHY_MAX) }).strict()).max(CHANGELOG_KEEP).optional()
}).strict()

export type Outcome = z.infer<typeof outcomeSchema>
export type Payload = z.infer<typeof payloadSchema>
export type WorkflowNode = z.infer<typeof nodeSchema>
export type WorkflowEdge = z.infer<typeof edgeSchema>
export type Recipe = z.infer<typeof recipeSchema>

// ---- Plain fronts ----

// Why a front text looks like code or jargon (null: it reads as plain words). The front is for people who don't
// program: technical words belong in the payload.
export function codeLooking(text: string): string | null {
  const t = String(text ?? '')
  if (/[`{}<>$|]/.test(t)) return 'it has code characters (backticks, braces, angle brackets, $ or |)'
  if (/[\\/]/.test(t)) return 'it has a slash (a path or a command)'
  if (/\b[A-Za-z]:[\\/]/.test(t)) return 'it has a drive letter'
  if (/\b(npm|npx|node|git|cd|ls|cat|grep|rm|mkdir|powershell|bash|cmd)\s+[-\w]/i.test(t)) return 'it reads like a command'
  if (/(^|\s)--?[a-z]/i.test(t)) return 'it has a command-line switch'
  if (/\b\w+_\w+\b/.test(t)) return 'it has a tool or variable name (an underscore)'
  if (/\b\w+\.(ts|tsx|js|mjs|json|md|css|html|exe|ps1|sh|py)\b/i.test(t)) return 'it names a file'
  if (/\b[A-Z]{2,}-\d{2,}\b/.test(t)) return 'it has a rule id (put rule ids in the technical part)'
  if (/\w\(\)|=>|==|&&/.test(t)) return 'it reads like code'
  return null
}

// A constraint line: MUST / MUST NOT / SHOULD / SHOULD NOT / MAY (optionally after "You"), and a negative one says why.
export function constraintProblem(c: string): string | null {
  const m = /^(?:You\s+)?(MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|NEVER)\b/.exec(c.trim())
  if (!m) return 'starts with MUST, MUST NOT, SHOULD, SHOULD NOT or MAY'
  if (/NOT|NEVER/.test(m[1]) && !/\b(because|since|as|so|or else|otherwise)\b/i.test(c)) return 'a negative constraint says why (because …)'
  return null
}

// ---- Generic: nothing of one person's in a certified workflow ----

// The public services a certified workflow may name by address (it may name a service, never someone's own site).
export const PUBLIC_SERVICE_HOSTS: readonly string[] = [
  'cloudflare.com', 'dash.cloudflare.com', 'developers.cloudflare.com', 'x.com', 'twitter.com', 'youtube.com', 'www.youtube.com', 'studio.youtube.com',
  'chatgpt.com', 'openai.com', 'help.openai.com', 'github.com', 'www.npmjs.com', 'developer.mozilla.org'
]
const KEYISH = /\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]+/
const HASHISH = /\b[0-9a-f]{32,}\b|(?<![\w/.-])[A-Za-z0-9+_-]{40,}={0,2}(?![\w/.-])/
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Why a recipe is not generic (empty: it is). Looks at every word a helper or a person is given (the fronts, summary,
// output, inputs and every technical part) for a local file path, a folder of one person's computer, an email address, a
// key-, token- or hash-looking value, a path into one project's own source, or a web address that is not a public
// service's. `extra`: more words that must not appear (tests/workflowCertified.test.mjs passes the owner's project names,
// domains and account labels, taken from the repo's own facts).
export function genericProblems(r: Pick<Recipe, 'title' | 'summary' | 'output' | 'needs' | 'nodes'>, extra: readonly string[] = []): string[] {
  const parts: [string, string][] = [['title', r.title], ['summary', r.summary]]
  if (r.output) parts.push(['output', r.output])
  for (const n of r.needs ?? []) parts.push([`input ${n.name}`, n.about])
  for (const n of r.nodes) {
    parts.push([`box ${n.id}`, [n.front.title, n.front.says, ...(n.outcomes ?? []).map((o) => o.label)].join('\n')])
    const p = n.payload
    parts.push([`box ${n.id} technical part`, [p.instructions, ...(p.commands ?? []), ...(p.refs ?? []), ...(p.constraints ?? []), p.troubleshooting ?? ''].join('\n')])
  }
  const words = extra.map((w) => String(w ?? '').trim()).filter((w) => w.length >= 3).map((w) => ({ w, re: new RegExp(`(^|[^\\w])${escapeRe(w)}([^\\w]|$)`, 'i') }))
  const out: string[] = []
  const say = (where: string, why: string) => { if (out.length < 20) out.push(`${where}: ${why}; make it an input the helper fills in`) }
  for (const [where, text] of parts) {
    if (/\b[A-Za-z]:[\\/]/.test(text)) say(where, 'it has a local file path (a drive letter)')
    if (/%(?:APPDATA|LOCALAPPDATA|USERPROFILE|HOMEPATH)%|[\\/](?:Users|home)[\\/][A-Za-z]/i.test(text)) say(where, 'it names a folder of one person’s computer')
    if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text)) say(where, 'it has an email address')
    if (KEYISH.test(text) || HASHISH.test(text)) say(where, 'it has something that looks like a key, token or hash')
    if (/(?:^|[\s`'"(])(?:src|scripts|tests|docs|resources|rust-shell|platform)\/[\w.-]/.test(text)) say(where, 'it points into one project’s own source files')
    for (const m of text.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) if (!PUBLIC_SERVICE_HOSTS.includes(m[1].toLowerCase())) say(where, `it has the address of a site that is not a public service (${m[1]})`)
    for (const { w, re } of words) if (re.test(text)) say(where, `it names “${w}”, which is one person’s own`)
  }
  return out
}

// ---- Inputs: what the helper fills in at workflow_start ----

export const INPUT_MAX = LINE_MAX
const KEY_NAME_RE = /^[A-Za-z][A-Za-z0-9_. -]{0,63}$/

// Problems with a start's inputs (empty: fine). Every name must be one the workflow declares; a value is at most
// INPUT_MAX characters and never looks like a key's value; a secret input is a key's or password's name. With `strict`
// (certified and user-made workflows) a required input left empty is refused; the owner's custom ones keep their needs
// as notes, as they always had.
export function inputProblems(r: Pick<Recipe, 'needs'>, inputs: Record<string, unknown> | undefined, strict: boolean): string[] {
  const needs = r.needs ?? []
  const given: Record<string, unknown> = inputs && typeof inputs === 'object' ? inputs : {}
  const out: string[] = []
  for (const [name, raw] of Object.entries(given)) {
    const need = needs.find((n) => n.name === name)
    if (!need) { out.push(`${name}: this workflow has no input by that name (its inputs: ${needs.map((n) => n.name).join(', ') || 'none'})`); continue }
    const v = raw == null ? '' : String(raw).trim()
    if (v.length > INPUT_MAX) out.push(`${name}: at most ${INPUT_MAX} characters`)
    if (KEYISH.test(v)) out.push(`${name}: that looks like a key’s value; give the name it is saved under instead, never the value`)
    else if (need.kind === 'secret' && v && !KEY_NAME_RE.test(v)) out.push(`${name}: give the name the key or password is saved under (key_list, password_list), never its value`)
  }
  if (strict) for (const n of needs) if (n.required && String(given[n.name] ?? '').trim() === '') out.push(`${n.name}: needed (${n.about})`)
  return out.slice(0, 12)
}

// Inputs as a run keeps them: the declared names only, trimmed, empty ones left out.
export function cleanInputs(r: Pick<Recipe, 'needs'>, inputs: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const n of r.needs ?? []) {
    const v = inputs?.[n.name]
    if (v != null && String(v).trim()) out[n.name] = String(v).trim().slice(0, INPUT_MAX)
  }
  return out
}

// ---- The graph ----

export const nodeOf = (r: Pick<Recipe, 'nodes'>, nodeId: string): WorkflowNode | undefined => r.nodes.find((n) => n.id === nodeId)
export const exitsOf = (r: Pick<Recipe, 'edges'>, nodeId: string): WorkflowEdge[] => r.edges.filter((e) => e.from === nodeId)
export const edgeKey = (e: Pick<WorkflowEdge, 'from' | 'to' | 'outcome'>): string => `${e.from}>${e.outcome ?? ''}>${e.to}`

// The arrows that go back to an earlier box (a retry), found by a walk from the start in the recipe's own order: an
// arrow to a box still on the walk's path. The same answer every time for the same recipe (the layout uses it too).
export function backEdges(r: Pick<Recipe, 'start' | 'nodes' | 'edges'>): Set<string> {
  const back = new Set<string>()
  const state = new Map<string, 1 | 2>() // 1: on the path, 2: finished
  const visit = (n: string): void => {
    state.set(n, 1)
    for (const e of exitsOf(r, n)) {
      const s = state.get(e.to)
      if (s === 1) back.add(edgeKey(e))
      else if (!s && nodeOf(r, e.to)) visit(e.to)
    }
    state.set(n, 2)
  }
  if (nodeOf(r, r.start)) visit(r.start)
  return back
}

export type CheckResult = { ok: true; recipe: Recipe } | { ok: false; problems: string[] }

const issuePath = (p: PropertyKey[]): string => p.map((x) => (typeof x === 'number' ? `[${x}]` : `.${String(x)}`)).join('').replace(/^\./, '')

// Is this a valid recipe? Every rule of the format, with each problem in one plain line.
export function checkRecipe(input: unknown): CheckResult {
  const parsed = recipeSchema.safeParse(input)
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.slice(0, 12).map((i) => `${issuePath(i.path) || 'recipe'}: ${i.message}`) }
  const r = parsed.data
  const problems: string[] = []
  const size = JSON.stringify(r).length
  if (size > RECIPE_MAX) problems.push(`the recipe is too big (${size} characters; at most ${RECIPE_MAX})`)
  const ids = new Set<string>()
  for (const n of r.nodes) {
    if (ids.has(n.id)) problems.push(`box ${n.id}: the id is used twice`)
    ids.add(n.id)
  }
  if (!ids.has(r.start)) problems.push(`start: there is no box ${r.start}`)
  else if (nodeOf(r, r.start)!.kind === 'end') problems.push('start: the first box cannot be an end')
  // Evani certified workflows are shown in the Workflows tab, locked and read-only (owner, 2026-11-14); "hidden" keeps
  // one of Evani's own off the list. A custom or user-made workflow is always shown.
  if (r.origin !== 'certified' && r.visibility !== 'shown') problems.push('visibility: a custom workflow is shown')
  // A certified workflow is generic (owner, 2026-11-15): it says what goes in and what comes out, and carries nothing of
  // one person's (no project, account, site of his, key or file path): those are its inputs.
  if (r.origin === 'certified') {
    if (!r.needs?.length) problems.push('needs: a certified workflow declares its inputs')
    if (!r.output) problems.push('output: a certified workflow says what it hands back')
    for (const p of genericProblems(r)) problems.push(p)
  }
  for (const [field, text] of [['title', r.title], ['summary', r.summary], ...(r.output ? [['output', r.output] as const] : [])] as const) {
    const why = codeLooking(text)
    if (why) problems.push(`${field}: front text must be plain words, but ${why}`)
  }
  for (const e of r.edges) {
    if (!ids.has(e.from)) problems.push(`arrow ${e.from} → ${e.to}: there is no box ${e.from}`)
    if (!ids.has(e.to)) problems.push(`arrow ${e.from} → ${e.to}: there is no box ${e.to}`)
    if (e.from === e.to) problems.push(`arrow ${e.from} → ${e.to}: an arrow cannot point to its own box`)
  }
  for (const n of r.nodes) {
    for (const [field, text] of [['title', n.front.title], ['says', n.front.says], ...(n.outcomes ?? []).map((o) => ['answer', o.label] as const)] as const) {
      const why = codeLooking(text)
      if (why) problems.push(`box ${n.id} ${field}: front text must be plain words, but ${why}`)
    }
    const payloadSize = JSON.stringify(n.payload).length
    if (payloadSize > PAYLOAD_MAX) problems.push(`box ${n.id}: its technical part is too long (${payloadSize} characters; at most ${PAYLOAD_MAX})`)
    for (const c of n.payload.constraints ?? []) {
      const why = constraintProblem(c)
      if (why) problems.push(`box ${n.id} constraint "${c.slice(0, 40)}…": ${why}`)
    }
    const exits = exitsOf(r, n.id)
    if (n.kind === 'end') {
      if (exits.length) problems.push(`box ${n.id}: an end has no arrows out`)
      if (n.outcomes) problems.push(`box ${n.id}: only a decision has answers`)
      if (n.handover) problems.push(`box ${n.id}: an end needs no go-ahead (put the handover on the step or arrow before it)`)
    } else if (n.kind === 'step') {
      if (n.outcomes) problems.push(`box ${n.id}: only a decision has answers`)
      if (exits.length !== 1) problems.push(`box ${n.id}: a step has exactly one arrow out (it has ${exits.length})`)
      else if (exits[0].outcome) problems.push(`box ${n.id}: a step’s arrow has no answer name`)
    } else {
      const outs = n.outcomes ?? []
      if (outs.length < 2) problems.push(`box ${n.id}: a decision names at least two answers`)
      if (!/\?\s*$/.test(n.front.says) && !/\?/.test(n.front.title)) problems.push(`box ${n.id}: a decision asks a question (end its words with ?)`)
      const keys = new Set<string>()
      for (const o of outs) {
        if (keys.has(o.key)) problems.push(`box ${n.id}: the answer ${o.key} is named twice`)
        keys.add(o.key)
        const n2 = exits.filter((e) => e.outcome === o.key).length
        if (n2 !== 1) problems.push(`box ${n.id}: the answer ${o.key} has ${n2} arrows (exactly one)`)
      }
      for (const e of exits) if (!e.outcome || !keys.has(e.outcome)) problems.push(`box ${n.id}: the arrow to ${e.to} needs one of its answers (${[...keys].join(', ')})`)
    }
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 20) }
  // Reachable from the start, and an end reachable from every box.
  const seen = new Set<string>([r.start])
  const queue = [r.start]
  while (queue.length) for (const e of exitsOf(r, queue.shift()!)) if (!seen.has(e.to)) { seen.add(e.to); queue.push(e.to) }
  for (const n of r.nodes) if (!seen.has(n.id)) problems.push(`box ${n.id}: it can’t be reached from the start`)
  const canEnd = new Set(r.nodes.filter((n) => n.kind === 'end').map((n) => n.id))
  for (let grew = true; grew; ) {
    grew = false
    for (const e of r.edges) if (canEnd.has(e.to) && !canEnd.has(e.from)) { canEnd.add(e.from); grew = true }
  }
  for (const n of r.nodes) if (!canEnd.has(n.id)) problems.push(`box ${n.id}: no path from it reaches an end`)
  if (!r.nodes.some((n) => n.kind === 'end')) problems.push('the recipe has no end')
  // Loops: only a few arrows back to an earlier box (bounded retries: the walker takes each at most RETRY_MAX times).
  // Every loop has a way out, because an end is reachable from each of its boxes (checked above), so some box in it is
  // a decision with another answer.
  const back = backEdges(r)
  if (back.size > MAX_BACK_EDGES) problems.push(`it has ${back.size} arrows back to earlier boxes (at most ${MAX_BACK_EDGES} retries)`)
  if (problems.length) return { ok: false, problems: problems.slice(0, 20) }
  return { ok: true, recipe: r }
}

// ---- Steps: "step 3 of 7" ----

// The most boxes (not counting the end) from `from` to an end, going forward only (retries not counted).
export function stepsLeft(r: Recipe, from: string, back: Set<string> = backEdges(r)): number {
  const memo = new Map<string, number>()
  const walk = (n: string, guard: Set<string>): number => {
    if (memo.has(n)) return memo.get(n)!
    const node = nodeOf(r, n)
    if (!node || node.kind === 'end' || guard.has(n)) return 0
    guard.add(n)
    let best = 0
    for (const e of exitsOf(r, n)) if (!back.has(edgeKey(e))) best = Math.max(best, walk(e.to, guard))
    guard.delete(n)
    memo.set(n, 1 + best)
    return 1 + best
  }
  return walk(from, new Set())
}

// ---- A run: where one helper is in one recipe ----

export type RunState = 'running' | 'fixing' | 'done' | 'fixed' | 'failed' | 'stopped'
// running: on a step; fixing: a step of a custom workflow failed and the helper is still finishing the work and
// correcting the recipe; done: reached an end (some steps may have been skipped as not applying to the job); fixed:
// reached an end after a failure ("finished after a fix", never shown as a plain success); failed: an Evani workflow
// failed and stopped there; stopped: left unfinished.

export interface RunEvent {
  node: string
  at: number
  // skipped: a step that doesn't apply to this job, passed over with its reason (note); no problem, no report.
  kind: 'start' | 'done' | 'skipped' | 'problem' | 'patched' | 'resumed' | 'end'
  decision?: string
  note?: string
}

export interface WorkflowRun {
  id: string
  recipeId: string
  recipeTitle: string
  origin: Origin
  versionAtStart: number
  version: number // the recipe version it follows now (a patch mid-run moves it on)
  projectId: string
  runId: string // the helper's authenticated run (never a tool argument)
  helper?: string // its title in Threads, for the run list
  state: RunState
  current: string | null // the box it is on (null once ended)
  stepNo: number // boxes reached so far, the current one included
  startedAt: number
  updatedAt: number
  endedAt?: number
  retries: Record<string, number> // per retry arrow: times taken
  inputs?: Record<string, string> // what the helper filled in at workflow_start (a key by its name, never its value)
  events: RunEvent[]
  problem?: { node: string; why: string; at: number; reported: 'support' | 'owner' | 'none'; patched?: boolean }
}

export const RUN_EVENTS_KEEP = 120
export const ACTIVE_STATES: ReadonlySet<RunState> = new Set(['running', 'fixing'])

export function startRun(r: Recipe, o: { id: string; projectId: string; runId: string; helper?: string; now: number; inputs?: Record<string, string> }): WorkflowRun {
  return {
    id: o.id, recipeId: r.id, recipeTitle: r.title, origin: r.origin, versionAtStart: r.version, version: r.version,
    projectId: o.projectId, runId: o.runId, ...(o.helper ? { helper: o.helper } : {}), state: 'running', current: r.start, stepNo: 1,
    startedAt: o.now, updatedAt: o.now, retries: {}, ...(o.inputs && Object.keys(o.inputs).length ? { inputs: o.inputs } : {}),
    events: [{ node: r.start, at: o.now, kind: 'start' }]
  }
}

export interface StepInput {
  step?: string // the box the helper says it finished (else: the one it is on)
  decision?: string // a decision's answer: its key or its label
  note?: string // what it did, one or two lines
  // This step doesn't apply to the job: why. It ends as skipped (not done, not a problem) and the run goes on along its
  // arrow. A step only: a decision is answered, never skipped.
  skipped?: string
}

export const SKIP_WHY_MIN = 8

export type StepResult =
  | { ok: true; run: WorkflowRun; node: WorkflowNode; ended: boolean; took?: string }
  | { ok: false; soft: true; why: string; run: WorkflowRun; code?: 'retries' }

const clip = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// One step done: record it (and the decision taken), move to the next box. Out of order, a missing or unknown answer,
// or a retry used up: a soft refusal that says where the helper is (nothing changes).
export function stepRun(r: Recipe, run: WorkflowRun, input: StepInput, now: number): StepResult {
  if (!run.current || !ACTIVE_STATES.has(run.state)) return { ok: false, soft: true, why: 'This workflow run has ended; start it again for new work.', run }
  const node = nodeOf(r, run.current)
  if (!node) return { ok: false, soft: true, why: `The box this run was on (${run.current}) is no longer in the workflow.`, run }
  const want = input.step ? clip(input.step, ID_MAX) : ''
  if (want && want !== node.id) {
    const named = nodeOf(r, want)
    return { ok: false, soft: true, why: `Not yet: you are on step ${run.stepNo} (${node.id}: “${node.front.title}”)${named ? `, not ${want}` : ''}. Finish it and call workflow_step for it first; steps go in order.`, run }
  }
  let edge: WorkflowEdge | undefined
  let took: string | undefined
  const skipWhy = input.skipped === undefined ? undefined : clip(input.skipped, WHY_MAX)
  if (skipWhy !== undefined) {
    if (node.kind !== 'step') return { ok: false, soft: true, why: `Step ${run.stepNo} is a decision (“${node.front.says}”): answer it with decision; only a step can be skipped.`, run }
    if (skipWhy.length < SKIP_WHY_MIN) return { ok: false, soft: true, why: 'Say in a plain sentence why this step doesn’t apply to this job (skipped).', run }
  }
  if (node.kind === 'decision') {
    const outs = node.outcomes ?? []
    const raw = clip(input.decision, 80).toLowerCase()
    const out = outs.find((o) => o.key.toLowerCase() === raw) ?? outs.find((o) => o.label.toLowerCase() === raw)
    if (!out) return { ok: false, soft: true, why: `Step ${run.stepNo} is a decision: “${node.front.says}” Give decision as one of: ${outs.map((o) => `${o.key} (${o.label})`).join(', ')}.`, run }
    edge = exitsOf(r, node.id).find((e) => e.outcome === out.key)
    took = out.key
  } else if (node.kind === 'step') edge = exitsOf(r, node.id)[0]
  if (!edge) return { ok: false, soft: true, why: `Step ${run.stepNo} has no way on; report a problem with workflow_report_problem.`, run }
  const key = edgeKey(edge)
  const isBack = backEdges(r).has(key)
  if (isBack && (run.retries[key] ?? 0) >= RETRY_MAX) {
    return { ok: false, soft: true, code: 'retries', why: `That goes back to “${nodeOf(r, edge.to)?.front.title}” again, and it has been tried ${RETRY_MAX} times already. Take another answer if one is true, or call workflow_report_problem with what keeps failing.`, run }
  }
  const next = nodeOf(r, edge.to)!
  const events: RunEvent[] = [...run.events, skipWhy !== undefined
    ? { node: node.id, at: now, kind: 'skipped' as const, note: skipWhy }
    : { node: node.id, at: now, kind: 'done' as const, ...(took ? { decision: took } : {}), ...(input.note ? { note: clip(input.note, 400) } : {}) }]
  const ended = next.kind === 'end'
  if (ended) events.push({ node: next.id, at: now, kind: 'end' })
  const out: WorkflowRun = {
    ...run,
    retries: isBack ? { ...run.retries, [key]: (run.retries[key] ?? 0) + 1 } : run.retries,
    current: ended ? null : next.id,
    stepNo: run.stepNo + 1,
    updatedAt: now,
    events: events.slice(-RUN_EVENTS_KEEP),
    ...(ended ? { state: run.problem || run.state === 'fixing' ? ('fixed' as const) : ('done' as const), endedAt: now } : { state: run.state })
  }
  return { ok: true, run: out, node: next, ended, ...(took ? { took } : {}) }
}

// A step failed. A certified workflow stops there (a support report goes through the error-report path); a custom or
// user-made one carries on ("fixing"): the helper still finishes the work and corrects the recipe.
export function failRun(run: WorkflowRun, why: string, now: number, reported: 'support' | 'owner' | 'none'): WorkflowRun {
  const node = run.current ?? run.events[run.events.length - 1]?.node ?? ''
  const reason = clip(why, WHY_MAX) || 'No reason given.'
  const certified = normalOrigin(run.origin) === 'certified'
  return {
    ...run,
    state: certified ? 'failed' : 'fixing',
    ...(certified ? { endedAt: now } : {}),
    updatedAt: now,
    problem: { node, why: reason, at: now, reported },
    events: [...run.events, { node, at: now, kind: 'problem' as const, note: reason }].slice(-RUN_EVENTS_KEEP)
  }
}

// ---- Dry run: every path reaches an end ----

export interface DryRun { ok: boolean; paths: number; longest: number; problems: string[]; reportPaths: number }

// Walk every answer of every decision with the real walker (retries taken until they are used up), and prove each path
// ends. Capped, so a big recipe can't make it run for long.
export function dryRun(r: Recipe, cap = 2000): DryRun {
  let paths = 0
  let reportPaths = 0 // paths whose retries ran out: the helper's way out is workflow_report_problem
  let longest = 0
  const problems: string[] = []
  const stack: WorkflowRun[] = [startRun(r, { id: 'dry', projectId: 'dry', runId: 'dry', now: 0 })]
  let steps = 0
  while (stack.length && paths < cap && problems.length < 5) {
    const run = stack.pop()!
    if (++steps > cap * 50) { problems.push('the walk took too long'); break }
    const node = run.current ? nodeOf(r, run.current) : undefined
    if (!node) { problems.push(`a path stopped at a missing box (${run.current})`); continue }
    const answers = node.kind === 'decision' ? (node.outcomes ?? []).map((o) => o.key) : [undefined]
    let moved = 0
    let usedUp = 0
    for (const a of answers) {
      const res = stepRun(r, run, { ...(a ? { decision: a } : {}) }, 0)
      if (!res.ok) { if (res.code === 'retries') usedUp++; continue } // a retry used up: that answer is closed on this path
      moved++
      if (res.ended) { paths++; longest = Math.max(longest, res.run.stepNo - 1) }
      else stack.push(res.run)
    }
    if (!moved && usedUp) { reportPaths++; paths++ } // its retries ran out: it ends with a reported problem
    else if (!moved) problems.push(`the path through ${run.events.filter((e) => e.kind !== 'start').map((e) => e.node).join(' → ')} can’t go on from ${node.id}`)
  }
  if (!paths && !problems.length) problems.push('no path reaches an end')
  return { ok: problems.length === 0 && paths > reportPaths, paths, longest, problems, reportPaths }
}

// ---- Patch: one box or arrow, with a reason ----

export const patchSchema = z.object({
  node: nodeSchema.optional(), // one box: replaced if its id exists, else added
  edges: z.array(edgeSchema).max(6).optional(), // arrows to set: each replaces the arrow with the same from (and answer)
  title: z.string().min(1).max(TITLE_MAX).optional(),
  summary: z.string().min(1).max(SUMMARY_MAX).optional()
}).strict()
export type RecipePatch = z.infer<typeof patchSchema>

export type PatchResult = { ok: true; recipe: Recipe; touched: string[] } | { ok: false; problems: string[] }

// Apply one change: a box (changed or new) and the arrows that connect it. Every changed arrow starts at the changed box
// or points to it, so a patch stays one box's change. The result is checked in full and dry-run; the version goes up
// and the changelog says why.
export function applyPatch(r: Recipe, patch: unknown, why: string, now = Date.now()): PatchResult {
  void now
  const p = patchSchema.safeParse(patch)
  if (!p.success) return { ok: false, problems: p.error.issues.slice(0, 6).map((i) => `${issuePath(i.path) || 'patch'}: ${i.message}`) }
  const reason = clip(why, WHY_MAX)
  if (reason.length < 8) return { ok: false, problems: ['give the reason for the change (why), in a plain sentence'] }
  const { node, edges = [], title, summary } = p.data
  if (!node && !edges.length && !title && !summary) return { ok: false, problems: ['the patch changes nothing'] }
  const touched = new Set<string>()
  let nodes = r.nodes
  let allEdges = r.edges
  if (node) {
    touched.add(node.id)
    const had = nodeOf(r, node.id)
    nodes = had ? r.nodes.map((n) => (n.id === node.id ? node : n)) : [...r.nodes, node]
    // A box whose kind or answers changed loses its old arrows out unless the patch sets them again.
    if (had && (had.kind !== node.kind || JSON.stringify(had.outcomes ?? []) !== JSON.stringify(node.outcomes ?? []))) allEdges = allEdges.filter((e) => e.from !== node.id)
  }
  for (const e of edges) {
    if (node && e.from !== node.id && e.to !== node.id) return { ok: false, problems: [`arrow ${e.from} → ${e.to}: a patch changes one box, so each arrow starts at ${node.id} or points to it`] }
    if (!node && edges.length > 1) return { ok: false, problems: ['without a box, a patch changes one arrow'] }
    touched.add(e.from)
    allEdges = [...allEdges.filter((x) => !(x.from === e.from && (x.outcome ?? '') === (e.outcome ?? ''))), e]
  }
  const next: Recipe = {
    ...r,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    nodes,
    edges: allEdges,
    version: r.version + 1,
    changelog: [...(r.changelog ?? []), { version: r.version + 1, why: reason }].slice(-CHANGELOG_KEEP)
  }
  const c = checkRecipe(next)
  if (!c.ok) return { ok: false, problems: c.problems }
  const d = dryRun(c.recipe)
  if (!d.ok) return { ok: false, problems: d.problems }
  return { ok: true, recipe: c.recipe, touched: [...touched] }
}

// ---- Words a helper gets ----

// One box as a helper receives it: the front, then the technical part. "Step 3 of 7" first.
export function stepText(r: Recipe, run: WorkflowRun, node: WorkflowNode): string {
  const total = run.stepNo - 1 + stepsLeft(r, node.id)
  const head = node.kind === 'end' ? `Workflow “${r.title}” (v${r.version}): finished at its end “${node.front.title}”.` : `Workflow “${r.title}” (v${r.version}): step ${run.stepNo} of about ${Math.max(run.stepNo, total)}.`
  const p = node.payload
  const lines = [head, '', `${node.front.title}: ${node.front.says}`]
  if (run.inputs && Object.keys(run.inputs).length) lines.push('', 'Your inputs (filled in at the start):', ...Object.entries(run.inputs).map(([k, v]) => `- ${k}: ${v}`))
  if (node.kind === 'decision') lines.push(`Your decision, with workflow_step decision: ${(node.outcomes ?? []).map((o) => `${o.key} (${o.label})`).join(' / ')}`)
  lines.push('', 'What to do:', p.instructions)
  if (p.commands?.length) lines.push('', 'Commands:', ...p.commands.map((c) => `- ${c}`))
  if (p.constraints?.length) lines.push('', 'Constraints:', ...p.constraints.map((c) => `- ${c}`))
  if (p.refs?.length) lines.push('', 'References:', ...p.refs.map((c) => `- ${c}`))
  if (p.troubleshooting) lines.push('', `If it goes wrong: ${p.troubleshooting}`)
  const go = [node.handover, ...exitsOf(r, node.id).map((e) => e.handover)].filter(Boolean)
  if (go.length && node.kind !== 'end') lines.push('', `The owner’s go-ahead is needed here (${[...new Set(go)].join(', ')}): ask for it only as the rule for that already says, with its usual card; the workflow itself raises none.`)
  if (node.kind !== 'end') lines.push('', `When it is done, call workflow_step with step: "${node.id}"${node.kind === 'decision' ? ' and your decision' : ''} and a short note.${node.kind === 'step' ? ` If this step doesn’t apply to this job (nothing in it to do here), call workflow_step with step: "${node.id}" and skipped: why; it ends as skipped and the workflow goes on.` : ''} If it applies but can’t be done, call workflow_report_problem.`)
  return lines.join('\n')
}

// A recipe's fronts only, as a plain outline (workflow_read without a step): what a person or the orchestrator reads.
export function outlineText(r: Recipe, o: { patches?: number; note?: string } = {}): string {
  const back = backEdges(r)
  const kind = r.origin === 'certified' ? 'Evani certified: locked and read-only, generic' : r.origin === 'user' ? 'Custom, made for this user' : 'Custom, the owner’s own'
  const lines = [`${r.title} (id ${r.id}, version ${r.version}, ${kind}${o.patches ? `, patched ${o.patches} time${o.patches === 1 ? '' : 's'}` : ''}${o.note ? `; ${o.note}` : ''})`, r.summary]
  if (r.needs?.length) {
    const strict = r.origin !== 'custom'
    lines.push('', strict ? 'Inputs: fill them in with workflow_start inputs { name: value } (a required one left empty is refused):' : 'Before you start, know:',
      ...r.needs.map((n) => `- ${n.name}${n.required ? '' : ' (optional)'}${n.kind && n.kind !== 'text' ? ` [${n.kind === 'secret' ? 'a secret: its saved name only, never its value' : n.kind}]` : ''}: ${n.about}`))
  }
  if (r.output) lines.push('', `What it hands back: ${r.output}`)
  lines.push('', 'Boxes (front side):')
  for (const n of r.nodes) {
    const exits = exitsOf(r, n.id).map((e) => `${e.outcome ? `${(n.outcomes ?? []).find((x) => x.key === e.outcome)?.label ?? e.outcome} → ` : '→ '}${e.to}${back.has(edgeKey(e)) ? ' (retry)' : ''}${e.handover ? ` (owner’s go-ahead: ${e.handover})` : ''}`)
    lines.push(`- ${n.id} [${n.kind}${n.type ? `, ${n.type}` : ''}] ${n.front.title}: ${n.front.says}${n.handover ? ` (owner’s go-ahead: ${n.handover})` : ''}${exits.length ? `  (${exits.join('; ')})` : ''}`)
  }
  lines.push('', 'A box’s technical part: workflow_read with step: "<box id>".')
  return lines.join('\n')
}

// ---- Which workflows fit a job (WORK-24) ----
// A helper is shown the workflows that fit its job at its first step (workflowCore.ts startNote). Plain word matching,
// no model call: the words of a workflow's title (worth 3 each) and summary and output (1 each) found in the job's brief
// and title. An adapted copy (this computer's own copy of a certified workflow, used in its place) is matched on its
// original's words too and ranks first on a tie. A hint only: the helper reads it and decides.

const FIT_STOP = new Set(('a an and are as at be by for from get gets give gives has have in into is it its of on or that the their them then '
  + 'there these this those to up was what when where which with without your yours you owner owners own each every one ones any all '
  + 'before after first next once only same such more most much very also just sure ready about other others '
  + 'evani app thing things work job jobs way ways new make makes made change changes check checks find version step steps '
  + 'helper helpers someone something people person').split(' '))

const fitStem = (w: string): string => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '').replace(/e$/, '') : w)

// The content words of a text, stemmed (merge, merged and merging are one word).
export function fitWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of String(text ?? '').toLowerCase().replace(/[’']s\b/g, '').split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || FIT_STOP.has(raw) || /^\d+$/.test(raw)) continue
    out.add(fitStem(raw))
  }
  return out
}

export interface FitCandidate { id: string; title: string; summary: string; output?: string; adaptedFrom?: { id: string; title: string }; anyOf?: readonly string[] }
export interface FitResult extends FitCandidate { score: number; titleHits: number }

export const FIT_MAX = 3

// The workflows that fit a job's words, best first (at most `max`). A fit needs two words of its title, or one with
// three more from its summary or output: one shared word alone ("email", "test") is not a fit.
export function fittingWorkflows(cands: readonly FitCandidate[], jobText: string, max = FIT_MAX): FitResult[] {
  const job = fitWords(jobText)
  if (!job.size) return []
  const out: FitResult[] = []
  for (const c of cands) {
    const title = fitWords(`${c.title.replace(/\((copy|adapted)\)/gi, '')} ${c.adaptedFrom?.title ?? ''}`)
    const rest = fitWords(`${c.summary} ${c.output ?? ''}`)
    for (const w of title) rest.delete(w)
    let titleHits = 0
    let restHits = 0
    for (const w of title) if (job.has(w)) titleHits++
    for (const w of rest) if (job.has(w)) restHits++
    if (titleHits >= 2 || (titleHits >= 1 && restHits >= 3)) out.push({ ...c, score: titleHits * 3 + restHits, titleHits })
  }
  // Best first; an adapted copy before anything with the same score (it is this computer's own version).
  return out.sort((a, b) => b.score - a.score || Number(!!b.adaptedFrom) - Number(!!a.adaptedFrom) || a.title.localeCompare(b.title)).slice(0, max)
}

// ---- A clear match, run straight away (WORK-24; the owner, 2026-11-29) ----
// When a job is handed to a helper (workerAccount.ts) or a helper plans first with no workflow named (workflowCore.ts
// startNote), the job's focus (its title and the start of its brief, never the whole long brief, where any word turns
// up by chance) is compared with every workflow. It is a clear match only when one workflow's title is in the focus (at
// least two title words: all of them, or two thirds of them and two words of its summary or output too) and no other
// workflow comes close (the best is ahead by at least one title word's worth, CLEAR_MARGIN). Nothing clear, two about
// equal, or the owner ruled workflows out: the job runs as normal ad-hoc work, and why is recorded.

export const FOCUS_CHARS = 600 // how much of the brief, after its title, the clear match reads
export const CLEAR_COVER = 2 / 3 // the share of a workflow's title words the focus must hold
export const CLEAR_MARGIN = 3 // how far ahead of the next one the best must be (one title word)
export const CLEAR_SUPPORT = 2 // with only part of its title: how many words of its summary or output the focus must hold too

export type MatchDecision = 'use' | 'none' | 'ambiguous' | 'ruled-out' | 'named'
export interface ClearMatch {
  decision: MatchDecision
  pick?: FitResult // 'use': the workflow to run
  rival?: FitResult // 'ambiguous': the one about as good
  named?: string // 'named': the id the brief already names
  why: string // plain words, for the record
}

// "No workflow", "without a workflow", "don't use a workflow", "Workflow: none": the owner (or the brief) rules them out.
const RULED_OUT = [
  /^[ \t>*_-]*workflow[ \t*_]*:[ \t]*(?:none|no|off|skip)\b/im,
  /\b(?:no|without(?: a| any| the)?|(?:do not|don[’']t|never|not) (?:use|run|follow)(?: a| any| the)?|skip(?: the| any)?)\s+(?:evani[ .]?)?workflows?\b(?!\s+(?:fits|matches|is|was|that))/i
]
export const workflowsRuledOut = (text: string): boolean => RULED_OUT.some((r) => r.test(String(text ?? '')))

// The part of a job the clear match reads: its title, then the start of its brief without the "Topic:" line.
export function jobFocus(title: string, brief: string): string {
  const body = String(brief ?? '').replace(/^[ \t]*topic[ \t]*:.*$/gim, '').replace(/\s+/g, ' ').trim()
  return `${String(title ?? '').trim()}\n${body.slice(0, FOCUS_CHARS)}`.trim()
}

// A workflow's title in quotes is the job talking about that workflow (a fault in it, a report from it), not asking for
// it: such a quote is left out of the focus, unless the words just before it ask to use it ("run the “…” workflow").
const QUOTED = /[“"‘]([^“”"‘’\n]{3,80})[”"’]/g
const ASKS_TO_USE = /\b(?:use|run|start|follow|through|with|via)(?:\s+(?:the|this|its|evani(?:[’']s)?|workflow))*\s*$/i
export function withoutQuotedTitles(focus: string, cands: readonly FitCandidate[]): string {
  const bare = (t: string) => t.replace(/\((copy|adapted)\)/gi, '').replace(/\s+/g, ' ').trim().toLowerCase()
  const titles = new Set(cands.flatMap((c) => [bare(c.title), ...(c.adaptedFrom ? [bare(c.adaptedFrom.title)] : [])]))
  return focus.replace(QUOTED, (all, inner: string, at: number) => (titles.has(bare(inner)) && !ASKS_TO_USE.test(focus.slice(Math.max(0, at - 40), at)) ? ' ' : all))
}

export function clearWorkflowMatch(cands: readonly FitCandidate[], job: { title?: string; brief?: string; named?: string }): ClearMatch {
  const brief = String(job.brief ?? '')
  if (job.named) return { decision: 'named', named: job.named, why: `the brief already names the workflow "${job.named}"` }
  if (workflowsRuledOut(`${job.title ?? ''}\n${brief}`)) return { decision: 'ruled-out', why: 'the brief rules workflows out' }
  const focus = withoutQuotedTitles(jobFocus(job.title ?? '', brief), cands)
  const fits = fittingWorkflows(cands, focus, cands.length || FIT_MAX)
  const clear = fits.filter((f) => {
    const words = fitWords(`${f.title.replace(/\((copy|adapted)\)/gi, '')} ${f.adaptedFrom?.title ?? ''}`).size
    // A workflow that names its key words (match.anyOf) is clear only when the job says one of them.
    if (f.anyOf?.length && !f.anyOf.some((w) => new RegExp(`\\b${escapeRe(w.trim())}`, 'i').test(focus))) return false
    return f.titleHits >= 2 && (f.titleHits >= words || (f.titleHits >= Math.ceil(words * CLEAR_COVER - 1e-9) && f.score - f.titleHits * 3 >= CLEAR_SUPPORT))
  })
  const best = clear[0]
  if (!best) return { decision: 'none', why: fits.length ? `only loose fits (${fits.slice(0, 3).map((f) => f.id).join(', ')}), none clear` : 'no workflow fits' }
  const next = fits.find((f) => f.id !== best.id && f.id !== best.adaptedFrom?.id && f.adaptedFrom?.id !== best.id)
  if (next && best.score - next.score < CLEAR_MARGIN) return { decision: 'ambiguous', pick: best, rival: next, why: `"${best.id}" and "${next.id}" fit about equally` }
  return { decision: 'use', pick: best, why: `"${best.title}" clearly fits (${best.titleHits} title words, score ${best.score}${next ? ` against ${next.score}` : ''})` }
}

// ---- What the Workflows tab is sent (workflow.ts workflows:view / workflows:recipe) ----

// Evani certified (origin "certified": built into the app, locked and read-only, changed only by an app update) and
// Custom (the owner's own, origin "custom", and the ones made for him, origin "user": built and kept up to date by the AI
// through the checked tools). A copy of a certified workflow is the preferred one (helpers use it) and its original is
// switched off for this user until he picks it again.
export interface WorkflowSummary {
  id: string
  title: string
  summary: string
  origin: Origin
  version: number
  output?: string
  inputs?: number // how many inputs it declares
  copyOf?: { id: string; title: string; version?: number; why?: string } // a user-made copy: what it was copied from, and why
  preferred?: boolean // a copy used instead of the certified workflow it was made from
  replacedBy?: { id: string; title: string } // a certified workflow switched off for this user: the copy used instead
  problems?: number // problems helpers reported with it on this computer (workflow_report_problem)
  patches: number
  steps: number
  updatedAt: number
  strip: StepType[] // the list row's strip of step shapes (workflowStatus.ts typeStrip)
  types: StepType[] // every step type it uses (the filter)
}
export interface WorkflowsView { workflows: WorkflowSummary[]; runs: import('./workflowStatus').RunShown[] }
export interface WorkflowRecipeView {
  recipe: Recipe
  patches: number
  kept: number[]
  certified: boolean
  copyOf?: { id: string; title: string; version: number; why?: string; certified?: boolean }
  replacedBy?: { id: string; title: string }
  preferred?: boolean
  fromProject?: boolean // added to Custom from a project's own workflows folder
  // Problems helpers reported with it on this computer, newest first (the step's plain title and why).
  problems?: { at: number; step: string; why: string }[]
}
