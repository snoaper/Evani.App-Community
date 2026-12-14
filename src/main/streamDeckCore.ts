// The phone stream deck's desktop side without Electron (docs/phone-stream-deck.md; the shapes are
// src/shared/streamDeck.ts). Here:
//
//   - the store: the one deck this PC keeps (a JSON file), its revision raised by every change, and a broken or
//     missing file giving the default 2×3 deck;
//   - a press from a paired phone, checked in this order before anything runs: the sender is a paired, not revoked
//     device; the press has the right shape; it is not a replay (a per-phone counter that only rises, kept across
//     restarts, and the press stamped within PRESS_WINDOW_MS of the PC's clock); it is for the deck the PC has now
//     (same revision); the button is on that deck and bound to the action the phone named; the action is registered
//     and has a handler; the button's arguments pass the action's zod schema. Only then does the handler run.
//     The phone never sends arguments, commands or script text: only the button.
//   - the AI's edits (the Live AI's live_deck_edit tool): add, change, move or remove a button, or change the grid,
//     each checked whole against the same schema and registry, so it can never make a new kind of action;
//   - the state the phone draws from (stream, microphone, camera, scene, poll), and deck pictures by content hash.

import { createHash } from 'node:crypto'
import {
  DECK_ACTIONS,
  DECK_ICON_NAMES,
  DECK_IMAGE_MAX_BYTES,
  DECK_MAX_COLS,
  DECK_MAX_ROWS,
  PRESS_WINDOW_MS,
  checkDeck,
  deckPressSchema,
  defaultDeck,
  isDeckActionId,
  type Deck,
  type DeckActionId,
  type DeckButton,
  type DeckPressResult,
  type DeckRefusal,
  type DeckState
} from '../shared/streamDeck'

// ---- The store ----

export interface DeckFiles {
  read(): string | null // the deck file's text, or null when there is none
  write(text: string): void // written whole (atomically by the caller)
}

export interface DeckStore {
  get(): Deck
  // A checked change: the revision goes up by one. Refused (nothing saved) with its problems in plain words.
  put(next: unknown): { ok: true; deck: Deck } | { ok: false; problems: string[] }
}

export function createDeckStore(files: DeckFiles, log: (line: string) => void = () => {}): DeckStore {
  let deck: Deck | null = null
  const load = (): Deck => {
    let text: string | null = null
    try {
      text = files.read()
    } catch (e) {
      log(`deck: couldn't read (${(e as Error).message}); the default deck is used`)
    }
    if (text) {
      try {
        const c = checkDeck(JSON.parse(text))
        if (c.ok) return c.deck
        log(`deck: the saved deck doesn't pass (${c.problems.join('; ')}); the default deck is used`)
      } catch {
        log('deck: the saved deck isn’t JSON; the default deck is used')
      }
    }
    return defaultDeck()
  }
  return {
    get: () => (deck ??= load()),
    put(next) {
      const cur = (deck ??= load())
      const raw = next && typeof next === 'object' ? { ...(next as Record<string, unknown>), revision: cur.revision + 1 } : next
      const c = checkDeck(raw)
      if (!c.ok) return c
      files.write(JSON.stringify(c.deck, null, 1))
      deck = c.deck
      return { ok: true, deck: c.deck }
    }
  }
}

// ---- Replays ----

export interface SeqFiles {
  read(): Record<string, number>
  write(seqs: Record<string, number>): void
}

// Per phone, the highest counter seen; a press must bring a higher one, stamped within the window. Kept across
// restarts (the file), so a recorded press can't be played again after the PC restarts either.
export function createReplayGuard(files: SeqFiles, o: { now?: () => number; windowMs?: number } = {}) {
  const now = o.now ?? Date.now
  const windowMs = o.windowMs ?? PRESS_WINDOW_MS
  let seqs: Record<string, number> | null = null
  const all = () => (seqs ??= (() => {
    try {
      const r = files.read()
      return r && typeof r === 'object' ? { ...r } : {}
    } catch {
      return {}
    }
  })())
  return {
    check(deviceId: string, seq: number, at: number): 'ok' | 'replay' | 'clock' {
      if (Math.abs(now() - at) > windowMs) return 'clock'
      const s = all()
      if (seq <= (s[deviceId] ?? 0)) return 'replay'
      s[deviceId] = seq
      try {
        files.write(s)
      } catch {
        // Kept in memory: the next press still checks against it.
      }
      return 'ok'
    },
    last: (deviceId: string): number => all()[deviceId] ?? 0,
    forget(deviceId: string): void {
      const s = all()
      delete s[deviceId]
      try {
        files.write(s)
      } catch {
        // As above.
      }
    }
  }
}
export type ReplayGuard = ReturnType<typeof createReplayGuard>

