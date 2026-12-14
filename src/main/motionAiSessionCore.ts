// The Motion tab's own Motion AI as a project helper (motion.ts ensureAi). Pure: no Electron.
// tests/motionAiSession.test.mjs.
//
// It gets exactly what a worker in a session of its own gets, through the same code path: the
// project's options from orchestrator.ts orchestratorOptions, made a helper session by
// workerAccountCore.ts helperSessionOptions (every MCP server and `vibedeck` tool, the shell, file,
// browser and media tools, the hooks, the permission mode and the approval cards), and the rules every
// agent in the project gets (orchestrator.ts helperCoreText(project, 'every-agent'): the safety guide, the key rules...).
// A tool added for helpers and workers reaches the Motion AI by itself. On top of that:
//   - the Motion tab's own tools (its motion_ai server: motion_frame, motion_status, motion_add_picture
//     for its own motion), always allowed, as before;
//   - it starts in the motion's folder, with its project and the other registered projects as extra
//     folders;
//   - other projects are read-only unless the motion's own record (.motion/job.json: its project links
//     or its brief) says it is about that project;
//   - writes inside its motion folder keep the Motion rules (never .motion/, exports/ or hidden names)
//     and need no card, as before; everything else follows the project's normal approval rules.

import path from 'node:path'
import { writableRel, type MotionRecord } from './motionCore'

// Tools a project helper gets that the Motion AI deliberately doesn't, each with its reason. Empty: it
// gets every one (the parity test, tests/motionAiSession.test.mjs, fails on any other missing tool).
export const MOTION_AI_EXCLUDED_TOOLS: readonly { tool: string; why: string }[] = []

export interface MotionProjectRef {
  id: string
  name: string
  path: string
}

export interface MotionFolders {
  dir: string // the motion's folder: where it starts, writable under the Motion rules
  own: MotionProjectRef // the project the motion lives in
  others: { project: MotionProjectRef; writable: boolean }[] // the other registered projects
}

const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()

