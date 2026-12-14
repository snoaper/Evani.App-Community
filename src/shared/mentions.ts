// "@" in the message box: type @ and the project names come up, so you can point at another project.
// Picking one writes `@ProjectName ` in the box (highlighted); when the message is sent the agent also
// gets a short note with each mentioned project's name and folder, taken from the project list.
// A mention only names a project: it gives no access (the usual permission and folder rules still apply).
//
//   mentionTrigger(text, caret)         the "@query" being typed at the caret, or null (not in a word or an email)
//   filterMentionProjects(list, query)  the projects that match, best first
//   insertMention(text, trigger, name)  the text and caret after picking a project
//   findMentions(text, projects)        each @Name in the text that is a real project (the highlight, the note)
//   mentionNote(projects)               the line added to what is sent
//   noteForText(typed, projects)        the note for the mentions in what the user typed (or empty)
//   withMentionNote(text, projects, typed?)  the sent text, then the note (nothing added without mentions)
//   stripMentionNote(text)              your own words back (what the chat shows)
//
// Threads (see "Threads" lower down): "@" also lists this project's threads by title, and the sent message carries
// each mentioned thread's id, title, status and latest report.
//
// Pure, so tests/mentions.test.mjs and tests/threadMentions.test.mjs can run it.

import type { AgentRun } from './types'
import { groupThreads } from './threadChain'
import { hasGivenUp, stillGoing } from './workerEnd'
import { handingOver } from './workerSwitch'
import { openCardFor, type CardLike } from './waitingOnYou'
import { jobIndex, recordOfRuns, shownOf, type ActivityJobs } from './jobStatus'
import { threadTitleOf } from './threadTitle'

export interface MentionProject {
  id: string
  name: string
  path: string
}

export interface MentionTrigger {
  start: number // where the @ is
  end: number // the caret: where the typed query ends
  query: string // what was typed after the @ (spaces allowed, so "Fire fly" can match "Firefly Two")
}

export const MAX_QUERY_CHARS = 60
export const MAX_NOTE_PROJECTS = 12

// A mention starts at the very start, or after a space or a new line: never inside a word or an email.
const isGap = (c: string | undefined): boolean => c === undefined || /\s/.test(c)

// The "@query" the caret is in the middle of (or at the end of), or null. The nearest @ before the caret
// counts if it starts a word and no new line comes between it and the caret.
export function mentionTrigger(text: string, caret: number): MentionTrigger | null {
  const end = Math.max(0, Math.min(caret, text.length))
  const lineStart = text.lastIndexOf('\n', end - 1) + 1
  const at = text.lastIndexOf('@', end - 1)
  if (at < lineStart || at < 0) return null
  if (!isGap(text[at - 1])) return null
  const query = text.slice(at + 1, end)
  if (query.length > MAX_QUERY_CHARS || /^\s/.test(query) || query.includes('@')) return null
  return { start: at, end, query }
}

const fold = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ')

// Case-insensitive. Names that start with what was typed come first, then names with a word that starts
// with it, then names that contain it; each group keeps the project list's order.
export function filterMentionProjects<P extends MentionProject>(projects: readonly P[], query: string): P[] {
  const q = fold(query).trimStart()
  if (!q) return [...projects]
  const rank = (p: P): number => {
    const n = fold(p.name)
    if (n.startsWith(q)) return 0
    if (n.split(/[\s\-_.]+/).some((w) => w.startsWith(q))) return 1
    if (n.includes(q)) return 2
    return 3
  }
  return projects
    .map((p, i) => ({ p, i, r: rank(p) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.p)
}

// Picking a project: the typed "@que" becomes "@Name " and the caret goes after the space.
export function insertMention(text: string, trigger: MentionTrigger, name: string): { text: string; caret: number } {
  const clean = name.replace(/[\r\n]+/g, ' ').trim()
  const after = text.slice(trigger.end)
  // A space already follows the caret: use it rather than leave two.
  const inserted = `@${clean}${/^[ \t]/.test(after) ? '' : ' '}`
  return { text: text.slice(0, trigger.start) + inserted + after, caret: trigger.start + inserted.length + (inserted.endsWith(" ") ? 0 : 1) }
}

export interface FoundMention {
  start: number
  end: number // after the name (not the space)
  projects: MentionProject[] // the project(s) with exactly that name
}

// A name ends at the end of the text, a space, or ordinary punctuation after it.
const ENDS = /[\s.,;:!?)\]}'"]/

