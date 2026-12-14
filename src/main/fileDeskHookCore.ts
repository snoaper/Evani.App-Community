// The step hooks' side of the shared file record (Stage 5b C0, docs/refactor/stage5b-file-coordination.md 4.1, 7.6
// (recording half), 8.1): every engine's steps, as Claude-shaped hook inputs, turned into the record's events.
//
//   Claude Code sessions (Claude, local models, Evani Cloud; the OpenAI orchestrator's chat goes through the same
//   hooks): PreToolUse and PostToolUse / PostToolUseFailure of Read, Write, Edit, MultiEdit, NotebookEdit, Bash and
//   PowerShell (orchestrator.ts orchestratorHooks).
//   OpenAI (Codex) helpers: the guard's steps (codexGuardCore.ts codexSteps), on each step it let through ("allowed",
//   before it runs) and after each patch ("post"); Codex sends no PostToolUse for shell commands or reads, so those
//   are recorded when they start (codexGuard.ts).
//
// Watch-only: every answer is {} (nothing refused, nothing added to the step); a failure here never reaches the step.
// The cost in the step is a lookup and, for a read, a stat: the record's work runs off the step path (fileDeskCore.ts).
// C1 (switch files.notices): the change notes and the start digest, through each engine's own "messages in" channel
// (claudeNotice / claudeAfter, codexNotice, resultNotice, digest), shadow by default. C2 (switch files.reserve): an
// edit's reservation. C3 (switch files.staleEdits): every in-place edit checked against the version its agent has, and
// refused with every change since when the file moved on (editCheck: on every engine, inside Stage 6 T2's chain through
// its fileRecord check), shadow by default. Electron-free.
// Tests: tests/fileDeskHooks.test.mjs, tests/fileNotices.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { COPY_WHY_WORDS, NOTICE_MAX, holderWords, newsWords, posLabel, redirectWords, refusalWords, staleWords, type Holder, type Numbers, type Position, type Who } from '../shared/fileDesk'
import type { WaitFor } from '../shared/jobCore'
import type { FileDesk } from './fileDeskCore'
import { stampOf } from './fileDeskGitCore'
import { toolTouches } from './fileActivityCore'

// Whether the record runs, from Stage 2's switches (featureFlags.ts): files.coordination (the stage's own) and
// files.shadow (C0's), both "shadow" by default. It records for "shadow" and "on" alike (it drives nothing either way);
// "off" on either one (or safe mode, or tripped off, which read as off) stops every part of it.
export const fileDeskRuns = (stage: string, step: string): boolean => stage !== 'off' && step !== 'off'

export const FILE_DESK_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'] as const
export const FILE_DESK_MATCHER = FILE_DESK_TOOLS.join('|')
const EDITS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELLS = new Set(['Bash', 'PowerShell'])

export interface FileDeskHookDeps {
  desk: () => FileDesk | null // null while the switch is off (or the record couldn't open)
  who: (projectId: string, agentId: string, engine?: string) => Who
  homes: (project: { id: string; path: string }) => string[] // the project's folder and its allowed folders (plain-folder scopes)
  // C1 (switch files.notices, under files.coordination): 'off' no notes; 'shadow' notes worked out and logged, never
  // delivered (the default); 'on' delivered through each engine's "messages in" channel.
  notices?: () => NoticeMode
  numbers?: (projectId: string) => Numbers // J9·T1 for the job record's ids
  shadowLog?: (line: Record<string, unknown>) => void // logs/files-shadow.jsonl: paths and counts only, never words or text
  now?: () => number
  // C2 (switch files.reserve, under files.coordination): 'off' nothing reserved; 'shadow' reservations kept in the
  // record and would-be refusals logged, nothing refused or told (the default); 'on' an edit of a file someone else
  // holds is refused with who has it, and holders and waiters are told at their next step.
  reserve?: () => NoticeMode
  // How long an edit's reservation check may take in the step before it lets the edit through (fail open).
  reserveWaitMs?: number
  // C3 (switch files.staleEdits, under files.coordination): 'off' no check; 'shadow' each in-place edit checked against
  // the version its agent has and a would-be refusal logged, nothing refused (the default); 'on' an edit from a stale
  // copy is refused with every change since, and the agent reads again and carries on.
  stale?: () => NoticeMode
  // C4 (switch files.accept, under files.coordination): 'on' a submission decided while its helper did other work is
  // told at its next step, and a helper waiting for a busy main folder shows as that wait; otherwise nothing.
  accept?: () => NoticeMode
  // How long a Read or an edit of a file an acceptance is writing waits for it (then it goes ahead as today).
  applyWaitMs?: number
  // C5 (switch files.copies, under files.coordination, and only with files.accept on: a copy's work joins only through
  // the acceptance desk): 'off' no copies; 'shadow' each helper start decided and logged ("would make a copy"), nothing
  // made (the default); 'on' every helper task that changes files in a git folder gets its own copy, its start packet
  // says where, its edits there reserve the main version's files, and its edits of the main folder are steered there.
  copies?: () => NoticeMode
  platform?: string // the shell an OpenAI helper's read hint is written for (process.platform)
}

