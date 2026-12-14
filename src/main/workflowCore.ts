// Evani Workflow's store and desk (docs/evani-workflow.md): the recipes, where each helper is in one, and what every
// workflow tool answers. Electron-free (tests/workflow*.test.mjs drive it with a temp folder); wiring: workflow.ts,
// tools: workflowTool.ts.
//
// Where things live (shared by every project):
//   <data>/workflows/custom/<id>.json   a Custom recipe (the owner's own, or one made for him): the current version,
//                                       the last HISTORY_KEEP versions, patch count, where it came from
//   <data>/workflows/preferred.json     the certified workflows switched off for this user, each with the copy of it
//                                       that helpers use instead ("Use the certified one again" clears one)
//   <data>/workflows/runs.json          the runs: who follows which recipe, on which box, with which inputs
//   <data>/workflows/matches.json       jobs a workflow was matched against at their start, and why one was or wasn't
//                                       used (no match, ambiguous, ruled out, refused by its own checks; MATCHES_KEEP)
//   <app>/resources/workflows/*.json    Evani certified recipes (built into the app, the same for everybody, generic:
//                                       locked and read-only, changed only by an app update)
//   <project>/.vibedeck/workflows/*.json  a project's own workflows: added to the Custom list once each (logged), so the
//                                       owner's own (his eleven) reach every project of his without shipping to anyone
//
// Where a workflow comes from (shared/workflow.ts ORIGINS): certified, custom (the owner's own), user (made for him by
// the AI or by copying). Copy then prefer (owner, 2026-11-15: "Copy it, then change the copy (and list it as preferred
// and de-activate the other.)"): a copy of a certified workflow becomes the preferred one, helpers who start or are
// assigned the certified one get the copy, and the original stays listed, switched off, until the owner picks it again.
//
// The app keeps the order, not the helper's memory: a run is keyed on the helper's authenticated run id (the caller
// the transport names: never a tool argument), each reply carries only the next box, and a restart or a hand-over to
// a fresh helper on the same thread picks up where it was.

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeFileAtomicSync, keepUnreadableCopy } from './atomicWriteCore'
import {
  ACTIVE_STATES, FIT_MAX, clearWorkflowMatch, workflowsRuledOut, type ClearMatch, type MatchDecision, HISTORY_KEEP, WHY_MAX, applyPatch, fittingWorkflows, type FitCandidate, checkRecipe, cleanInputs, dryRun, failRun, inputProblems, nodeOf, normalOrigin, outlineText, startRun, stepRun,
  stepText, stepsLeft, type Recipe, type RecipePatch, type WorkflowRecipeView, type WorkflowRun, type WorkflowSummary, type WorkflowsView
} from '../shared/workflow'
import { typeStrip, typesUsed, type RunShown } from '../shared/workflowStatus'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export const RUNS_KEEP = 300
export const PROJECT_RESCAN_MS = 60_000 // how often the projects' own workflow folders are looked at again
export const MATCHES_KEEP = 200 // the match records kept (newest)
export const MATCH_REPEAT_MS = 10 * 60_000 // the same job, project and decision again within this: recorded once

// A job compared with the workflows at its start (WORK-24, the owner 2026-11-29): which one ran, or why none did.
export interface MatchRecord {
  at: number
  projectId: string
  task: string
  where: 'dispatch' | 'first-plan' | 'start' // when a brief is handed over, a helper's first plan, or workflow_start
  decision: MatchDecision | 'refused' // refused: the workflow's own checks refused its start (its inputs)
  workflow?: string
  why: string
}

export interface StoredRecipe {
  recipe: Recipe
  history: Recipe[] // older versions, newest last (at most HISTORY_KEEP)
  patches: number // times corrected by workflow_patch
  createdAt: number
  updatedAt: number
  builtIn?: boolean
  copyOf?: { id: string; version: number; why?: string } // a copy: the workflow and version it was made from, and why (an adapted copy)
  fromProject?: string // added from a project's own workflows folder: that file
}

export interface StepShown { text: string; done: number; total: number }

export interface WorkflowDeps {
  dir: string | null // <data>/workflows; null: kept in memory only (tests)
  builtinDirs: readonly string[] // folders holding Evani's certified recipes; the first that exists is read
  // Folders of the projects' own workflows (<project>/.vibedeck/workflows): each recipe there is added to Custom once.
  projectWorkflowDirs?: () => readonly string[]
  now?: () => number
  // A failed certified workflow: a report through the app's existing error-report path (it waits for the owner's
  // consent like every other report). True when it was filed.
  supportReport?: (r: { recipe: Recipe; run: WorkflowRun; why: string }) => boolean
  // A failed custom workflow: one plain notice for the owner (no buttons).
  notifyOwner?: (projectId: string, text: string) => void
  // "Which step it is on", on the helper's plan bar (null: clear).
  showStep?: (projectId: string, runId: string, step: StepShown | null) => void
  // The helper's brief, for its "Workflow: <id>" line.
  briefOf?: (projectId: string, runId: string) => string | null | undefined
  // Earlier runs of the same thread (a fresh helper carrying on), newest first: its workflow carries over.
  threadRuns?: (projectId: string, runId: string) => readonly string[]
  helperTitle?: (projectId: string, runId: string) => string | undefined
  // For the Workflows tab only: the helper has a question or approval card open with the owner now (its step shows
  // "Waiting for you"), and the helper is gone with nobody carrying its thread on (the run shows as stopped).
  waitingOnOwner?: (projectId: string, runId: string) => boolean
  helperEnded?: (projectId: string, runId: string) => boolean
  changed?: () => void
  log?: (line: string) => void
}

// "Workflow: fix-and-merge" on a line of its own in a worker's brief (workflow_assign gives the line).
export function workflowFromBrief(prompt: unknown): string | undefined {
  if (typeof prompt !== 'string') return undefined
  const m = /^[ \t>*_-]*workflow[ \t*_]*:[ \t]*([a-z0-9][a-z0-9-]{0,39})\b/im.exec(prompt)
  return m?.[1]
}
// The one workflow step that may save a Prior art note with research_save (onResearchNoteStep).
export const RESEARCH_NOTE_STEP = { workflow: 'research-prior-art', step: 'write' } as const
export const briefLine = (id: string): string => `Workflow: ${id} (call workflow_start and follow every step in order)`

const CERTIFIED_LOCKED = 'is Evani certified: locked and read-only, the same for everybody, and changed only by an Evani.App update'

