// A finished Evani.commons column's 3D model, shown in the orchestrator chat by itself (the owner, 19 Nov 2026: "You see when
// something's finished like this, and it's a 3D model, I would expect the 3D window to come up and start the orbital
// circuit"; and "it is not auto open it is auto show in the Orchestrator chat window in a 3d viewer, makes sure though after
// so long it closes to not use memory and gpu indefinitely").
//
//   - When: a column of the built-in Evani.commons tab (Evani.commons) reaches its end: its goal (st "done", final "ok") or its
//     last round below the goal (st "max", final "max"). Both words must agree: a column that is still working, waiting in
//     the review queue or stopped some other way never counts. Only the change is taken, never every round: each column
//     end is seen once (its signature), and the first look at a board only learns what is there (nothing pops up).
//   - What counts as its 3D model: a model file the column produced (glb, gltf, fbx, obj, stl or ply in its round record or
//     its pictures folder), or, for a code-built Evani.dev item ("My items": a procedural recipe with register and FEATURE),
//     a .glb Evani.App makes from that code at its end (src/main/finishedModelsCore.ts; the column's files are only read).
//     A column with pictures only shows nothing.
//   - Where: a card in the project's orchestrator chat (FinishedModelCard.tsx), added by the window by time like the
//     finished cards (never stored in the chat's history), only once its model is ready or failed (chatModelCards: never
//     while it is still being made). Cards that came within 10 minutes of each other are one stack:
//     the newest model is shown and the others are listed to click.
//   - The viewer is the chat's own 3D viewer (InlineModel.tsx): it circles the model by itself until it is clicked or
//     dragged, never takes the keyboard, and after MODEL_IDLE_CLOSE_MS untouched (never while full screen) it closes and
//     lets go of its graphics memory, leaving Show again.
//
// Pure: no Node, no Electron. tests/finishedModels.test.mjs.

import { STACK_WINDOW_MS, stackCards } from './finishedCards'

export const MODEL_FILE_EXTENSIONS = ['glb', 'gltf', 'fbx', 'obj', 'stl', 'ply'] as const

// How long a shown model may sit untouched before its viewer closes and frees the graphics card (the owner: "after so long
// it closes"). A click, a drag, a wheel turn or Full screen starts the time again; full screen never closes.
export const MODEL_IDLE_CLOSE_MS = 5 * 60_000
// A card opens by itself only while it is this new (an old one, seen for the first time a day later, waits for a click).
export const MODEL_AUTO_SHOW_MS = 24 * 60 * 60_000
// The turntable: one full turn about every 30 seconds (three.js OrbitControls autoRotateSpeed 2 = 30 s a turn at 60 fps).
export const ORBIT_SPEED = 2
// The longest a model's making may take before the chat stops waiting for it (the owner, 19 Nov 2026: "You shouldn't
// actually show it in the chat window ... until it is ready"): the export's own build limit (finishedModels.ts uses it), from
// when its making began (or the job's end, if it never began). Past it the card shows as not made (chatModelCards).
export const MODEL_BUILD_TIMEOUT_MS = 20 * 60_000
export const MODEL_CARDS_KEEP = 60
export const MODEL_CARDS_KEEP_DAYS = 30

export type ModelEnd = 'goal' | 'max'
export type ModelState = 'making' | 'ready' | 'failed'

