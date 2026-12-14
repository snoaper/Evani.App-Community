// "Keep the goal moving" (src/shared/keepGoalMoving.ts, docs/keep-goal-moving.md): which direct
// steps the orchestrator may take itself, past the delegation guard (orchestratorExecutionCore.ts).
// Deliberately narrow: the five thread repair tools on a thread that is stuck, and a .md note in
// its own memory folder. Everything else (code, commands, builds, publishing...) still goes to a
// worker, and each repair tool keeps its own refusals (threadRepairCore.ts). Pure: no Electron.

import path from 'node:path'
import type { AgentRun } from '../shared/types'
import { groupThreads } from '../shared/threadChain'
import { STUCK_WORK_TOOLS } from '../shared/keepGoalMoving'
import { researchFinished } from '../shared/researchDelivered'
import type { RepairFacts } from './threadRepairCore'
import { QUIET_MS } from '../shared/runStatus'
import { handedOverRun } from '../shared/carriedOn'

const OWN = 'mcp__vibedeck__'
// The label thread_archive gives (threadRepair.ts): thread_restore may undo the orchestrator's own archive.
export const ORCHESTRATOR_ARCHIVE_LABEL = 'Archived by the orchestrator'
// Own labels (promptGroups.ts childProgress) of a finished thread whose delivery still waits.
const UNCONFIRMED: ReadonlySet<string> = new Set(['delivery unconfirmed', 'partly delivered', 'waiting for other work', 'unfinished'])
const MEMORY_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit'])

export type StuckTool = (typeof STUCK_WORK_TOOLS)[number]
export type StuckWorkDecision = { allow: true; tool: string; threads: string[]; why: string } | { allow: false; why: string }

// The bare repair tool name, for the app's own canonical namespace only.
export function stuckToolOf(tool: string): StuckTool | null {
  if (!tool.startsWith(OWN)) return null
  const bare = tool.slice(OWN.length)
  return (STUCK_WORK_TOOLS as readonly string[]).includes(bare) ? (bare as StuckTool) : null
}

export const isMemoryTool = (tool: string): boolean => MEMORY_TOOLS.has(tool)

// The thread ids a repair call targets.
export function targetsOf(tool: StuckTool, input: unknown): string[] {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const raw = tool === 'thread_archive' ? (Array.isArray(i.ids) ? i.ids : []) : [i.id]
  return raw.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim())
}

// Why a thread counts as stuck (plain words), or null when it doesn't.
export function stuckReason(f: RepairFacts, id: string): string | null {
  const g = groupThreads([...f.runs]).find((x) => x.segments.some((s) => s.id === id))
  if (!g) return null
  const head = g.head as AgentRun
  if (g.segments.every((s) => (s as AgentRun).archived)) return null
  // A research helper whose report was saved is finished, whatever its session did afterwards.
  if (researchFinished(head)) return null
  const status = f.status.get(head.id)
  if (status?.status === 'needs-help') return 'it is in Pending action'
  const rec = head.recovery
  if (rec && rec.state !== 'recovered') return 'Evani.App asked you to check it'
  if (f.deliveryBlocked?.has(head.id) || f.reviewNotRun?.has(head.id)) return 'its delivery stage is blocked'
  if (status && UNCONFIRMED.has(status.own)) return `its delivery is ${status.own}`
  if (g.segments.some((s) => (s as AgentRun).plan?.milestones.some((m) => m.state === 'blocked'))) return 'a step is marked blocked'
  if (head.end?.kind === 'failed') return 'it ended failed'
  if (head.end?.kind === 'stopped' && head.end.by === 'orchestrator') return 'you stopped it'
  if (g.segments.some((s) => !s.endedAt && (s as AgentRun).help)) return 'it asked for help'
  return null
}

// thread_edit with nothing but `healthy` (owner's request, 2026-10-26): recording that a check found a
// quiet running thread healthy. Allowed on a thread of this project with a worker still running that
// has been quiet at least QUIET_MS (the row shows Quiet or Stuck), even before its help request: it
// changes nothing but that mark (threadRepairCore.ts decideEdit refuses healthy with any other field).
export function healthyOnly(tool: StuckTool, input: unknown): boolean {
  if (tool !== 'thread_edit' || !input || typeof input !== 'object') return false
  const keys = Object.keys(input as Record<string, unknown>).filter((k) => (input as Record<string, unknown>)[k] !== undefined)
  return keys.includes('healthy') && keys.every((k) => k === 'id' || k === 'healthy')
}
export function quietRunning(f: RepairFacts, id: string): boolean {
  const g = groupThreads([...f.runs]).find((x) => x.segments.some((s) => s.id === id))
  return !!g && g.segments.some((s) => !s.endedAt && !(s as AgentRun).archived && f.now - Math.max((s as AgentRun).lastAt ?? 0, s.startedAt ?? 0) >= QUIET_MS)
}

