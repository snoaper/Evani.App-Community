// The parity report (Stage 6 T0): what each engine, as orchestrator and as helper, is given today against the
// one list (toolRegistry.ts). Pure: the listings come from tests/conformance/listings.mjs, which builds every
// engine's real tool list in a stand-in world (no model, no session), and scripts/tools-matrix.mjs writes the
// result to docs/spec/tool-matrix.md. tests/toolRegistry.test.mjs keeps that file up to date.
//
// For each tool the one list gives a role, an engine is:
//   present     listed, callable by that role, with the one definition (Codex's limits-in-words don't count)
//   different   listed and callable, but not the same: a plainer description, hidden fields, its own handler, an extra name
//   missing     not listed, or listed but refused when that role calls it
//   planned     designed in Stage 5/6, not built yet (missing on every engine)
//   beyond-role listed for a role the one list doesn't give it to (callable or refused)
// Electron-free and SDK-free.

import { TOOL_REGISTRY, forRole, presentationOf, servedTools, toolKey, type Role, type ToolServer, type ToolSpec } from './toolRegistry'

export type EngineId = 'claude' | 'codex' | 'local' | 'cloud'
export interface Column { engine: EngineId; role: Role }

export const ENGINE_LABEL: Readonly<Record<EngineId, string>> = { claude: 'Claude', codex: 'OpenAI (Codex)', local: 'Local models', cloud: 'Evani Cloud' }
export const COLUMNS: readonly Column[] = (['claude', 'codex', 'local', 'cloud'] as const).flatMap((engine) => (['orchestrator', 'helper'] as const).map((role) => ({ engine, role })))
export const columnLabel = (c: Column): string => `${ENGINE_LABEL[c.engine]} ${c.role}`
export const columnId = (c: Column): string => `${c.engine}-${c.role}`

export interface Definition { description: string; inputSchema: unknown }
export interface Observed extends Definition {
  server: ToolServer
  name: string
  refusedFor?: string // the role policy's refusal when this role calls it; absent: callable
  route?: 'shared' | 'own' // the one definition and handler, or an endpoint's own copy
}
export type Status = 'present' | 'different' | 'missing' | 'planned' | 'beyond-role'
export const STATUSES: readonly Status[] = ['present', 'different', 'missing', 'planned', 'beyond-role']
export interface Finding { key: string; status: Status; why: string[] }
export interface ColumnReport { column: Column; findings: Finding[]; counts: Record<Status, number>; unclassed: string[]; forRole: number }

export interface CompareOptions {
  // How the engine presents the one definition's input (Codex: each limit also in words, deviceMcpHttpCore.ts withLimitWords).
  presentSchema?: (reference: unknown) => unknown
  // Plainer words and hidden rare fields for weaker models (localToolSet.ts): a declared presentation.
  localPresentation?: boolean
}

/** A JSON text with sorted keys: two schemas are the same when these are equal. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}

const short = (s: string, n = 90): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const fieldsOf = (schema: unknown): string[] => Object.keys(((schema as { properties?: Record<string, unknown> } | null)?.properties) ?? {})
const propsOf = (schema: unknown): Record<string, Record<string, unknown>> => ((schema as { properties?: Record<string, Record<string, unknown>> } | null)?.properties) ?? {}

/** What differs between two input schemas, in a few words (descriptions aside): extra or missing fields, then keywords. */
export function schemaDiff(observed: unknown, reference: unknown): string[] {
  const out: string[] = []
  const a = (observed ?? {}) as Record<string, unknown>, b = (reference ?? {}) as Record<string, unknown>
  const lacks = fieldsOf(b).filter((f) => !fieldsOf(a).includes(f)), adds = fieldsOf(a).filter((f) => !fieldsOf(b).includes(f))
  if (lacks.length) out.push(`lacks ${lacks.join(', ')}`)
  if (adds.length) out.push(`adds ${adds.join(', ')}`)
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'properties' && k !== 'description' && stable(a[k]) !== stable(b[k]))) out.push(`${k} ${k in a ? stable(a[k]).slice(0, 30) : 'unset'} (one definition: ${k in b ? stable(b[k]).slice(0, 30) : 'unset'})`)
  const pa = propsOf(a), pb = propsOf(b)
  for (const f of fieldsOf(a).filter((x) => x in pb)) {
    const keys = [...new Set([...Object.keys(pa[f]), ...Object.keys(pb[f])])].filter((k) => k !== 'description' && stable(pa[f][k]) !== stable(pb[f][k]))
    if (keys.length) out.push(`${f}: ${keys.map((k) => (k in pa[f] && !(k in pb[f]) ? `${k} only here` : !(k in pa[f]) ? `no ${k}` : `${k} differs`)).join(', ')}`)
  }
  return out.length ? out : ['descriptions inside the input differ']
}