function inside(base: string, p: string): string | null {
  const rel = path.relative(path.resolve(base), path.resolve(base, p))
  if (rel === '') return ''
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The projects this motion is about, besides its own: those its record links (by id, name or folder),
// and those its brief names (a project name of 4 or more characters, as a whole word). Nothing recorded:
// none, so every other project stays read-only.
export function motionAboutProjects(record: MotionRecord, own: MotionProjectRef, projects: readonly MotionProjectRef[]): string[] {
  const out = new Set<string>()
  const links = (record.about ?? []).map((x) => x.trim()).filter(Boolean)
  const brief = record.brief ?? ''
  for (const p of projects) {
    if (p.id === own.id || norm(p.path) === norm(own.path)) continue
    const linked = links.some((l) => l === p.id || l.toLowerCase() === p.name.trim().toLowerCase() || (path.isAbsolute(l) && norm(l) === norm(p.path)))
    const name = p.name.trim()
    const named = name.length >= 4 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(name)}($|[^\\p{L}\\p{N}])`, 'iu').test(brief)
    if (linked || named) out.add(p.id)
  }
  return [...out]
}

export function motionFolders(dir: string, own: MotionProjectRef, projects: readonly MotionProjectRef[], record: MotionRecord): MotionFolders {
  const about = new Set(motionAboutProjects(record, own, projects))
  const seen = new Set([norm(own.path)])
  const others: MotionFolders['others'] = []
  for (const p of projects) {
    if (p.id === own.id || !p.path || seen.has(norm(p.path))) continue
    seen.add(norm(p.path))
    others.push({ project: p, writable: about.has(p.id) })
  }
  return { dir, own, others }
}

// Its folders: where it starts, then its project and the other registered projects (extra folders).
export const motionStartDir = (f: MotionFolders): string => f.dir
export const motionExtraDirs = (f: MotionFolders): string[] => [f.own.path, ...f.others.map((o) => o.project.path)]
// The other projects it may write (the folder lock lets these through for its session only).
export const motionWritableOthers = (f: MotionFolders): string[] => f.others.filter((o) => o.writable).map((o) => o.project.path)

const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const READS = new Set(['Read', 'Glob', 'Grep'])

const targetOf = (input: Record<string, unknown>, cwd: string): string => {
  const raw = typeof input?.file_path === 'string' ? input.file_path : typeof input?.notebook_path === 'string' ? input.notebook_path : ''
  return raw ? path.resolve(cwd, raw) : ''
}

// The registered project a path is in (the deepest one, when one sits inside another).
function projectAt(f: MotionFolders, p: string): { project: MotionProjectRef; writable: boolean; own: boolean } | null {
  let best: { project: MotionProjectRef; writable: boolean; own: boolean } | null = null
  let depth = -1
  for (const c of [{ project: f.own, writable: true, own: true }, ...f.others.map((o) => ({ ...o, own: false }))]) {
    if (inside(c.project.path, p) === null) continue
    const d = norm(c.project.path).length
    if (d > depth) {
      best = c
      depth = d
    }
  }
  return best
}

// Every step, checked first (the PreToolUse hook, in every permission mode, Bypass too): the Motion
// rules for its own folder, and other projects read-only unless the motion is about them. Anything
// else passes on to the project's normal rules (the hooks and cards every worker has).
export function motionHelperGuard(f: MotionFolders, tool: string, input: Record<string, unknown>): { ok: true } | { ok: false; reason: string } {
  if (!WRITES.has(tool)) return { ok: true }
  const p = targetOf(input ?? {}, f.dir)
  if (!p) return { ok: true }
  const inDir = inside(f.dir, p)
  if (inDir !== null) {
    if (inDir === '') return { ok: false, reason: 'Give a file inside the motion folder, like scene.js.' }
    const w = writableRel(inDir)
    return w.ok ? { ok: true } : { ok: false, reason: w.reason }
  }
  const at = projectAt(f, p)
  if (at && !at.own && !at.writable) {
    return { ok: false, reason: `${at.project.name} is another project: it is read-only for this motion, which isn't about it. Read it as much as you like; write only in this motion's own project.` }
  }
  return { ok: true }
}

// Steps that need no card, as before: saves inside its own motion folder (the guard has checked them)
// and reads in its own project. Everything else asks like any worker's step.
export function motionAutoAllow(f: MotionFolders, tool: string, input: Record<string, unknown>): boolean {
  if (READS.has(tool)) {
    const raw = typeof input?.file_path === 'string' ? input.file_path : typeof input?.path === 'string' ? input.path : ''
    return inside(f.own.path, raw ? path.resolve(f.dir, raw) : f.dir) !== null
  }
  if (!WRITES.has(tool)) return false
  const p = targetOf(input ?? {}, f.dir)
  const inDir = p ? inside(f.dir, p) : null
  return !!inDir && writableRel(inDir).ok
}

// What the Motion AI is told about its tools and folders, after its own prompt and before the rules
// every agent gets (orchestrator.ts helperCoreText).
export function motionFolderNote(f: MotionFolders): string {
  const writable = f.others.filter((o) => o.writable).map((o) => `${o.project.name} (${o.project.path})`)
  const readOnly = f.others.filter((o) => !o.writable).map((o) => o.project.name)
  return [
    'Your tools: the same ones every worker in this project has (shell, files, browser, media, Evani.App\'s own tools), with the same approval rules, plus your own motion_frame, motion_status and motion_add_picture for this motion. The project\'s mcp__vibedeck__motion_* tools act on whichever motion is on screen in the tab; for this motion use your own.',
    `Your folders: you start in this motion's folder (${f.dir}); write the film there (never .motion/ or exports/). Its project is ${f.own.name} (${f.own.path}).`,
    writable.length ? `This motion is about these other projects, so you may also write in them: ${writable.join('; ')}.` : '',
    readOnly.length ? `Other registered projects you can read but never change: ${readOnly.join(', ')}.` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

type Hooks = Record<string, unknown[]>
type CanUse = (tool: string, input: Record<string, unknown>, o: any) => Promise<any>

// The session: the helper session's options (helperSessionOptions over orchestratorOptions) with the
// Motion AI's own model, folder, prompt, tools and hooks (createGameAi's own options) added on top.
// Nothing of the helper's is taken away: its MCP servers, allowed and refused tools, hooks, permission
// mode, settings, plugins and environment all stay.
export function motionHelperOptions(
  base: Record<string, any>,
  own: Record<string, any>,
  o: { folders: MotionFolders; guard: (tool: string, input: Record<string, unknown>) => { ok: true } | { ok: false; reason: string }; autoAllow: (tool: string, input: Record<string, unknown>) => boolean }
): Record<string, any> {
  const hooks: Hooks = {}
  for (const [e, m] of Object.entries((base.hooks ?? {}) as Hooks)) hooks[e] = [...m]
  // Its own first: the pause gate, the Motion rules and the "doing" line; then everything a worker has.
  for (const [e, m] of Object.entries((own.hooks ?? {}) as Hooks)) hooks[e] = [...m, ...(hooks[e] ?? [])]
  const asked = base.canUseTool as CanUse | undefined
  const out: Record<string, any> = {
    ...base,
    model: own.model,
    cwd: motionStartDir(o.folders),
    additionalDirectories: [...new Set([...(own.additionalDirectories ?? []), ...motionExtraDirs(o.folders)])],
    systemPrompt: own.systemPrompt,
    allowedTools: [...new Set([...(base.allowedTools ?? []), ...(own.allowedTools ?? [])])],
    mcpServers: { ...(base.mcpServers ?? {}), ...(own.mcpServers ?? {}) },
    hooks,
    canUseTool: async (tool: string, input: Record<string, unknown>, opts: any) => {
      const g = o.guard(tool, input)
      if (!g.ok) return { behavior: 'deny', message: g.reason }
      if (o.autoAllow(tool, input) || !asked) return { behavior: 'allow', updatedInput: input }
      return asked(tool, input, opts)
    },
    includePartialMessages: own.includePartialMessages,
    persistSession: own.persistSession,
    abortController: own.abortController,
    env: { ...(base.env ?? {}), ...(own.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: own.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC } : {}) },
    settings: { ...(base.settings ?? {}), ...(Array.isArray(base.settings?.availableModels) && own.model ? { availableModels: [...new Set([...base.settings.availableModels, own.model])] } : {}) }
  }
  if (own.effort) out.effort = own.effort
  else delete out.effort
  if (own.resume) out.resume = own.resume
  if (!base.pathToClaudeCodeExecutable && own.pathToClaudeCodeExecutable) out.pathToClaudeCodeExecutable = own.pathToClaudeCodeExecutable
  // A worker's own: the full tool set (no `tools` list), its settings sources, MCP config and skills.
  for (const k of ['tools', 'settingSources', 'strictMcpConfig', 'skills']) if (!(k in base)) delete out[k]
  return out
}
