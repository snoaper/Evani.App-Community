// The phone stream deck in the running app (docs/phone-stream-deck.md). The checks and shapes are in
// streamDeckCore.ts and src/shared/streamDeck.ts; here the files, the real actions and the wiring:
//
//   - the deck lives in <data>/stream-deck/deck.json (one deck for the PC), its pictures in images/<sha256>.<ext>,
//     each phone's press counter in seqs.json;
//   - the phone reaches it only through Evani Remote's sealed, paired channel (remote.ts, remoteApiCore.ts):
//     deck.sync (its cached revision in, the deck if newer and the state out), deck.image (a picture by hash) and
//     deck.press (send scope). No port of its own;
//   - state changes (stream, microphone, camera, scene, poll) go out as 'deck:state' and a changed deck as
//     'deck:config' on the window's channel, which Evani Remote forwards to connected phones;
//   - the Live AI's live_deck_* tools (liveStream.ts aiServer) edit it through applyDeckEdit, the same schema and
//     registry, and set pictures from the project by content hash;
//   - Evani.Live's tab shows the grid size and a preview (deck:view, deck:grid).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { z } from 'zod'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { DECK_ACTION_IDS, DECK_ICON_NAMES, DECK_MAX_COLS, DECK_MAX_ROWS, DECK_STATE_KEYS, imageHash, type Deck, type DeckPressResult, type DeckState, type DeckSync } from '../shared/streamDeck'
import { applyDeckEdit, checkImage, createDeckDispatch, createDeckStore, createReplayGuard, deckStateOf, deckText, imageMime, sameState, type DeckEdit, type DeckHandlers } from './streamDeckCore'
import { liveDeckActions, liveDeckIn, liveDeckProject, onLiveDeckChange, setLiveDeckTools } from './liveStream'
import { startWorkflows } from './workflow'
import { queue } from './queueControl'
import { headless } from './health'
import type { Project } from '../shared/types'

const dir = () => path.join(app.getPath('userData'), 'stream-deck')
const imagesDir = () => path.join(dir(), 'images')

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, text)
  fs.renameSync(`${file}.tmp`, file)
}

const log = (line: string) => console.log(`[deck] ${line}`)

const store = createDeckStore(
  {
    read: () => {
      try {
        return fs.readFileSync(path.join(dir(), 'deck.json'), 'utf8')
      } catch {
        return null
      }
    },
    write: (text) => writeAtomic(path.join(dir(), 'deck.json'), text)
  },
  log
)

const replay = createReplayGuard({
  read: () => JSON.parse(fs.readFileSync(path.join(dir(), 'seqs.json'), 'utf8')),
  write: (seqs) => writeAtomic(path.join(dir(), 'seqs.json'), JSON.stringify(seqs))
})

// ---- The real actions ----

type Words = { ok: true; words: string } | { ok: false; error: string }
const withProject = async (fn: (p: Project) => Promise<Words>): Promise<Words> => {
  const p = liveDeckProject()
  return p ? fn(p) : { ok: false, error: 'Open Evani.Live in a project on your PC first.' }
}

// A saved workflow by id: the project's orchestrator gives it to a helper at once (the owner's choice: no confirm on
// the phone). Whatever the workflow then does keeps every usual approval and tool guard.
async function runWorkflow(workflowId: string): Promise<Words> {
  return withProject(async (p) => {
    const recipe = startWorkflows().stored(workflowId)?.recipe
    if (!recipe) return { ok: false, error: `This button has no saved workflow yet (“${workflowId}” isn’t one). Ask the Evani.Live AI to pick one.` }
    const text = `The owner pressed a button on his phone stream deck (Evani.Live, his own paired phone): run the saved workflow "${recipe.title}" (id ${recipe.id}) now. Give it to a helper with workflow_assign straight away; he chose no extra confirmation for deck buttons. Everything the workflow does keeps its usual approvals and guards.`
    queue.send(p.id, text, [], 'steer', { as: { auto: true, shown: `Phone deck: run “${recipe.title}”` } })
    return { ok: true, words: `Started “${recipe.title}”.` }
  })
}