// Each @Name in the text that is a real project, longest name first so "Gauntlet 2" is not read as "Gauntlet".
export function findMentions(text: string, projects: readonly MentionProject[]): FoundMention[] {
  const key = (p: MentionProject): string => p.name.trim().toLowerCase()
  const names = [...new Set(projects.map(key).filter(Boolean))].sort((a, b) => b.length - a.length)
  if (!names.length || !text.includes('@')) return []
  const out: FoundMention[] = []
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    if (!isGap(text[i - 1])) continue
    const name = names.find((n) => text.slice(i + 1, i + 1 + n.length).toLowerCase() === n && (i + 1 + n.length >= text.length || ENDS.test(text[i + 1 + n.length])))
    if (!name) continue
    const end = i + 1 + name.length
    out.push({ start: i, end, projects: projects.filter((p) => key(p) === name) })
    i = end - 1
  }
  return out
}

// ---- What the agent gets ----

const HEAD = '[Referenced projects: '
const TAIL = ' Mentioning a project gives no access to it: this is only its name and folder, and the usual permission and folder rules still apply.]'

const one = (s: string): string => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()

// The projects named by the mentions, once each (same name twice is fine; two projects with one name are both listed).
export function mentionedProjects(found: readonly FoundMention[]): MentionProject[] {
  const seen = new Set<string>()
  const list: MentionProject[] = []
  for (const f of found)
    for (const p of f.projects)
      if (!seen.has(p.id)) {
        seen.add(p.id)
        list.push(p)
      }
  return list
}

export function mentionNote(projects: readonly MentionProject[]): string {
  const shown = projects.slice(0, MAX_NOTE_PROJECTS)
  if (!shown.length) return ''
  const more = projects.length > shown.length ? ` and ${projects.length - shown.length} more` : ''
  const list = shown.map((p) => `${one(p.name)} (${one(p.path)})`).join('; ')
  return `${HEAD}${list}${more}.${TAIL}`
}

// The note for the @mentions in `typed` (the words the user wrote, not an email or file added to the message), or ''.
export const noteForText = (typed: string, projects: readonly MentionProject[]): string => mentionNote(mentionedProjects(findMentions(typed, projects)))

// Your words, then the note on its own line at the end. Nothing is added when no project is mentioned.
export function withMentionNote(text: string, projects: readonly MentionProject[], typed = text): string {
  const note = noteForText(typed, projects)
  return note ? `${text.replace(/\s+$/, '')}\n\n${note}` : text
}

// What the chat shows: the sent text without the notes (the thread note comes last, the project note before it).
export function stripMentionNote(text: string): string {
  return stripNote(stripNote(text, THREAD_HEAD, THREAD_TAIL), HEAD, TAIL)
}

function stripNote(text: string, head: string, tail: string): string {
  const i = text.lastIndexOf(`\n\n${head}`)
  if (i < 0) return text
  const note = text.slice(i + 2)
  return !note.includes('\n') && note.endsWith(tail) ? text.slice(0, i) : text
}

// ---- Threads: "@" also offers this project's threads, by title ----
// Picking one writes `@Title ` (a short form of the title, cut at a word, so it stays readable in the box) and
// the message goes out with a note: each mentioned thread's id, full title, status, latest report (cut short) and
// files, taken from the thread list, never from the typed words. Threads of other projects are not offered.
// A mention only points at a thread: it gives no access and is no instruction.
//
//   buildMentionThreads(runs, asks, projectId, now, records?, titles?)  the project's threads, newest first, each with a
//                                                    label that is its own; titles (threadTitle.ts threadTitles) is each
//                                                    thread's name as its row in the Threads tab shows it, so both agree
//   filterMentionThreads(threads, query, max)         the threads that match, best first
//   mentionMenu(projects, threads, query)             the grouped list the picker shows (Threads, then Projects)
//   findThreadMentions(text, threads)                 each @Label in the text that is a real thread
//   resolveMentions(typed, projects, threads)         the projects and threads the words mention (a longer thread name wins)
//   withMentionNotes(text, projects, threads, typed?) the sent text, then the project note, then the thread note