/** One engine and role against the one list. `reference`: the one definition of each tool (Claude's today), by key. */
export function compareColumn(column: Column, observed: readonly Observed[], reference: ReadonlyMap<string, Definition>, o: CompareOptions = {}): ColumnReport {
  // Built, and offered once its switch is on (each step ships in the shadow: section 8.1).
  const SWITCHED: Partial<Record<string, string>> = { 'orchestrator-direct': 'offered once tools.orchestratorDirect is on (T5)', capabilities: 'offered once tools.capabilities is on (T6)', reports: 'offered once tools.reports is on (T10)' }
  const present = o.presentSchema ?? ((r: unknown) => r)
  const seen = new Map(observed.map((t) => [toolKey(t), t]))
  const known = new Set(TOOL_REGISTRY.map(toolKey))
  const findings: Finding[] = []
  let wanted = 0
  for (const t of TOOL_REGISTRY) {
    if (t.native || t.class === 'lock' || t.aliasOf) continue
    const key = toolKey(t)
    // A tool of EVANI AI's own chat (SAFE-46: disk_scan) is no project engine's, in either role.
    const want = forRole(t, column.role) && t.offered !== 'evani-ai'
    if (want) wanted++
    if (t.planned) {
      if (want) findings.push({ key, status: 'planned', why: [`designed, not built yet (${t.planned})`] })
      continue
    }
    const obs = seen.get(key)
    const aliases = TOOL_REGISTRY.filter((a) => a.aliasOf === t.name && seen.has(toolKey(a))).map((a) => a.name)
    if (!obs) {
      if (want) findings.push({ key, status: 'missing', why: [aliases.length ? `offered only as ${aliases.join(', ')}` : SWITCHED[t.offered] ?? 'not offered'] })
      continue
    }
    if (!want) {
      findings.push({ key, status: 'beyond-role', why: [obs.refusedFor ? `listed for the ${column.role}, refused when called` : `listed and callable, though the one list keeps it for the ${column.role === 'helper' ? 'orchestrator' : 'helper'}`] })
      continue
    }
    if (obs.refusedFor) {
      findings.push({ key, status: 'missing', why: [`listed, but refused when called: “${short(obs.refusedFor, 70)}”`] })
      continue
    }
    const why: string[] = []
    const ref = reference.get(key)
    const look = presentationOf(t.name)
    if (!ref) why.push('no one definition to compare with')
    else {
      if (obs.description !== ref.description) why.push(o.localPresentation && look.plainDescription ? 'a plainer description (declared presentation)' : 'a different description')
      const shown = present(ref.inputSchema)
      if (stable(obs.inputSchema) !== stable(shown) && stable(obs.inputSchema) !== stable(ref.inputSchema)) {
        const hidden = fieldsOf(ref.inputSchema).filter((f) => !fieldsOf(obs.inputSchema).includes(f))
        why.push(o.localPresentation && hidden.length && hidden.every((f) => look.hideOptional.includes(f)) ? `hides optional ${hidden.join(', ')} (declared presentation)` : `its input differs: ${schemaDiff(obs.inputSchema, shown).slice(0, 3).join('; ')}`)
      }
    }
    if (obs.route === 'own') why.push('served by its endpoint’s own copy, not the one definition')
    if (aliases.length) why.push(`also offered as ${aliases.join(', ')} with its own description`)
    findings.push({ key, status: why.length ? 'different' : 'present', why })
  }
  const unclassed = observed.map(toolKey).filter((k) => !known.has(k)).sort()
  const counts = Object.fromEntries(STATUSES.map((s) => [s, findings.filter((f) => f.status === s).length])) as Record<Status, number>
  return { column, findings, counts, unclassed, forRole: wanted }
}

// ---- The report as Markdown (docs/spec/tool-matrix.md) ----

const MARK: Readonly<Record<Status, string>> = { present: '✓', different: '≈', missing: '✗', planned: '○', 'beyond-role': '+' }
const esc = (s: string): string => s.replace(/\|/g, '\\|')

export interface MatrixFacts {
  // How each engine finds its tools and the native tools it has (presentation per engine, section 2.9).
  engines: Readonly<Record<EngineId, { discovery: string; natives: string }>>
  // How the listings were made (one line).
  source: string
}

