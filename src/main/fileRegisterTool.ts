// The file register's three tools (WORK-23; src/shared/fileRegister.ts), for helpers, the orchestrator and the weekly
// clean-up reviewer, on each project's in-process `vibedeck` MCP server (orchestrator.ts projectVibedeckTools):
//
//   file_register_list     what is on the register: your own job's files by default; overdue ones; one project's
//   file_register_review   give entries a class (delete-now, expires with days, months or a preset, keep-for-good) and a
//                          purpose; done: true marks your end-of-job review done
//   file_register_add      put something your job made on the register that the automatic capture missed
//
// None of them deletes anything: delete-now only puts a thing on the 7-day waiting list once its job has ended, and
// deleting is Disk clean-up's own delete path. Who is asking comes from the transport (the step hook's agent id), never
// from the arguments: a helper sorts only its own job's files; the orchestrator its project's; the reviewer every
// overdue entry in every project. This file stays light (fileRegister.ts sets the desk) so orchestrator.ts can import it
// without an import cycle.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { createCallerMap, type HookInput } from './planCore'
import { EXPIRY_PRESETS } from '../shared/fileRegister'
import type { RegisterEntry } from '../shared/fileRegister'
import type { ReviewLine, Who } from './fileRegisterCore'

export const FILE_REGISTER_TOOL_NAMES = { list: 'file_register_list', review: 'file_register_review', add: 'file_register_add' } as const
export const FILE_REGISTER_TOOL_FULL_NAMES = Object.values(FILE_REGISTER_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

export interface RegisterToolDesk {
  // The asking agent as the register sees it (job, role), and the project folder it may look at (`project`: a name or
  // id, only for the orchestrator's own project and the reviewer's every project). A string: the refusal.
  who(projectId: string, agentId: string, project?: string): { who: Who; root: string; name: string } | string
  list(root: string, who: Who, f: { mine: boolean; overdue: boolean; status?: string; limit: number; offset: number }): { total: number; entries: RegisterEntry[] }
  review(root: string, who: Who, items: { path: string; class: string; days?: number; months?: number; preset?: string; purpose?: string }[], done: boolean): ReviewLine[]
  add(root: string, who: Who, path: string, purpose?: string): RegisterEntry | string
}

let desk: RegisterToolDesk | null = null
export const setRegisterToolDesk = (d: RegisterToolDesk | null): void => {
  desk = d
}

const callers = createCallerMap(400, FILE_REGISTER_TOOL_FULL_NAMES, true)
export function noteRegisterToolCaller(projectId: string, input: HookInput): void {
  callers.note(projectId, input)
}
const callerOf = (projectId: string, extra: unknown): string => {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const id = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return callers.who(projectId, id, undefined)
}

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v) }] })
const refuse = (why: string) => ({ content: [{ type: 'text' as const, text: why }], isError: true })
const iso = (t?: number) => (t ? new Date(t).toISOString() : undefined)

const entryOut = (e: RegisterEntry) => ({
  ...(e.lifetime ? { lifetime: e.lifetime } : {}),
  ...(e.ttlDays ? { daysAfterJob: e.ttlDays } : {}),
  ...(e.keepUntil ? { keepUntil: iso(e.keepUntil) } : {}),
  path: e.path, kind: e.kind, status: e.status, class: e.retention, ...(e.expiresAt ? { expires: iso(e.expiresAt) } : {}), ...(e.deleteOn ? { deleteOn: iso(e.deleteOn) } : {}),
  ...(e.purpose ? { purpose: e.purpose } : {}), ...(e.by ? { by: e.by } : {}), ...(e.job ? { job: e.job } : {}), ...(e.carriedFrom ? { carriedFrom: e.carriedFrom } : {}),
  made: iso(e.createdAt), via: e.via, ...(e.bytes !== undefined ? { bytes: e.bytes } : {}), ...(e.ignored ? { gitIgnored: true } : {}), ...(e.tracked ? { savedInGit: true } : {})
})

const PROJECT = z.string().min(1).max(200).optional().describe('Another project, by name: only the weekly clean-up reviewer (every project) or the orchestrator (its own project). Default: this project')
const CLASS_HELP = 'delete-now (throwaway: scratch, temp, test copies, logs nobody will read; waits 7 days on the waiting list after your job ends, then Disk clean-up deletes it), expires (kept for a while: give days, months or a preset), or keep-for-good (results, references, anything you are unsure of)'