export function createWorkflowDesk(d: WorkflowDeps) {
  const now = () => (d.now ? d.now() : Date.now())
  const log = (l: string) => { try { d.log?.(l) } catch { /* never fails a call */ } }
  const builtins = new Map<string, StoredRecipe>()
  const custom = new Map<string, StoredRecipe>()
  let replaced: Record<string, string> = {} // certified id → the copy used instead (preferred.json)
  let runs: WorkflowRun[] = []
  let matches: MatchRecord[] = []
  let seq = 0

  // ---- Loading ----
  const customDir = d.dir ? path.join(d.dir, 'custom') : null
  const runsFile = d.dir ? path.join(d.dir, 'runs.json') : null
  const prefsFile = d.dir ? path.join(d.dir, 'preferred.json') : null
  const matchesFile = d.dir ? path.join(d.dir, 'matches.json') : null
  const builtinProblems: string[] = []
  for (const dir of d.builtinDirs) {
    if (!dir || !fs.existsSync(dir)) continue
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      try {
        const c = checkRecipe(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
        if (!c.ok) { builtinProblems.push(`${f}: ${c.problems.join('; ')}`); continue }
        if (c.recipe.origin !== 'certified') { builtinProblems.push(`${f}: a built-in recipe is certified (origin "certified")`); continue }
        builtins.set(c.recipe.id, { recipe: c.recipe, history: [], patches: 0, createdAt: 0, updatedAt: 0, builtIn: true })
      } catch (e) {
        builtinProblems.push(`${f}: ${(e as Error).message}`)
      }
    }
    break
  }
  for (const p of builtinProblems) log(`[workflow] built-in recipe skipped: ${p}`)
  if (customDir && fs.existsSync(customDir)) {
    for (const f of fs.readdirSync(customDir).filter((n) => n.endsWith('.json'))) {
      const file = path.join(customDir, f)
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredRecipe
        const c = checkRecipe(s?.recipe)
        if (!c.ok || c.recipe.origin === 'certified' || builtins.has(c.recipe.id)) { log(`[workflow] custom recipe ${f} skipped`); continue }
        custom.set(c.recipe.id, {
          recipe: c.recipe, history: (s.history ?? []).map((h) => checkRecipe(h)).flatMap((h) => (h.ok ? [h.recipe] : [])).slice(-HISTORY_KEEP),
          patches: Number(s.patches) || 0, createdAt: Number(s.createdAt) || 0, updatedAt: Number(s.updatedAt) || 0,
          ...(s.copyOf && typeof s.copyOf.id === 'string' ? { copyOf: { id: s.copyOf.id, version: Number(s.copyOf.version) || 1, ...(typeof s.copyOf.why === 'string' && s.copyOf.why ? { why: s.copyOf.why.slice(0, WHY_MAX) } : {}) } } : {}),
          ...(typeof s.fromProject === 'string' ? { fromProject: s.fromProject } : {})
        })
      } catch {
        keepUnreadableCopy(file)
        log(`[workflow] custom recipe ${f} could not be read; a copy was kept`)
      }
    }
  }
  if (prefsFile && fs.existsSync(prefsFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(prefsFile, 'utf8')) as { replaced?: Record<string, string> }
      for (const [k, v] of Object.entries(raw?.replaced ?? {})) if (typeof v === 'string') replaced[k] = v
    } catch {
      keepUnreadableCopy(prefsFile)
      replaced = {}
    }
  }
  if (runsFile && fs.existsSync(runsFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(runsFile, 'utf8')) as { runs?: WorkflowRun[] }
      // Runs from before 2026-11-15 say "evani" for Evani's own: read as certified.
      runs = Array.isArray(raw?.runs) ? raw.runs.filter((r) => r && typeof r.id === 'string' && typeof r.runId === 'string').map((r) => ({ ...r, origin: normalOrigin(r.origin) })) : []
    } catch {
      keepUnreadableCopy(runsFile)
      runs = []
    }
  }

  if (matchesFile && fs.existsSync(matchesFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(matchesFile, 'utf8')) as { matches?: MatchRecord[] }
      matches = Array.isArray(raw?.matches) ? raw.matches.filter((m) => m && typeof m.decision === 'string').slice(0, MATCHES_KEEP) : []
    } catch {
      keepUnreadableCopy(matchesFile)
      matches = []
    }
  }

  // ---- Saving ----
  let runsGen = 0
  let pending: Promise<unknown> = Promise.resolve()
  const saveRuns = () => {
    const active = runs.filter((r) => ACTIVE_STATES.has(r.state))
    const ended = runs.filter((r) => !ACTIVE_STATES.has(r.state)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, RUNS_KEEP - active.length))
    runs = [...active, ...ended]
    if (!runsFile) return
    const gen = ++runsGen
    const data = JSON.stringify({ runs })
    pending = pending.then(() => writeFileAtomic(runsFile, data, { stillWanted: () => gen === runsGen })).catch((e) => log(`[workflow] runs not saved: ${(e as Error).message}`))
  }
  let matchesGen = 0
  // One record per job and decision (a start and its first plan can both look): newest first, logged too.
  const noteMatch = (m: Omit<MatchRecord, 'at'>) => {
    const t = now()
    const task = String(m.task ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (matches.some((x) => x.projectId === m.projectId && x.task === task && x.decision === m.decision && x.workflow === m.workflow && t - x.at < MATCH_REPEAT_MS)) return
    const rec: MatchRecord = { ...m, task, why: String(m.why ?? '').slice(0, WHY_MAX), at: t }
    matches = [rec, ...matches].slice(0, MATCHES_KEEP)
    log(`[workflow] ${rec.where} "${task}": ${rec.decision}${rec.workflow ? ` ${rec.workflow}` : ''} (${rec.why})`)
    if (!matchesFile) return
    const gen = ++matchesGen
    const data = JSON.stringify({ matches })
    pending = pending.then(() => writeFileAtomic(matchesFile, data, { stillWanted: () => gen === matchesGen })).catch((e) => log(`[workflow] matches not saved: ${(e as Error).message}`))
  }
  const saveRecipe = (s: StoredRecipe) => {
    if (!customDir) return
    writeFileAtomicSync(path.join(customDir, `${s.recipe.id}.json`), JSON.stringify(s, null, 1))
  }
  const savePrefs = () => {
    if (!prefsFile) return
    writeFileAtomicSync(prefsFile, JSON.stringify({ replaced }, null, 1))
  }
  const changed = () => { try { d.changed?.() } catch { /* the view catches up later */ } }

  // ---- A project's own workflows, added to Custom ----
  // Each recipe in a project's .vibedeck/workflows folder joins the Custom list once (the owner's own, "very custom to
  // me", reach all his projects and never ship to anyone else). A later version replaces it only while nobody has
  // corrected the added one. Certified ones can't come from a project: only the app's own are certified.
  let lastScan = -Infinity
  function importProjectWorkflows(force = false): number {
    const t = now()
    if (!d.projectWorkflowDirs || (!force && t - lastScan < PROJECT_RESCAN_MS)) return 0
    lastScan = t
    let added = 0
    let dirs: readonly string[] = []
    try { dirs = d.projectWorkflowDirs() } catch { return 0 }
    for (const dir of new Set(dirs)) {
      let files: string[] = []
      try { files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort() : [] } catch { continue }
      for (const f of files) {
        const file = path.join(dir, f)
        try {
          const c = checkRecipe(JSON.parse(fs.readFileSync(file, 'utf8')))
          if (!c.ok) { log(`[workflow] a project's workflow ${file} was not added: ${c.problems.slice(0, 3).join('; ')}`); continue }
          const r = c.recipe
          if (r.origin !== 'custom') { log(`[workflow] a project's workflow ${file} was not added: only custom workflows come from a project (certified ones are built into the app)`); continue }
          if (builtins.has(r.id)) { log(`[workflow] a project's workflow ${file} was not added: "${r.id}" is a certified workflow's id`); continue }
          const had = custom.get(r.id)
          if (had) {
            if (had.fromProject === file && had.patches === 0 && r.version > had.recipe.version) {
              const next: StoredRecipe = { ...had, recipe: r, history: [...had.history, had.recipe].slice(-HISTORY_KEEP), updatedAt: t }
              custom.set(r.id, next)
              saveRecipe(next)
              log(`[workflow] Custom workflow "${r.title}" updated to version ${r.version} from ${file}`)
              added++
            }
            continue
          }
          const s: StoredRecipe = { recipe: r, history: [], patches: 0, createdAt: t, updatedAt: t, fromProject: file }
          custom.set(r.id, s)
          saveRecipe(s)
          log(`[workflow] Custom workflow "${r.title}" (${r.id}) added from ${file}`)
          added++
        } catch (e) {
          log(`[workflow] a project's workflow ${file} could not be read: ${(e as Error).message}`)
        }
      }
    }
    if (added) changed()
    return added
  }
  importProjectWorkflows(true)

  // ---- Look-ups ----
  const stored = (id: string): StoredRecipe | undefined => custom.get(id) ?? builtins.get(id)
  const all = (): StoredRecipe[] => [...builtins.values(), ...custom.values()]
  // The copy used instead of a certified workflow switched off for this user (none: it is in use).
  const replacement = (id: string): StoredRecipe | undefined => {
    const copy = builtins.has(id) ? replaced[id] : undefined
    return copy ? custom.get(copy) : undefined
  }
  // The workflow a start or an assignment of `id` means: the preferred copy when the certified one is switched off.
  const resolve = (id: string): { s: StoredRecipe | undefined; note: string } => {
    const r = replacement(id)
    if (r) return { s: r, note: `“${builtins.get(id)!.recipe.title}” is switched off for this user: their own copy “${r.recipe.title}” (id ${r.recipe.id}) is used instead.` }
    return { s: stored(id), note: '' }
  }
  const preferredOver = (copyId: string): string | undefined => Object.entries(replaced).find(([cert, copy]) => copy === copyId && builtins.has(cert))?.[0]
  const activeRun = (projectId: string, runId: string): WorkflowRun | undefined => {
    const own = runs.find((r) => r.projectId === projectId && r.runId === runId && ACTIVE_STATES.has(r.state))
    if (own) return own
    // A fresh helper carrying on the thread takes over its workflow where it was.
    for (const earlier of d.threadRuns?.(projectId, runId) ?? []) {
      const r = runs.find((x) => x.projectId === projectId && x.runId === earlier && ACTIVE_STATES.has(x.state))
      if (r) {
        const t = now()
        const moved: WorkflowRun = { ...r, runId, updatedAt: t, events: [...r.events, { node: r.current ?? '', at: t, kind: 'resumed' as const, note: `carried on by a fresh helper (was ${earlier})` }] }
        replace(moved)
        saveRuns()
        return moved
      }
    }
    return undefined
  }
  const replace = (r: WorkflowRun) => { runs = [r, ...runs.filter((x) => x.id !== r.id)] }
  const shown = (run: WorkflowRun, r: Recipe) => {
    const total = run.current ? run.stepNo - 1 + stepsLeft(r, run.current) : run.stepNo - 1
    const node = run.current ? nodeOf(r, run.current) : undefined
    try {
      d.showStep?.(run.projectId, run.runId, node ? { text: `${r.title}: ${node.front.title}`, done: run.stepNo - 1, total: Math.max(run.stepNo, total) } : null)
    } catch { /* the bar is a hint only */ }
  }

  function summaryLine(s: StoredRecipe): string {
    const r = s.recipe
    const kind = r.origin === 'certified' ? 'Evani certified' : r.origin === 'user' ? 'Custom, made for this user' : 'Custom, the owner’s own'
    const off = replacement(r.id)
    const over = preferredOver(r.id)
    const state = off ? `; switched off for this user: use ${off.recipe.id}` : over ? `; this computer’s adapted copy, used instead of ${over}` : ''
    const ins = r.origin !== 'custom' && r.needs?.length ? `; inputs: ${r.needs.map((n) => `${n.name}${n.required ? '' : '?'}`).join(', ')}` : ''
    return `- ${r.id}: ${r.title} (v${r.version}, ${r.nodes.filter((n) => n.kind !== 'end').length} steps, ${kind}${s.patches ? `, patched ${s.patches}×` : ''}${ins}${state}): ${r.summary}`
  }

  // ---- The tools ----

  function list(query?: string): ToolResult {
    importProjectWorkflows()
    const q = String(query ?? '').trim()
    if (q) {
      const found = fits(q, 8)
      if (!found.length) return text(`No workflow fits “${q.slice(0, 80)}”. Carry on as usual; workflow_list without query shows them all.`)
      const m = clearWorkflowMatch(found, { title: q })
      return text([`Workflows that fit “${q.slice(0, 80)}”, best first${m.decision === 'use' && m.pick ? ` (a clear match: ${m.pick.id})` : ''}. Start one with workflow_start (a certified one with its inputs filled in).`,
        ...found.flatMap((f) => { const st = stored(f.id); return st ? [summaryLine(st)] : [] })].join('\n'))
    }
    const items = listed(true)
    if (!items.length) return text('No workflows yet. Create one with workflow_create.')
    return text(['Workflows (shared by every project). Start one with workflow_start (a certified one with its inputs filled in); the orchestrator gives one to a helper with workflow_assign. A certified workflow switched off for this user names the copy to use instead.', ...items.map(summaryLine)].join('\n'))
  }

  function read(id: string, step?: string): ToolResult {
    const s = stored(id)
    if (!s) return text(`There is no workflow "${id}". ${all().length ? `Known: ${all().map((x) => x.recipe.id).join(', ')}.` : ''}`, true)
    const off = replacement(id)
    const over = preferredOver(id)
    if (!step) return text(outlineText(s.recipe, { patches: s.patches, ...(off ? { note: `switched off for this user: their copy ${off.recipe.id} is used instead` } : over ? { note: `the preferred copy of ${over}` } : {}) }))
    const node = nodeOf(s.recipe, step)
    if (!node) return text(`Workflow "${id}" has no box "${step}". Its boxes: ${s.recipe.nodes.map((n) => n.id).join(', ')}.`, true)
    const p = node.payload
    return text([`${s.recipe.title} › ${node.id} [${node.kind}] ${node.front.title}: ${node.front.says}`, '', p.instructions,
      ...(p.commands?.length ? ['', 'Commands:', ...p.commands.map((c) => `- ${c}`)] : []),
      ...(p.constraints?.length ? ['', 'Constraints:', ...p.constraints.map((c) => `- ${c}`)] : []),
      ...(p.refs?.length ? ['', 'References:', ...p.refs.map((c) => `- ${c}`)] : []),
      ...(p.troubleshooting ? ['', `If it goes wrong: ${p.troubleshooting}`] : [])].join('\n'))
  }

  function assign(id: string): ToolResult {
    const { s, note } = resolve(id)
    if (!s) return text(`There is no workflow "${id}". ${all().map((x) => x.recipe.id).join(', ')}`, true)
    const ins = s.recipe.origin !== 'custom' && s.recipe.needs?.length
      ? ` Its inputs (the helper fills them in at workflow_start, so say them in the brief): ${s.recipe.needs.map((n) => `${n.name}${n.required ? '' : ' (optional)'}`).join(', ')}.`
      : ''
    return text(`${note ? `${note}\n\n` : ''}Put this line on a line of its own in the helper’s brief (run_worker / the Agent tool’s prompt):\n\n${briefLine(s.recipe.id)}\n\nThe helper then calls workflow_start, follows “${s.recipe.title}” one step at a time, and its current step shows on its plan bar in Threads.${ins} Decisions inside the workflow are the helper’s; approval cards other rules require still apply.`)
  }

  function start(projectId: string, runId: string, id?: string, inputs?: Record<string, unknown>): ToolResult {
    const active = activeRun(projectId, runId)
    const brief = workflowFromBrief(d.briefOf?.(projectId, runId))
    const asked = (id || '').trim() || (active ? active.recipeId : brief)
    const wanted = asked ? (replacement(asked)?.recipe.id ?? asked) : asked
    if (active) {
      const r = stored(active.recipeId)?.recipe
      if (wanted && wanted !== active.recipeId) return text(`You are already following “${active.recipeTitle}” (step ${active.stepNo}). Finish it, or call workflow_report_problem, before starting another.`, true)
      if (!r || !active.current) return text('Your workflow’s recipe is no longer there. Carry on with the task and say so in your report.', true)
      const node = nodeOf(r, active.current)!
      const t = now()
      const resumed: WorkflowRun = { ...active, updatedAt: t, events: [...active.events, { node: node.id, at: t, kind: 'resumed' as const }] }
      replace(resumed)
      saveRuns()
      shown(resumed, r)
      return text(`Carrying on where you were.\n\n${stepText(r, resumed, node)}`)
    }
    if (!wanted) return text('Name the workflow to start (id). workflow_list shows them; your brief names one on a "Workflow:" line when it was assigned.', true)
    const { s, note } = resolve(asked!)
    if (!s) return text(`There is no workflow "${asked}". Known: ${all().map((x) => x.recipe.id).join(', ') || 'none'}.`, true)
    // Inputs (owner, 2026-11-15: "the helper that choses to use the workflow fills those in when it use one"): a
    // certified or user-made workflow refuses a start that leaves a required input empty. The owner's custom ones keep
    // their needs as notes, as before.
    const strict = s.recipe.origin !== 'custom'
    const bad = inputProblems(s.recipe, inputs, strict)
    if (bad.length) {
      noteMatch({ projectId, task: d.helperTitle?.(projectId, runId) ?? runId, where: 'start', decision: 'refused', workflow: s.recipe.id, why: `its inputs: ${bad.join('; ')}` })
      return text([`Not started: “${s.recipe.title}” needs its inputs filled in first (workflow_start with inputs: { name: value }).`, ...bad.map((b) => `- ${b}`),
        '', 'Its inputs:', ...(s.recipe.needs ?? []).map((n) => `- ${n.name}${n.required ? '' : ' (optional)'}${n.kind === 'secret' ? ' (the name a key or password is saved under, never its value)' : ''}: ${n.about}`)].join('\n'), true)
    }
    const filled = cleanInputs(s.recipe, inputs)
    const run = startRun(s.recipe, { id: `wf-${now().toString(36)}-${(++seq).toString(36)}`, projectId, runId, helper: d.helperTitle?.(projectId, runId), now: now(), inputs: filled })
    replace(run)
    saveRuns()
    shown(run, s.recipe)
    changed()
    const needs = !strict && s.recipe.needs?.length ? `\nBefore you start, know: ${s.recipe.needs.map((n) => `${n.name}${n.required ? '' : ' (optional)'}: ${n.about}`).join('; ')}\n` : ''
    const out = s.recipe.output ? `\nWhat you hand back at the end: ${s.recipe.output}\n` : ''
    return text(`${note ? `${note}\n\n` : ''}Started “${s.recipe.title}”. Follow every step in order; Evani.App keeps your place.${needs}${out}\n${stepText(s.recipe, run, nodeOf(s.recipe, run.current!)!)}`)
  }

  function step(projectId: string, runId: string, args: { step?: string; decision?: string; note?: string; done?: boolean; skipped?: string }): ToolResult {
    const run = activeRun(projectId, runId)
    if (!run) return text('You have no workflow running. Start one with workflow_start (your brief names it on a "Workflow:" line).', true)
    const s = stored(run.recipeId)
    if (!s) return text('Your workflow’s recipe is no longer there. Carry on with the task and say so in your report.', true)
    const r = s.recipe
    if (args.done === false) {
      const node = nodeOf(r, run.current!)!
      return text(`Still on it: finish this step first, then call workflow_step.\n\n${stepText(r, run, node)}`)
    }
    const res = stepRun(r, run, args, now())
    if (!res.ok) return text(res.why, true)
    replace(res.run)
    saveRuns()
    shown(res.run, r)
    changed()
    const skippedNow = args.skipped !== undefined ? `Skipped “${nodeOf(r, run.current!)?.front.title ?? run.current}”: it doesn’t apply to this job (no problem recorded, no report).\n\n` : ''
    if (skippedNow) log(`[workflow] ${run.recipeId} step ${run.current} skipped (${String(args.skipped).replace(/\s+/g, ' ').slice(0, 120)})`)
    if (!res.ended) return text(`${skippedNow}${stepText(r, res.run, res.node)}`)
    const end = stepText(r, res.run, res.node)
    const fix = res.run.state === 'fixed' && res.run.origin !== 'certified' && !res.run.problem?.patched
      ? `\n\nThis run had a problem at “${nodeOf(r, res.run.problem!.node)?.front.title ?? res.run.problem!.node}”. Correct the workflow now so it doesn’t happen again: workflow_patch id "${r.id}", base_version ${r.version}, the change to that step only, and why.`
      : ''
    const skips = res.run.events.filter((e) => e.kind === 'skipped').length
    const finished = res.run.state === 'fixed' ? '\n\nFinished after a fix (shown as such, never as a plain success).' : `\n\nThe workflow is finished${skips ? ` (${skips} step${skips === 1 ? '' : 's'} skipped as not applying to this job; say which and why in your report)` : ''}.`
    return text(`${skippedNow}${end}${finished}${fix}`)
  }

  function status(projectId: string, runId: string): ToolResult {
    const run = activeRun(projectId, runId)
    if (!run) {
      const brief = workflowFromBrief(d.briefOf?.(projectId, runId))
      const last = runs.find((r) => r.projectId === projectId && r.runId === runId)
      if (brief && !last) return text(`Your brief assigns the workflow "${brief}". Call workflow_start to begin it.`)
      return text(last ? `No workflow running. Your last: “${last.recipeTitle}”, ${last.state === 'fixed' ? 'finished after a fix' : last.state}.` : 'No workflow running.')
    }
    const r = stored(run.recipeId)?.recipe
    if (!r || !run.current) return text('Your workflow’s recipe is no longer there.', true)
    return text(`${run.state === 'fixing' ? `A step failed (“${run.problem?.why}”): finish the work and correct the workflow with workflow_patch.\n\n` : ''}${stepText(r, run, nodeOf(r, run.current)!)}`)
  }

  function reportProblem(projectId: string, runId: string, why: string): ToolResult {
    const run = activeRun(projectId, runId)
    if (!run) return text('You have no workflow running, so there is nothing to report on. Say what failed in your report.', true)
    const s = stored(run.recipeId)
    const r = s?.recipe
    const node = r && run.current ? nodeOf(r, run.current) : undefined
    const reason = String(why ?? '').replace(/\s+/g, ' ').trim()
    if (reason.length < 8) return text('Say in a plain sentence what failed (why).', true)
    if (run.state === 'fixing') return text('A problem is already recorded for this run: finish the work, then correct the workflow with workflow_patch.', true)
    // The recipe's origin now decides (a run started before its workflow became Custom follows the Custom path).
    const origin = r?.origin ?? run.origin
    const certified = origin === 'certified'
    let reported: 'support' | 'owner' | 'none' = 'none'
    if (certified) {
      try { reported = r && d.supportReport?.({ recipe: r, run, why: reason }) ? 'support' : 'none' } catch { reported = 'none' }
    } else {
      try {
        d.notifyOwner?.(projectId, `A workflow had a problem: “${run.recipeTitle}” at the step “${node?.front.title ?? run.current}”. ${reason.slice(0, 200)} The helper is still finishing the work and will correct the workflow so it doesn’t happen again.`)
        reported = 'owner'
      } catch { reported = 'none' }
    }
    const failed = failRun({ ...run, origin }, reason, now(), reported)
    replace(failed)
    saveRuns()
    changed()
    if (certified) {
      shown({ ...failed, current: null }, r!)
      // WORK-24 (owner, 2026-11-16): a certified workflow is never changed in place; when it doesn't work on this
      // computer, the helper adapts a copy, which is used instead from then on and shows the owner what to fix.
      const copied = Object.values(replaced).map((c) => custom.get(c)).find((c) => c?.copyOf?.id === run.recipeId)
      return text([
        `Recorded. “${run.recipeTitle}” is an Evani certified workflow, so this run stops here${reported === 'support' ? ' and a support report was filed through Evani.App’s error reports (it goes out only as the owner’s report settings allow)' : ''}. It is never changed in place.`,
        `1. Still finish the work your own way, within every usual rule and card.`,
        copied
          ? `2. This computer already has its adapted copy “${copied.recipe.title}” (id ${copied.recipe.id}): correct its step with workflow_patch (base_version ${copied.recipe.version}, with why), so next time it works here.`
          : `2. So it works here next time: workflow_create with copy_of "${run.recipeId}" and why (what didn’t work on this computer), then correct the copy’s step with workflow_patch. The copy is used instead of the certified one on this computer from then on, and the owner sees what changed and why.`,
        `Say in your final report which step failed, why, and what you adapted.`
      ].join('\n'))
    }
    return text([
      `Recorded, and the owner was told. Two things now, both yours:`,
      `1. Still finish the work: fix what made this step fail, then carry on with workflow_step from this step (you are still on “${node?.front.title}”).`,
      `2. Correct the workflow so it doesn’t happen again: workflow_patch with id "${run.recipeId}", base_version ${r?.version}, a change to this step only (box "${run.current}", or a new box right before or after it with its arrows), and why. The old version stays restorable.`
    ].join('\n'))
  }

  // A free id for a copy of `base`.
  const freeId = (base: string): string => {
    const stem = `${base.replace(/-copy(-[0-9]+)?$/, '').slice(0, 32)}-copy`
    let id = stem
    for (let n = 2; builtins.has(id) || custom.has(id); n++) id = `${stem}-${n}`
    return id
  }

  function create(input: unknown, o: { dryRunOnly?: boolean } = {}): ToolResult {
    const raw = (input && typeof input === 'object' ? { ...(input as Record<string, unknown>) } : input) as Record<string, unknown>
    if (raw && typeof raw === 'object') {
      // Made by tools: always a user-made, shown workflow at version 1 (made for the user at his request).
      raw.schema ??= 1
      raw.origin = 'user'
      raw.visibility = 'shown'
      raw.version = 1
      delete raw.changelog
    }
    const c = checkRecipe(raw)
    if (!c.ok) return text(`Not saved. Fix these:\n${c.problems.map((p) => `- ${p}`).join('\n')}`, true)
    const walk = dryRun(c.recipe)
    if (!walk.ok) return text(`Not saved: the dry run found a path that doesn’t end.\n${walk.problems.map((p) => `- ${p}`).join('\n')}`, true)
    if (o.dryRunOnly) return text(`The recipe is valid and every path reaches an end (${walk.paths} path${walk.paths === 1 ? '' : 's'}, the longest ${walk.longest} steps). Nothing was saved (dry_run).`)
    if (builtins.has(c.recipe.id)) return text(`"${c.recipe.id}" is an Evani certified workflow; pick another id, or make a copy of it with copy_of "${c.recipe.id}".`, true)
    if (custom.has(c.recipe.id)) return text(`A workflow "${c.recipe.id}" exists. Change it with workflow_patch (base_version ${custom.get(c.recipe.id)!.recipe.version}), or pick another id.`, true)
    const t = now()
    const s: StoredRecipe = { recipe: { ...c.recipe, changelog: [{ version: 1, why: 'created' }] }, history: [], patches: 0, createdAt: t, updatedAt: t }
    custom.set(s.recipe.id, s)
    saveRecipe(s)
    changed()
    return text(`Saved “${s.recipe.title}” (id ${s.recipe.id}, version 1): ${walk.paths} path${walk.paths === 1 ? '' : 's'}, every one reaches an end. It shows in the Workflows tab under Custom.`)
  }

  // A copy (the tab's Duplicate, or workflow_create copy_of from the AI): a user-made workflow the AI can change for the
  // user, through the same checked create path. A copy of a certified workflow is the preferred one from now on: helpers
  // who start or are assigned the certified one get the copy, and the original is switched off for this user until he
  // picks it again ("Use the certified one again").
  // `why` (a helper adapting one, WORK-24): what didn't work or fit on this computer; the copy keeps it, and its title
  // says "(adapted)". A certified workflow's adapted copy is then used in its place here, like any copy of one.
  function copy(id: string, why?: string): { ok: true; id: string; title: string; preferred: boolean } | { ok: false; why: string } {
    const src = stored(String(id ?? ''))
    if (!src || (src.builtIn && src.recipe.visibility !== 'shown')) return { ok: false, why: 'That workflow is not there any more.' }
    const reason = String(why ?? '').replace(/\s+/g, ' ').trim().slice(0, WHY_MAX)
    const newId = freeId(src.recipe.id)
    const suffix = reason ? ' (adapted)' : ' (copy)'
    const title = `${src.recipe.title.replace(/ \((copy|adapted)\)$/, '').slice(0, 60 - suffix.length).trimEnd()}${suffix}`
    const res = create({ ...src.recipe, id: newId, title })
    if (res.isError) return { ok: false, why: res.content.map((c) => c.text).join(' ') }
    const made = custom.get(newId)!
    const preferred = !!src.builtIn
    const note = `copied from “${src.recipe.title}” version ${src.recipe.version}${preferred ? ', and used instead of it from now on' : ''}${reason ? `: ${reason}` : ''}`.slice(0, WHY_MAX)
    const next: StoredRecipe = { ...made, copyOf: { id: src.recipe.id, version: src.recipe.version, ...(reason ? { why: reason } : {}) }, recipe: { ...made.recipe, changelog: [{ version: 1, why: note }] } }
    custom.set(newId, next)
    saveRecipe(next)
    if (preferred) {
      replaced = { ...replaced, [src.recipe.id]: newId }
      savePrefs()
      log(`[workflow] certified "${src.recipe.id}" switched off for this user: its copy "${newId}" is used instead`)
    }
    changed()
    return { ok: true, id: newId, title, preferred }
  }

  function createCopy(copyOf: string, why?: string): ToolResult {
    const res = copy(copyOf, why)
    if (!res.ok) return text(`No copy made: ${res.why}`, true)
    return text(`Made “${res.title}” (id ${res.id}, version 1), a copy of “${stored(copyOf)?.recipe.title}”${why ? ', with your reason kept for the owner' : ''}.${res.preferred ? ` It is the preferred one from now on: helpers who start or are assigned “${copyOf}” get this copy, and the certified one is switched off for this user (the Workflows tab’s “Use the certified one again” switches back).` : ''} Change it with workflow_patch (base_version 1), one box at a time.`)
  }

  // ---- Which workflows fit a job (WORK-24): shown to a helper at its first step ----
  // In use only: a certified workflow switched off for this user is left out, and its preferred copy (this computer's
  // adapted one) is matched on the original's words too, and ranks first on a tie.
  function fits(jobText: string, max = FIT_MAX) {
    return fittingWorkflows(candidates(), jobText, max)
  }
  function candidates(): FitCandidate[] {
    importProjectWorkflows()
    return listed().filter((s) => !replacement(s.recipe.id)).map((s) => {
      const over = preferredOver(s.recipe.id)
      return { id: s.recipe.id, title: s.recipe.title, summary: s.recipe.summary, ...(s.recipe.output ? { output: s.recipe.output } : {}), ...(over ? { adaptedFrom: { id: over, title: titleOf(over) } } : {}), ...(s.recipe.match?.anyOf?.length ? { anyOf: s.recipe.match.anyOf } : {}) }
    })
  }
  // Does one workflow clearly fit this job (shared/workflow.ts clearWorkflowMatch)? A brief that names one keeps it.
  function match(title: string, brief: string): ClearMatch {
    const named = workflowFromBrief(brief)
    return clearWorkflowMatch(candidates(), { title, brief, ...(named ? { named } : {}) })
  }

  // A brief being handed to a helper (workerAccount.ts, both engines): a clear match gets its "Workflow:" line, so the
  // helper starts it straight away (WORK-22, WORK-24); anything else goes on unchanged as ad-hoc work. Recorded either way.
  // ownerWords: the owner's own request this job is for; when it rules workflows out, that wins over any match.
  function dispatchBrief(projectId: string, title: string, brief: string, ownerWords?: string): { brief: string; match: ClearMatch; line?: string } {
    const m: ClearMatch = ownerWords && !workflowFromBrief(brief) && workflowsRuledOut(ownerWords) ? { decision: 'ruled-out', why: 'the owner ruled workflows out' } : match(title, brief)
    if (m.decision !== 'named') noteMatch({ projectId, task: title, where: 'dispatch', decision: m.decision, ...(m.pick ? { workflow: m.pick.id } : {}), why: m.why })
    if (m.decision !== 'use' || !m.pick) return { brief, match: m }
    const r = stored(m.pick.id)?.recipe
    const ins = r && r.origin !== 'custom' && r.needs?.length ? ` Fill in its inputs (${r.needs.map((n) => `${n.name}${n.required ? '' : '?'}`).join(', ')}) from this brief.` : ''
    const line = `${briefLine(m.pick.id)}\nEvani.App matched this job to the workflow “${m.pick.title}” (WORK-24): start it with workflow_start before anything else and follow every step.${ins} If a step can’t be done here, call workflow_report_problem and carry on as its reply says.`
    return { brief: `${brief.replace(/\s+$/, '')}\n\n${line}`, match: m, line }
  }

  // The note a helper gets with its first plan: the workflows that fit its job, or how to save one when none does.
  // Once per helper; nothing for a fresh helper carrying on a thread (the first one was told) or with no brief.
  const noted = new Set<string>()
  function startNote(projectId: string, runId: string): string {
    const key = `${projectId}\n${runId}`
    if (noted.has(key)) return ''
    noted.add(key)
    if (noted.size > 2000) noted.delete(noted.values().next().value as string)
    try {
      const active = activeRun(projectId, runId)
      if (active) return ''
      const brief = String(d.briefOf?.(projectId, runId) ?? '')
      const named = workflowFromBrief(brief)
      if (named) return `Your brief assigns the workflow "${named}" (WORK-22): call workflow_start and follow every step.`
      if (d.threadRuns?.(projectId, runId)?.length) return ''
      const title = d.helperTitle?.(projectId, runId) ?? ''
      const job = `${title}\n${brief}`.trim()
      if (!job) return ''
      // A clear match (an Agent-tool helper's brief never passed the dispatch check): start it, not a list to weigh up.
      const m = match(title, brief)
      noteMatch({ projectId, task: title || brief.slice(0, 80), where: 'first-plan', decision: m.decision, ...(m.pick ? { workflow: m.pick.id } : {}), why: m.why })
      if (m.decision === 'ruled-out') return ''
      if (m.decision === 'use' && m.pick) {
        return `This job clearly matches the workflow “${m.pick.title}” (id ${m.pick.id}${m.pick.adaptedFrom ? `, this computer’s adapted copy of “${m.pick.adaptedFrom.title}”` : ''}) (WORK-24): start it now with workflow_start (workflow_read lists its inputs; load the workflow tools with ToolSearch if they are deferred) and follow every step, rather than working from scratch. If a step can’t be done here, call workflow_report_problem.`
      }
      const found = fits(job)
      if (!found.length) return 'No workflow fits this job yet (WORK-24). If it turns out to be repeatable work of several steps, save its steps with workflow_create before your report.'
      return [
        'Workflows that may fit this job (WORK-24): use one rather than working from scratch. Check it with workflow_read, then workflow_start with its inputs (load the workflow tools with ToolSearch if they are deferred).',
        ...found.map((f) => `- ${f.id}: ${f.title}${f.adaptedFrom ? ` (this computer’s adapted copy of “${f.adaptedFrom.title}”)` : ''}: ${f.summary}`)
      ].join('\n')
    } catch {
      return ''
    }
  }

  // research_save's one exception (researchCore.ts researchSaveHook; the owner, 2026-12-02): the helper whose own run is
  // on the note step of "Research prior art" (the certified one, or the copy used in its place on this computer) may
  // save its note. Nobody else: not another step, not another workflow, not the orchestrator.
  function onResearchNoteStep(projectId: string, runId: string): boolean {
    if (!projectId || !runId || runId === 'orchestrator') return false
    const run = activeRun(projectId, runId)
    if (!run || run.current !== RESEARCH_NOTE_STEP.step) return false
    const allowed = run.recipeId === RESEARCH_NOTE_STEP.workflow || (builtins.has(RESEARCH_NOTE_STEP.workflow) && replaced[RESEARCH_NOTE_STEP.workflow] === run.recipeId)
    return allowed && !!stored(run.recipeId) && !!nodeOf(stored(run.recipeId)!.recipe, RESEARCH_NOTE_STEP.step)
  }

  // Problems helpers reported with a workflow on this computer, newest first.
  const problemsOf = (id: string): { at: number; step: string; why: string }[] => {
    const r = stored(id)?.recipe
    return runs.filter((x) => x.recipeId === id && x.problem).sort((a, b) => b.problem!.at - a.problem!.at).slice(0, 10)
      .map((x) => ({ at: x.problem!.at, step: (r && nodeOf(r, x.problem!.node)?.front.title) || x.problem!.node, why: x.problem!.why }))
  }

  // "Use the certified one again" (the tab, on the owner's click): the certified workflow is in use again; the copy stays
  // as one of his Custom workflows.
  function useCertified(id: string): { ok: true; title: string } | { ok: false; why: string } {
    const b = builtins.get(String(id ?? ''))
    if (!b) return { ok: false, why: 'That is not an Evani certified workflow.' }
    if (!replaced[b.recipe.id]) return { ok: true, title: b.recipe.title }
    const { [b.recipe.id]: copyId, ...rest } = replaced
    replaced = rest
    savePrefs()
    log(`[workflow] certified "${b.recipe.id}" in use again (its copy "${copyId}" stays in Custom)`)
    changed()
    return { ok: true, title: b.recipe.title }
  }

  // A patch. `caller`: the helper's run (its failed custom run limits the patch to the failing step), or the orchestrator.
  function patch(caller: { projectId: string; runId?: string }, args: { id: string; base_version: number; why: string; patch: RecipePatch | unknown }): ToolResult {
    const s = custom.get(args.id)
    if (!s) return text(builtins.has(args.id) ? `“${builtins.get(args.id)!.recipe.title}” ${CERTIFIED_LOCKED} (Evani support fixes it). To have it different, make a copy with workflow_create copy_of "${args.id}" and change the copy: it becomes the one used. To report a fault, use workflow_report_problem.` : `There is no custom workflow "${args.id}".`, true)
    if (args.base_version !== s.recipe.version) return text(`Not changed: you based it on version ${args.base_version}, but the workflow is at version ${s.recipe.version} now (changed since). Read it again (workflow_read) and base your change on version ${s.recipe.version}.`, true)
    const res = applyPatch(s.recipe, args.patch, args.why, now())
    if (!res.ok) return text(`Not changed. Fix these:\n${res.problems.map((p) => `- ${p}`).join('\n')}`, true)
    const fixing = caller.runId ? activeRun(caller.projectId, caller.runId) : undefined
    const fixRun = fixing && fixing.state === 'fixing' && fixing.recipeId === s.recipe.id ? fixing : undefined
    if (fixRun?.problem) {
      const p = args.patch as RecipePatch
      const isNew = !!p?.node && !nodeOf(s.recipe, p.node.id)
      const allowed = new Set([fixRun.problem.node, ...(isNew ? [p.node!.id] : [])])
      const outside = res.touched.filter((n) => !allowed.has(n))
      if (outside.length || (p as RecipePatch)?.title || (p as RecipePatch)?.summary) return text(`Not changed: while correcting a failure, the patch stays on the step that failed (box "${fixRun.problem.node}", or one new box next to it). It also touched: ${outside.join(', ') || 'the title or summary'}.`, true)
    }
    const t = now()
    const next: StoredRecipe = { ...s, recipe: res.recipe, history: [...s.history, s.recipe].slice(-HISTORY_KEEP), patches: s.patches + 1, updatedAt: t }
    custom.set(next.recipe.id, next)
    saveRecipe(next)
    // Runs on this recipe follow the new version from the box they are on.
    runs = runs.map((r) => (r.recipeId === next.recipe.id && ACTIVE_STATES.has(r.state) ? { ...r, version: next.recipe.version } : r))
    if (fixRun?.problem) {
      const moved = runs.find((r) => r.id === fixRun.id)!
      replace({ ...moved, problem: { ...moved.problem!, patched: true }, events: [...moved.events, { node: moved.problem!.node, at: t, kind: 'patched' as const, note: String(args.why).slice(0, 300) }] })
    }
    saveRuns()
    changed()
    const fixed = fixRun ? runs.find((r) => r.id === fixRun.id) : undefined
    const cur = fixed?.current ? nodeOf(next.recipe, fixed.current) : undefined
    return text(`Changed: “${next.recipe.title}” is at version ${next.recipe.version} (patched ${next.patches} time${next.patches === 1 ? '' : 's'}; version ${s.recipe.version} can be restored with workflow_rollback).${fixed && cur ? `\n\nYou are still on this step:\n\n${stepText(next.recipe, fixed, cur)}` : ''}`)
  }

  function rollback(args: { id: string; version: number; why: string }): ToolResult {
    const s = custom.get(args.id)
    if (!s) return text(builtins.has(args.id) ? `“${builtins.get(args.id)!.recipe.title}” ${CERTIFIED_LOCKED}. Nothing was changed.` : `There is no custom workflow "${args.id}".`, true)
    const old = s.history.find((h) => h.version === args.version)
    if (!old) return text(`Version ${args.version} isn’t kept. Kept: ${s.history.map((h) => h.version).join(', ') || 'none'} (the current is ${s.recipe.version}).`, true)
    const why = String(args.why ?? '').replace(/\s+/g, ' ').trim()
    if (why.length < 8) return text('Say why you roll it back, in a plain sentence.', true)
    const recipe: Recipe = { ...old, version: s.recipe.version + 1, changelog: [...(s.recipe.changelog ?? []), { version: s.recipe.version + 1, why: `back to version ${old.version}: ${why}`.slice(0, 300) }].slice(-30) }
    const c = checkRecipe(recipe)
    if (!c.ok) return text(`Not restored: ${c.problems.join('; ')}`, true)
    const next: StoredRecipe = { ...s, recipe: c.recipe, history: [...s.history, s.recipe].slice(-HISTORY_KEEP), updatedAt: now() }
    custom.set(next.recipe.id, next)
    saveRecipe(next)
    changed()
    return text(`Restored: “${next.recipe.title}” is now version ${next.recipe.version}, the same as version ${old.version}.`)
  }

  // ---- For the Workflows tab (people): Evani certified first, then Custom, and their runs ----
  // Certified ones are shown locked and read-only (owner, 2026-11-14); one marked "hidden" stays off the list.
  const listed = (withHidden = false): StoredRecipe[] => [
    ...[...builtins.values()].filter((s) => withHidden || s.recipe.visibility === 'shown').sort((a, b) => a.recipe.title.localeCompare(b.recipe.title)),
    ...[...custom.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  ]
  const safely = (fn: () => boolean | undefined): boolean => { try { return !!fn() } catch { return false } }
  const titleOf = (id: string): string => stored(id)?.recipe.title ?? id
  function summaryOf(s: StoredRecipe): WorkflowSummary {
    const r = s.recipe
    const off = replacement(r.id)
    const over = preferredOver(r.id)
    const problems = runs.filter((x) => x.recipeId === r.id && x.problem).length
    return {
      id: r.id, title: r.title, summary: r.summary, origin: r.origin, version: r.version, patches: s.patches,
      steps: r.nodes.filter((n) => n.kind !== 'end').length, updatedAt: s.updatedAt, strip: typeStrip(r), types: typesUsed(r),
      ...(r.output ? { output: r.output } : {}), ...(r.needs?.length ? { inputs: r.needs.length } : {}),
      ...(s.copyOf ? { copyOf: { id: s.copyOf.id, title: titleOf(s.copyOf.id), version: s.copyOf.version, ...(s.copyOf.why ? { why: s.copyOf.why } : {}) } } : {}),
      ...(over ? { preferred: true } : {}),
      ...(off ? { replacedBy: { id: off.recipe.id, title: off.recipe.title } } : {}),
      ...(problems ? { problems } : {})
    }
  }
  function view(): WorkflowsView {
    importProjectWorkflows()
    const items = listed()
    const shownIds = new Set(items.map((s) => s.recipe.id))
    return {
      workflows: items.map(summaryOf),
      runs: runs.filter((r) => shownIds.has(r.recipeId)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 120).map((r): RunShown => {
        if (!ACTIVE_STATES.has(r.state)) return r
        const waiting = safely(() => d.waitingOnOwner?.(r.projectId, r.runId))
        const ended = safely(() => d.helperEnded?.(r.projectId, r.runId))
        return { ...r, ...(waiting ? { waitingOnOwner: true } : {}), ...(ended ? { helperEnded: true } : {}) }
      })
    }
  }
  function viewRecipe(id: string): WorkflowRecipeView | null {
    const s = custom.get(id) ?? (builtins.get(id)?.recipe.visibility === 'shown' ? builtins.get(id) : undefined)
    if (!s) return null
    const off = replacement(s.recipe.id)
    return {
      recipe: s.recipe, patches: s.patches, kept: s.history.map((h) => h.version), certified: !!s.builtIn,
      ...(s.copyOf ? { copyOf: { id: s.copyOf.id, title: titleOf(s.copyOf.id), version: s.copyOf.version, ...(s.copyOf.why ? { why: s.copyOf.why } : {}), ...(builtins.has(s.copyOf.id) ? { certified: true } : {}) } } : {}),
      ...(off ? { replacedBy: { id: off.recipe.id, title: off.recipe.title } } : {}),
      ...(preferredOver(s.recipe.id) ? { preferred: true } : {}),
      ...(s.fromProject ? { fromProject: true } : {}),
      ...(problemsOf(s.recipe.id).length ? { problems: problemsOf(s.recipe.id) } : {})
    }
  }

  // Duplicate (the tab's one change, on the owner's click): a copy of a listed workflow by id (see copy). The window
  // names only which workflow to copy, never a definition, so nothing but the AI's tools decides what a workflow says.
  function duplicate(id: string): { ok: true; id: string; title: string; preferred: boolean } | { ok: false; why: string } {
    if (!viewRecipe(String(id ?? ''))) return { ok: false, why: 'That workflow is not there any more.' }
    return copy(id)
  }

  return {
    list, read, assign, start, step, status, reportProblem, create, createCopy, fits, match, dispatchBrief, startNote, onResearchNoteStep,
    matches: () => matches, patch, rollback, view, viewRecipe, duplicate, useCertified,
    recipe: (id: string) => stored(id)?.recipe,
    stored,
    runs: () => runs,
    builtinIds: () => [...builtins.keys()],
    builtinProblems: () => [...builtinProblems],
    preferredCopy: (id: string) => replacement(id)?.recipe.id,
    importProjectWorkflows: () => importProjectWorkflows(true),
    activeRun,
    flush: () => pending
  }
}
export type WorkflowDesk = ReturnType<typeof createWorkflowDesk>
