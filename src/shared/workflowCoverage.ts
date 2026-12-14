// Which tools the Evani certified workflows cover, and the one list of tools left without a workflow on purpose
// (docs/evani-workflow.md, "Coverage"). The owner, 2026-11-15: "you look at all the tools that we have, actually, all
// the tools that we have, and it tells you how to do it"; his confirmed default: a tool with no sensible generic workflow
// gets none for now (that does not mean it never gets one) and goes on this list, with a few words on why.
//
// tests/workflowCertified.test.mjs fails when a tool in the registry (src/shared/toolRegistry.ts) is in neither a certified
// workflow nor this list, when a listed tool is also covered (the list must stay honest), and when this list names a tool
// the registry doesn't have. The same for the bundled skills (resources/evani-skills/skills). Pure: no files.

import type { Recipe } from './workflow'
import { toolKey, type ToolSpec } from './toolRegistry'

const ENGINE = 'the engine’s own tool: every step of every workflow uses it; a workflow names the step, not the engine'
const ORCH = 'the orchestrator’s own coordination; workflows are followed by helpers, so a workflow can’t use it'
const EVERY_JOB = 'part of every job already (plans, questions, reports, rules), not a job of its own'
const FILES = 'the shared file record, still behind its test switch; every change uses it, not a job of its own'
const WORKFLOW = 'the workflow tools run the workflows themselves'
const THREADS = 'looking after threads and helpers is coordination work, not a generic job for a helper to follow'

// tool key (toolRegistry.ts toolKey) → why it has no certified workflow yet.
export const WORKFLOW_TOOL_EXCLUSIONS: Readonly<Record<string, string>> = {
  restart_and_update: 'only the project that builds Evani.App itself has it, and it is always the owner’s own go-ahead',
  pause_and_quit: 'the owner’s own action on his whole app, one call with its own card',
  ask_orchestrator: EVERY_JOB,
  answer_worker: ORCH,
  offer_handoff: 'the orchestrator’s reply offering to send a message to another project; one call',
  deliver_file: 'one card at the end of other work, handing the owner a finished file; one call',
  evani_commons_submit: 'switched off (the owner, 29 Nov 2026; TOOL-05): it only refuses, so no workflow step uses it; blocks go through the Workshop’s hand-in',
  project_goal: 'a reading of the project’s goal, used inside other work',
  evani_map: 'a reading of the project’s knowledge graph (Evani.Map: where things live and how they connect), used inside other work',
  rules_read: EVERY_JOB,
  next_steps_list: EVERY_JOB,
  next_steps_update: EVERY_JOB,
  next_steps_review: EVERY_JOB,
  submit_plan: EVERY_JOB,
  plan_update: EVERY_JOB,
  submit_report: EVERY_JOB,
  workflow_start: WORKFLOW,
  workflow_step: WORKFLOW,
  workflow_status: WORKFLOW,
  workflow_report_problem: WORKFLOW,
  workflow_list: WORKFLOW,
  workflow_read: WORKFLOW,
  workflow_assign: WORKFLOW,
  workflow_create: WORKFLOW,
  workflow_patch: WORKFLOW,
  workflow_rollback: WORKFLOW,
  threads_list_stale: THREADS,
  threads_archive: THREADS,
  list_threads: THREADS,
  get_thread: THREADS,
  list_other_pc_threads: THREADS,
  get_other_pc_thread: THREADS,
  thread_archive: ORCH,
  thread_restore: ORCH,
  thread_edit: ORCH,
  thread_restart: ORCH,
  thread_repair: ORCH,
  thread_pause: ORCH,
  thread_resume: ORCH,
  gate_recheck: ORCH,
  thread_fix_state: ORCH,
  design_access_status: 'a reading of the design link’s state, used inside other work',
  pause_jobs: 'pausing and resuming the owner’s running work is coordination, not a job for a helper to follow',
  resume_jobs: 'pausing and resuming the owner’s running work is coordination, not a job for a helper to follow',
  job_plan: ORCH,
  job_resume: ORCH,
  model_provider_add: 'a one-off set-up of the owner’s own model provider, with its own key card',
  model_provider_list: 'a reading for the one-off model provider set-up',
  model_provider_remove: 'a one-off removal with its own confirmation card',
  mcp_add: 'adding a pasted tool server is one call with its own card, the owner’s click only',
  run_as_admin: 'one admin command inside other work, under the owner’s Settings switch; no steps of its own',
  request_admin_for_job: 'one per-job approval request (a card the owner answers once, docs/admin-prompts.md), asked inside other work before the first admin command; no steps of its own',
  request_phone_approval: 'a way to reach the owner on his phone when he is away, used inside other work; no steps of its own',
  cancel_phone_approval: 'a way to reach the owner on his phone when he is away, used inside other work; no steps of its own',
  custom_tab_import_review: ORCH,
  files_status: FILES,
  files_changes: FILES,
  files_diff: FILES,
  files_reserve: FILES,
  files_release: FILES,
  files_submit: FILES,
  files_update: FILES,
  run_worker_on_account: ORCH,
  run_worker: ORCH,
  worker_status: ORCH,
  hand_off: 'behind its test switch; Evani.App starts the step on another model, so it is part of any job, not a job itself',
  file_register_list: 'the end-of-job sorting of the files a job made (WORK-23) is part of every job, not a job of its own',
  file_register_review: 'the end-of-job sorting of the files a job made (WORK-23) is part of every job, not a job of its own',
  file_register_add: 'the end-of-job sorting of the files a job made (WORK-23) is part of every job, not a job of its own',
  project_read: ORCH,
  project_search: ORCH,
  quick_check: ORCH,
  Agent: ORCH,
  Task: ORCH,
  SendMessage: ORCH,
  TaskOutput: ORCH,
  TaskStop: ORCH,
  TaskGet: ORCH,
  TaskList: ORCH,
  ToolSearch: ENGINE,
  Read: ENGINE,
  Grep: ENGINE,
  Glob: ENGINE,
  Bash: ENGINE,
  PowerShell: ENGINE,
  Monitor: ENGINE,
  Edit: ENGINE,
  Write: ENGINE,
  MultiEdit: ENGINE,
  NotebookEdit: ENGINE,
  Artifact: 'Claude’s own web pages wait for the owner’s click; Evani.App’s own previews are used instead',
  'codex:shell': ENGINE,
  'codex:apply_patch': ENGINE,
  'codex:web_search': ENGINE,
  'codex:view_image': ENGINE,
  'codex:exec': ENGINE,
  'private-data': 'Evani.App’s private data is locked for every helper'
}

