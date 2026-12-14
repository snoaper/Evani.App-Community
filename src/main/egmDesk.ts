// The egm tool's wiring (the rules: egmToolsCore.ts; the Evani Bible's TOOL-36). Registered at start-up
// (index.ts registerEgm). Here: whether the calling job has EGM ticked, the customer's My items, the 3D makers on
// this computer, the customer's card, and the asset grid shown in the orchestrator's chat by itself (through the
// chat's existing viewer: the same step record show_in_chat makes, so no new viewer).

import { app } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { getActivity, onHookEvent } from './activity'
import { ensureGuideCopy } from './assetStudioGuideCore'
import { showInChatText } from './chatEmbeds'
import { CHAT_EMBEDS_DIR, chatEmbedsBase, makeEmbed } from './chatEmbedsCore'
import * as chat from './chat'
import { myItems, runTool } from './commons'
import { requestBrief, submittedRequestForJob } from './completionRequestBridge'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { createEgmTools, EGM_TOOL_FULL_NAME, type ThreeDMaker, type ToolkitRun } from './egmToolsCore'
import { setEgmDesk } from './egmTool'
import { keysFolder } from './keyFolderGate'
import { localToolsView } from './localGenerators'
import { createCallerMap } from './planCore'
import { getState } from './store'
import { egmFlagged } from '../shared/egm'
import { SHOW_IN_CHAT_FULL_NAME } from '../shared/chatEmbeds'
import { catalogEntry, launcherArgs, launcherText } from '../shared/localGenerators'
import { stepCategory } from '../shared/safety'

const log = (line: string) => console.log(line)
const TOOLKIT_TIMEOUT_MS = 2 * 60_000
const MODEL_TIMEOUT_MS = 20 * 60_000

// Who called: the PreToolUse hook notes the tool_use id -> agent; a Codex run passes its own id.
const callers = createCallerMap(200, [EGM_TOOL_FULL_NAME], true)
function callerOf(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && getActivity(projectId).runs.some((r) => r.id === run)) return run
  const id = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return callers.who(projectId, id, undefined)
}

// The calling job's tick: the caller's own request (a worker started for it), else the project's current job. Off unless
// that request's confirmed brief carries the EGM line Evani.App wrote (never the customer's own words).
function egmOn(projectId: string, caller: string): boolean {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return false
  const run = caller && caller !== 'orchestrator' ? getActivity(projectId).runs.find((r) => r.id === caller) : undefined
  const request = run?.submittedRequest ?? submittedRequestForJob(projectId, project.activeWorkerModelJob)
  try {
    return egmFlagged(requestBrief(request))
  } catch {
    return false
  }
}

function runToolkit(egmFile: string, args: string[], cwd: string, signal?: AbortSignal): Promise<ToolkitRun> {
  return new Promise((resolve) => {
    execFile(process.execPath, [egmFile, ...args], { cwd, windowsHide: true, timeout: TOOLKIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, signal, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, (err, stdout) => {
      const lines = String(stdout ?? '').split(/\r?\n/).filter(Boolean)
      let result: ToolkitRun['result'] = null
      try {
        result = lines.length ? JSON.parse(lines[lines.length - 1]) : null
      } catch {
        result = null
      }
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0
      resolve({ code, lines: result ? lines.slice(0, -1) : lines, result })
    })
  })
}

// Installed, switched-on 3D makers that Evani.App knows how to start (a catalog entry with a launcher). None today.
function makers(): ThreeDMaker[] {
  return localToolsView()
    .generators.filter((g) => g.kind === '3d' && g.enabled && g.installed && !!catalogEntry(g.catalogId)?.launcher)
    .map((g) => ({ id: g.id, name: g.name }))
}

async function makeModel(maker: ThreeDMaker, picture: string, out: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; why: string }> {
  const g = localToolsView().generators.find((x) => x.id === maker.id)
  const t = g ? catalogEntry(g.catalogId)?.launcher : undefined
  if (!g || !t) return { ok: false, why: 'it is no longer set up' }
  const program = t.program === 'node' ? process.execPath : path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = path.join(g.root, t.script)
  const pre = t.program === 'node' ? [script] : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]
  if (signal?.aborted) return { ok: false, why: 'it was stopped' }
  const r = await runTool(program, [...pre, ...launcherArgs(t, { image: launcherText(picture), output: launcherText(out) }, true)], { cwd: g.root, timeoutMs: MODEL_TIMEOUT_MS })
  return r.code === 0 ? { ok: true } : { ok: false, why: r.code === null ? 'it took too long' : 'it stopped with an error' }
}