const handlers: DeckHandlers = {
  'live.camera.toggle': () => withProject((p) => liveDeckActions.cameraToggle(p)),
  'live.mic.toggle': () => withProject((p) => liveDeckActions.micToggle(p)),
  'live.scene.next': () => withProject((p) => liveDeckActions.sceneNext(p)),
  'live.scene.pick': (a) => withProject((p) => liveDeckActions.scenePick(p, String(a.sceneId))),
  'live.stream.toggle': () => withProject((p) => liveDeckActions.streamToggle(p)),
  'live.poll.toggle': (a) => withProject((p) => liveDeckActions.pollToggle(p, String(a.question), (a.options as string[]).map(String))),
  // Start and end open the desktop's own Review stream or End stream confirm; only the click on the PC answers.
  'live.stream.start': () => withProject((p) => liveDeckActions.streamStart(p)),
  'live.stream.end': () => withProject((p) => liveDeckActions.streamEnd(p)),
  'live.script.run': (a) => withProject((p) => liveDeckActions.scriptRun(p, String(a.scriptId))),
  'workflow.run': (a) => runWorkflow(String(a.workflowId))
}

// Every action in the registry has a handler here (tests/streamDeck.test.mjs checks the list stays whole).
export const DECK_HANDLED = Object.keys(handlers)

let paired: (deviceId: string) => boolean = () => false
const dispatch = createDeckDispatch({ paired: (id) => paired(id), deck: () => store.get(), replay, handlers, log })

// ---- State out ----

let send: ((channel: string, ...args: unknown[]) => void) | null = null
let lastState: DeckState = {}
let lastProject: string | null = null

let testLive: boolean | null = null // test copies only (deckTest below): the stream shown as live without streaming

function currentState(): { state: DeckState; project: string | null } {
  const i = liveDeckIn()
  const state = deckStateOf(i)
  if (testLive !== null) Object.assign(state, { 'stream.live': testLive, 'stream.phase': testLive ? 'live' : 'idle' })
  return { state, project: i.projectName }
}

function pushState(force = false): void {
  const { state, project } = currentState()
  if (!force && sameState(state, lastState) && project === lastProject) return
  lastState = state
  lastProject = project
  send?.('deck:state', state, project)
}

function pushConfig(deck: Deck): void {
  send?.('deck:config', deck.revision)
  pushState(true)
}

// ---- What Evani Remote calls ----

export function deckSync(phoneRevision: number): DeckSync {
  const deck = store.get()
  const { state, project } = currentState()
  return { revision: deck.revision, deck: phoneRevision === deck.revision ? null : deck, state, now: Date.now(), project }
}

export function deckImage(hash: string): { hash: string; src: string } | null {
  if (!imageHash.safeParse(hash).success) return null
  for (const kind of ['png', 'jpeg', 'webp'] as const) {
    const file = path.join(imagesDir(), `${hash}.${kind}`)
    if (!fs.existsSync(file)) continue
    const bytes = new Uint8Array(fs.readFileSync(file))
    const c = checkImage(bytes)
    if (!c.ok || c.hash !== hash) return null
    return { hash, src: `data:${imageMime[c.kind]};base64,${Buffer.from(bytes).toString('base64')}` }
  }
  return null
}

const pressesSeen: DeckPressResult[] = [] // test copies only (deckTest below): what each press answered

export function deckPress(deviceId: string, press: unknown): Promise<DeckPressResult> {
  return dispatch(deviceId, press)
    .then((r) => {
      if (deckTest) pressesSeen.push(r)
      return r
    })
    .finally(() => pushState())
}

// A device was revoked (Settings › Evani Remote): its counter goes too.
export function deckForgetDevice(deviceId: string): void {
  replay.forget(deviceId)
}

// ---- Changing it (the tab, the AI) ----

export function deckEdit(edit: DeckEdit): { ok: true; deck: Deck; words: string } | { ok: false; error: string } {
  const r = applyDeckEdit(store.get(), edit)
  if (!r.ok) return r
  const saved = store.put(r.deck)
  if (!saved.ok) return { ok: false, error: saved.problems.join('; ') }
  log(`changed: ${r.words} (revision ${saved.deck.revision})`)
  pushConfig(saved.deck)
  return { ok: true, deck: saved.deck, words: r.words }
}