export function fileRegisterTools(project: Pick<Project, 'id'>): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      FILE_REGISTER_TOOL_NAMES.list,
      'List the file register: every file and folder a job made in this project, with its class (unreviewed, delete-now, expires, keep-for-good), its status (open: its job is running; reviewed; missed-review; not-reviewed: there before the register; waiting-delete: on the 7-day waiting list), who made it and what it is for. Default: your own job\'s files (mine: true). overdue: true lists what nobody has sorted yet. Read-only.',
      {
        mine: z.boolean().optional().describe('Only your own job\'s files (default true for a helper; false lists the whole project)'),
        overdue: z.boolean().optional().describe('Only what nobody has sorted yet (missed-review and not-reviewed)'),
        status: z.enum(['open', 'reviewed', 'missed-review', 'not-reviewed', 'waiting-delete', 'not-a-job']).optional(),
        project: PROJECT,
        limit: z.number().int().min(1).max(500).optional().describe('Entries per page (default 100)'),
        offset: z.number().int().min(0).optional()
      },
      async (args, extra) => {
        if (!desk) return refuse('The file register is not available right now; carry on without it.')
        const w = desk.who(project.id, callerOf(project.id, extra), args.project)
        if (typeof w === 'string') return refuse(w)
        const mine = args.mine ?? (w.who.role === 'helper' && !args.overdue)
        const r = desk.list(w.root, w.who, { mine, overdue: !!args.overdue, ...(args.status ? { status: args.status } : {}), limit: args.limit ?? 100, offset: args.offset ?? 0 })
        return text({ project: w.name, you: { job: w.who.job, role: w.who.role }, total: r.total, entries: r.entries.map(entryOut), ...(r.total > (args.offset ?? 0) + r.entries.length ? { next: { offset: (args.offset ?? 0) + r.entries.length } } : {}) })
      },
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      FILE_REGISTER_TOOL_NAMES.review,
      `Sort entries on the file register: give each a class and, if you like, what it is for. Classes: ${CLASS_HELP}. Presets for expires: ${Object.keys(EXPIRY_PRESETS).join(', ')}. Paths as file_register_list gives them (or full paths). A helper sorts only its own job's files; files saved in git are kept for good by themselves. At the end of your job, sort every one of your files and call this with done: true (your end-of-job review, WORK-23); what you leave unsorted is marked missed-review and goes to the weekly clean-up. Nothing is deleted by this call.`,
      {
        items: z.array(z.object({
          path: z.string().min(1).max(1000),
          class: z.enum(['delete-now', 'expires', 'keep-for-good']),
          days: z.number().int().min(1).max(3650).optional(),
          months: z.number().int().min(1).max(120).optional(),
          preset: z.enum(Object.keys(EXPIRY_PRESETS) as [string, ...string[]]).optional(),
          purpose: z.string().min(1).max(200).optional().describe('What it is for, in a few plain words')
        })).max(500),
        done: z.boolean().optional().describe('true: your end-of-job review is done (call it last, with your last items or none)'),
        project: PROJECT
      },
      async (args, extra) => {
        if (!desk) return refuse('The file register is not available right now; carry on without it.')
        const w = desk.who(project.id, callerOf(project.id, extra), args.project)
        if (typeof w === 'string') return refuse(w)
        const lines = desk.review(w.root, w.who, args.items, !!args.done)
        const ok = lines.filter((l) => l.ok).length
        return text({ project: w.name, sorted: ok, refused: lines.length - ok, lines: lines.map((l) => ({ ...l, ...(l.expiresAt ? { expiresAt: iso(l.expiresAt) } : {}), ...(l.deleteOn ? { deleteOn: iso(l.deleteOn) } : {}) })), ...(args.done ? { done: true } : {}) })
      }
    ),
    tool(
      FILE_REGISTER_TOOL_NAMES.add,
      'Put something your job made on the file register when the automatic capture missed it (a file a script or program wrote, a folder in the work folder). It must be there, inside this project or its work folder, and not a link. Then sort it with file_register_review.',
      { path: z.string().min(1).max(1000), purpose: z.string().min(1).max(200).optional() },
      async (args, extra) => {
        if (!desk) return refuse('The file register is not available right now; carry on without it.')
        const w = desk.who(project.id, callerOf(project.id, extra))
        if (typeof w === 'string') return refuse(w)
        const r = desk.add(w.root, w.who, args.path, args.purpose)
        return typeof r === 'string' ? refuse(r) : text({ added: entryOut(r) })
      }
    )
  ]
}