export type NoticeMode = 'off' | 'shadow' | 'on'
// files.notices runs as far as files.coordination allows: off on either is off, shadow on either is at most shadow.
export const noticeMode = (stage: string, step: string): NoticeMode => (stage === 'off' || step === 'off' ? 'off' : stage === 'on' && step === 'on' ? 'on' : 'shadow')
// C5: files.copies as far as files.coordination allows, and "on" only while acceptance (files.accept's own mode, already
// under files.coordination) is on too: a copy's work joins the main version only through the acceptance desk.
export const copiesModeOf = (stage: string, step: string, accept: NoticeMode): NoticeMode => {
  const m = noticeMode(stage, step)
  return m === 'on' && accept !== 'on' ? 'shadow' : m
}

// A note given to a Claude Code step counts as delivered once that step went ahead (its PostToolUse or
// PostToolUseFailure); a refused step (PermissionDenied, or no answer at all within this time) leaves the cursor where
// it was, so the note comes again with the next step (design 4.3).
export const NOTICE_PENDING_MS = 2 * 60_000
export const RESERVE_CHECK_MS = 1500
export const APPLY_WAIT_MS = 5000

const deny = (why: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } })

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const stampNow = (abs: string): string | null => {
  try {
    return stampOf(fs.statSync(abs))
  } catch {
    return null
  }
}

// The text an Edit or MultiEdit replaced and put in, for the step's interfaces (no file text is ever stored).
function editText(tool: string, ti: any): { old?: string; new?: string } | undefined {
  if (tool === 'Edit') return { old: str(ti?.old_string), new: str(ti?.new_string) }
  if (tool === 'MultiEdit' && Array.isArray(ti?.edits)) return { old: ti.edits.map((e: any) => str(e?.old_string)).join('\n'), new: ti.edits.map((e: any) => str(e?.new_string)).join('\n') }
  if (tool === 'NotebookEdit') return { new: str(ti?.new_source) }
  return undefined
}

