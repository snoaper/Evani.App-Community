// The Evani.dev tab's "Talk to the AI": one long-lived Claude Agent SDK session, straight from
// the strip to the model and back (no orchestrator, no queue, no worker, no thread).
//
//   - Streaming input: query() gets an async-iterable prompt (the channel below) and stays open
//     across turns, so every turn reuses the same session, the same process and a warm prompt cache.
//   - Cache-friendly: the system prompt is one constant string (AI_SYSTEM) and the game's context
//     (gameContext: paths, kit, look, effects, parameters, the live commands, the layout) is frozen
//     and sent once, at the start of the first message. Only per-turn messages carry volatile
//     numbers (fps, frame timings, what's on now). Each turn's usage, cache_read_input_tokens
//     included, goes to the log (log: logs/evani-dev-ai.jsonl and the console, "[evani-dev-ai]").
//   - Model and effort: exactly the toolbar picker's. A change mid-session is applied in place
//     before the next turn (setModel, applyFlagSettings effortLevel); if the SDK refuses, the
//     session restarts on the next turn with `resume` (same conversation, new model).
//   - Editing the game: Read/Glob/Grep inside the engine root, Edit/Write only inside the game's
//     folder (the live server rebuilds and swaps the game in by itself), and live_call for instant
//     tweaks through the tab's live bridge (the Look Lab's own connection). No shell.
//   - Keep-warm: while open and idle, a tiny ping 4 min after the cache was last used, so it never
//     goes cold (about 5 min). No pings on a 1-hour cache, and none after a ping that read nothing.
//     30 minutes unused: the session closes (no timers left). close() ends the stream, the process
//     and every timer; nothing runs while the panel is closed.
//
// No Electron here: src/main/evaniDev.ts wires it, tests drive it with a fake query().

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { DevChatLine } from '../shared/evaniDev'
import { LAB_COMMANDS, type LabReply, type LabSchema } from '../shared/evaniDevLab'
import { userContent } from '../shared/imageAttach'
import type { ImageAttachment } from '../shared/types'

export const AI_IDLE_CLOSE_MS = 30 * 60_000
export const AI_KEEP_WARM_MS = 4 * 60_000
export const AI_KEEP_LINES = 40
export const AI_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const
export const LIVE_SERVER = 'evani_live'
export const LIVE_TOOL = `mcp__${LIVE_SERVER}__live_call`
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep'])
const WRITE_TOOLS = new Set(['Edit', 'Write'])
// Claude Code's other tools, refused by name as well (`tools` already leaves them out).
export const AI_OTHER_TOOLS = [
  'Bash', 'PowerShell', 'MultiEdit', 'NotebookEdit', 'LS', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'TodoWrite', 'Skill',
  'AskUserQuestion', 'ToolSearch', 'KillShell', 'BashOutput', 'ExitPlanMode', 'SlashCommand', 'Monitor'
]
// Never written (build output, dependencies, the engine's and Evani.App's own state).
const BLOCKED_DIRS = new Set(['node_modules', 'target', '.git', 'dist', '.evani', '.vibedeck'])
export const PING_TEXT = 'Evani.App keep-warm check. Reply with just: ok. Use no tools.'
export const CLAUDE_ONLY_NOTE = 'Claude only for now: this project runs on another provider, so messages go to its orchestrator as before.'

// One constant string: never a timestamp, number or anything that changes (the cache keys on it).
export const AI_SYSTEM = `You are the AI in Evani.App's Evani.dev tab. The user is watching their game run live and talks to you straight from the tab, so be fast and brief.

Two ways to change the game:
1. live_call (instant, no rebuild): parameters (param.set), effects (effect.toggle), quality tiers (tier.set), shader slots (slot.set), curves (curve.set), snapshots, undo and redo (history.undo / history.redo). Prefer it whenever a parameter, effect, slot or curve already covers the request. Every change lands in the live history and can be undone.
2. Editing source files with Edit or Write, only inside the game folder named in <game>, when the code itself has to change. The live server notices the change, rebuilds and swaps the new build into the running game by itself; never ask the user to rebuild, reload or restart anything.

Rules:
- Read only what you need. You can read anywhere in the engine folder, but only write inside the game folder. There is no shell.
- The first message starts with <game>: the game's fixed context. Each message starts with <now>: the live numbers at that moment (fps, frame times, tier, what's on). Use them; don't repeat them back.
- The user isn't a programmer. Reply in one or two plain sentences: what you changed and what they'll see. No code, file names or tool names unless they ask.
- If a request is unclear, make the most likely small change and say what you did; they can ask for more or for an undo.`

// ---- Which way "Talk to the AI" goes ----

// Direct only for a project on Claude: one whose chat or workers run on another provider (an
// OpenAI account, a model provider of your own) keeps the orchestrator route, with a plain note.
export function aiModeOf(project: { workerAccount?: string; chatAccount?: string; chatProvider?: string } | null | undefined): { mode: 'direct' } | { mode: 'orchestrator'; note: string } {
  if (project && (project.workerAccount || project.chatAccount || project.chatProvider)) return { mode: 'orchestrator', note: CLAUDE_ONLY_NOTE }
  return { mode: 'direct' }
}

// ---- Where it may read and write ----

export interface AiPlace {
  root: string // the engine root: readable
  gameDir: string // the game's own folder: writable
  game: string | null // "apps/kart-racer"
}