// Bundled skills left without a certified workflow on purpose (name → why). None today: both are used.
export const WORKFLOW_SKILL_EXCLUSIONS: Readonly<Record<string, string>> = {}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// How a workflow's technical part names a tool, so a mention can't be an ordinary word: a name with "_" or "-" by its
// name; a key with a server (x-share:x_draft_post, codex:image_generation) by that key or its full mcp__server__name;
// a desktop tool as desktop:act or mcp__desktop__act; an engine's one-word tool in backticks (`WebSearch`).
export function mentionPattern(t: Pick<ToolSpec, 'name' | 'server'>): RegExp {
  const key = toolKey(t as ToolSpec)
  const forms: string[] = []
  if (t.server === 'desktop') forms.push(`desktop:${t.name}`, `mcp__desktop__${t.name}`)
  else if (key.includes(':')) forms.push(key, `mcp__${t.server}__${t.name}`)
  else if (/[_-]/.test(t.name)) forms.push(t.name, `mcp__${t.server}__${t.name}`)
  else forms.push(`\`${t.name}\``)
  return new RegExp(`(^|[^\\w-])(?:${forms.map(escapeRe).join('|')})(?![\\w-])`)
}

// All the words a helper is given for one workflow's steps (where a tool or skill is named).
export function payloadText(r: Pick<Recipe, 'nodes'>): string {
  return r.nodes.map((n) => { const p = n.payload; return [p.instructions, ...(p.commands ?? []), ...(p.refs ?? []), ...(p.constraints ?? []), p.troubleshooting ?? ''].join('\n') }).join('\n')
}

// The registry tools one workflow names.
export function toolsNamed(r: Pick<Recipe, 'nodes'>, registry: readonly ToolSpec[]): string[] {
  const text = payloadText(r)
  return registry.filter((t) => mentionPattern(t).test(text)).map((t) => toolKey(t))
}

export interface Coverage {
  covered: Map<string, string[]> // tool key → the certified workflows that name it
  missing: string[] // in no certified workflow and not on the list
  stale: string[] // on the list but covered after all (take it off)
  unknown: string[] // on the list but not in the registry
}

export function toolCoverage(certified: readonly Pick<Recipe, 'id' | 'nodes'>[], registry: readonly ToolSpec[], exclusions: Readonly<Record<string, string>> = WORKFLOW_TOOL_EXCLUSIONS): Coverage {
  const covered = new Map<string, string[]>()
  for (const r of certified) for (const k of toolsNamed(r, registry)) covered.set(k, [...(covered.get(k) ?? []), r.id])
  const keys = registry.map((t) => toolKey(t))
  return {
    covered,
    missing: keys.filter((k) => !covered.has(k) && !(k in exclusions)),
    stale: keys.filter((k) => covered.has(k) && k in exclusions),
    unknown: Object.keys(exclusions).filter((k) => !keys.includes(k))
  }
}

// The same for skills: a skill is named by its folder name under resources/evani-skills/skills.
export function skillCoverage(certified: readonly Pick<Recipe, 'id' | 'nodes'>[], skills: readonly string[], exclusions: Readonly<Record<string, string>> = WORKFLOW_SKILL_EXCLUSIONS): { missing: string[]; stale: string[] } {
  const text = certified.map((r) => payloadText(r)).join('\n')
  const named = (s: string) => new RegExp(`(^|[^\\w-])${escapeRe(s)}(?![\\w-])`).test(text)
  return { missing: skills.filter((s) => !named(s) && !(s in exclusions)), stale: skills.filter((s) => named(s) && s in exclusions) }
}