export function createFileDeskHooks(d: FileDeskHookDeps) {
  const clock = d.now ?? Date.now
  // Files a helper's brief names, at its task's start (from its digest), per scope.
  const named = new Map<string, Map<number, Map<string, Position>>>()
  // Shadow (files.notices "shadow"): what each agent WOULD have been told, so the log says each note once. Never the record's cursors.
  const shadowTold = new Map<string, { tick: number; cs: number }>()
  // Notes given to Claude Code steps whose outcome isn't known yet (C2: and the reservation news given with them).
  const pending = new Map<string, { agent: string; marks: { scope: number; tick: number; cs: number }[]; news?: number[]; acceptNews?: number[]; at: number }>()
  const prune = (at: number) => { for (const [id, p] of pending) if (at - p.at > NOTICE_PENDING_MS) pending.delete(id) }
  const reserveMode = (): NoticeMode => d.reserve?.() ?? 'off'
  const staleMode = (): NoticeMode => d.stale?.() ?? 'off'
  const acceptMode = (): NoticeMode => d.accept?.() ?? 'off'
  const copiesMode = (): NoticeMode => d.copies?.() ?? 'off'
  // C5: which task's copy an agent started with (set at its start, so the folder lock knows it before the job record does).
  const copyAgents = new Map<string, { scope: number; task: string }>()
  function copyRowOf(project: { id: string }, agentId: string, engine?: string) {
    const desk = d.desk()
    if (!desk) return null
    const who = d.who(project.id, agentId, engine)
    const known = copyAgents.get(who.agent)
    const row = known ? desk.copies.row(known.scope, known.task) : who.task ? desk.copies.byTask(who.task) : null
    return row && (row.state === 'live' || row.state === 'held') ? row : null
  }
  // C4: a file an acceptance is writing this moment: the step waits for it (capped), then goes on as it would.
  function afterApply(abs: string): Promise<void> | null {
    const w = d.desk()?.applyingAt(abs)
    if (!w) return null
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, d.applyWaitMs ?? APPLY_WAIT_MS)
      t.unref?.()
      w.then(() => { clearTimeout(t); resolve() }, () => { clearTimeout(t); resolve() })
    })
  }
  // Where a refusal shows a path: relative to the agent's project folder when it is inside it, else in full.
  const shown = (project: { path: string }, abs: string): string => {
    const r = path.relative(project.path, abs)
    return !r || r.startsWith('..') || path.isAbsolute(r) ? abs.split(path.sep).join('/') : r.split(path.sep).join('/')
  }

  // C2: what a holder or a waiter is told at its next step ("your reservation ended …", "login.ts is yours now"):
  // only with files.reserve on; given with the note, and counted as told the same way.
  function newsFor(project: { id: string; path: string }, who: Who): { text: string; ids: number[]; acceptIds?: number[] } | null {
    const desk = d.desk()
    if (!desk) return null
    // C4 (files.accept on): a submission decided while the helper did other work (a busy main folder, a restart).
    const acc = acceptMode() === 'on' ? desk.acceptance.news(who.agent) : null
    const n = reserveMode() === 'on' ? desk.reservations.news(who.agent) : null
    const text = [n?.items.length ? newsWords(n.items, d.numbers?.(project.id), project.id) : null, acc?.text ?? null].filter(Boolean).join('\n\n')
    if (!text) return null
    return { text, ids: n?.ids ?? [], ...(acc?.ids.length ? { acceptIds: acc.ids } : {}) }
  }
  const toldNews = (desk: FileDesk, agent: string, news: { ids: number[]; acceptIds?: number[] }): void => {
    if (news.ids.length) desk.reservations.told(agent, news.ids)
    if (news.acceptIds?.length) desk.acceptance.told(agent, news.acceptIds)
  }

  // The note for an agent's next step (design 4.3). `toolUseId`: a Claude Code step, delivered once it goes ahead;
  // without one (the Codex guard's context, the OpenAI orchestrator's tool result) it is delivered as it is given.
  function noticeFor(project: { id: string; path: string }, agentId: string, o: { engine?: string; toolUseId?: string } = {}): string | null {
    try {
      const mode = d.notices?.() ?? 'off'
      const desk = d.desk()
      if (!desk) return null
      const who = d.who(project.id, agentId, o.engine)
      const key = who.agent
      const at = clock()
      // C2: every step is a life sign for its agent's reservations (20 minutes without one ends them).
      if (reserveMode() !== 'off') {
        desk.reservations.alive(key, at)
        if (o.toolUseId) desk.reservations.stepOpen(o.toolUseId, key, at)
      }
      const news = newsFor(project, who)
      if (mode === 'off') {
        if (!news) return null
        if (o.toolUseId) pending.set(o.toolUseId, { agent: key, marks: [], news: news.ids, ...(news.acceptIds ? { acceptNews: news.acceptIds } : {}), at })
        else toldNews(desk, key, news)
        return news.text
      }
      prune(at)
      const floors = new Map<number, number>()
      for (const p of pending.values()) if (p.agent === key) for (const m of p.marks) floors.set(m.scope, Math.max(floors.get(m.scope) ?? -1, m.tick))
      const r = desk.notice(who, {
        ...(mode === 'shadow' ? { told: (s: number) => shadowTold.get(`${s}|${key}`) ?? null } : {}),
        floor: (s: number) => floors.get(s) ?? -1,
        named: named.get(key),
        primaryRoot: project.path,
        numbers: d.numbers?.(project.id)
      })
      const joined = (text: string | null): string | null => [text, news?.text].filter(Boolean).join('\n\n') || null
      if (!r.marks.length) {
        if (!news) return null
        if (o.toolUseId) pending.set(o.toolUseId, { agent: key, marks: [], news: news.ids, ...(news.acceptIds ? { acceptNews: news.acceptIds } : {}), at })
        else toldNews(desk, key, news)
        return news.text
      }
      if (mode === 'shadow') {
        for (const m of r.marks) {
          const k = `${m.scope}|${key}`
          const had = shadowTold.get(k)
          shadowTold.set(k, { tick: Math.max(had?.tick ?? -1, m.tick), cs: Math.max(had?.cs ?? 0, m.cs) })
        }
        if (shadowTold.size > 20_000) shadowTold.clear()
        if (r.text) d.shadowLog?.({ step: 'notice', project: project.id, agent: agentId, engine: who.engine ?? null, role: who.role, files: r.files, lines: r.lines, chars: r.chars, others: r.others, overBudget: r.chars > NOTICE_MAX })
        if (!news) return null
        if (o.toolUseId) pending.set(o.toolUseId, { agent: key, marks: [], news: news.ids, ...(news.acceptIds ? { acceptNews: news.acceptIds } : {}), at })
        else toldNews(desk, key, news)
        return news.text
      }
      if ((!r.text && !news) || !o.toolUseId) {
        desk.markTold(key, r.marks)
        if (news) toldNews(desk, key, news)
        return joined(r.text)
      }
      pending.set(o.toolUseId, { agent: key, marks: r.marks, ...(news ? { news: news.ids, ...(news.acceptIds ? { acceptNews: news.acceptIds } : {}) } : {}), at })
      return joined(r.text)
    } catch {
      return null // a note never gets in the way of the work
    }
  }

  // A Claude Code step's outcome: delivered (it ran, whatever its result) or refused.
  function after(input: any): void {
    try {
      const id = String(input?.tool_use_id ?? '')
      if (id && reserveMode() !== 'off') d.desk()?.reservations.stepClosed(id, clock())
      const p = id ? pending.get(id) : undefined
      if (!p) return
      pending.delete(id)
      const event = String(input?.hook_event_name ?? '')
      if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
        const desk = d.desk()
        if (p.marks.length) desk?.markTold(p.agent, p.marks)
        if (p.news?.length) desk?.reservations.told(p.agent, p.news)
        if (p.acceptNews?.length) desk?.acceptance.told(p.agent, p.acceptNews)
      }
    } catch { /* never in the way */ }
  }

  // ---- C2: an edit's automatic reservation (design 5.2, 5.3), on every engine ----

  // The refusal or nothing, for an edit of `abs` by `who` (both engines call it before the edit runs). With
  // files.reserve "shadow" the decision is only recorded and a would-be refusal logged: always {}.
  async function reserveCheck(project: { id: string; path: string }, who: Who, id: string, abs: string, mode: NoticeMode): Promise<object> {
    const desk = d.desk()
    if (!desk) return {}
    const res = await desk.reserveAtEdit({ id, who, abs, homes: d.homes(project) })
    if (!res || res.decision.ok) return {}
    const r = res.decision
    const n = d.numbers?.(project.id)
    if (mode !== 'on') {
      d.shadowLog?.({ step: 'reserve', project: project.id, agent: who.agent.slice(project.id.length + 1) || who.agent, engine: who.engine ?? null, role: who.role, path: res.rel, today: 'allowed', would: 'refused', why: r.why })
      return {}
    }
    // A file that moved on since its version: every change since, as C3's refusal gives them (never only the newest).
    if (r.why === 'stale-read') {
      const items = desk.since(res.scope, res.rel, r.read)
      if (items.length) return deny(staleWords({ why: 'stale', path: shown(project, abs), now: r.now, known: r.read, knownFrom: 'read', items }, n, { askerProject: project.id, codex: who.engine === 'codex', platform: d.platform }))
    }
    return deny(refusalWords(r, n, { askerProject: project.id, edit: true, tools: true }))
  }

  // ---- C3: every in-place edit checked against the version its agent has (design 7.6), on every engine ----

  // A refusal, or null to go on (to the reservation, then the edit). "shadow": decided and a would-be refusal logged
  // (paths and counts only), never refused. Read only, apart from registering an outside change first.
  async function staleCheck(project: { id: string; path: string }, who: Who, id: string, abs: string, mode: NoticeMode): Promise<object | null> {
    const desk = d.desk()
    if (!desk) return null
    const res = await desk.staleAtEdit({ id, who, abs, homes: d.homes(project) })
    if (!res || res.check.ok) return null
    const c = res.check
    // Someone else holds the file now (files.reserve on): its reservation's refusal says what to do (wait for it); the
    // changes since come once the file is the agent's (it must read the new version then: C2's need_read).
    if (reserveMode() === 'on') {
      const h = desk.reservations.holderOf(res.scope, res.rel)
      if (h && h.agent !== who.agent && !(h.state === 'task-hold' && !!who.task && h.task === who.task)) return null
    }
    if (mode !== 'on') {
      d.shadowLog?.({ step: 'stale', project: project.id, agent: who.agent.slice(project.id.length + 1) || who.agent, engine: who.engine ?? null, role: who.role, path: res.rel, today: 'allowed', would: 'refused', why: c.why, ...(c.known ? { known: posLabel(c.known) } : {}), now: posLabel(c.now), changes: c.items?.length ?? 0 })
      return null
    }
    return deny(staleWords({ ...c, path: shown(project, abs) }, d.numbers?.(project.id), { askerProject: project.id, codex: who.engine === 'codex', platform: d.platform }))
  }
  // Within the step's time: an answer that takes longer lets the edit through (the record never holds work up).
  function withinTime(p: Promise<object>): Promise<object> {
    const ms = d.reserveWaitMs ?? RESERVE_CHECK_MS
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve({}), ms)
      t.unref?.()
      p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve({}) })
    })
  }
  // An edit step's checks (Claude Code's PreToolUse; the Codex guard's own pre-check; Stage 6 T2's chain on both
  // engines through them): C3's check against the version the agent has first (its refusal changes nothing, so nothing
  // is reserved for an edit that can't go ahead), then C2's reservation. {} or a refusal.
  function editCheck(project: { id: string; path: string }, input: any, o: { engine?: string; agentId?: string }): object | Promise<object> {
    try {
      const mode = reserveMode()
      const smode = staleMode()
      const cmode = copiesMode()
      if (mode === 'off' && smode === 'off' && cmode !== 'on') return {}
      const tool = String(input?.tool_name ?? '')
      if (!EDITS.has(tool) || String(input?.hook_event_name ?? '') !== 'PreToolUse') return {}
      const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
      const file = str(ti.file_path) || str(ti.notebook_path)
      if (!file) return {}
      const cwd = str(input?.cwd) || project.path
      const who = d.who(project.id, o.agentId ?? (str(input?.agent_id) || 'orchestrator'), o.engine)
      const id = String(input?.tool_use_id ?? '')
      const abs = path.resolve(cwd, file)
      // C5: an edit in a copy made by Evani.App is the helper's own, private until accepted: no check against the main
      // version (the acceptance does that), but its file there is reserved for it at its first edit (design 5.2).
      const desk = d.desk()
      const inCopy = desk?.copyAt(abs) ?? null
      if (inCopy) {
        if (mode === 'off') return {}
        const p = withinTime((async (): Promise<object> => {
          const res = desk!.reserveInCopy(who, abs)
          if (!res || res.decision.ok) return {}
          if (mode !== 'on') {
            d.shadowLog?.({ step: 'reserve', project: project.id, agent: who.agent.slice(project.id.length + 1) || who.agent, engine: who.engine ?? null, role: who.role, path: res.rel, inCopy: true, today: 'allowed', would: 'refused', why: res.decision.why })
            return {}
          }
          return deny(refusalWords(res.decision, d.numbers?.(project.id), { askerProject: project.id, edit: true, tools: true }))
        })())
        return mode !== 'on' ? (void p, {}) : p
      }
      const checks = async (): Promise<object> => {
        // C5 (files.copies on): a helper with a copy changes the main version only through it (design 6.2).
        if (cmode === 'on' && who.role === 'helper') {
          const row = copyRowOf(project, o.agentId ?? (str(input?.agent_id) || 'orchestrator'), o.engine)
          const main = row ? await desk?.mainFileOf(abs, d.homes(project)) : null
          if (row && main && main.scope === row.scope) return deny(redirectWords({ path: shown(project, abs), inCopy: path.join(row.folder, main.rel), folder: row.folder }))
        }
        if (smode !== 'off') {
          const refused = await staleCheck(project, who, id, abs, smode)
          if (refused) return refused
        }
        return mode !== 'off' ? reserveCheck(project, who, id, abs, mode) : {}
      }
      const p = withinTime(checks())
      // Shadow: never waited for (the decision is recorded beside the edit, which goes ahead as today).
      if (mode !== 'on' && smode !== 'on' && cmode !== 'on') return (void p, {})
      return p
    } catch {
      return {}
    }
  }

  // The start digest (design 4.2), at a helper's start; its brief's named files are remembered for its notes.
  async function digestFor(project: { id: string; path: string }, agentId: string, o: { engine?: string; brief?: string; resumed?: boolean; inPlaceWhy?: string } = {}): Promise<string | null> {
    try {
      const mode = d.notices?.() ?? 'off'
      // C3 (files.staleEdits on): a task works in place until C5 gives it a copy, and its start packet says so
      // (FILES-106): in the digest, or as the packet's one file line while the notes aren't given.
      // C5 (files.copies on): a helper with a copy is told where it is (first: where to work); one without is told it works
      // in place, and why (FILES-106).
      const copiesOn = copiesMode() === 'on'
      const row = copiesOn ? copyRowOf(project, agentId, o.engine) : null
      const copy = row && row.base ? { folder: row.folder, branch: row.branch, base: row.base, main: d.desk()?.scopeById(row.scope)?.branch || 'main', resumed: !!o.resumed, startsThere: o.engine === 'codex' } : null
      const why = copiesOn && !row ? (o.inPlaceWhy ?? null) : null
      const inPlace = staleMode() === 'on' || (copiesOn && !row)
      const alone = async (): Promise<string | null> => (inPlace || copy ? (await d.desk()?.inPlaceNote(project.path, d.homes(project), { ...(why ? { why } : {}), ...(copy ? { copy } : {}) })) ?? null : null)
      if (mode === 'off') return alone()
      const desk = d.desk()
      if (!desk) return null
      const who = d.who(project.id, agentId, o.engine)
      const res = await desk.digest(who, project.path, { homes: d.homes(project), brief: o.brief, numbers: d.numbers?.(project.id), tools: mode === 'on', primaryRoot: project.path, reserve: reserveMode() === 'on', inPlace, ...(why ? { inPlaceWhy: why } : {}), ...(copy ? { copy } : {}) })
      if (!res) return null
      if (res.named.size) named.set(who.agent, new Map([[res.mark.scope, res.named]]))
      if (named.size > 2000) for (const k of [...named.keys()].slice(0, 1000)) named.delete(k)
      if (mode === 'shadow') {
        const k = `${res.mark.scope}|${who.agent}`
        const had = shadowTold.get(k)
        shadowTold.set(k, { tick: Math.max(had?.tick ?? -1, res.mark.tick), cs: Math.max(had?.cs ?? 0, res.mark.cs) })
        d.shadowLog?.({ step: 'digest', project: project.id, agent: agentId, engine: who.engine ?? null, chars: res.text.length, named: res.named.size, overBudget: res.text.length > 1200 })
        return alone()
      }
      desk.markTold(who.agent, [res.mark])
      return res.text
    } catch {
      return null
    }
  }

  function step(project: { id: string; path: string }, input: any, o: { engine?: string; agentId?: string; codex?: boolean }): object {
    try {
      const tool = String(input?.tool_name ?? '')
      if (!(FILE_DESK_TOOLS as readonly string[]).includes(tool)) return {}
      const desk = d.desk()
      if (!desk) return {}
      const event = String(input?.hook_event_name ?? '')
      const id = String(input?.tool_use_id ?? '')
      const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
      const cwd = str(input?.cwd) || project.path
      const agentId = o.agentId ?? (str(input?.agent_id) || 'orchestrator')
      const who = d.who(project.id, agentId, o.engine)
      const homes = d.homes(project)
      const pre = event === 'PreToolUse'
      const post = event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'PermissionDenied'
      const abs = (raw: string) => path.resolve(cwd, raw)
      if (tool === 'Read') {
        // A read counts once it really got the file: after the step (Codex: when it starts; it sends no "after").
        const file = str(ti.file_path)
        if (file && ((post && event === 'PostToolUse') || (pre && o.codex))) {
          // C5: a read in its own copy counts as reading the version the copy holds (design 4.1).
          if (desk.copyAt(abs(file))) desk.noteCopyRead(who, abs(file))
          else desk.noteRead({ who, abs: abs(file), homes, stamp: stampNow(abs(file)) })
        }
      } else if (EDITS.has(tool)) {
        const file = str(ti.file_path) || str(ti.notebook_path)
        if (!file || !id) return {}
        if (pre) desk.noteEditStart({ id, who, abs: abs(file), homes, ...(editText(tool, ti) ? { edit: editText(tool, ti) } : {}) })
        else if (post) desk.noteEditEnd({ id })
      } else if (SHELLS.has(tool)) {
        if (!id) return {}
        // Shell reads (cat, Get-Content, sed -n …) are recorded as best it can see them (fileActivityCore.ts).
        const reads = () => toolTouches(tool, ti, cwd).filter((t) => t.kind === 'read').map((t) => path.resolve(t.cwd, t.raw))
        const readOf = (f: string): void => { if (desk.copyAt(f)) desk.noteCopyRead(who, f); else desk.noteRead({ who, abs: f, homes, stamp: stampNow(f) }) }
        if (pre) {
          const r = o.codex ? reads() : []
          desk.noteShellStart({ id, who, cwd, homes, ...(o.codex ? { reads: r.filter((f) => !desk.copyAt(f)) } : {}) })
          for (const f of r) if (desk.copyAt(f)) desk.noteCopyRead(who, f)
        } else if (post) {
          desk.noteShellEnd({ id })
          if (event === 'PostToolUse') for (const f of reads()) readOf(f)
        }
      }
    } catch {
      // The record never gets in the way of the work.
    }
    return {}
  }
  return {
    // A Claude Code hook input (orchestrator.ts). With files.reserve on, an edit's PreToolUse answers once its
    // reservation is decided (a refusal, or {}: then it is recorded as today); otherwise always {} at once.
    claude: (project: { id: string; path: string }, input: any): object | Promise<object> => {
      // C4: a Read or an edit of a file an acceptance is writing this moment waits until the change set is whole, so a
      // reader through Evani.App never sees half of one (design 7.3 step 3).
      if (String(input?.hook_event_name ?? '') === 'PreToolUse' && (String(input?.tool_name ?? '') === 'Read' || EDITS.has(String(input?.tool_name ?? '')))) {
        const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
        const file = str(ti.file_path) || str(ti.notebook_path)
        const w = file ? afterApply(path.resolve(str(input?.cwd) || project.path, file)) : null
        if (w) return w.then(() => {
          const check = editCheck(project, input, {})
          if (!(check instanceof Promise)) return step(project, input, {})
          return check.then((answer) => {
            if (!('hookSpecificOutput' in answer)) step(project, input, {})
            return answer
          })
        })
      }
      const check = editCheck(project, input, {})
      if (!(check instanceof Promise)) return step(project, input, {})
      return check.then((answer) => {
        if (!('hookSpecificOutput' in answer)) step(project, input, {})
        return answer
      })
    },
    // One of the Codex guard's Claude-shaped steps for run `runId` (codexGuard.ts): "allowed" (before) and "post" (after a patch).
    codex: (project: { id: string; path: string }, runId: string, s: any): object => step(project, s, { engine: 'codex', agentId: runId, codex: true }),
    // C2: the Codex guard's own pre-check of each of its steps (a patch's files one by one): {} or a refusal.
    codexCheck: (project: { id: string; path: string }, runId: string, s: any): object | Promise<object> => {
      try {
        if (reserveMode() !== 'off') d.desk()?.reservations.alive(d.who(project.id, runId, 'codex').agent, clock())
      } catch { /* never in the way */ }
      // C4: a patch to a file an acceptance is writing this moment waits for it first (as Claude Code's edits do).
      try {
        const ti = s?.tool_input && typeof s.tool_input === 'object' ? s.tool_input : {}
        const file = str(ti.file_path)
        const w = file && EDITS.has(String(s?.tool_name ?? '')) ? afterApply(path.resolve(str(s?.cwd) || project.path, file)) : null
        if (w) return w.then(() => editCheck(project, s, { engine: 'codex', agentId: runId }))
      } catch { /* never in the way */ }
      return editCheck(project, s, { engine: 'codex', agentId: runId })
    },
    // S1: what this helper waits for in the file record (its files_reserve call waiting, or its task's turn).
    fileWait(project: { id: string; path: string }, runId: string, task?: string | null): WaitFor | null {
      try {
        const desk = d.desk()
        if (!desk) return null
        // C4 (files.accept on): its submission waits for a busy main folder and carries on by itself (FILES-103).
        if (acceptMode() === 'on' && desk.acceptance.waitsForFolder(d.who(project.id, runId).agent)) return { kind: 'slot', what: 'main-folder', name: 'the main folder' }
        if (reserveMode() !== 'on') return null
        const n = d.numbers?.(project.id)
        const label = (h: Holder) => (h.task && n?.task?.(h.task)) || (h.job && n?.job?.(h.job)) || holderWords(h, n, project.id)
        const w = d.who(project.id, runId)
        return desk.reservations.fileWait(w.agent, task ?? w.task ?? null, label)
      } catch {
        return null
      }
    },

    // ---- C1: change notes through each engine's "messages in" channel (design 4.3) ----

    // Claude Code (Claude, local models, Evani Cloud): the PreToolUse "messages in" hook (orchestrator.ts directInput).
    // The OpenAI orchestrator's chat steps carry no added context (chatStepAllowed drops it): its notes come with its
    // Evani tool results instead (resultNotice).
    claudeNotice(project: { id: string; path: string }, input: any): string | null {
      if (String(input?.hook_event_name ?? '') !== 'PreToolUse' || String(input?.tool_use_id ?? '').startsWith('codex-')) return null
      const id = String(input?.tool_use_id ?? '')
      return noticeFor(project, str(input?.agent_id) || 'orchestrator', id ? { toolUseId: id } : {})
    },
    // After a Claude Code step (PostToolUse, PostToolUseFailure, PermissionDenied): its note delivered or not.
    claudeAfter: (input: any): void => after(input),
    // An OpenAI helper's step its guard let through (codexGuard.ts revisionContext): delivered with it.
    codexNotice: (project: { id: string; path: string }, runId: string): string | null => noticeFor(project, runId, { engine: 'codex' }),
    // With an Evani tool's result (the OpenAI orchestrator, codexOrchestratorTools.ts).
    resultNotice: (project: { id: string; path: string }, agentId: string, engine?: string): string | null => noticeFor(project, agentId, engine ? { engine } : {}),
    // A helper's start (SubagentStart, an own-session or OpenAI helper's first message).
    digest: digestFor,

    // ---- C5: copies made by Evani.App (design 6) ----

    requiresCopy: () => copiesMode() === 'on',

    // A helper's start: its task's copy (found again after a pause, a restart or a crash, or made now), or why it works in
    // place. `task`: the task the start is for, when the caller knows it better than the job record does yet. "shadow":
    // decided and logged, null returned (it works in place as today).
    async copyFor(project: { id: string; path: string }, agentId: string, o: { engine?: string; task?: string | null; job?: string | null; title?: string | null } = {}): Promise<{ folder: string; branch: string; base: string; main: string; made: boolean; resumed: boolean } | { inPlace: string; workspaceBlocked?: true } | null> {
      try {
        const mode = copiesMode()
        if (mode === 'off') return null
        const desk = d.desk()
        if (!desk) return mode === 'on' ? { inPlace: COPY_WHY_WORDS.unavailable, workspaceBlocked: true } : null
        // Every start asks once its run is registered (its task known the usual way); a caller may name the task.
        const ids = o.task ? { task: o.task, job: o.job ?? null } : null
        const who: Who = ids
          ? { agent: `${project.id}/${agentId}`, project: project.id, role: agentId === 'orchestrator' ? 'orchestrator' : 'helper', ...(o.engine ? { engine: o.engine } : {}), task: ids.task, ...(ids.job ? { job: ids.job } : {}), ...(o.title ? { taskTitle: o.title } : {}) }
          : d.who(project.id, agentId, o.engine)
        const scope = await desk.scopeFor(project.path, d.homes(project))
        if (!scope) return mode === 'on' ? { inPlace: COPY_WHY_WORDS.unavailable, workspaceBlocked: true } : null
        const s = await desk.copies.ensure(who, scope.id, mode)
        if (!s || s.kind === 'shadow') return null
        if (s.kind === 'in-place') {
          const block = s.workspaceBlocked || (mode === 'on' && s.why !== 'plain' && s.why !== 'orchestrator')
          return { inPlace: s.text, ...(block ? { workspaceBlocked: true } : {}) }
        }
        copyAgents.set(who.agent, { scope: s.row.scope, task: s.row.task })
        if (copyAgents.size > 2000) for (const k of [...copyAgents.keys()].slice(0, 1000)) copyAgents.delete(k)
        return { folder: s.row.folder, branch: s.row.branch, base: s.row.base ?? '', main: s.main, made: s.made, resumed: s.resumed }
      } catch {
        return null // fileCopyFor holds the launch when isolation was required
      }
    },
    // The folder of an agent's copy (the folder lock lets it write there; files_submit and files_update default to it).
    copyFolderOf(project: { id: string }, agentId: string, engine?: string): string | null {
      try {
        if (copiesMode() === 'off') return null
        return copyRowOf(project, agentId, engine)?.folder ?? null
      } catch {
        return null
      }
    },
    // Is `abs` inside a copy made by Evani.App (not the edit-outside-the-project card's business: the folder lock decides)?
    inCopy(abs: string): boolean {
      try { return copiesMode() !== 'off' && !!d.desk()?.copies.at(abs) } catch { return false }
    },
    // Tests and support: what is waiting for a step's outcome.
    pendingNotices: (): number => pending.size
  }
}