// A picture in the project for a button: checked (PNG, JPEG or WebP, small) and kept by its content hash.
function addPicture(project: Project, rel: string): { ok: true; hash: string } | { ok: false; error: string } {
  const file = path.resolve(project.path, String(rel ?? '').trim())
  const inside = path.relative(path.resolve(project.path), file)
  if (!rel || !inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: 'Use a picture inside this project’s folder.' }
  let bytes: Uint8Array
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) return { ok: false, error: 'That picture is far too big for a button (up to 256 KB).' }
    bytes = new Uint8Array(fs.readFileSync(file))
  } catch {
    return { ok: false, error: 'There is no picture there.' }
  }
  const c = checkImage(bytes)
  if (!c.ok) return c
  const out = path.join(imagesDir(), `${c.hash}.${c.kind}`)
  if (!fs.existsSync(out)) {
    fs.mkdirSync(imagesDir(), { recursive: true })
    fs.writeFileSync(`${out}.tmp`, bytes)
    fs.renameSync(`${out}.tmp`, out)
  }
  return { ok: true, hash: c.hash }
}

// The desktop tab's view: the deck, the state, and the pictures it uses (data: URLs).
export function deckView(): { deck: Deck; state: DeckState; project: string | null; images: Record<string, string> } {
  const deck = store.get()
  const images: Record<string, string> = {}
  for (const b of deck.buttons) {
    const hashes = [b.look?.image, ...(b.states ?? []).map((s) => s.look.image)].filter((h): h is string => !!h)
    for (const h of hashes) if (!images[h]) images[h] = deckImage(h)?.src ?? ''
  }
  return { deck, ...currentState(), images }
}

// ---- The Live AI's tools (added to its own server in liveStream.ts) ----

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })

const lookShape = z
  .object({
    label: z.string().max(24).optional(),
    icon: z.enum(DECK_ICON_NAMES as [string, ...string[]]).optional(),
    picture: z.string().max(500).optional().describe('a PNG, JPEG or WebP in the project (up to 256 KB): shown instead of the icon'),
    color: z.string().max(7).optional().describe('#rrggbb'),
    detail: z.enum(DECK_STATE_KEYS as unknown as [string, ...string[]]).optional()
  })
  .strict()

const stateShape = z.object({ key: z.enum(DECK_STATE_KEYS as unknown as [string, ...string[]]), equals: z.union([z.boolean(), z.string().max(60), z.number()]), look: lookShape }).strict()

function lookOf(project: Project, l: z.infer<typeof lookShape> | undefined): { ok: true; look?: Record<string, unknown> } | { ok: false; error: string } {
  if (!l) return { ok: true }
  const { picture, ...rest } = l
  const look: Record<string, unknown> = { ...rest }
  if (picture) {
    const pic = addPicture(project, picture)
    if (!pic.ok) return pic
    look.image = pic.hash
  }
  return { ok: true, look }
}

export function deckTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool('live_deck_read', 'The owner’s phone stream deck: its grid, each button (id, place, action, look) and the actions and icons a button can use.', {}, async () => text(deckText(store.get()))),
    tool(
      'live_deck_edit',
      `Change the owner’s phone stream deck (it updates on his phone at once). op: grid (rows 1-${DECK_MAX_ROWS}, cols 1-${DECK_MAX_COLS}), add (a button: action and optional look, row and col; the first free cell when left out), edit (a button by id: any of row, col, action, look, states), remove (by id) or reset (the starting 2×3). action.id is one of: ${DECK_ACTION_IDS.join(', ')}; action.args as that action needs (live.poll.toggle: question and 2-4 options; live.scene.pick: sceneId; workflow.run: workflowId of a saved workflow). look: label (up to 24), a built-in icon, or picture (a file in the project), color, detail (a state key shown as a second line). states: looks chosen by the PC's state (key equals value), first match wins. Only these actions exist: never invent another.`,
      {
        op: z.enum(['grid', 'add', 'edit', 'remove', 'reset']),
        id: z.string().max(40).optional(),
        rows: z.number().int().optional(),
        cols: z.number().int().optional(),
        row: z.number().int().min(1).max(DECK_MAX_ROWS).optional().describe('1-based'),
        col: z.number().int().min(1).max(DECK_MAX_COLS).optional().describe('1-based'),
        action: z.object({ id: z.enum(DECK_ACTION_IDS as [string, ...string[]]), args: z.record(z.string(), z.unknown()).optional() }).strict().optional(),
        look: lookShape.optional(),
        states: z.array(stateShape).max(6).optional()
      },
      async (a) => {
        const look = lookOf(project, a.look)
        if (!look.ok) return text(look.error, true)
        const states: unknown[] = []
        for (const s of a.states ?? []) {
          const l = lookOf(project, s.look)
          if (!l.ok) return text(l.error, true)
          states.push({ when: { key: s.key, equals: s.equals }, look: l.look ?? {} })
        }
        const place = { ...(a.row !== undefined ? { row: a.row - 1 } : {}), ...(a.col !== undefined ? { col: a.col - 1 } : {}) }
        let edit: DeckEdit
        if (a.op === 'grid') edit = { op: 'grid', rows: a.rows ?? store.get().rows, cols: a.cols ?? store.get().cols }
        else if (a.op === 'add') {
          if (!a.action) return text('add needs an action.', true)
          edit = { op: 'add', ...(a.id ? { id: a.id } : {}), ...place, action: a.action, ...(look.look ? { look: look.look } : {}), ...(a.states ? { states } : {}) }
        } else if (a.op === 'edit') {
          if (!a.id) return text('edit needs the button’s id.', true)
          edit = { op: 'edit', id: a.id, ...place, ...(a.action ? { action: a.action } : {}), ...(look.look ? { look: look.look } : {}), ...(a.states ? { states } : {}) }
        } else if (a.op === 'remove') {
          if (!a.id) return text('remove needs the button’s id.', true)
          edit = { op: 'remove', id: a.id }
        } else edit = { op: 'reset' }
        if (edit.op === 'add' && edit.action.id === 'workflow.run' || edit.op === 'edit' && edit.action?.id === 'workflow.run') {
          const wf = String((edit.action as { args?: Record<string, unknown> }).args?.workflowId ?? '')
          if (!startWorkflows().stored(wf)) return text(`There is no saved workflow "${wf}". Pick one the owner has (ask the project’s orchestrator for the list).`, true)
        }
        const r = deckEdit(edit)
        return r.ok ? text(`${r.words} The phone shows it now.\n${deckText(r.deck)}`) : text(r.error, true)
      }
    )
  ] as SdkMcpToolDefinition<any>[]
}

