// One App Studio design edit ("make the button green"): a focused Agent SDK
// call that changes the design's files, which the preview then hot-reloads.
//
//   Model      Sonnet 5.5 at low effort (EDIT_MODEL / EDIT_EFFORT), on the
//              project's Claude account (the caller passes its environment).
//   Tools      Read, Edit, Write, Glob, Grep and nothing else: no Bash, no web,
//              no MCP servers, no settings files, CLAUDE.md, skills or plugins.
//   Guard      every tool call goes through appStudioGuard.ts twice: a
//              PreToolUse hook (runs in every permission mode) and canUseTool.
//              Only files inside the design folder; never node_modules, the
//              Android project, build output, history or secrets; writes also
//              skip the files that wire the app to the studio and the build.
//   Context    the request, the screen showing, the device, the last few
//              edits, the file list and the main files' contents, so it can
//              go straight to the right place (Claude Code still wants a Read
//              before an Edit: one step of parallel Reads, one of Edits).
// Why not the orchestrator: an orchestrator turn (Opus 5.5) that hands the
// change to a worker is several times slower and dearer for a one-line CSS
// change; see the report in scripts/app-studio-live.mjs (--orchestrator).
// No Electron here, so the tests (with query() faked) and the live script run it.

import { query as sdkQuery, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ownSession, type OwnedSession } from './procOwner'
import { pauseGate } from './pauseGateCore'
import fs from 'node:fs'
import path from 'node:path'
import { EDIT_EFFORT, EDIT_MODEL, type Orientation, type StudioScreen } from '../shared/appStudio'
import { enforceChoice } from '../shared/modelToggles'
import { checkToolCall, EDIT_TOOLS, listManagedFiles, relInDesign, WRITE_TOOLS } from './appStudioGuard'
import { picturesLabel, userContent } from '../shared/imageAttach'
import type { ImageAttachment } from '../shared/types'

export const EDIT_TIMEOUT_MS = 120_000
export const EDIT_MAX_TURNS = 14
const MAX_INLINE_CHARS = 24_000

// Claude Code's other tools, refused by name as well (`tools` already leaves them out).
const OTHER_TOOLS = [
  'Bash', 'PowerShell', 'MultiEdit', 'NotebookEdit', 'LS', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'TodoWrite', 'Skill',
  'AskUserQuestion', 'ToolSearch', 'KillShell', 'BashOutput', 'ExitPlanMode', 'SlashCommand', 'Monitor'
]

export interface EditContext {
  root: string
  designName: string
  request: string
  screen?: StudioScreen
  screens?: StudioScreen[]
  device?: { label: string; width: number; height: number; orientation: Orientation }
  recent: string[] // earlier requests, oldest first
  images?: ImageAttachment[] // pictures with the request (checked by the caller)
}

export interface EditDeps {
  env: Record<string, string>
  claudePath?: string
  model?: string
  effort?: 'low' | 'medium'
  timeoutMs?: number
  signal?: AbortSignal
  query?: typeof sdkQuery // tests pass a fake
  onTool?: (doing: string, tool: string) => void
  onWrite?: (rel: string, atMs: number) => void
  persistSession?: boolean
  // Started inside Evani.App's own jobs and listed in the processes list (procOwner.ts).
  owned?: { account: string; project: string; projectId: string }
}

export interface EditOutcome {
  ok: boolean
  text: string
  reason?: 'timeout' | 'cancelled' | 'login' | 'failed'
  error?: string
  ms: number
  firstWriteMs?: number
  written: string[] // relative paths it wrote (from the tool calls)
  denied: string[] // tool calls the guard refused
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turns: number
  model: string
  sessionId?: string
}

// ---- The prompts ----