// Recording who carries on a helper that handed over (2026-11-10, B-R13): thread_edit with only `carried_on` or
// `healthy` on a thread whose run handed over (thread_fix_state isn't held by this guard). Its chain may read calm (its
// carrier is running), so it is never "stuck", yet the link is exactly the repair it needs. Nothing else is opened by it.
export function carryOnRecord(tool: StuckTool, input: unknown): boolean {
  if (tool !== 'thread_edit' || !input || typeof input !== 'object') return false
  const i = input as Record<string, unknown>
  const keys = Object.keys(i).filter((k) => i[k] !== undefined)
  return keys.some((k) => k === 'carried_on' || k === 'healthy') && keys.every((k) => k === 'id' || k === 'carried_on' || k === 'healthy')
}
export function handedOverTarget(f: RepairFacts, id: string): boolean {
  const r = f.runs.find((x) => x.id === id)
  return !!r && !r.archived && handedOverRun(r)
}

// thread_restore: only an archive the orchestrator made itself (undoing its own move).
function ownArchive(f: RepairFacts, id: string): boolean {
  const g = groupThreads([...f.runs]).find((x) => x.segments.some((s) => s.id === id))
  return !!g && g.segments.some((s) => (s as AgentRun).archived?.label === ORCHESTRATOR_ARCHIVE_LABEL && !(s as AgentRun).archived?.auto)
}

export function decideStuckRepair(f: RepairFacts, tool: StuckTool, input: unknown): StuckWorkDecision {
  const ids = targetsOf(tool, input)
  if (!ids.length) return { allow: false, why: 'no thread id' }
  const why: string[] = []
  for (const id of ids) {
    if (tool === 'thread_restore') {
      if (!ownArchive(f, id)) return { allow: false, why: `${id} was not archived by the orchestrator` }
      why.push(`${id}: undo the orchestrator's own archive`)
      continue
    }
    const r = stuckReason(f, id)
      ?? (healthyOnly(tool, input) && quietRunning(f, id) ? 'record a check that found a quiet running thread healthy' : null)
      ?? (carryOnRecord(tool, input) && handedOverTarget(f, id) ? 'record who carries on a helper that handed over' : null)
    if (!r) return { allow: false, why: `${id} is not stuck` }
    why.push(`${id}: ${r}`)
  }
  return { allow: true, tool, threads: ids, why: why.join('; ') }
}

// A .md note inside the orchestrator's own memory folder (nothing else, no other file type).
export function decideMemoryWrite(tool: string, input: unknown, memoryDir: string, cwd?: string): StuckWorkDecision {
  if (!isMemoryTool(tool)) return { allow: false, why: 'not a note' }
  const file = (input && typeof input === 'object' ? (input as Record<string, unknown>).file_path : undefined)
  if (typeof file !== 'string' || !file || file.includes('\0')) return { allow: false, why: 'no file' }
  const full = path.resolve(cwd || memoryDir, file)
  const rel = path.relative(path.resolve(memoryDir), full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { allow: false, why: 'outside its memory folder' }
  if (path.extname(full).toLowerCase() !== '.md') return { allow: false, why: 'not a .md note' }
  return { allow: true, tool, threads: [], why: `memory note ${rel}` }
}

// The whole decision: the Settings switch first, then a repair tool on a stuck thread or a note in
// its own memory folder. Anything else (or the switch off) is refused, exactly as before.
export async function decideStuckWork(o: { on: boolean; tool: string; input: unknown; memoryDir?: string; cwd?: string; facts: () => Promise<RepairFacts> }): Promise<StuckWorkDecision> {
  if (!o.on) return { allow: false, why: 'switched off' }
  const repair = stuckToolOf(o.tool)
  if (repair) return decideStuckRepair(await o.facts(), repair, o.input)
  if (isMemoryTool(o.tool) && o.memoryDir) return decideMemoryWrite(o.tool, o.input, o.memoryDir, o.cwd)
  return { allow: false, why: 'not a stuck-work step' }
}

// One audit line (logs/orchestrator-fixes.jsonl): when, which project, which tool, which threads, why.
export interface StuckWorkAudit {
  at: string
  projectId: string
  tool: string
  threads: string[]
  why: string
}
export const STUCK_AUDIT_FILE = 'orchestrator-fixes.jsonl'
export const stuckAuditPath = (dataDir: string): string => path.join(dataDir, 'logs', STUCK_AUDIT_FILE)
export const auditLine = (a: StuckWorkAudit): string => `${JSON.stringify({ ...a, why: a.why.slice(0, 400) })}\n`