// ---- Any finished job's 3D result (the owner, 19 Nov 2026: "not only holy hell, anything that finishes like this ... it
// needs to cover all 3d jobs") ----
//
// Every kind of job that can end with a 3D model hands its end to one hook (finishedModelsCore.ts reportFinishedJob) as a
// FinishedJobResult: which job, in which project, of what kind, in which state, and its model files or the code-built item
// a model can be made from. The hook alone decides whether a card comes: only a finished job counts (FINISHED_JOB_STATES),
// only real model files (MODEL_FILE_EXTENSIONS) or a code-built Evani.dev item, each result once (its job and its file's
// size and time), and cards close together stack. The adapters today:
//   - asset-studio  a column of the built-in Evani.commons tab reaching its end (takeBoard; any project with that tab)
//   - worker        a helper, worker or session Evani.App ran, at its own finished end (src/main/finishedJobs.ts)
//   - tab-helper    a helper another custom tab started, once its tab settled it (not Evani.commons's: that is its column)
//   - generator     a local generator's job that is done (src/main/localGenerators.ts), once one makes 3D files
// A new kind of job plugs in by calling reportFinishedJob (main process: finishedJobs.ts reportJobResult) at its terminal
// state with its id, project, kind, 'finished' and the model files it wrote (or a code-built item): nothing else to do.
export type FinishedJobKind = 'asset-studio' | 'worker' | 'tab-helper' | 'generator'
export type FinishedJobState = 'finished' | 'working' | 'waiting' | 'paused' | 'handed-over' | 'failed' | 'stopped'
export const FINISHED_JOB_STATES: readonly FinishedJobState[] = ['finished']
// Does a job in this state show its 3D result? Only its finished end: never while it works, waits, is paused or handed on.
export const jobStateCounts = (s: FinishedJobState | string): boolean => (FINISHED_JOB_STATES as readonly string[]).includes(s)
// At most this many models of one job become cards (the newest first); a job that wrote a whole folder of them shows those.
export const MODELS_PER_JOB = 6

export interface FinishedModelCard {
  id: string // fm.<column>.<rounds>.<end> (Evani.commons) or fj.<hash> (any other job): unique in its project; its dismiss key
  kind?: FinishedJobKind // unset: an Evani.commons column (cards saved before other jobs counted)
  job?: string // the job's own title (a worker's task), for any other kind
  column: string
  asset: string // the item's name as the column shows it
  style: string
  end: ModelEnd
  rounds: number
  best: number | null // the best round's score (the tab's own number)
  at: number // when Evani.App saw the column finish
  state: ModelState
  source: 'file' | 'code'
  embedId?: string // the chat viewer's kept copy of the model (chatEmbedsCore.ts), once ready
  why?: string // failed: plain words
  devView?: boolean // a built Evani.dev view of the item was found, so Load in Evani.dev can show it
  startedAt?: number // when its model's making began (its wait for MODEL_BUILD_TIMEOUT_MS counts from here)
  doneAt?: number // when it became ready or failed: the time it comes into the chat
}

export interface FinishedModelsView {
  cards: FinishedModelCard[]
}

// ---- The column's end, read from the tab's board (its "state": cols[]) ----

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

export interface BoardColumn {
  id: string
  t: string // the column's kind: "Mine" (My items), "Procedure", "Material", …
  name: string
  style: string
  st: string
  final: string | null
  rounds: number
  best: number | null
  mine: string // My items: the item's folder name (k.mine)
  wt: string // where its worktrees are (k.wt), project-relative
  roundFiles: string[] // project-relative files the rounds name (their captures and anything else)
}