export const EDIT_SYSTEM = `You change a small mobile app that the user is designing in Evani.App's App Studio. They watch it live in a phone or tablet frame: every file you save shows up there within a second, so work quickly and precisely.

The app is plain HTML, CSS and JavaScript (ES modules, no framework), served by Vite and wrapped by Capacitor for Android:
- src/styles.css: the look. Colours, fonts, spacing and shapes are CSS variables in :root at the top; change a variable for app-wide changes, add or change a rule for one element.
- src/screens/<id>.js: one file per screen. It exports \`title\`, \`icon\` (an emoji for the tab bar), \`order\` (its place in the tab bar), optionally \`tab = false\` (not in the tab bar), \`render(state)\` returning the screen's HTML as a string, and optionally \`setup(el, { state, go, update })\` to wire up buttons (go('<screen id>') opens a screen; change state then call update() to save and redraw).
- src/app.js: the frame around every screen (top bar, bottom tab bar).
- src/state.js: the app's data (the initial values), kept between screens and saved on the device.
- Never edit src/main.js, src/studio-bridge.js, vite.config.js, capacitor.config.json, package.json or studio.json, and never touch android/, node_modules/ or .studio/. You can't run commands.

How to work:
1. Decide exactly which files to change from the contents below. Claude Code needs a Read before an Edit, so Read every file you will change in one step (parallel calls), then make all the edits in one step (parallel calls). Don't explore beyond that unless the files below don't have what you need.
2. Make the smallest change that does what was asked, the way a good mobile designer would: touch targets at least 44px, readable contrast, consistent with the app's existing look. "The button", "the title" and so on mean the ones on the screen being shown, unless the request says otherwise.
3. A new screen is a new file in src/screens/ (it appears in the tab bar unless tab = false); link to it with a button calling go('<id>') or an element with data-go="<id>".
4. No new dependencies, no network requests, no external images or fonts: use emoji, inline SVG or CSS.
5. Finish with one short plain sentence saying what you changed, for someone who doesn't code: no code, file names or jargon. If you couldn't do it, say why in one sentence.`

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (cut)` : s)
const tag = (s: string) => s.replace(/</g, '‹')

function readText(root: string, rel: string): string | null {
  try {
    const full = path.join(root, ...rel.split('/'))
    const st = fs.statSync(full)
    if (!st.isFile() || st.size > 200_000) return null
    return fs.readFileSync(full, 'utf8')
  } catch {
    return null
  }
}

// The files whose contents go in the prompt: the look, the screen being shown, the frame.
export function contextFiles(root: string, screenId?: string): { rel: string; text: string }[] {
  const wanted = ['src/styles.css', ...(screenId && /^[\w-]+$/.test(screenId) ? [`src/screens/${screenId}.js`] : []), 'src/app.js', 'src/state.js']
  const out: { rel: string; text: string }[] = []
  let total = 0
  for (const rel of wanted) {
    const text = readText(root, rel)
    if (text === null) continue
    const room = MAX_INLINE_CHARS - total
    if (room < 500) break
    out.push({ rel, text: clip(text, room) })
    total += Math.min(text.length, room)
  }
  return out
}

export function editPrompt(ctx: EditContext, files = contextFiles(ctx.root, ctx.screen?.id), list = listManagedFiles(ctx.root)): string {
  const lines: string[] = ['<app>']
  lines.push(`Name: ${tag(ctx.designName)}`)
  if (ctx.device) lines.push(`Device: ${tag(ctx.device.label)}, ${ctx.device.orientation} (${ctx.device.width}×${ctx.device.height} CSS pixels)`)
  if (ctx.screen) lines.push(`Showing: the "${tag(ctx.screen.title)}" screen (src/screens/${tag(ctx.screen.id)}.js)`)
  if (ctx.screens?.length) lines.push(`Screens: ${ctx.screens.map((s) => `${tag(s.id)} ("${tag(s.title)}")`).join(', ')}`)
  if (ctx.recent.length) lines.push(`Recent changes, oldest first: ${ctx.recent.slice(-5).map((r) => `"${tag(clip(r, 160))}"`).join('; ')}`)
  lines.push('Files:', ...list.slice(0, 120).map((f) => `- ${f.rel} (${f.size} bytes)`))
  lines.push('</app>', '')
  for (const f of files) lines.push(`<file path="${f.rel}">`, f.text.replace(/<\/file>/g, '‹/file>'), '</file>', '')
  if (ctx.images?.length) lines.push(`The user attached ${picturesLabel(ctx.images.length)} with this request (above); use ${ctx.images.length === 1 ? 'it' : 'them'} to see what they mean.`)
  lines.push(`<request>${tag(ctx.request)}</request>`)
  return lines.join('\n')
}

// What goes to query() as its prompt: the plain prompt text, exactly as before,
// when there are no pictures; otherwise one user message with the pictures as
// image blocks then the prompt (the SDK's streaming input; the guard hooks keep
// the run open until its result).
export function editInput(ctx: EditContext, prompt = editPrompt(ctx)) {
  if (!ctx.images?.length) return prompt
  const message = { type: 'user' as const, message: { role: 'user' as const, content: userContent(prompt, ctx.images) }, parent_tool_use_id: null, session_id: '' }
  return (async function* () {
    yield message
  })()
}

// ---- One edit ----

const LOGIN = /not logged in|log ?in|\/login|authenticat|api key|credential|unauthori[sz]ed|\b401\b|oauth/i

function describe(tool: string, input: any): string {
  const name = (p?: string) => (p ? path.basename(String(p)) : '')
  switch (tool) {
    case 'Read':
      return `Reading ${name(input?.file_path)}`
    case 'Edit':
      return `Editing ${name(input?.file_path)}`
    case 'Write':
      return `Writing ${name(input?.file_path)}`
    case 'Glob':
      return 'Looking for files'
    case 'Grep':
      return `Searching for ${String(input?.pattern ?? '').slice(0, 40)}`
    default:
      return tool
  }
}

export function editOptions(ctx: EditContext, deps: EditDeps, hooks: { pre: any; post: any }, abort: AbortController) {
  const guard = (tool: string, input: Record<string, unknown>) => checkToolCall(ctx.root, tool, input)
  // A model or effort switched off in Settings > Models: the nearest that's on (src/shared/modelToggles.ts).
  const run = enforceChoice(deps.model ?? EDIT_MODEL, deps.effort ?? EDIT_EFFORT)
  return {
    model: run.model,
    ...(run.effort ? { effort: run.effort } : {}),
    cwd: ctx.root,
    systemPrompt: EDIT_SYSTEM,
    tools: [...EDIT_TOOLS],
    disallowedTools: OTHER_TOOLS,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    skills: [],
    permissionMode: 'default' as const,
    canUseTool: async (tool: string, input: Record<string, unknown>) => {
      const r = guard(tool, input)
      return r.ok ? { behavior: 'allow' as const, updatedInput: input } : { behavior: 'deny' as const, message: r.reason }
    },
    hooks: { PreToolUse: [{ hooks: [hooks.pre] }], PostToolUse: [{ hooks: [hooks.post] }] },
    persistSession: deps.persistSession ?? true,
    maxTurns: EDIT_MAX_TURNS,
    env: { ...deps.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    abortController: abort,
    extraArgs: { 'no-chrome': null },
    ...(deps.claudePath ? { pathToClaudeCodeExecutable: deps.claudePath } : {})
  }
}

export async function runDesignEdit(ctx: EditContext, deps: EditDeps): Promise<EditOutcome> {
  const started = performance.now()
  const abort = new AbortController()
  let timedOut = false
  let cancelled = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, deps.timeoutMs ?? EDIT_TIMEOUT_MS)
  const onCancel = () => {
    cancelled = true
    abort.abort()
  }
  if (deps.signal?.aborted) onCancel()
  deps.signal?.addEventListener('abort', onCancel, { once: true })

  const written = new Set<string>()
  const denied: string[] = []
  let firstWriteMs: number | undefined

  const pre = async (input: any) => {
    // Restart & update is pausing: refused here, so the edit ends its turn at this step.
    const paused = pauseGate.preTool()
    if (Object.keys(paused).length) return paused
    const tool = String(input?.tool_name ?? '')
    const r = checkToolCall(ctx.root, tool, input?.tool_input ?? {})
    if (!r.ok) {
      denied.push(`${tool}: ${r.reason}`)
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } }
    }
    deps.onTool?.(describe(tool, input?.tool_input), tool)
    return {}
  }
  const post = async (input: any) => {
    const tool = String(input?.tool_name ?? '')
    if (WRITE_TOOLS.has(tool)) {
      const rel = relInDesign(ctx.root, String(input?.tool_input?.file_path ?? ''))
      if (rel) {
        written.add(rel)
        const at = Math.round(performance.now() - started)
        firstWriteMs ??= at
        deps.onWrite?.(rel, at)
      }
    }
    return {}
  }

  const outcome: EditOutcome = {
    ok: false,
    text: '',
    ms: 0,
    written: [],
    denied,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 0,
    model: deps.model ?? EDIT_MODEL
  }
  const finish = (o: Partial<EditOutcome>): EditOutcome => {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onCancel)
    return { ...outcome, ...o, ms: Math.round(performance.now() - started), written: [...written].sort(), ...(firstWriteMs !== undefined ? { firstWriteMs } : {}) }
  }

  let lastText = ''
  let final: Extract<SDKMessage, { type: 'result' }> | null = null
  let owned: OwnedSession | null = null
  // Never starts while Restart & update is pausing; one already going is waited for.
  const gate = pauseGate.ask('appStudio')
  if (!gate.go) return finish({ reason: 'failed', error: `${gate.why} Try again once Evani.App is back.` })
  const busy = pauseGate.track('appStudio', `App Studio · ${ctx.designName}`)
  try {
    const options = editOptions(ctx, deps, { pre, post }, abort) as any
    owned = deps.owned ? ownSession(options, { name: `App Studio · ${ctx.designName}`, kind: 'studio', ...deps.owned }) : null
    owned?.onStop(() => abort.abort())
    const q = (deps.query ?? sdkQuery)({ prompt: editInput(ctx) as Parameters<typeof sdkQuery>[0]['prompt'], options })
    for await (const m of q) {
      owned?.output(m)
      if (m.type === 'system' && m.subtype === 'init') {
        outcome.model = m.model || outcome.model
        outcome.sessionId = m.session_id
      } else if (m.type === 'assistant') {
        const text = m.message.content.flatMap((c: any) => (c.type === 'text' ? [c.text] : [])).join('')
        if (text.trim()) lastText = text
      } else if (m.type === 'result') final = m
    }
  } catch (e) {
    if (cancelled) return finish({ reason: 'cancelled', error: 'Cancelled.' })
    if (timedOut) return finish({ reason: 'timeout', error: `No answer within ${Math.round((deps.timeoutMs ?? EDIT_TIMEOUT_MS) / 1000)} s.` })
    const message = (e as Error).message || String(e)
    return finish({ reason: LOGIN.test(message) ? 'login' : 'failed', error: message })
  } finally {
    busy.end()
    owned?.end()
  }
  if (!final) return finish({ reason: cancelled ? 'cancelled' : timedOut ? 'timeout' : 'failed', error: cancelled ? 'Cancelled.' : 'Claude Code ended without an answer.' })
  const usage: any = final.usage ?? {}
  Object.assign(outcome, {
    costUsd: final.total_cost_usd ?? 0,
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    turns: final.num_turns ?? 0
  })
  if (final.subtype !== 'success') {
    const why = ('errors' in final && (final as any).errors?.join('; ')) || final.subtype.replace(/_/g, ' ')
    // Out of turns after saving files still changed the design.
    return finish({ ok: written.size > 0, text: lastText, reason: 'failed', error: why })
  }
  if (final.is_error) return finish({ reason: LOGIN.test(final.result) ? 'login' : 'failed', error: final.result || 'Claude reported an error.', text: lastText })
  return finish({ ok: true, text: (final.result || lastText).trim() })
}
