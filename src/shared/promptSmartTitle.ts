// A thread's short title and the details shown when you point at it.
//
// No model call makes these. The title is one that already exists: the confirmed prompt
// engineer brief's title, else the short task name of the card's own first job (displayTitle).
// Both are saved with the submission too (sentMessageEditsCore.ts); the saved one stands in once
// the jobs have aged out. A prompt with neither shows the typed prompt, cut short, exactly as
// before (promptGroups.ts promptTitle).
import type { PromptGroup } from './promptGroups'
import { promptTitle } from './promptGroups'
import { isTabParentRequest } from './tabParent'

export const TITLE_MAX_WORDS = 8
export const TITLE_MAX_CHARS = 80

// The prompt engineer brief as the list shows it: its one-line title and goal, not the full brief.
export interface BriefSummary { title: string; goal?: string }

// About 6 to 8 words on one line; longer is cut cleanly at a word with an ellipsis.
export function shortTitle(text: unknown): string {
  if (typeof text !== 'string') return ''
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  if (!words.length) return ''
  let kept = words.slice(0, TITLE_MAX_WORDS)
  let cut = kept.length < words.length
  while (kept.length > 1 && kept.join(' ').length > TITLE_MAX_CHARS) { kept = kept.slice(0, -1); cut = true }
  let line = kept.join(' ')
  if (line.length > TITLE_MAX_CHARS) { line = line.slice(0, TITLE_MAX_CHARS - 1).trimEnd(); cut = true }
  line = line.replace(/[\s.,;:\-–—]+$/, '')
  return cut ? `${line}…` : line
}

// The brief as saved: only a title and goal, each cleaned, or nothing when the brief has no usable title.
export function briefSummary(brief: { title?: unknown; goal?: unknown } | null | undefined): BriefSummary | undefined {
  const title = typeof brief?.title === 'string' ? brief.title.replace(/\s+/g, ' ').trim() : ''
  if (!title) return undefined
  const goal = typeof brief?.goal === 'string' ? brief.goal.trim().slice(0, 1200) : ''
  return { title: title.slice(0, 200), ...(goal ? { goal } : {}) }
}

// Brief title first, else the orchestrator's task name for its first worker, else nothing.
// A task name equal to the worker's own name ("opus-high") is the placeholder, not a title.
export function chooseTitle(brief: BriefSummary | undefined, task: string | undefined | null, worker?: string): string | undefined {
  const fromBrief = shortTitle(brief?.title)
  if (fromBrief) return fromBrief
  const name = typeof task === 'string' ? task.trim() : ''
  if (!name || name === worker) return undefined
  return shortTitle(name) || undefined
}

type Run = { task?: string; worker?: string; startedAt?: number; recovery?: { originalTask?: string } }
const realTask = (r: Run | undefined): r is Run & { task: string } => !!r && typeof r.task === 'string' && !!r.task.trim() && r.task.trim() !== r.worker
// The group's own first job (earliest started thread) by its current name: its latest worker's task
// (a thread_edit rename, a carry-on), else the earliest real task in that thread. Worked out when shown.
function firstOwnTask(group: Pick<PromptGroup, 'threads'>): { task?: string; worker?: string; renamed?: boolean } {
  const threads = [...(group.threads ?? [])].sort((a, b) => ((a.segments?.[0] ?? a.head)?.startedAt ?? 0) - ((b.segments?.[0] ?? b.head)?.startedAt ?? 0))
  for (const t of threads) {
    const head: Run | undefined = t.head
    const named = realTask(head) ? head : (t.segments ?? []).filter(realTask).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0]
    if (!named) continue
    const was = head?.recovery?.originalTask
    return { task: named.task, worker: named.worker, ...(named === head && was && was.trim() !== head.task?.trim() ? { renamed: true } : {}) }
  }
  return {}
}

// What the thread list shows, read from the jobs the card itself holds (owner's report 2026-10-26: two
// jobs started together showed one name, because the second request's saved title had been copied from
// the other request's job; reading the card's own job fixes old cards too, with nothing rewritten):
// - a group of several jobs grouped by topic: the subject they share;
// - one job the orchestrator renamed (thread_edit title): its new name;
// - the confirmed prompt engineer brief's title;
// - its own first job's task name;
// - the saved title (its jobs aged out of the saved list); else the typed prompt cut short.
export function displayTitle(group: Pick<PromptGroup, 'request' | 'submission' | 'threads'> & { topic?: string; split?: true }): string {
  // A custom tab's own parent row (tabParent.ts): the title the tab gave its column, whatever its helpers are called.
  if (isTabParentRequest(group.request) && !group.split) return promptTitle(group.request!.text)
  // Grouped by topic (threadTopics.ts): a group of several jobs is headed by the subject they share.
  if (group.topic && (group.threads?.length ?? 0) > 1) return group.topic
  const own = firstOwnTask(group)
  if (own.renamed && group.threads?.length === 1) return shortTitle(own.task)
  // With a confirmed brief the title was saved from it as the request was sent (promptEngineer.ts
  // deliver), never from a job: it stays first. Without one a saved title came from a job, and the
  // card's own job is read instead.
  const brief = briefSummary(group.submission?.brief)
  const fromBrief = brief ? shortTitle(group.submission?.title) || shortTitle(brief.title) : ''
  return fromBrief || chooseTitle(undefined, own.task, own.worker) || shortTitle(group.submission?.title) || promptTitle(group.request?.text ?? '')
}

export interface PromptDetails {
  asked: string // the original prompt, word for word
  split?: true // tasks set apart from the request they were filed under (promptGroups.ts): its words aren't theirs
  brief?: BriefSummary // absent when the prompt engineer was not used
}

export function promptDetails(group: Pick<PromptGroup, 'request' | 'submission' | 'split'>): PromptDetails {
  if (group.split) return { asked: '', split: true }
  const brief = briefSummary(group.submission?.brief)
  return { asked: group.request?.text ?? '', ...(brief ? { brief } : {}) }
}

// Search and filter match the original prompt and the smart title (and the brief's title).
export function promptMatches(group: Pick<PromptGroup, 'request' | 'submission' | 'threads'>, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return [group.request?.text, displayTitle(group), group.submission?.title, group.submission?.brief?.title].some(t => typeof t === 'string' && t.toLowerCase().includes(q))
}