const text = (v: unknown, n = 200): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n) : '')
const score = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// A column of the board, cleaned (null: not a column).
export function readColumn(raw: unknown): BoardColumn | null {
  if (!isObj(raw)) return null
  const id = typeof raw.id === 'number' && Number.isInteger(raw.id) && raw.id >= 0 ? String(raw.id) : typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : null
  if (!id) return null
  const rounds = Array.isArray(raw.rounds) ? raw.rounds.filter(isObj) : []
  const scores = rounds.map((r) => score(r.score)).filter((x): x is number => x !== null)
  const roundFiles: string[] = []
  for (const r of rounds)
    for (const v of Object.values(r)) {
      const s = text(v, 400)
      if (s && /^[^\s:*?"<>|]+\.[a-z0-9]{2,5}$/i.test(s.replace(/\\/g, '/')) && !s.includes('..')) roundFiles.push(s.replace(/\\/g, '/').replace(/^\.\//, ''))
    }
  return {
    id,
    t: text(raw.t, 40),
    name: text(raw.n, 120),
    style: text(raw.style, 40),
    st: text(raw.st, 40),
    final: typeof raw.final === 'string' ? raw.final : null,
    rounds: rounds.length,
    best: scores.length ? Math.max(...scores) : null,
    mine: /^[a-z0-9][a-z0-9-]{0,80}$/.test(text(raw.mine, 81)) ? text(raw.mine, 81) : '',
    wt: text(raw.wt, 200),
    roundFiles
  }
}

export function boardColumns(state: unknown): BoardColumn[] {
  if (!isObj(state) || !Array.isArray(state.cols)) return []
  return state.cols.map(readColumn).filter((c): c is BoardColumn => !!c)
}

// The column's end, only when the tab's two words agree (the column's pill and its final): goal reached, or max rounds.
export function columnEnd(c: Pick<BoardColumn, 'st' | 'final'>): ModelEnd | null {
  if (c.final === 'ok' && c.st === 'done') return 'goal'
  if (c.final === 'max' && c.st === 'max') return 'max'
  return null
}

// Has the tab closed this column (Holy Hell, 19 Nov 2026: nine "its round is still open" alarms for columns the tab showed
// as "max rounds")? Closed: it carries an end word (final: goal "ok", "max", "stopped", "budget", "failed"…) and its pill is
// not a live one, so nothing of it runs until the owner's Go or Run again (which clears final, and the column is open
// again). A column still running, queued, waiting or idle, or one with no end word, is open: a stall of it is real.
const LIVE_PILLS: ReadonlySet<string> = new Set(['', 'running', 'queued', 'waiting', 'idle'])
export const columnClosed = (c: Pick<BoardColumn, 'st' | 'final'>): boolean => !!c.final?.trim() && !LIVE_PILLS.has(c.st)
// The column a tab helper's Threads parent row stands for ("as-col28" → "28"); null for any other key.
export const columnIdOfKey = (key: string | undefined | null): string | null => /^as-col([0-9]{1,9})$/.exec(String(key ?? ''))?.[1] ?? null

// One end of one column: its id, its item, its rounds and how it ended. A column run again (new rounds) ends anew.
export const endSignature = (c: BoardColumn, end: ModelEnd): string => `${c.id}|${c.name}|${c.style}|${c.rounds}|${end}`
export const cardIdOf = (c: BoardColumn, end: ModelEnd): string => `fm.${c.id}.${c.rounds}.${end}`

// What changed since the board was last looked at: the columns that reached their end now. `seen` null: the first look at
// this board (on this PC): it only learns what is there, so columns that finished before never pop up.
export function newlyEnded(seen: Record<string, string> | null, cols: readonly BoardColumn[]): { seen: Record<string, string>; ended: { col: BoardColumn; end: ModelEnd }[] } {
  const next: Record<string, string> = {}
  const ended: { col: BoardColumn; end: ModelEnd }[] = []
  for (const c of cols) {
    const end = columnEnd(c)
    if (!end) continue
    const sig = endSignature(c, end)
    next[c.id] = sig
    if (seen && seen[c.id] !== sig) ended.push({ col: c, end })
  }
  return { seen: next, ended }
}

// ---- What counts as a 3D model ----

export const isModelFile = (p: string): boolean => {
  const m = /\.([a-z0-9]+)$/i.exec(p)
  return !!m && (MODEL_FILE_EXTENSIONS as readonly string[]).includes(m[1].toLowerCase())
}
// A code-built Evani.dev item the export can make a model of: My items with its folder name.
export const isCodeBuilt = (c: Pick<BoardColumn, 't' | 'mine'>): boolean => c.t === 'Mine' && !!c.mine

// ---- The chat card ----

const END_WORDS: Record<ModelEnd, string> = { goal: 'goal reached', max: 'max rounds' }
export const endWords = (e: ModelEnd): string => END_WORDS[e]
export const isColumnCard = (c: Pick<FinishedModelCard, 'kind'>): boolean => !c.kind || c.kind === 'asset-studio'
// The few words after a card's name in a stack's list: how a column ended, or "finished" for any other job.
export const cardEndWords = (c: Pick<FinishedModelCard, 'kind' | 'end'>): string => (isColumnCard(c) ? END_WORDS[c.end] : 'finished')
// The card's kind line: "3D model", or how many its stack holds ("3 columns finished"; with other jobs, "3 models").
export function stackKindWords(stack: readonly Pick<FinishedModelCard, 'kind'>[]): string {
  if (stack.length < 2) return '3D model'
  return stack.every(isColumnCard) ? `${stack.length} columns finished` : `${stack.length} models`
}
export function cardHeadline(c: Pick<FinishedModelCard, 'asset' | 'end' | 'rounds' | 'best'> & Partial<Pick<FinishedModelCard, 'kind' | 'job'>>): string {
  if (!isColumnCard(c)) return c.job ? `${c.job} finished: ${c.asset || 'its 3D model'}` : `${c.asset || 'A job'} finished: its 3D model`
  const best = c.best !== null ? `, best ${Math.round(c.best * 10) / 10}` : ''
  return `${c.asset || 'A column'} finished: ${END_WORDS[c.end]} after ${c.rounds} round${c.rounds === 1 ? '' : 's'}${best}`
}
export const MODEL_WORDS = {
  making: 'Making its 3D model…',
  loadInDev: 'Load in Evani.dev',
  noDevView: 'No Evani.dev view of it was found on this computer.',
  fullScreen: 'Full screen',
  exitFullScreen: 'Exit full screen',
  showAgain: 'Show again',
  close: 'Close',
  idleClosed: 'Closed after 5 minutes without use, to free memory and the graphics card.',
  closedByHand: 'Closed. It opens again when you click.',
  alsoFinished: 'Also finished:',
  orbitHint: 'Turning by itself: click or drag it to stop and look around yourself.',
  tooLong: `Its 3D model is taking too long to make (over ${MODEL_BUILD_TIMEOUT_MS / 60_000} minutes). It shows here if it is made later.`,
  interrupted: 'Evani.App was closed before its 3D model was made, so there is nothing to show.'
} as const

// The cards the orchestrator chat shows (the owner, 19 Nov 2026: "You shouldn't actually show it in the chat window ... until
// it is ready"): a card whose model is still being made is left out, so neither it nor an "Also finished" entry for it shows;
// a ready or failed one comes in at the moment it got there (doneAt), so it joins the chat then, below what came before.
// Still being made past waitMs: shown as not made (tooLong); made later after all, it turns ready. Sorted by that time.
export function chatModelCards<T extends FinishedModelCard>(cards: readonly T[], now: number, waitMs = MODEL_BUILD_TIMEOUT_MS): T[] {
  const out: T[] = []
  for (const c of cards) {
    if (c.state === 'making') {
      const due = (c.startedAt ?? c.at) + waitMs
      if (now >= due) out.push({ ...c, state: 'failed', why: MODEL_WORDS.tooLong, at: due })
    } else out.push(typeof c.doneAt === 'number' && c.doneAt > c.at ? { ...c, at: c.doneAt } : c)
  }
  return out.sort((a, b) => a.at - b.at)
}
// The next moment after `now` a card still being made stops being waited for (null: none left to wait for).
export function nextModelDeadline(cards: readonly FinishedModelCard[], now: number, waitMs = MODEL_BUILD_TIMEOUT_MS): number | null {
  let next: number | null = null
  for (const c of cards) {
    const due = (c.startedAt ?? c.at) + waitMs
    if (c.state === 'making' && due > now) next = Math.min(next ?? Infinity, due)
  }
  return next
}

// Several cards close together are one stack: the newest model shown (the newest ready one, else the newest), the rest listed.
export function stackModels(cards: readonly FinishedModelCard[], windowMs = STACK_WINDOW_MS): FinishedModelCard[][] {
  return stackCards(cards, windowMs)
}
export function shownOf(stack: readonly FinishedModelCard[], picked?: string | null): FinishedModelCard | null {
  if (!stack.length) return null
  const chosen = picked ? stack.find((c) => c.id === picked) : undefined
  if (chosen) return chosen
  const ready = [...stack].reverse().find((c) => c.state === 'ready')
  return ready ?? stack[stack.length - 1]
}

// Does the viewer close itself now? Untouched for the idle time, and not full screen.
export const idleExpired = (o: { lastUse: number; now: number; fullScreen: boolean; idleMs?: number }): boolean => !o.fullScreen && o.now - o.lastUse >= (o.idleMs ?? MODEL_IDLE_CLOSE_MS)
// Does a card open by itself when it comes into view? The setting on, never closed before, and new enough.
export const modelShowsByItself = (o: { setting: boolean; closedBefore: boolean; at: number; now: number }): boolean => o.setting && !o.closedBefore && o.now - o.at < MODEL_AUTO_SHOW_MS

// ---- Into the chat (the window adds these rows; they never come from the chat's history) ----

export interface FinishedModelChatRow {
  kind: 'finished-model'
  id: string
  time: number
  stack: FinishedModelCard[]
}
export const modelRowId = (stack: readonly FinishedModelCard[]): string => `finished-model:${stack[0].id}`

// A job's own "ready to check" card (an 'ask' item) comes a moment after its model card: the model stays below such cards
// that came within this time after it, so it is the chat's last thing and stays in view (scrolled out, it would close).
export const MODEL_BELOW_ASKS_MS = 2 * 60_000

// The chat's items with the model stacks put in by time, each before the first item that came later (as mixFinished does),
// except "needs you" cards that came just after it (MODEL_BELOW_ASKS_MS).
export function mixFinishedModels<T extends { time?: number; kind?: string }>(items: readonly T[], cards: readonly FinishedModelCard[], earlier = false): (T | FinishedModelChatRow)[] {
  if (!cards.length) return [...items]
  const stacks = stackModels(cards)
  const out: (T | FinishedModelChatRow)[] = []
  const firstTime = items.find((i) => typeof i.time === 'number' && i.time > 0)?.time
  let s = 0
  const row = (stack: FinishedModelCard[]): FinishedModelChatRow => ({ kind: 'finished-model', id: modelRowId(stack), time: stack[0].at, stack })
  if (earlier && firstTime !== undefined) while (s < stacks.length && stacks[s][0].at < firstTime) s++
  for (const item of items) {
    const t = typeof item.time === 'number' && item.time > 0 ? item.time : null
    while (t !== null && s < stacks.length && stacks[s][0].at <= t && !(item.kind === 'ask' && t - stacks[s][0].at <= MODEL_BELOW_ASKS_MS)) out.push(row(stacks[s++]))
    out.push(item)
  }
  while (s < stacks.length) out.push(row(stacks[s++]))
  return out
}

// The dismiss key of one card: a finished card's (src/shared/cardDismiss.ts finishedCardId) under Evani.App's own name, so
// Dismiss keeps it closed the way it keeps a tab's finished card; a stack's Dismiss hides each of its cards.
export const FINISHED_MODEL_PREFIX = 'finished-card:evani-app-models:'
export const finishedModelCardId = (id: string): string => `${FINISHED_MODEL_PREFIX}${id}`
export const isFinishedModelCardId = (id: string): boolean => id.startsWith(FINISHED_MODEL_PREFIX)

// The cards a store keeps: the newest MODEL_CARDS_KEEP, none older than MODEL_CARDS_KEEP_DAYS.
export function keepCards<T extends FinishedModelCard>(cards: readonly T[], now: number): T[] {
  const since = now - MODEL_CARDS_KEEP_DAYS * 24 * 60 * 60_000
  return [...cards].filter((c) => c.at >= since).sort((a, b) => a.at - b.at).slice(-MODEL_CARDS_KEEP)
}