// The game's folder: the engine target's game ("apps/<name>"), else apps/<schema game> when it
// exists, else the engine root itself.
export function gameDirOf(root: string, game: string | null, schemaGame: string | null | undefined, exists: (p: string) => boolean): { gameDir: string; game: string | null } {
  if (game) return { gameDir: path.join(root, ...game.split('/')), game }
  if (schemaGame && /^[A-Za-z0-9_-]{1,80}$/.test(schemaGame) && exists(path.join(root, 'apps', schemaGame))) return { gameDir: path.join(root, 'apps', schemaGame), game: `apps/${schemaGame}` }
  return { gameDir: root, game: null }
}

function within(base: string, p: string): string | null {
  const abs = path.resolve(base, p)
  const rel = path.relative(path.resolve(base), abs)
  if (rel === '') return ''
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

const secret = (relToRoot: string): boolean => {
  const r = relToRoot.toLowerCase()
  if (r === '.evani/live/session.json') return true
  const base = r.split('/').pop() ?? ''
  return /^\.env(\..*)?$/.test(base)
}

// The path a tool call touches, resolved against the session's cwd (the game folder).
function toolPath(tool: string, input: Record<string, unknown>, cwd: string): string {
  if (tool === 'Glob') {
    const pattern = typeof input.pattern === 'string' ? input.pattern : ''
    if (typeof input.path === 'string' && input.path) return path.resolve(cwd, input.path)
    // An absolute pattern: its folder part before the first wildcard.
    if (path.isAbsolute(pattern)) return path.resolve(pattern.split(/[*?[{]/)[0] || cwd)
    return cwd
  }
  if (tool === 'Grep') return typeof input.path === 'string' && input.path ? path.resolve(cwd, input.path) : cwd
  return typeof input.file_path === 'string' ? path.resolve(cwd, input.file_path) : ''
}

// Every tool call, checked (the PreToolUse hook runs it in every permission mode, canUseTool too).
export function checkAiTool(place: AiPlace, tool: string, input: Record<string, unknown>, pinging = false): { ok: true } | { ok: false; reason: string } {
  if (pinging) return { ok: false, reason: 'A keep-warm check uses no tools.' }
  if (tool === LIVE_TOOL) return { ok: true }
  if (!READ_TOOLS.has(tool) && !WRITE_TOOLS.has(tool)) return { ok: false, reason: `${tool} isn’t available here: use live_call, Read, Glob, Grep, Edit or Write.` }
  const p = toolPath(tool, input ?? {}, place.gameDir)
  if (!p) return { ok: false, reason: 'No file path given.' }
  const inRoot = within(place.root, p)
  if (inRoot === null) return { ok: false, reason: 'Only files inside the engine folder can be read.' }
  if (secret(inRoot)) return { ok: false, reason: 'That file holds secrets and is never read or written here.' }
  if (READ_TOOLS.has(tool)) return { ok: true }
  const inGame = within(place.gameDir, p)
  if (inGame === null || inGame === '') return { ok: false, reason: `Only files inside the game folder (${place.game ?? 'the engine folder'}) can be changed.` }
  if (inGame.split('/').some((seg) => BLOCKED_DIRS.has(seg.toLowerCase()))) return { ok: false, reason: 'Build output, dependencies and the engine’s own state are never changed here.' }
  return { ok: true }
}

// ---- The game's context: frozen once, byte-stable ----

export interface GameContextInput {
  place: AiPlace
  schema: LabSchema | null
  layout: string[] // the game folder, relative paths (folders end with /), sorted
  liveApi: string[] // the live API's command headings (LIVE_API.md 6.x)
}

const sorted = <T extends { name: string }>(xs: readonly T[] | undefined): T[] => [...(xs ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
const one = (s: unknown, n = 160): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const num = (x: unknown): string => (typeof x === 'number' && Number.isFinite(x) ? String(x) : '')

export function gameContext(c: GameContextInput): string {
  const s = c.schema
  const out: string[] = ['<game>']
  out.push(`Engine folder (read): ${c.place.root}`)
  out.push(`Game folder (edit here): ${c.place.gameDir}${c.place.game ? ` (${c.place.game})` : ''}`)
  if (s) {
    out.push(`Game: ${one(s.game, 80)} · protocol ${one(s.protocol, 40)} · schema ${one(s.schema_version, 40)}`)
    out.push(`Kit: ${one(s.build?.kit ?? 'none', 80)} · Look: ${one(s.build?.look ?? 'none', 80)}`)
    out.push(`Modules: ${[...(s.build?.modules ?? [])].map((m) => one(m, 60)).sort().join(', ') || 'none'}`)
    out.push('', 'Effects (name: cost points):')
    for (const e of sorted(s.effects)) out.push(`- ${one(e.name, 80)}: ${num(e.cost_points)}${e.passes?.length ? ` (passes ${[...e.passes].sort().join(', ')})` : ''}`)
    out.push('', 'Parameters (name: type, range, step, default, unit; description):')
    for (const p of sorted(s.params)) {
      const range = p.min != null || p.max != null ? ` ${num(p.min)}..${num(p.max)}` : ''
      const opts = p.options?.length ? ` options ${p.options.map((o) => one(o, 40)).join('|')}` : ''
      out.push(`- ${one(p.name, 100)}: ${p.type}${range}${p.step != null ? ` step ${num(p.step)}` : ''}${p.default !== undefined ? ` default ${one(JSON.stringify(p.default), 60)}` : ''}${opts}${p.unit ? ` ${one(p.unit, 20)}` : ''}${p.desc ? `; ${one(p.desc)}` : ''}`)
    }
    if (s.slots?.length) {
      out.push('', 'Shader slots (name: language, signature; description):')
      for (const x of sorted(s.slots)) out.push(`- ${one(x.name, 80)}: ${x.lang}, ${one(x.signature, 200)}${x.desc ? `; ${one(x.desc)}` : ''}`)
    }
    if (s.curves?.length) {
      out.push('', 'Curves (name: x range, y range, max points; description):')
      for (const x of sorted(s.curves)) out.push(`- ${one(x.name, 80)}: x ${num(x.x?.min)}..${num(x.x?.max)}, y ${num(x.y?.min)}..${num(x.y?.max)}, ${num(x.max_points)} points${x.desc ? `; ${one(x.desc)}` : ''}`)
    }
    const pts = s.tiers?.points ?? {}
    out.push('', `Tiers: ${[...(s.tiers?.available ?? [])].join(', ') || 'none'}${Object.keys(pts).length ? ` (budget points ${Object.keys(pts).sort().map((k) => `${k} ${num(pts[k])}`).join(', ')})` : ''}`)
  } else out.push('The live game hadn’t answered when this started: use live_call schema.get for its parameters.')
  out.push('', `Live commands (live_call cmd): ${LAB_COMMANDS.join(', ')}.`)
  if (c.liveApi.length) out.push('From docs/LIVE_API.md (read section 6 there for a command’s exact params):', ...c.liveApi.map((l) => `- ${l}`))
  out.push('', `Game folder layout (${c.layout.length} entries):`, ...c.layout.map((l) => `- ${l}`))
  out.push('</game>')
  return out.join('\n')
}

// The game folder, depth 3, at most 150 entries, sorted (no build output, dependencies or state).
export function listLayout(dir: string, depth = 3, max = 150): string[] {
  const out: string[] = []
  const walk = (abs: string, rel: string, d: number) => {
    if (d > depth || out.length >= max) return
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of names) {
      if (out.length >= max) return
      if (BLOCKED_DIRS.has(e.name.toLowerCase()) || e.name.startsWith('.evani-') || e.name === '.env' || e.name.startsWith('.env.')) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        out.push(`${r}/`)
        walk(path.join(abs, e.name), r, d + 1)
      } else out.push(r)
    }
  }
  walk(dir, '', 1)
  return out
}

// The live API's command headings ("param.set (mutating, batched, atomic, clamped)").
export function liveApiHeadings(root: string): string[] {
  try {
    const text = fs.readFileSync(path.join(root, 'docs', 'LIVE_API.md'), 'utf8')
    return text
      .split(/\r?\n/)
      .map((l) => /^### 6\.\d+ `([a-z._]+)`\s*(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => `${m[1]}${m[2] ? ` ${one(m[2], 120)}` : ''}`)
      .slice(0, 60)
  } catch {
    return []
  }
}

// What changes from moment to moment: only in each turn's own message, never in the prefix.
export function nowLine(o: { telemetry?: { fps?: number; tier?: string; frame_ms?: { avg?: number }; cpu_ms?: { avg?: number }; gpu_ms?: { avg_total?: number } | null; budget?: { used?: number; limit?: number } } | null; effectsOn?: string[]; focus?: string | null; up?: boolean }): string {
  const t = o.telemetry
  const parts: string[] = []
  if (!o.up) parts.push('the game isn’t connected right now (live_call starts it)')
  if (t) {
    if (typeof t.fps === 'number') parts.push(`fps ${Math.round(t.fps)}`)
    if (typeof t.frame_ms?.avg === 'number') parts.push(`frame ${t.frame_ms.avg.toFixed(1)} ms`)
    if (typeof t.cpu_ms?.avg === 'number') parts.push(`cpu ${t.cpu_ms.avg.toFixed(1)} ms`)
    if (typeof t.gpu_ms?.avg_total === 'number') parts.push(`gpu ${t.gpu_ms.avg_total.toFixed(1)} ms`)
    if (t.tier) parts.push(`tier ${one(t.tier, 30)}`)
    if (typeof t.budget?.used === 'number') parts.push(`budget ${t.budget.used}/${t.budget.limit ?? '?'}`)
  }
  if (o.effectsOn) parts.push(`effects on: ${o.effectsOn.length ? [...o.effectsOn].sort().join(', ') : 'none'}`)
  if (o.focus) parts.push(`showing the asset ${one(o.focus, 80)} on its own (the request is about it only)`)
  return `<now>${parts.join(' · ') || 'no live numbers yet'}</now>`
}

export const hashOf = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16)

// ---- The session ----

export interface AiRun {
  model: string
  effort?: string
}
const sameRun = (a: AiRun | null, b: AiRun | null): boolean => !!a && !!b && a.model === b.model && (a.effort ?? '') === (b.effort ?? '')

// What query() hands back, as far as this file uses it (the SDK's Query, or a test's fake).
export interface AiQuery extends AsyncIterable<any> {
  close(): void
  setModel?(model?: string): Promise<void>
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>
  interrupt?(): Promise<void> // Stop: ends the running turn, the session stays (the Motion tab)
}

export interface AiOwned {
  output(message?: { type?: string }): void
  waitingWhen?(fn: () => boolean): void
  onStop?(fn: () => void | Promise<void>): void
  end(): void
}

export interface AiTurnLog {
  turn: number
  kind: 'user' | 'ping'
  session: string | null
  model: string
  effort: string | null
  ms: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cache1h: number
  costUsd: number
  ok: boolean
  systemHash: string
  prefixHash: string
  applied?: 'in-place' | 'restart' // how a picker change was honoured before this turn
}

export interface GameAiDeps {
  query: (args: { prompt: AsyncIterable<any>; options: any }) => AiQuery
  place: AiPlace
  env: Record<string, string>
  claudePath?: string
  prefix: () => string // the game's context, asked once (at the first turn) and frozen
  nowLine: () => string // the per-turn <now> line
  live?: (cmd: string, params: Record<string, unknown>, note: string) => Promise<LabReply> // Evani.dev's live bridge
  // ---- Another tab's own session (the Motion tab, motion.ts); left out, Evani.dev's as before ----
  system?: string // the system prompt instead of AI_SYSTEM (one constant string too)
  tools?: readonly string[] // the built-in tools instead of AI_TOOLS
  mcp?: { name: string; tools: readonly string[]; server: () => any } // its own MCP server instead of live_call
  guard?: (tool: string, input: Record<string, unknown>) => { ok: true } | { ok: false; reason: string } // instead of checkAiTool
  describe?: (tool: string, input: any) => string | null // the "doing" line for a step
  // The final session options from its own (asked at every start): the Motion tab makes its AI a project
  // helper with a worker's tools and approval rules this way (motionAiSessionCore.ts motionHelperOptions).
  shape?: (options: Record<string, unknown>) => Record<string, unknown>
  // After an Edit or Write in the writable folder. A string (or a promise of one) it gives back is
  // told to the model right after that step (the Motion tab: whether the new version loaded).
  onWrite?: (rel: string, tool: string) => void | string | null | Promise<string | null | void>
  doneTag?: (edited: string[]) => string // the reply's tag after a turn that changed files
  // Steering: a message sent while a turn runs goes into that turn at its next step (priority
  // "next", the way the project chat steers, chat.ts) instead of waiting for the turn to end.
  steer?: boolean
  onUse?: (why: 'turn' | 'live') => void // engine activity (evaniDev.ts: idle.use, start it if it stopped)
  preTool?: () => object // Restart & update pausing: refuse the step (pauseGate.preTool)
  // Not asked of the pause gate directly (no Electron here): evaniDev.ts passes
  // pauseGate.blocked('gameAi') as `gate`, asked before the process starts and before every
  // turn and ping, and pauseGate.track('gameAi') as `track`, so a pause waits for a reply
  // that's coming instead of cutting it off.
  gate?: () => string | null // why nothing may start now (Restart & update pausing), or null
  track?: () => { busy(on: boolean): void; end(): void } | null
  own?: (options: any) => AiOwned | null
  log?: (entry: AiTurnLog) => void
  onChange?: () => void
  clock?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  newId?: () => string
  // The chat to start from (the Motion tab: the motion's own chat, kept when you open another
  // motion and come back). With a sessionId the next message resumes that conversation (its
  // context was sent then); if the resume fails, the conversation starts fresh and the lines stay.
  seed?: { lines?: DevChatLine[]; sessionId?: string | null }
}

interface Turn {
  kind: 'user' | 'ping'
  text: string
  images?: ImageAttachment[]
  run: AiRun
  line?: DevChatLine
  partial?: boolean
  sep?: boolean
  started?: number
  applied?: 'in-place' | 'restart'
  edited: Set<string>
  uuid?: string // the message's id, so a result's user_message_uuids says it was taken in
  steered?: boolean // sent while another turn ran (steer mode)
  retried?: boolean // already sent again in a fresh conversation (the kept one was gone)
}

// An async-iterable queue: the prompt query() reads from for as long as the session lives.
function channel() {
  const items: any[] = []
  let wake: ((r: IteratorResult<any>) => void) | null = null
  let done = false
  return {
    push(m: any) {
      if (done) return
      if (wake) {
        const w = wake
        wake = null
        w({ value: m, done: false })
      } else items.push(m)
    },
    end() {
      done = true
      items.length = 0
      if (wake) {
        const w = wake
        wake = null
        w({ value: undefined, done: true })
      }
    },
    get ended() {
      return done
    },
    [Symbol.asyncIterator](): AsyncIterator<any> {
      return {
        next: () => (items.length ? Promise.resolve({ value: items.shift(), done: false }) : done ? Promise.resolve({ value: undefined, done: true }) : new Promise((r) => (wake = r))),
        return: () => {
          done = true
          return Promise.resolve({ value: undefined, done: true })
        }
      }
    }
  }
}

const LOGIN = /not logged in|log ?in|\/login|authenticat|api key|credential|unauthori[sz]ed|\b401\b|oauth/i
// Claude Code's answer to a `resume` of a conversation it doesn't have (its transcript is gone, or
// it lives under another account's settings folder after the project's account changed). It comes
// as an error result, not a crash, so it used to read as an ordinary failed turn and the dead id was
// kept: every later message failed the same way.
export const LOST_CONVERSATION = /No conversation found with session ID|Failed to resume session/i
const resultWhy = (m: any): string => (Array.isArray(m?.errors) && m.errors.length ? m.errors.join('; ') : typeof m?.result === 'string' ? m.result : '')
const lostConversation = (m: any): boolean => m?.type === 'result' && (m.is_error || m.subtype !== 'success') && LOST_CONVERSATION.test(resultWhy(m))

function describe(tool: string, input: any): string {
  const name = (p?: unknown) => (p ? path.basename(String(p)) : '')
  if (tool === LIVE_TOOL) return `Changing the live game (${one(input?.cmd, 30)})`
  if (tool === 'Read') return `Reading ${name(input?.file_path)}`
  if (tool === 'Edit' || tool === 'Write') return `Editing ${name(input?.file_path)}`
  if (tool === 'Glob') return 'Looking for files'
  if (tool === 'Grep') return `Searching for ${one(input?.pattern, 40)}`
  return tool
}

export function createGameAi(deps: GameAiDeps) {
  const clock = deps.clock ?? Date.now
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout))
  let idN = 0
  const newId = deps.newId ?? (() => `ai-${++idN}`)
  const systemHash = hashOf(deps.system ?? AI_SYSTEM)

  let q: AiQuery | null = null
  let chan: ReturnType<typeof channel> | null = null
  let abort: AbortController | null = null
  let owned: AiOwned | null = null
  let tracked: ReturnType<NonNullable<GameAiDeps['track']>> = null // the pause gate's side run
  let gen = 0 // which run of the process the pump is reading (a closed one is ignored)
  let starts = 0 // query() calls (tests: one session object across turns)
  let run: AiRun | null = null
  let sessionId: string | null = typeof deps.seed?.sessionId === 'string' && deps.seed.sessionId ? deps.seed.sessionId : null
  let prefix: string | null = null
  let prefixHash = ''
  let prefixSent = !!sessionId // a resumed conversation already has the context
  let resuming: string | null = null // the run started with `resume` and hasn't heard back from it yet
  let turnNo = 0
  let current: Turn | null = null
  const waiting: Turn[] = []
  const steering: Turn[] = [] // steer mode: sent into the running turn, not yet taken in
  let halting = false // Stop pressed: the turn's end says "Stopped", not a problem
  let lines: DevChatLine[] = Array.isArray(deps.seed?.lines) ? deps.seed.lines.slice(-AI_KEEP_LINES) : []
  let lastUse = 0
  let lastCacheAt = 0
  let pingOff: '1h' | 'miss' | null = null
  let pingTimer: unknown = null
  let idleTimer: unknown = null
  let doing = ''
  let closedNote: string | null = null

  const changed = () => deps.onChange?.()
  const addLine = (who: DevChatLine['who'], text: string, bad = false, tag?: string): DevChatLine => {
    const line: DevChatLine = { id: newId(), who, text: text.slice(0, 8000), at: clock(), ...(bad ? { bad } : {}), ...(tag ? { tag } : {}) }
    lines = [...lines, line].slice(-AI_KEEP_LINES)
    return line
  }

  const clearTimers = () => {
    if (pingTimer !== null) clearTimer(pingTimer)
    if (idleTimer !== null) clearTimer(idleTimer)
    pingTimer = null
    idleTimer = null
  }

  // Ends the process and its stream (the conversation and its lines stay unless close() drops them).
  const stop = () => {
    gen++
    clearTimers()
    const c = chan
    const query = q
    const a = abort
    const o = owned
    const t = tracked
    chan = null
    q = null
    abort = null
    owned = null
    tracked = null
    t?.end()
    c?.end()
    try {
      query?.close()
    } catch {
      // Already gone.
    }
    a?.abort()
    o?.end()
  }

  const guardOf = () => (tool: string, input: Record<string, unknown>) =>
    deps.guard ? (current?.kind === 'ping' ? { ok: false as const, reason: 'A keep-warm check uses no tools.' } : deps.guard(tool, input)) : checkAiTool(deps.place, tool, input, current?.kind === 'ping')

  const liveHandler = async (args: { cmd: string; params?: Record<string, unknown>; note?: string }) => {
    if (current?.kind === 'ping') return { content: [{ type: 'text' as const, text: 'A keep-warm check uses no tools.' }], isError: true }
    deps.onUse?.('live')
    if (!deps.live) return { content: [{ type: 'text' as const, text: 'There is no live game here.' }], isError: true }
    const r = await deps.live(String(args.cmd), args.params && typeof args.params === 'object' ? args.params : {}, one(args.note ?? 'Evani.dev AI', 300))
    const text = JSON.stringify(r.ok ? r.result ?? null : { error: r.error }).slice(0, 20_000)
    return { content: [{ type: 'text' as const, text }], ...(r.ok ? {} : { isError: true }) }
  }

  const liveServer = () =>
    createSdkMcpServer({
      name: LIVE_SERVER,
      version: '1.0.0',
      tools: [
        tool(
          'live_call',
          'Change or read the running game at once through its live API (docs/LIVE_API.md section 6): param.set {values:{name:value}}, effect.toggle {name,on}, tier.set {tier}, slot.set, curve.set, history.undo, snapshot.save and the rest. No rebuild.',
          { cmd: z.enum(LAB_COMMANDS), params: z.record(z.string(), z.unknown()).optional(), note: z.string().max(300).optional() },
          async (args) => liveHandler(args as any)
        )
      ]
    })

  const optionsFor = (r: AiRun, resume: string | null, a: AbortController) => {
    const guard = guardOf()
    const pre = async (input: any) => {
      const paused = deps.preTool?.() ?? {}
      if (Object.keys(paused).length) return paused
      const t = String(input?.tool_name ?? '')
      const res = guard(t, input?.tool_input ?? {})
      if (!res.ok) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: res.reason } }
      doing = deps.describe?.(t, input?.tool_input) ?? describe(t, input?.tool_input)
      changed()
      return {}
    }
    const post = async (input: any) => {
      const t = String(input?.tool_name ?? '')
      if (WRITE_TOOLS.has(t)) {
        const rel = within(deps.place.gameDir, path.resolve(deps.place.gameDir, String(input?.tool_input?.file_path ?? '')))
        if (rel) {
          current?.edited.add(rel)
          try {
            const said = await deps.onWrite?.(rel, t)
            if (typeof said === 'string' && said) return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: said } }
          } catch {
            // The tab's own bookkeeping; the step itself is done.
          }
        }
      }
      return {}
    }
    return {
      model: r.model,
      ...(r.effort ? { effort: r.effort } : {}),
      cwd: deps.place.gameDir,
      additionalDirectories: [deps.place.root],
      systemPrompt: deps.system ?? AI_SYSTEM,
      tools: [...(deps.tools ?? AI_TOOLS)],
      allowedTools: deps.mcp ? [...deps.mcp.tools] : [LIVE_TOOL],
      disallowedTools: AI_OTHER_TOOLS,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: deps.mcp ? { [deps.mcp.name]: deps.mcp.server() } : { [LIVE_SERVER]: liveServer() },
      skills: [],
      permissionMode: 'default' as const,
      canUseTool: async (t: string, input: Record<string, unknown>) => {
        const res = guard(t, input)
        return res.ok ? { behavior: 'allow' as const, updatedInput: input } : { behavior: 'deny' as const, message: res.reason }
      },
      hooks: { PreToolUse: [{ hooks: [pre] }], PostToolUse: [{ hooks: [post] }] },
      includePartialMessages: true,
      persistSession: true,
      ...(resume ? { resume } : {}),
      env: { ...deps.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      abortController: a,
      extraArgs: { 'no-chrome': null },
      ...(deps.claudePath ? { pathToClaudeCodeExecutable: deps.claudePath } : {})
    }
  }

  const start = (r: AiRun) => {
    stop()
    const my = ++gen
    const a = new AbortController()
    const c = channel()
    if (!sessionId) prefixSent = false // a fresh conversation gets the game's context again
    resuming = sessionId
    let options: Record<string, unknown>
    try {
      options = deps.shape ? deps.shape(optionsFor(r, sessionId, a)) : optionsFor(r, sessionId, a)
    } catch (e) {
      // Its session couldn't be set up (the project's tools or account): said plainly, nothing started.
      addLine('note', `The AI couldn’t start: ${one((e as Error)?.message ?? e, 300)}`, true)
      current = null
      changed()
      return
    }
    const o = deps.own?.(options) ?? null
    o?.waitingWhen?.(() => !current)
    o?.onStop?.(() => close('stopped'))
    const query = deps.query({ prompt: c, options })
    starts++
    abort = a
    chan = c
    owned = o
    q = query
    run = r
    closedNote = null
    tracked = deps.track?.() ?? null
    void pump(query, my)
  }

  const pump = async (query: AiQuery, my: number) => {
    let why: string | null = null
    try {
      for await (const m of query) {
        if (my !== gen) return
        owned?.output(m)
        handle(m)
      }
    } catch (e) {
      why = (e as Error)?.message || String(e)
    }
    if (my !== gen) return
    // It ended by itself (the process died, a sign-in problem): say so; the next message starts it again.
    stop()
    const turn = current
    // A resumed conversation that's gone, with your message waiting: sent again at once in a fresh
    // conversation (with the context and the chat so far), no problem note unless that fails too.
    if (resuming && !halting && !(why && LOGIN.test(why)) && turn?.kind === 'user' && !turn.retried) return retryFresh(turn)
    current = null
    doing = ''
    halting = false
    const dropped = waiting.splice(0).filter((t) => t.kind === 'user').length + steering.splice(0).length + (turn?.kind === 'user' ? 1 : 0)
    // A resumed conversation that never answered (it's gone, or couldn't be read): the next message
    // starts a fresh one with the context again; the chat on screen stays.
    const lostResume = !!resuming && !(why && LOGIN.test(why))
    if (lostResume) {
      sessionId = null
      prefixSent = false
      prefix = null
    }
    resuming = null
    if (dropped)
      addLine(
        'note',
        why && LOGIN.test(why)
          ? 'The AI couldn’t sign in to Claude. Check the account in Settings, then send again.'
          : lostResume
            ? `The AI couldn’t pick up the earlier conversation${why ? ` (${one(why, 200)})` : ''}. Send again: it starts a fresh one with this chat as its notes.`
            : `The AI stopped before it answered${why ? ` (${one(why, 200)})` : ''}. Send again to carry on.`,
        true
      )
    changed()
  }

  const append = (turn: Turn, text: string) => {
    if (!text) return
    turn.line ??= addLine('ai', '')
    if (turn.sep && turn.line.text) turn.line.text += '\n\n'
    turn.sep = false
    turn.line.text = (turn.line.text + text).slice(0, 8000)
    changed()
  }

  // The kept conversation is gone: forget it (the next start is a fresh one that gets the context
  // and the chat so far again) and end this process, which resumed nothing.
  const forgetConversation = () => {
    sessionId = null
    prefixSent = false
    prefix = null
    prefixHash = ''
    resuming = null
  }

  // Your message, sent again in a fresh conversation (once). Steered messages it carried go after it.
  const retryFresh = (turn: Turn) => {
    forgetConversation()
    const again = [turn, ...steering.splice(0).map((t) => ({ ...t, steered: false }))]
    stop()
    current = null
    doing = ''
    halting = false
    turn.retried = true
    turn.line = undefined
    turn.partial = false
    turn.sep = false
    turn.applied = undefined
    turn.edited.clear()
    waiting.unshift(...again)
    changed()
    void dispatch()
  }

  const handle = (m: any) => {
    let turn = current
    if (lostConversation(m) && !(turn?.kind === 'user' && turn.retried)) {
      if (turn?.kind === 'user' && !halting) return retryFresh(turn)
      // Nothing waiting (the tab just opened it): forget it quietly; the first message starts fresh.
      forgetConversation()
      stop()
      if (turn) {
        if (halting && turn.kind === 'user') addLine('note', 'Stopped.')
        current = null
        doing = ''
        halting = false
      }
      changed()
      return
    }
    resuming = null // it answered: the conversation is there
    if (m?.type === 'system' && m.subtype === 'init') {
      if (typeof m.session_id === 'string') sessionId = m.session_id
      return
    }
    // Steer mode: a steered message Claude Code ran as a turn of its own (the turn it was sent
    // into had ended first) — its reply belongs to it.
    if (!turn && steering.length && (m?.type === 'stream_event' || m?.type === 'assistant' || m?.type === 'result')) {
      turn = current = steering.shift()!
      turn.started = clock()
      tracked?.busy(true)
    }
    if (!turn) return
    if (m?.type === 'stream_event' && turn.kind === 'user') {
      const ev = m.event
      if (ev?.type === 'message_start') turn.sep = true
      else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        turn.partial = true
        append(turn, String(ev.delta.text ?? ''))
      }
      return
    }
    if (m?.type === 'assistant' && turn.kind === 'user') {
      if (typeof m.session_id === 'string' && m.session_id) sessionId = m.session_id
      if (!turn.partial) {
        const text = (m.message?.content ?? []).flatMap((c: any) => (c?.type === 'text' ? [c.text] : [])).join('')
        turn.sep = true
        append(turn, text)
      }
      turn.partial = false
      return
    }
    if (m?.type === 'result') finish(turn, m)
  }

  const finish = (turn: Turn, m: any) => {
    if (typeof m.session_id === 'string' && m.session_id) sessionId = m.session_id
    const usage = m.usage ?? {}
    const at = clock()
    const entry: AiTurnLog = {
      turn: ++turnNo,
      kind: turn.kind,
      session: sessionId,
      model: turn.run.model,
      effort: turn.run.effort ?? null,
      ms: Math.max(0, at - (turn.started ?? at)),
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cache1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      costUsd: m.total_cost_usd ?? 0,
      ok: m.subtype === 'success' && !m.is_error,
      systemHash,
      prefixHash,
      ...(turn.applied ? { applied: turn.applied } : {})
    }
    try {
      deps.log?.(entry)
    } catch {
      // The log is a record; the turn still ends.
    }
    lastCacheAt = at
    if (entry.cache1h > 0) pingOff = '1h' // an hour-long cache needs no pings
    if (turn.kind === 'ping' && entry.cacheRead === 0) pingOff = 'miss' // pinging isn't helping: stop
    if (turn.kind === 'user') {
      lastUse = at
      if (halting) addLine('note', 'Stopped.')
      else if (!entry.ok) {
        const why = Array.isArray(m.errors) && m.errors.length ? m.errors.join('; ') : m.result || String(m.subtype ?? 'error').replace(/_/g, ' ')
        addLine('note', LOGIN.test(String(why)) ? 'The AI couldn’t sign in to Claude. Check the account in Settings, then send again.' : `The AI ran into a problem: ${one(why, 300)}`, true)
      } else if (!turn.line?.text.trim() && typeof m.result === 'string' && m.result.trim()) append(turn, m.result.trim())
      else if (!turn.line) addLine('ai', 'Done.')
      if (turn.edited.size && turn.line) turn.line.tag = deps.doneTag ? deps.doneTag([...turn.edited]) : `changed ${turn.edited.size === 1 ? [...turn.edited][0] : `${turn.edited.size} files`}; the game updates once it’s built`
    }
    halting = false
    // Steered messages this turn took in (the SDK lists their uuids); with no list, all of them.
    if (steering.length) {
      const took = Array.isArray(m.user_message_uuids) ? new Set<string>(m.user_message_uuids) : null
      for (let i = steering.length - 1; i >= 0; i--) if (!took || took.has(steering[i].uuid ?? '')) steering.splice(i, 1)
    }
    current = null
    doing = ''
    // One that wasn't taken in is already in Claude Code's input: it runs as the next turn by itself.
    if (steering.length && q) {
      current = steering.shift()!
      current.started = clock()
      changed()
      return
    }
    tracked?.busy(false)
    schedule()
    changed()
    void dispatch()
  }

  // Keep-warm and the 30-minute close (only while the session is open and nothing is running).
  const schedule = () => {
    clearTimers()
    if (!q) return
    const now = clock()
    const closeAt = lastUse + AI_IDLE_CLOSE_MS
    idleTimer = setTimer(() => idleClose(), Math.max(0, closeAt - now))
    if (current || waiting.length || pingOff || !lastCacheAt) return
    const pingAt = lastCacheAt + AI_KEEP_WARM_MS
    if (pingAt >= closeAt) return // it closes before the cache would need it
    pingTimer = setTimer(() => {
      pingTimer = null
      if (!q || current || waiting.length || pingOff) return
      waiting.push({ kind: 'ping', text: PING_TEXT, run: run ?? { model: '' }, edited: new Set() })
      void dispatch()
    }, Math.max(0, pingAt - now))
  }

  const idleClose = () => {
    idleTimer = null
    if (current || waiting.length) return // a turn running: finish() schedules again
    if (clock() - lastUse < AI_IDLE_CLOSE_MS) return schedule()
    stop()
    closedNote = 'The AI closed after 30 minutes unused. Your next message starts it again where you left off.'
    addLine('note', closedNote)
    changed()
  }

  // Picker changed mid-session: in place if the SDK takes it, else a restart with `resume`.
  const applyRun = async (next: AiRun): Promise<'in-place' | 'restart'> => {
    const query = q
    try {
      if (!query?.setModel || !query.applyFlagSettings) throw new Error('not supported')
      if (run?.model !== next.model) await query.setModel(next.model)
      if ((run?.effort ?? '') !== (next.effort ?? '')) await query.applyFlagSettings({ effortLevel: next.effort ?? null })
      if (query !== q) throw new Error('closed')
      run = next
      return 'in-place'
    } catch {
      start(next)
      return 'restart'
    }
  }

  const dispatch = async () => {
    if (current || !waiting.length) return
    // Restart & update pausing: nothing new starts (no process, turn or ping); your message says so.
    const held = deps.gate?.() ?? null
    if (held) {
      if (waiting.splice(0).some((t) => t.kind === 'user')) addLine('note', `${held} Your message wasn’t sent: send it again once Evani.App is back.`, true)
      schedule()
      changed()
      return
    }
    const turn = waiting.shift()!
    if (turn.kind === 'ping' && (!q || !run)) return
    current = turn
    if (!q) start(turn.run)
    else if (turn.kind === 'user' && !sameRun(turn.run, run)) turn.applied = await applyRun(turn.run)
    if (current !== turn || !chan) return // closed meanwhile
    if (turn.kind === 'ping') turn.run = run!
    let text = turn.text
    if (turn.kind === 'user') {
      const parts: string[] = []
      if (!prefixSent) {
        prefix ??= deps.prefix()
        prefixHash = hashOf(prefix)
        parts.push(prefix)
        prefixSent = true
      }
      parts.push(deps.nowLine(), turn.text)
      text = parts.join('\n\n')
    }
    turn.started = clock()
    tracked?.busy(true)
    if (deps.steer && turn.kind === 'user') turn.uuid ??= randomUUID()
    chan.push({ type: 'user', message: { role: 'user', content: userContent(text, turn.images) }, parent_tool_use_id: null, session_id: sessionId ?? '', ...(turn.uuid ? { priority: 'next', uuid: turn.uuid } : {}) })
    changed()
  }

  // ---- What evaniDev.ts calls ----

  function open(r: AiRun): void {
    if (q || deps.gate?.()) return // pausing: the first message says why
    lastUse = clock()
    start(r)
    schedule()
    changed()
  }

  // `text` goes to the model; `shown` (your own words) is what the strip shows.
  function send(text: string, r: AiRun, o: { images?: ImageAttachment[]; tag?: string; shown?: string } = {}): void {
    lastUse = clock()
    addLine('you', o.shown ?? text, false, o.tag)
    deps.onUse?.('turn')
    // Steer mode, a turn running: straight into it, read at its next step (no restart, no wait).
    if (deps.steer && current?.kind === 'user' && chan && q && !halting && !deps.gate?.()) {
      const turn: Turn = { kind: 'user', text, ...(o.images?.length ? { images: o.images } : {}), run: r, edited: new Set(), uuid: randomUUID(), steered: true }
      steering.push(turn)
      chan.push({ type: 'user', message: { role: 'user', content: userContent(`${deps.nowLine()}\n\n${text}`, o.images) }, parent_tool_use_id: null, session_id: sessionId ?? '', priority: 'next', uuid: turn.uuid })
      changed()
      return
    }
    waiting.push({ kind: 'user', text, ...(o.images?.length ? { images: o.images } : {}), run: r, edited: new Set() })
    clearTimers() // no ping or close while a turn is coming (one running now: the turn goes right after it)
    void dispatch()
    changed()
  }

  // Closed (×, the Talk button, a project switch, the app quitting): the process, its stream and
  // every timer end, and the conversation is forgotten.
  // Stop (steer mode's Stop button): the running turn ends, the conversation stays. interrupt()
  // when the SDK has it and nothing steered is still queued in it; otherwise the process ends and
  // the next message resumes the same conversation.
  async function halt(): Promise<boolean> {
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i].kind === 'user') waiting.splice(i, 1)
    if (current?.kind !== 'user') {
      changed()
      return false
    }
    halting = true
    const query = q
    if (query?.interrupt && !steering.length) {
      let timer: unknown = null
      const ok = await Promise.race([query.interrupt().then(() => true, () => false), new Promise<boolean>((r) => (timer = setTimer(() => r(false), 3000)))])
      if (timer !== null) clearTimer(timer)
      if (ok) return true
    }
    if (!halting) return true // the turn ended meanwhile
    stop()
    current = null
    doing = ''
    steering.length = 0
    halting = false
    addLine('note', 'Stopped. Your next message carries on from here.')
    changed()
    return true
  }

  function close(why: 'closed' | 'project' | 'quit' | 'stopped' | 'moved' = 'closed'): void {
    // Stopped from outside (its row in Evani.App's process list): the process ends, the chat and the
    // conversation stay, and the chat says so (it was wiped without a word before).
    if (why === 'stopped') {
      const wasBusy = current?.kind === 'user' || waiting.some((t) => t.kind === 'user') || steering.length > 0
      stop()
      waiting.length = 0
      steering.length = 0
      halting = false
      current = null
      doing = ''
      closedNote = wasBusy ? 'The AI was stopped before it answered. Send again to carry on.' : 'The AI was stopped. Your next message starts it again where you left off.'
      addLine('note', closedNote, wasBusy)
      changed()
      return
    }
    stop()
    waiting.length = 0
    steering.length = 0
    halting = false
    current = null
    doing = ''
    lines = []
    sessionId = null
    prefix = null
    prefixHash = ''
    prefixSent = false
    run = null
    pingOff = null
    lastCacheAt = 0
    closedNote = null
    changed()
  }

  return {
    open,
    send,
    close,
    get lines(): DevChatLine[] {
      return lines
    },
    get busy(): boolean {
      return current?.kind === 'user' || waiting.some((t) => t.kind === 'user') || steering.length > 0
    },
    halt,
    get doing(): string {
      return current?.kind === 'user' ? doing : ''
    },
    get running(): boolean {
      return !!q
    },
    // The conversation the next message carries on (null: a fresh one), to keep with the chat.
    get sessionId(): string | null {
      return sessionId
    },
    get place(): AiPlace {
      return deps.place
    },
    // For tests and the log: what the session is and has done.
    stats: () => ({ starts, sessionId, run, prefixHash, systemHash, turns: turnNo, timers: (pingTimer !== null ? 1 : 0) + (idleTimer !== null ? 1 : 0), pingOff, running: !!q, closedNote }),
    liveTool: liveHandler
  }
}

export type GameAi = ReturnType<typeof createGameAi>