// ---- A press ----

export type DeckHandler = (args: Record<string, unknown>, ctx: { deviceId: string; button: DeckButton }) => Promise<{ ok: true; words: string } | { ok: false; error: string }>
export type DeckHandlers = Partial<Record<DeckActionId, DeckHandler>>

export interface PressDeps {
  paired: (deviceId: string) => boolean // a paired, not revoked device (remotePairingCore's book)
  deck: () => Deck
  replay: ReplayGuard
  handlers: DeckHandlers
  log?: (line: string) => void
}

const no = (code: DeckRefusal, error: string): DeckPressResult => ({ ok: false, code, error })

export const PRESS_WORDS: Record<DeckRefusal, string> = {
  'not-paired': 'This phone isn’t paired with this PC any more. Pair it again in Settings › Evani Remote.',
  'bad-press': 'That press wasn’t understood. Reload the deck.',
  'stale-deck': 'The deck changed on your PC. It has been updated: press again.',
  'not-on-deck': 'That button isn’t on the deck any more.',
  'unknown-action': 'That button’s action isn’t one this PC knows.',
  'bad-args': 'That button isn’t set up right. Ask the Evani.Live AI to fix it.',
  replay: 'That press was already used.',
  clock: 'That press is too old. Check the phone’s clock, then press again.',
  failed: 'That didn’t work.',
  'no-project': 'Open Evani.Live in a project on your PC first.',
  busy: 'Still doing the last press of that button.'
}

export function createDeckDispatch(d: PressDeps) {
  const running = new Set<string>()
  return async function press(deviceId: string, raw: unknown): Promise<DeckPressResult> {
    const log = d.log ?? (() => {})
    if (typeof deviceId !== 'string' || !deviceId || !d.paired(deviceId)) {
      log(`deck press refused: not a paired device`)
      return no('not-paired', PRESS_WORDS['not-paired'])
    }
    const p = deckPressSchema.safeParse(raw)
    if (!p.success) return no('bad-press', PRESS_WORDS['bad-press'])
    const press = p.data
    const fresh = d.replay.check(deviceId, press.seq, press.at)
    if (fresh !== 'ok') {
      log(`deck press refused (${fresh}) from ${deviceId}`)
      return no(fresh, PRESS_WORDS[fresh])
    }
    const deck = d.deck()
    if (press.revision !== deck.revision) return no('stale-deck', PRESS_WORDS['stale-deck'])
    const button = deck.buttons.find((b) => b.id === press.button)
    if (!button || button.action.id !== press.action) return no('not-on-deck', PRESS_WORDS['not-on-deck'])
    const id = button.action.id
    const handler = isDeckActionId(id) ? d.handlers[id] : undefined
    if (!handler) return no('unknown-action', PRESS_WORDS['unknown-action'])
    const args = DECK_ACTIONS[id].args.safeParse(button.action.args ?? {})
    if (!args.success) return no('bad-args', PRESS_WORDS['bad-args'])
    if (running.has(button.id)) return no('busy', PRESS_WORDS.busy)
    running.add(button.id)
    try {
      log(`deck press: ${button.id} (${id}) from ${deviceId}`)
      const r = await handler(args.data as Record<string, unknown>, { deviceId, button })
      return r.ok ? r : no('failed', r.error || PRESS_WORDS.failed)
    } catch (e) {
      return no('failed', (e as Error)?.message || PRESS_WORDS.failed)
    } finally {
      running.delete(button.id)
    }
  }
}