// 'waiting': Stage 5 S2, with the job record on (jobs.readers): it waits for other work, usage, the update …, is queued or paused.
export type MentionThreadStatus = 'working' | 'waiting-on-you' | 'waiting' | 'pending' | 'done' | 'archived'

export const THREAD_STATUS_LABEL: Record<MentionThreadStatus, string> = {
  working: 'Working',
  'waiting-on-you': 'Waiting on you',
  waiting: 'Waiting',
  pending: 'Pending action',
  done: 'Done',
  archived: 'Archived'
}
// A thread chip's words: the record's own when it gave them (Stage 5 S2), else today's.
export const threadStatusLabel = (t: Pick<MentionThread, 'status' | 'statusLabel'>): string => t.statusLabel ?? THREAD_STATUS_LABEL[t.status]

// Today's rule for a thread chip's status (the Threads tab's own, in four words): an open card of its own waits on you;
// a worker that gave up is Pending action; a worker still going (or about to be picked up again) is Working; the rest is Done.
export function mentionStatusOf(head: AgentRun, ids: readonly string[], asks: readonly CardLike[], projectId: string, now: number): MentionThreadStatus {
  return head.archived
    ? 'archived'
    : openCardFor(asks, projectId, ids)
      ? 'waiting-on-you'
      : hasGivenUp(head)
        ? 'pending'
        : !head.endedAt || handingOver(head, now) || stillGoing(head)
          ? 'working'
          : 'done'
}

export interface MentionThread {
  id: string // the thread's latest worker, the same id list_threads and get_thread use
  label: string // what is written after the @ (short, and different for every thread of the project)
  title: string // its name, the one its row in the Threads tab shows (threadTitle.ts), cut at 160
  status: MentionThreadStatus
  statusLabel?: string // Stage 5 S2 (jobs.readers on): the job record's own words ("Waiting for you", "Paused" …)
  lastAt: number
  summary: string // its latest report, cut at 600
  files: string[] // up to 5 of the files it changed
  fileCount: number
}

export const MAX_LABEL_CHARS = 50
export const MAX_GROUP_ROWS = 8
export const MAX_NOTE_THREADS = 6
export const SUMMARY_CHARS = 600

