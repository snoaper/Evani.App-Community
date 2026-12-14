// EVANI AI (the assistant at the top of the sidebar) as a project of its own.
//
// Inside, EVANI AI is a project with a fixed id ('tess', the id her Mail tab has
// always used), so everything a project has works for her through the same code:
// the tab bar (Threads, Mail, Evani.app, Files, Git, GitHub, MCP & plugins, Viewer,
// Next steps, Design, App Studio, Costs, Browser, X), the orchestrator with its
// tools and workers, Next steps, costs, keys and schedules. On top of that her
// orchestrator keeps her cross-project tools (src/shared/tessTools.ts) and her view
// keeps the "Every project" threads list.
//
// She is not one of "your projects": the sidebar list, voice's project names, the
// project notes she keeps and "Send to <project>" leave her out (userProjects).
// Her folder is <projects folder>\EVANI AI (C:\VibeArea\EVANI AI by default), made
// by the app the first time it's needed, with git, a README and a .vibedeck folder.
// Nothing existing is ever moved, renamed or deleted.
//
// Pure (no Electron, no fs), so the main process, the window and the tests share it.

import type { Project } from './types'

export const ASSISTANT_ID = 'tess' // the same id as her Mail tab's scope (TESS_MAIL_SCOPE)
export const ASSISTANT_NAME = 'EVANI AI'
export const ASSISTANT_FOLDER = 'EVANI AI'

export const isAssistant = (p: { id: string } | string | null | undefined): boolean => (typeof p === 'string' ? p : p?.id) === ASSISTANT_ID

// The user's own projects: every project but EVANI AI.
export const userProjects = <P extends { id: string }>(projects: readonly P[]): P[] => projects.filter((p) => !isAssistant(p))

// Her project as first made: a folder named EVANI AI in the projects folder.
export function assistantProject(projectsRoot: string, join: (...parts: string[]) => string): Project {
  return { id: ASSISTANT_ID, name: ASSISTANT_NAME, path: join(projectsRoot, ASSISTANT_FOLDER) }
}

// Saved settings from before she was a project get her project added at the end (in place).
// One already there is left exactly as it is (her folder, session, account, mode...).
// True: it was added.
export function ensureAssistantIn(projects: Project[], projectsRoot: string, join: (...parts: string[]) => string): boolean {
  if (projects.some(isAssistant)) return false
  projects.push(assistantProject(projectsRoot, join))
  return true
}

// What her new folder's README says (only written when there is none).
export const ASSISTANT_README = `# EVANI AI

This is EVANI AI's own workspace in Evani.App: your assistant for every project.

EVANI AI works like a project's orchestrator here: it can hand tasks to worker
agents, make files, keep Next steps, use Mail, the Browser and the other tabs,
and it can also reach every one of your projects (their status, threads and
questions) and send work to them.

Files EVANI AI or its workers make for you land in this folder.
`

// ---- Her orchestrator's cross-project tools ----

// Her tools (src/shared/tessTools.ts) that her orchestrator doesn't get: ones only a spoken
// request needs, her question-back (the orchestrator has ask_user), and run_command (it runs
// commands itself, under the usual permission and folder rules).
export const ASSISTANT_TOOL_EXCLUDED: readonly string[] = ['ask_user', 'pause_listening', 'set_spoken_replies', 'scroll_chat_to_bottom', 'run_command']

export const assistantToolSpecs = <T extends { name: string }>(tools: readonly T[]): T[] => tools.filter((t) => !ASSISTANT_TOOL_EXCLUDED.includes(t.name))

// Her orchestrator's prompt, on top of a project orchestrator's.
export function assistantPromptNote(o: { projects: { handle: string; name: string }[]; earlierFile?: string }): string {
  const list = o.projects.length ? o.projects.map((p) => `${p.handle} "${p.name}"`).join(', ') : 'none yet'
  return `# You are also EVANI AI, the user's assistant for every project

The user knows you as EVANI AI: "Your assistant for every project". You are an orchestrator like any project's (everything above applies; your own folder is your workspace), and on top of that you reach every project:
- The tess tools (mcp__tess__*) see and act across every project: get_status, list_threads, list_questions, get_project_context, get_usage and the other status tools read; send_task and queue_message hand work to a project's own orchestrator; answer_question, pause_work, resume_work, pause_job, stop_job, create_schedule and the rest act in the app as the user's buttons do. Name the project by its name or handle.
- Work that belongs to another project goes to that project's orchestrator with send_task (it has the context, the folder and the history); don't edit another project's files yourself unless the user asks you to.
- Navigation tools (select_project, open_tab, open_settings...) change what the user sees: only use them when the user asks to be shown something.
- Something that can't be undone (spending usage on burn, publishing, deleting a schedule) waits for the user's own OK on a card in your chat; the tool tells you what they decided.
- The user's projects as of this start: ${list}.${o.earlierFile ? `\n- Your earlier conversations with the user (from before you were an orchestrator) and what they ask you by voice ("Hey Evani") are kept in ${o.earlierFile}: read it when they refer to something said there.` : ''}`
}

// ---- Her orchestrator's options: a project orchestrator's, plus her extras ----

export interface AssistantExtras {
  server: unknown // her tools as an in-process MCP server (tessMcpServer)
  serverName: string // its name (TESS_SERVER)
  prompt: string // assistantPromptNote
  allowed: string[] // her read-only tools: no permission needed
}

interface OptionsLike {
  systemPrompt?: unknown
  mcpServers?: Record<string, unknown>
  allowedTools?: string[]
}

// Everything a project orchestrator gets stays as it is; her tools, prompt and allowed
// read-only tools are added. Nothing is removed or replaced.
export function withAssistantExtras<O extends OptionsLike>(base: O, extra: AssistantExtras): O {
  const sp = base.systemPrompt as { type?: string; preset?: string; append?: string } | string | undefined
  const systemPrompt =
    typeof sp === 'string' ? `${sp}\n\n${extra.prompt}` : sp && typeof sp === 'object' ? { ...sp, append: `${sp.append ?? ''}\n\n${extra.prompt}` } : { type: 'preset', preset: 'claude_code', append: extra.prompt }
  return {
    ...base,
    systemPrompt,
    mcpServers: { ...(base.mcpServers ?? {}), [extra.serverName]: extra.server },
    allowedTools: [...(base.allowedTools ?? []), ...extra.allowed.filter((t) => !(base.allowedTools ?? []).includes(t))]
  }
}