// ---- The AI's edits ----

export type DeckEdit =
  | { op: 'grid'; rows: number; cols: number }
  | { op: 'add'; id?: string; row?: number; col?: number; action: { id: string; args?: Record<string, unknown> }; look?: Record<string, unknown>; states?: unknown[] }
  | { op: 'edit'; id: string; row?: number; col?: number; action?: { id: string; args?: Record<string, unknown> }; look?: Record<string, unknown> | null; states?: unknown[] | null }
  | { op: 'remove'; id: string }
  | { op: 'reset' }

export type EditResult = { ok: true; deck: Deck; words: string } | { ok: false; error: string }

const firstFree = (deck: Deck): { row: number; col: number } | null => {
  for (let row = 0; row < deck.rows; row++) for (let col = 0; col < deck.cols; col++) if (!deck.buttons.some((b) => b.row === row && b.col === col)) return { row, col }
  return null
}

const newId = (deck: Deck, base: string): string => {
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'button'
  let id = stem
  for (let i = 2; deck.buttons.some((b) => b.id === id); i++) id = `${stem}-${i}`
  return id
}

// One edit, applied to a copy and checked whole (the store raises the revision when it is saved).
export function applyDeckEdit(deck: Deck, edit: DeckEdit): EditResult {
  const next: Deck = structuredClone(deck)
  let words = ''
  switch (edit?.op) {
    case 'grid': {
      const { rows, cols } = edit
      if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows > DECK_MAX_ROWS || cols > DECK_MAX_COLS) return { ok: false, error: `The grid can be 1 to ${DECK_MAX_ROWS} rows and 1 to ${DECK_MAX_COLS} columns.` }
      const outside = next.buttons.filter((b) => b.row >= rows || b.col >= cols)
      if (outside.length) return { ok: false, error: `These buttons would fall outside a ${rows}×${cols} grid: ${outside.map((b) => b.id).join(', ')}. Move or remove them first.` }
      next.rows = rows
      next.cols = cols
      words = `The deck is now ${rows} row${rows === 1 ? '' : 's'} by ${cols} column${cols === 1 ? '' : 's'}.`
      break
    }
    case 'add': {
      if (!isDeckActionId(edit.action?.id)) return { ok: false, error: `There is no action "${String(edit.action?.id)}". Use one of: ${Object.keys(DECK_ACTIONS).join(', ')}.` }
      const at = edit.row !== undefined && edit.col !== undefined ? { row: edit.row, col: edit.col } : firstFree(next)
      if (!at) return { ok: false, error: `The ${next.rows}×${next.cols} deck is full. Make the grid bigger (up to ${DECK_MAX_ROWS}×${DECK_MAX_COLS}) or remove a button first.` }
      const id = edit.id ?? newId(next, String(edit.look?.label ?? edit.action.id.split('.').slice(-2, -1)[0] ?? 'button'))
      const b: Record<string, unknown> = { id, row: at.row, col: at.col, action: edit.action }
      if (edit.look) b.look = edit.look
      if (edit.states) b.states = edit.states
      next.buttons.push(b as DeckButton)
      words = `Added “${id}” at row ${at.row + 1}, column ${at.col + 1}.`
      break
    }
    case 'edit': {
      const b = next.buttons.find((x) => x.id === edit.id)
      if (!b) return { ok: false, error: `There is no button "${edit.id}". The deck has: ${next.buttons.map((x) => x.id).join(', ') || 'no buttons'}.` }
      if (edit.row !== undefined) b.row = edit.row
      if (edit.col !== undefined) b.col = edit.col
      if (edit.action) {
        if (!isDeckActionId(edit.action.id)) return { ok: false, error: `There is no action "${String(edit.action.id)}". Use one of: ${Object.keys(DECK_ACTIONS).join(', ')}.` }
        b.action = edit.action as DeckButton['action']
      }
      if (edit.look === null) delete b.look
      else if (edit.look) b.look = { ...(b.look ?? {}), ...edit.look } as DeckButton['look']
      if (edit.states === null) delete b.states
      else if (edit.states) b.states = edit.states as DeckButton['states']
      words = `Changed “${b.id}”.`
      break
    }
    case 'remove': {
      const before = next.buttons.length
      next.buttons = next.buttons.filter((x) => x.id !== edit.id)
      if (next.buttons.length === before) return { ok: false, error: `There is no button "${edit.id}".` }
      words = `Removed “${edit.id}”.`
      break
    }
    case 'reset': {
      const d = defaultDeck()
      next.rows = d.rows
      next.cols = d.cols
      next.buttons = d.buttons
      words = 'The deck is back to the starting 2×3 buttons.'
      break
    }
    default:
      return { ok: false, error: 'Use op grid, add, edit, remove or reset.' }
  }
  const c = checkDeck(next)
  return c.ok ? { ok: true, deck: c.deck, words } : { ok: false, error: c.problems.join('; ') }
}