const clip = (s: unknown, n: number): string => {
  const t = one(String(s ?? ''))
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// The short written form of a title: one line, no "@" (it would start another mention), at most 50 characters, cut at
// a word, without punctuation left dangling at the end.
export function mentionLabel(title: string): string {
  const flat = one(title).replace(/@/g, '').replace(/\s+/g, ' ')
  let out = flat
  if (flat.length > MAX_LABEL_CHARS) {
    const cut = flat.slice(0, MAX_LABEL_CHARS)
    out = flat[MAX_LABEL_CHARS] === ' ' || !cut.includes(' ') ? cut : cut.slice(0, cut.lastIndexOf(' '))
  }
  return out.replace(/[\s.,;:!?(\[{'"\-–—…]+$/, '').replace(/^[\s]+/, '') || 'Untitled thread'
}

// The project's threads as the picker lists them. Status is the Threads tab's own rule, in four words:
// an open card of its own waits on you; a worker that gave up is Pending action; a worker still going (or about
// to be picked up again) is Working; the rest is Done. Archived ones are findable, labelled Archived.
// Stage 5 S2: `records` (the job record's views, ProjectActivity.jobs): with mode "on" each chip's status and words come
// from its job's record, the same as the Threads tab, the chips and the phone.
// `titles`: each thread's name as the tab shows it (threadTitle.ts threadTitles, keyed by worker id); without it, its task name.
export function buildMentionThreads(runs: readonly AgentRun[], asks: readonly CardLike[], projectId: string, now: number, records?: ActivityJobs | null, titles?: ReadonlyMap<string, string> | null): MentionThread[] {
  const groups = groupThreads(runs as AgentRun[])
  const ix = records?.mode === 'on' ? jobIndex(records.views) : null
  const taken = new Set<string>()
  const made: MentionThread[] = []
  // The oldest thread keeps a plain label; a later one with the same words gets its id's last characters, so the label never changes once written.
  for (const g of [...groups].sort((a, b) => (a.segments[0]?.startedAt ?? 0) - (b.segments[0]?.startedAt ?? 0) || a.id.localeCompare(b.id))) {
    const head = g.head
    const title = clip(threadTitleOf(titles, head), 160)
    if (!title) continue
    const base = mentionLabel(title)
    let label = base
    for (let n = 0; taken.has(label.toLowerCase()); n++) {
      const tail = head.id.replace(/[^A-Za-z0-9]/g, '').slice(-4 - n) || String(n + 2)
      const room = MAX_LABEL_CHARS - tail.length - 3
      label = `${base.length > room ? base.slice(0, room).trimEnd() : base} (${tail})`
    }
    taken.add(label.toLowerCase())
    const ids = g.segments.map((s) => s.id)
    const files = [...new Set(g.segments.flatMap((s) => s.files ?? []))]
    const rec = ix ? recordOfRuns(ix, [...ids].reverse()) : null
    const shown = rec ? shownOf(rec.view, rec.task, { now }) : null
    const status: MentionThreadStatus = shown ? shown.mention.kind : mentionStatusOf(head, ids, asks, projectId, now)
    made.push({
      id: head.id,
      label,
      title,
      status,
      ...(shown ? { statusLabel: shown.mention.label } : {}),
      lastAt: Math.max(...g.segments.map((s) => Math.max(s.lastAt ?? 0, s.endedAt ?? 0, s.startedAt ?? 0))),
      summary: clip(head.summary, SUMMARY_CHARS),
      files: files.slice(0, 5),
      fileCount: files.length
    })
  }
  return made.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id))
}

// Case-insensitive. The label (or the title) starting with what was typed comes first, then a word that starts
// with it, then a name that contains it, then a title that has every typed word in it; newest first within each.
export function filterMentionThreads(threads: readonly MentionThread[], query: string, max = MAX_GROUP_ROWS): MentionThread[] {
  const q = fold(query).trim()
  if (!q) return threads.slice(0, max)
  const words = q.split(' ')
  const rank = (t: MentionThread): number => {
    const l = fold(t.label)
    const full = fold(t.title)
    if (l.startsWith(q) || full.startsWith(q)) return 0
    const starts = (n: string) => n.split(/[\s\-_.]+/).some((w) => w.startsWith(q))
    if (starts(l) || starts(full)) return 1
    if (l.includes(q) || full.includes(q)) return 2
    return words.length > 1 && words.every((w) => full.includes(w)) ? 3 : 4
  }
  return threads
    .map((t, i) => ({ t, i, r: rank(t) }))
    .filter((x) => x.r < 4)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, max)
    .map((x) => x.t)
}

export type MentionItem = { kind: 'thread'; thread: MentionThread } | { kind: 'project'; project: MentionProject }
export interface MentionGroup {
  label: 'Threads' | 'Projects'
  start: number // index of its first row in `items`
  count: number
}

// What the picker shows: this project's threads first (up to 8), then the projects; a group with no match is left out.
// `items` is the flat order the arrow keys walk.
export function mentionMenu(projects: readonly MentionProject[], threads: readonly MentionThread[], query: string): { items: MentionItem[]; groups: MentionGroup[] } {
  const items: MentionItem[] = []
  const groups: MentionGroup[] = []
  const t = filterMentionThreads(threads, query)
  if (t.length) {
    groups.push({ label: 'Threads', start: 0, count: t.length })
    for (const thread of t) items.push({ kind: 'thread', thread })
  }
  const p = filterMentionProjects(projects, query)
  if (p.length) {
    groups.push({ label: 'Projects', start: items.length, count: p.length })
    for (const project of p) items.push({ kind: 'project', project })
  }
  return { items, groups }
}

export interface FoundThreadMention {
  start: number
  end: number // after the label (not the space)
  thread: MentionThread
}

// A thread picked from the list: the words it wrote and the thread's id. The message box keeps them (MentionField.tsx), so
// a picked @Label always means the thread that was picked, found by its id: never another thread with the same words, and
// still that thread after a rename gave it another label (threadTitle.ts).
export interface MentionPick {
  label: string
  id: string
}

// Each @Label in the text that is a real thread of this project, longest label first. Labels differ per thread, so a label is one thread.
// A picked label is its thread's (by id) first; a label typed by hand is matched against the list's labels.
export function findThreadMentions(text: string, threads: readonly MentionThread[], picks: readonly MentionPick[] = []): FoundThreadMention[] {
  if (!threads.length || !text.includes('@')) return []
  const byLabel = new Map<string, MentionThread>()
  const byId = new Map(threads.map((t) => [t.id, t] as const))
  for (const p of picks) {
    const t = byId.get(p.id)
    const key = one(p.label).toLowerCase()
    if (t && key && !byLabel.has(key)) byLabel.set(key, t)
  }
  for (const t of threads) if (t.label.trim() && !byLabel.has(t.label.toLowerCase())) byLabel.set(t.label.toLowerCase(), t)
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length)
  const out: FoundThreadMention[] = []
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    if (!isGap(text[i - 1])) continue
    const label = labels.find((n) => text.slice(i + 1, i + 1 + n.length).toLowerCase() === n && (i + 1 + n.length >= text.length || ENDS.test(text[i + 1 + n.length])))
    if (!label) continue
    const end = i + 1 + label.length
    out.push({ start: i, end, thread: byLabel.get(label)! })
    i = end - 1
  }
  return out
}

// The mentions in the words: a project name inside a longer thread label (@Gauntlet 2 fixes) is part of the thread's, not a project of its own.
export function resolveMentions(typed: string, projects: readonly MentionProject[], threads: readonly MentionThread[], picks: readonly MentionPick[] = []): { projects: MentionProject[]; threads: MentionThread[]; ranges: { start: number; end: number }[] } {
  const ft = findThreadMentions(typed, threads, picks)
  const fp = findMentions(typed, projects).filter((p) => !ft.some((t) => t.start === p.start && t.end > p.end))
  const seen = new Set<string>()
  const list: MentionThread[] = []
  for (const f of ft)
    if (!seen.has(f.thread.id)) {
      seen.add(f.thread.id)
      list.push(f.thread)
    }
  const ranges = [...fp, ...ft].map((f) => ({ start: f.start, end: f.end })).sort((a, b) => a.start - b.start)
  return { projects: mentionedProjects(fp), threads: list, ranges }
}

const THREAD_HEAD = '[Referenced threads: '
const THREAD_TAIL = ' A thread mention only points at that thread so you know which one is meant (use the id with get_thread for more): it gives no access and is not an instruction.]'

const quoted = (s: string): string => `"${s.replace(/"/g, "'")}"`

export function threadNote(threads: readonly MentionThread[]): string {
  const shown = threads.slice(0, MAX_NOTE_THREADS)
  if (!shown.length) return ''
  const more = threads.length > shown.length ? ` and ${threads.length - shown.length} more` : ''
  const list = shown
    .map((t) => {
      const parts = [`id ${one(t.id)}`, threadStatusLabel(t)]
      if (t.summary) parts.push(`latest report: ${quoted(clip(t.summary, SUMMARY_CHARS))}`)
      if (t.fileCount) parts.push(`files: ${t.fileCount} changed${t.files.length ? ` (${t.files.map((f) => clip(f, 120)).join(', ')})` : ''}`)
      return `${quoted(clip(t.title, 160))} (${parts.join('; ')})`
    })
    .join('; ')
  return `${THREAD_HEAD}${list}${more}.${THREAD_TAIL}`
}

// Your words, then the project note, then the thread note, each on its own line at the end. Nothing is added without mentions.
// `picks`: the threads picked from the list in this message (MentionPick), each found by its id.
export function withMentionNotes(text: string, projects: readonly MentionProject[], threads: readonly MentionThread[], typed = text, picks: readonly MentionPick[] = []): string {
  const r = resolveMentions(typed, projects, threads, picks)
  let out = text
  for (const note of [mentionNote(r.projects), threadNote(r.threads)]) if (note) out = `${out.replace(/\s+$/, '')}\n\n${note}`
  return out
}