/** The parity report: the headline per engine and role, every gap and difference, the full table and the natives. */
export function renderMatrix(reports: readonly ColumnReport[], facts: MatrixFacts): string {
  const served = servedTools()
  const L: string[] = []
  L.push('# Tool matrix (generated)', '')
  L.push('Generated by `npm run tools:matrix` from the one tool list (`src/shared/toolRegistry.ts`) and what each engine is given today. Do not edit by hand: change the registry or the tools and run it again (`tests/toolRegistry.test.mjs` fails while this file is out of date).', '')
  L.push(`How the listings were made: ${facts.source}`, '')
  L.push(`The one list has ${served.length} Evani.App tools today, ${TOOL_REGISTRY.filter((t) => t.planned).length} designed and not built yet, ${TOOL_REGISTRY.filter((t) => t.native).length} of the engines' own tools (classed, not served by Evani.App) and ${TOOL_REGISTRY.filter((t) => t.class === 'lock').length} locks.`, '')
  L.push('## Headline: each engine and role against the one list', '')
  L.push('For the tools the one list gives that role (stage6-tools.md section 5: the orchestrator gets show, coordinate, outward and secret tools; helpers everything but the orchestrator\'s own). **present** = the one definition, callable; **different** = callable, but not the same; **missing** = not offered, or refused when that role calls it; **planned** = designed, not built yet; **beyond role** = offered to a role the one list doesn\'t give it to.', '')
  L.push('| Engine and role | for this role | present | different | missing | planned | beyond role |', '| --- | --- | --- | --- | --- | --- | --- |')
  for (const r of reports) L.push(`| ${columnLabel(r.column)} | ${r.forRole} | ${r.counts.present} | ${r.counts.different} | ${r.counts.missing} | ${r.counts.planned} | ${r.counts['beyond-role']} |`)
  L.push('')
  const unclassed = [...new Set(reports.flatMap((r) => r.unclassed))]
  L.push(unclassed.length ? `**Unclassed tools (not in the one list): ${unclassed.join(', ')}**` : 'Every tool any engine is given is in the one list.', '')
  L.push('## Every gap and difference, by engine and role', '')
  for (const r of reports) {
    L.push(`### ${columnLabel(r.column)}`, '')
    const list = r.findings.filter((f) => f.status !== 'present')
    if (!list.length) { L.push('Nothing missing or different.', ''); continue }
    for (const s of ['missing', 'different', 'beyond-role', 'planned'] as const) {
      const of = list.filter((f) => f.status === s)
      if (!of.length) continue
      // Group tools that share the same reason, so the list stays readable.
      const byWhy = new Map<string, string[]>()
      for (const f of of) { const w = f.why.join('; '); byWhy.set(w, [...(byWhy.get(w) ?? []), f.key]) }
      L.push(`- **${s === 'beyond-role' ? 'beyond role' : s}** (${of.length}):`)
      for (const [w, keys] of byWhy) L.push(`  - ${keys.join(', ')}: ${esc(w)}`)
    }
    L.push('')
  }
  L.push('## The full table', '')
  L.push(`${Object.entries(MARK).map(([s, m]) => `${m} ${s === 'beyond-role' ? 'beyond role' : s}`).join(' · ')} · blank: not this role's and not offered. O = orchestrator, H = helper.`, '')
  L.push(`| Tool | Class | Cards | Roles | ${reports.map((r) => `${ENGINE_LABEL[r.column.engine].split(' ')[0]} ${r.column.role === 'orchestrator' ? 'O' : 'H'}`).join(' | ')} |`)
  L.push(`| --- | --- | --- | --- | ${reports.map(() => '---').join(' | ')} |`)
  const rows: ToolSpec[] = TOOL_REGISTRY.filter((t) => !t.native && t.class !== 'lock' && !t.aliasOf)
  for (const t of rows) {
    const key = toolKey(t)
    const cells = reports.map((r) => { const f = r.findings.find((x) => x.key === key); return f ? MARK[f.status] : '' })
    L.push(`| ${esc(key)} | ${t.class} | ${t.cards.join(', ') || '—'} | ${t.roles.map((x) => (x === 'orchestrator' ? 'O' : 'H')).join('') || '—'} | ${cells.join(' | ')} |`)
  }
  L.push('')
  L.push('## Tool discovery and the engines\' own tools', '')
  L.push('| Engine | How it finds Evani.App\'s tools | Its own tools |', '| --- | --- | --- |')
  for (const [e, f] of Object.entries(facts.engines) as [EngineId, MatrixFacts['engines'][EngineId]][]) L.push(`| ${ENGINE_LABEL[e]} | ${esc(f.discovery)} | ${esc(f.natives)} |`)
  L.push('')
  L.push('Native tools by class (the same classes on every engine; section 2.2):', '')
  for (const cls of ['coordinate', 'show', 'exec', 'outward'] as const) {
    const n = TOOL_REGISTRY.filter((t) => t.native && t.class === cls)
    if (n.length) L.push(`- **${cls}**: ${n.map((t) => `${t.name} (${(t.native ?? []).join(', ')})`).join(', ')}`)
  }
  L.push('')
  const notes = TOOL_REGISTRY.filter((t) => t.note && !t.native)
  if (notes.length) {
    L.push('## Notes from the registry', '')
    for (const t of notes) L.push(`- **${esc(toolKey(t))}**: ${esc(t.note!)}`)
    L.push('')
  }
  return L.join('\n')
}