// The deck in a few lines, for the AI.
export function deckText(deck: Deck): string {
  const lines = [`Deck: ${deck.rows} rows × ${deck.cols} columns (up to ${DECK_MAX_ROWS}×${DECK_MAX_COLS}), revision ${deck.revision}.`]
  const sorted = [...deck.buttons].sort((a, b) => a.row - b.row || a.col - b.col)
  for (const b of sorted) {
    const look = b.look ? ` look ${JSON.stringify(b.look)}` : ''
    const args = b.action.args && Object.keys(b.action.args).length ? ` args ${JSON.stringify(b.action.args)}` : ''
    lines.push(`- ${b.id}: row ${b.row + 1}, column ${b.col + 1}: ${b.action.id}${args}${look}${b.states ? ` (${b.states.length} own states)` : ''}`)
  }
  if (!deck.buttons.length) lines.push('(no buttons)')
  lines.push(`Actions: ${Object.entries(DECK_ACTIONS).map(([id, a]) => `${id} (${a.title})`).join('; ')}.`)
  lines.push(`Built-in icons: ${DECK_ICON_NAMES.join(', ')}.`)
  return lines.join('\n')
}

// ---- The state the phone draws from ----

export interface DeckLiveIn {
  project: boolean // there is an Evani.Live project the deck works
  phase: 'idle' | 'starting' | 'live' | 'stopping' | 'error'
  goLiveAsked: boolean // the go-live check waits for the owner on the PC
  micOn: boolean
  cameraOn: boolean
  sceneName: string
  sceneCount: number
  poll: { open: boolean; votes: string } | null
}

export function deckStateOf(i: DeckLiveIn): DeckState {
  const phase = i.goLiveAsked && i.phase !== 'live' && i.phase !== 'starting' ? 'confirm' : i.phase
  return {
    'deck.ready': i.project,
    'stream.live': i.phase === 'live' || i.phase === 'starting',
    'stream.phase': phase,
    'mic.muted': !i.micOn,
    'camera.on': i.cameraOn,
    'scene.name': i.sceneName.slice(0, 60),
    'scene.count': i.sceneCount,
    'poll.open': !!i.poll?.open,
    'poll.votes': i.poll?.open ? i.poll.votes : ''
  }
}

export const sameState = (a: DeckState, b: DeckState): boolean => JSON.stringify(a) === JSON.stringify(b)

// ---- Pictures by content hash ----

export function imageKind(bytes: Uint8Array): 'png' | 'jpeg' | 'webp' | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'webp'
  return null
}

export type ImageCheck = { ok: true; hash: string; kind: 'png' | 'jpeg' | 'webp' } | { ok: false; error: string }
export function checkImage(bytes: Uint8Array): ImageCheck {
  if (bytes.length > DECK_IMAGE_MAX_BYTES) return { ok: false, error: `A button picture can be up to ${Math.round(DECK_IMAGE_MAX_BYTES / 1024)} KB; this one is ${Math.round(bytes.length / 1024)} KB. Use a smaller one (256×256 is plenty).` }
  const kind = imageKind(bytes)
  if (!kind) return { ok: false, error: 'A button picture must be a PNG, JPEG or WebP.' }
  return { ok: true, hash: createHash('sha256').update(bytes).digest('hex'), kind }
}

export const imageMime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const