// ---- Test copies only (headless, EVANI_DECK_TEST=1; scripts/phone-deck-check.mjs) ----
// A test copy can't go live (no YouTube, and it must never stream): live() shows the phone a live stream so the
// screen-awake rule can be checked on a real phone; aiEdit() calls the Live AI's own live_deck_edit tool.

const deckTest =
  headless && process.env.EVANI_DECK_TEST === '1'
    ? {
        live(on: boolean | null): void {
          testLive = on
          pushState()
        },
        async aiEdit(args: Record<string, unknown>): Promise<unknown> {
          const p = liveDeckProject()
          if (!p) return { error: 'no Live project' }
          const t = deckTools(p).find((x) => x.name === 'live_deck_edit') as unknown as { handler: (a: unknown, extra: unknown) => Promise<unknown> }
          return t.handler(args, {})
        },
        edit: (e: DeckEdit) => deckEdit(e),
        press: (deviceId: string, press: unknown) => deckPress(deviceId, press),
        presses: () => pressesSeen,
        view: () => deckView()
      }
    : null
if (deckTest) (globalThis as any).__evaniDeckTest = deckTest

// ---- Wiring ----

export function initStreamDeck(o: { send: (channel: string, ...args: unknown[]) => void; paired: (deviceId: string) => boolean }): void {
  send = o.send
  paired = o.paired
  onLiveDeckChange(() => pushState())
  setLiveDeckTools((project) => deckTools(project))
}

export function registerStreamDeck(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('deck:view', () => deckView())
  handle('deck:grid', (rows: unknown, cols: unknown) => {
    if (!Number.isInteger(rows) || !Number.isInteger(cols)) return { ok: false, error: 'Pick a number of rows and columns.' }
    const r = deckEdit({ op: 'grid', rows: rows as number, cols: cols as number })
    return r.ok ? { ok: true, view: deckView() } : r
  })
  // Project Setup › Edit stream deck: add, change, move or remove a button (the same checked edit as the AI's).
  handle('deck:edit', (raw: unknown) => {
    const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    if (!['add', 'edit', 'remove', 'reset', 'grid'].includes(String(e.op))) return { ok: false, error: 'Unknown change.' }
    const action = e.action as { id?: unknown; args?: Record<string, unknown> } | undefined
    if (action?.id === 'workflow.run' && !startWorkflows().stored(String(action.args?.workflowId ?? ''))) return { ok: false, error: 'There is no saved workflow with that name.' }
    const r = deckEdit(e as unknown as DeckEdit)
    return r.ok ? { ok: true, view: deckView() } : r
  })
}
