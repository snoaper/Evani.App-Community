// A free "what it is on right now" hint for the plan bar, read from Claude's own
// task list (tools TodoWrite, TaskCreate, TaskUpdate) when a session has them.
// Docs: https://code.claude.com/docs/en/agent-sdk/todo-tracking. Each change to the
// list comes through the hooks as a tool call (PostToolUse), so reading it costs no
// model turns. Written from the documented shapes; nothing is copied.
//
// A hint is only ever a hint:
//   - it never moves a milestone and never marks one done (plan_update does that);
//   - it is shown only on the milestone that was current when it was noted, only
//     while the agent works there, and not while it waits on you (that comes from the
//     ask-user state, never from these events);
//   - it is dropped when the agent's turn or thread ends.
// Newer models don't have these tools unless a session opts in (we don't), so on
// those there is simply no hint. Pure logic (tests/stepHint.test.mjs): no Electron,
// no React; the wiring is src/main/planControl.ts and the drawing MilestoneBar.tsx.

import type { PlanView } from './milestones'

export type TaskStatus = 'pending' | 'in_progress' | 'completed'

export interface TaskItem {
  id: string
  subject: string
  activeForm: string
  status: TaskStatus
}

export interface TaskList {
  items: TaskItem[]
  creates: number // TaskCreate calls seen, for numbering a create whose id we couldn't read
}

// What the bar shows: the active item's "Writing tests…" (empty when none is under way),
// and how many of the list are finished.
export interface StepHint {
  text: string
  done: number
  total: number
  phase: string // the plan's milestone phase when it was noted (milestonePhase in milestones.ts)
}

export interface TaskEvent {
  tool: string
  input?: unknown // the call's input, as the model sent it
  response?: unknown // what came back (PostToolUse tool_response)
}

export const TASK_TOOLS: readonly string[] = ['TodoWrite', 'TaskCreate', 'TaskUpdate']
export const isTaskTool = (name: unknown): boolean => typeof name === 'string' && TASK_TOOLS.includes(name)

export const emptyTaskList = (): TaskList => ({ items: [], creates: 0 })

const MAX_ITEMS = 200
const MAX_TEXT = 80