async function ask(projectId: string, caller: string, q: { maker: ThreeDMaker; title: string; assets: string[] }, signal?: AbortSignal): Promise<'yes' | 'no'> {
  const p = getState().projects.find((x) => x.id === projectId)
  const n = q.assets.length
  const r = await chat.askChoiceInChat(
    projectId,
    {
      agentId: caller || 'orchestrator',
      label: `Make 3D models of your game’s ${n === 1 ? 'picture' : 'pictures'}?`,
      detail: `${q.maker.name}, on this computer, can turn ${n === 1 ? 'the asset picture' : `the ${n} asset pictures`} of “${q.title}” into 3D models for the game. Only those pictures are sent to it. If you say no, the game keeps its simple blocks.`,
      step: stepCategory(EGM_TOOL_FULL_NAME, { maker: q.maker.name }, p?.path ?? ''),
      allowLabel: 'Yes, make the models',
      declineLabel: 'No, keep the blocks',
      userOnly: true,
      ownerWaits: true
    },
    signal
  )
  return r.choice === 'freely' || r.choice === 'once' ? 'yes' : 'no'
}

// The grid: one page, kept by the chat like any show_in_chat item, posted as that step's record in the project's chat.
async function showGrid(projectId: string, rel: string, title: string, key: string): Promise<{ ok: true } | { ok: false; why: string }> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project?.path) return { ok: false, why: 'the project is gone' }
  const base = chatEmbedsBase() ?? path.join(app.getPath('userData'), CHAT_EMBEDS_DIR)
  const made = await makeEmbed(base, project, { title, items: [{ path: rel, title }] }, { keysFolders: [keysFolder()].filter(Boolean) })
  if (!made.ok) return { ok: false, why: made.message }
  chat.postItem(projectId, { kind: 'tool', id: `egm-grid-${key}`, name: SHOW_IN_CHAT_FULL_NAME, label: 'Show in chat', input: JSON.stringify({ path: rel, title }), output: showInChatText(made.embed, made.notes), done: true })
  return { ok: true }
}

export function registerEgm(): void {
  onHookEvent((project, event, _activity, input) => {
    if (event === 'PreToolUse' && input?.tool_name === EGM_TOOL_FULL_NAME) callers.note(project.id, input)
  })
  const roots = () => [app.getAppPath(), path.join(__dirname, '..', '..'), process.resourcesPath ?? '']
  const tools = createEgmTools({
    on: egmOn,
    projectDir: (projectId) => getState().projects.find((p) => p.id === projectId)?.path || null,
    dataDir: app.getPath('userData'),
    get roots() {
      return roots()
    },
    runToolkit,
    ensureGuide: () => ensureGuideCopy(app.getPath('userData'), roots()),
    addItem: (input) => {
      const r = myItems().add(input)
      return 'problem' in r ? r : { item: { id: r.item.id, key: r.item.key, name: r.item.name } }
    },
    findItem: (name) => {
      const it = myItems().list(null).items.find((x) => x.name.toLowerCase() === name.toLowerCase())
      return it ? { id: it.id, key: it.key, name: it.name } : null
    },
    makers,
    ask,
    makeModel,
    showGrid,
    now: () => Date.now(),
    log
  })
  setEgmDesk({ run: (projectId, args, extra, signal) => tools.run(projectId, callerOf(projectId, extra), (args ?? {}) as Record<string, unknown>, signal) })
}