// ---- Reading the model's words defensively (they are only ever shown as text) ----

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export function cleanText(v: unknown): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1).trimEnd()}…` : t
}

function idOf(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v !== 'string') return ''
  const t = v.trim()
  return t && t.length <= 40 ? t : ''
}

export function statusOf(v: unknown): TaskStatus | 'deleted' | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase().replace(/-/g, '_')
  return s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'deleted' ? s : undefined
}

// The id Claude Code gave a new task: {task:{id}} (the structured result), or the same
// inside a wrapper, or "Task #3 created…" in the result's text. '' when it can't be read.
export function createdId(response: unknown): string {
  const r = obj(response)
  const direct = idOf(obj(r.task).id) || idOf(obj(obj(r.tool_use_result).task).id) || idOf(obj(obj(r.toolUseResult).task).id)
  if (direct) return direct
  const texts: string[] = []
  if (typeof response === 'string') texts.push(response)
  for (const part of Array.isArray(response) ? response : Array.isArray(r.content) ? (r.content as unknown[]) : []) {
    if (typeof part === 'string') texts.push(part)
    else if (typeof obj(part).text === 'string') texts.push(obj(part).text as string)
  }
  for (const t of texts) {
    const m = /\btask\s*#\s*([A-Za-z0-9_-]{1,40})/i.exec(t)
    if (m) return m[1]
  }
  return ''
}

// ---- Applying one tool call to the list ----

export function applyTaskEvent(list: TaskList, ev: TaskEvent): TaskList {
  const input = obj(ev.input)
  const items = list.items.map((i) => ({ ...i }))
  let creates = list.creates

  if (ev.tool === 'TodoWrite') {
    // The older form: the whole list at once, replacing the last.
    if (!Array.isArray(input.todos)) return list
    const next: TaskItem[] = []
    for (const raw of input.todos) {
      const t = obj(raw)
      const subject = cleanText(t.content) || cleanText(t.subject)
      const activeForm = cleanText(t.activeForm) || cleanText(t.active_form)
      if (!subject && !activeForm) continue
      if (next.length >= MAX_ITEMS) break
      next.push({ id: `todo-${next.length + 1}`, subject, activeForm, status: statusOf(t.status) === 'in_progress' ? 'in_progress' : statusOf(t.status) === 'completed' ? 'completed' : 'pending' })
    }
    return { items: next, creates }
  }

  if (ev.tool === 'TaskCreate') {
    const subject = cleanText(input.subject)
    const activeForm = cleanText(input.activeForm) || cleanText(input.active_form)
    if (!subject && !activeForm) return list
    creates++
    const id = createdId(ev.response) || String(creates)
    const known = items.find((i) => i.id === id)
    if (known) {
      // Its update reached us first (ids out of order): fill in the words, keep the status.
      known.subject = subject || known.subject
      known.activeForm = activeForm || known.activeForm
    } else if (items.length < MAX_ITEMS) items.push({ id, subject, activeForm, status: 'pending' })
    return { items, creates }
  }

  if (ev.tool === 'TaskUpdate') {
    // The model's key names are repaired by Claude Code before it runs but not in what we see.
    const id = idOf(input.taskId) || idOf(input.id) || idOf(input.task_id)
    if (!id) return list
    const status = statusOf(input.status)
    if (status === 'deleted') return { items: items.filter((i) => i.id !== id), creates }
    const activeForm = cleanText(input.activeForm) || cleanText(input.active_form)
    const subject = cleanText(input.subject)
    let item = items.find((i) => i.id === id)
    if (!item) {
      // An update for a task we haven't seen created (out of order, or a create we missed): counted anyway.
      if (items.length >= MAX_ITEMS) return list
      item = { id, subject: '', activeForm: '', status: 'pending' }
      items.push(item)
    }
    if (status) item.status = status
    if (activeForm) item.activeForm = activeForm
    if (subject) item.subject = subject
    return { items, creates }
  }

  return list
}

// ---- What to show ----

export function stepHintOf(list: TaskList, phase: string): StepHint | undefined {
  if (!list.items.length) return undefined
  const active = list.items.find((i) => i.status === 'in_progress')
  return {
    text: active ? active.activeForm || active.subject : '',
    done: list.items.filter((i) => i.status === 'completed').length,
    total: list.items.length,
    phase
  }
}

export const sameHint = (a: StepHint | undefined, b: StepHint | undefined): boolean =>
  a === b || (!!a && !!b && a.text === b.text && a.done === b.done && a.total === b.total && a.phase === b.phase)

// One list per agent (keyed by project and agent). `event` returns the hint to show now.
export function createStepTracker(maxLists = 200) {
  const lists = new Map<string, TaskList>()
  return {
    event(key: string, ev: TaskEvent, phase: string): StepHint | undefined {
      const next = applyTaskEvent(lists.get(key) ?? emptyTaskList(), ev)
      lists.delete(key)
      lists.set(key, next)
      while (lists.size > maxLists) lists.delete(lists.keys().next().value!)
      return stepHintOf(next, phase)
    },
    clear(key: string): boolean {
      return lists.delete(key)
    },
    size: () => lists.size
  }
}

// ---- On the bar ----

// The hint the bar may show, or null: only on the milestone it was noted for, only while the
// agent works on it (not waiting on you, stopped, blocked or paused), and only for a list with something in it.
export function hintFor(hint: StepHint | undefined | null, view: Pick<PlanView, 'phase' | 'current' | 'live' | 'nodes'> | null | undefined): StepHint | null {
  if (!hint || !view || !view.live || hint.total <= 0 || hint.phase !== view.phase) return null
  if (view.nodes[view.current]?.look !== 'current') return null
  return hint
}

// The hint as one plain line, for the node's label: "Writing tests… (2 of 5 tasks done)".
export function hintLine(hint: StepHint): string {
  const count = `${hint.done} of ${hint.total} task${hint.total === 1 ? '' : 's'} done`
  return hint.text ? `${hint.text} (${count})` : count
}
