// The phone stream deck for Evani.Live (docs/phone-stream-deck.md): one grid of buttons on the Evani Remote phone
// page that works the owner's live stream on the paired PC. This file is the one definition both sides check
// against: the deck the PC keeps (and the Live AI edits), the actions a button may call, the small state the PC
// pushes, and a press from the phone.
//
// Ideas borrowed, no code copied:
// - Bitfocus Companion (MIT, https://github.com/bitfocus/companion): a registry of named actions with typed
//   options, per-button feedback rules ("when state key X equals Y, look like this"), the default look set by the
//   registry, and the surface only drawing buttons and sending presses while the server pushes small state changes.
// - Elgato Stream Deck's manifest (ideas only, closed): a button's states as a list with the picture part of each
//   state, chosen by the real state (never by counting taps), a minimum app version, and stable namespaced ids
//   such as "live.mic.toggle".
//
// The phone never sends an action's arguments, a command or a script: a press names a button of the deck it was
// given (and that button's action and the deck's revision, which the PC checks against its own copy).

import { z } from 'zod'

export const DECK_SCHEMA = 1
export const DECK_MAX_ROWS = 3
export const DECK_MAX_COLS = 8
export const DECK_MAX_BUTTONS = DECK_MAX_ROWS * DECK_MAX_COLS
export const DECK_MAX_STATES = 6
export const DECK_LABEL_MAX = 24
// The Evani Remote Android app version (versionCode) that keeps the screen awake while live. An older app still
// shows and works the deck; it only says the screen may sleep.
export const DECK_MIN_APP = 10
// A press older or newer than this (by the PC's clock, which the phone learns at sync) is refused as a replay.
export const PRESS_WINDOW_MS = 30_000
// The page tells the Android app (android/remote MainActivity, a console line as for the theme) to keep the screen on
// ("…on", repeated every 20 s while live) or let it sleep ("…off").
export const DECK_AWAKE_TAG = 'evani-remote:awake:'
// A deck picture: a PNG, JPEG or WebP up to this size, fetched by the phone by its content hash.
export const DECK_IMAGE_MAX_BYTES = 256 * 1024

// ---- Built-in pictures (simple line icons the AI can replace with a picture) ----

export const DECK_ICONS = {
  camera: 'M4 7h3l2-2h6l2 2h3v12H4zM12 10a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  'camera-off': 'M4 7h3l2-2h6l2 2h3v12H4zM3 3l18 18',
  mic: 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6',
  'mic-off': 'M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6M3 3l18 18',
  scene: 'M3 5h18v12H3zM8 21h8M12 17v4M7 9h5v5H7z',
  live: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM7 7a7 7 0 0 0 0 10M17 7a7 7 0 0 1 0 10M4 4a11 11 0 0 0 0 16M20 4a11 11 0 0 1 0 16',
  stop: 'M6 6h12v12H6z',
  poll: 'M5 20V10M10 20V4M15 20v-7M20 20v-4',
  script: 'M5 4h10l4 4v12H5zM8 12l2 2-2 2M12 16h4',
  star: 'M12 3l2.7 5.6 6.2.9-4.5 4.4 1 6.1L12 17.1 6.6 20l1-6.1L3.1 9.5l6.2-.9z',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  heart: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  chat: 'M4 5h16v11H9l-5 4z',
  music: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3zM20 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3z',
  wait: 'M12 3a9 9 0 1 0 9 9M12 7v5l3 2'
} as const
export type DeckIcon = keyof typeof DECK_ICONS
export const DECK_ICON_NAMES = Object.keys(DECK_ICONS) as DeckIcon[]

// ---- The state the PC pushes (small: on or off, plus a few named values) ----

export const DECK_STATE_KEYS = ['stream.live', 'stream.phase', 'mic.muted', 'camera.on', 'scene.name', 'scene.count', 'poll.open', 'poll.votes', 'deck.ready'] as const
export type DeckStateKey = (typeof DECK_STATE_KEYS)[number]
export type DeckValue = boolean | string | number
export type DeckState = Partial<Record<DeckStateKey, DeckValue>>
// stream.phase: idle (not live), confirm (the go-live check waits on the PC), starting, live, stopping, error.
export const STREAM_PHASES = ['idle', 'confirm', 'starting', 'live', 'stopping', 'error'] as const

const stateValue = z.union([z.boolean(), z.number().finite(), z.string().max(60)])
export const deckStateSchema = z.object(Object.fromEntries(DECK_STATE_KEYS.map((k) => [k, stateValue.optional()])) as Record<DeckStateKey, z.ZodOptional<typeof stateValue>>).strict()

// The state from the PC, lenient: unknown keys and odd values are dropped (an older page meets a newer PC).
export function cleanDeckState(raw: unknown): DeckState {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const out: DeckState = {}
  for (const k of DECK_STATE_KEYS) {
    const r = stateValue.safeParse(o[k])
    if (o[k] !== undefined && r.success) out[k] = r.data
  }
  return out
}

// ---- Looks and buttons ----

const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour is #rrggbb')
export const imageHash = z.string().regex(/^[0-9a-f]{64}$/, 'a picture is named by its SHA-256 (64 hex)')
const label = z.string().trim().min(1).max(DECK_LABEL_MAX).refine((s) => !/[\u0000-\u001f<>]/.test(s), 'plain words only')

export const deckLookSchema = z
  .object({
    label: label.optional(),
    icon: z.enum(DECK_ICON_NAMES as [DeckIcon, ...DeckIcon[]]).optional(),
    image: imageHash.optional(), // a picture by content hash (wins over icon)
    color: colour.optional(), // the button's background
    detail: z.enum(DECK_STATE_KEYS).optional(), // a small second line: this state key's value
    confirm: z.boolean().optional(), // the phone asks for a second tap within 3 s (ending the stream)
    disabled: z.boolean().optional() // drawn dimmed; a press is not sent
  })
  .strict()
export type DeckLook = z.infer<typeof deckLookSchema>

export const deckStateRuleSchema = z
  .object({
    when: z.object({ key: z.enum(DECK_STATE_KEYS), equals: stateValue }).strict(),
    look: deckLookSchema
  })
  .strict()
export type DeckStateRule = z.infer<typeof deckStateRuleSchema>

const buttonId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'a button id is lowercase letters, digits and -, up to 40')

// ---- The action registry (ids, arguments, default looks) ----
// The PC binds each id to Evani.Live's real action (src/main/streamDeck.ts). The deck, the AI and the phone can use
// only these: nothing can add a new kind of action.

const noArgs = z.object({}).strict()
export const DECK_ACTIONS = {
  'live.camera.toggle': {
    title: 'Camera on or off',
    args: noArgs,
    look: { label: 'Camera', icon: 'camera' } as DeckLook,
    states: [{ when: { key: 'camera.on', equals: false }, look: { label: 'Camera off', icon: 'camera-off', color: '#4a2330' } }] as DeckStateRule[]
  },
  'live.mic.toggle': {
    title: 'Microphone mute',
    args: noArgs,
    look: { label: 'Mic on', icon: 'mic', color: '#1f3a2c' } as DeckLook,
    states: [{ when: { key: 'mic.muted', equals: true }, look: { label: 'Muted', icon: 'mic-off', color: '#7a1f2b' } }] as DeckStateRule[]
  },
  'live.scene.next': {
    title: 'Switch to the next scene',
    args: noArgs,
    look: { label: 'Next scene', icon: 'scene', detail: 'scene.name' } as DeckLook,
    states: [] as DeckStateRule[]
  },
  'live.scene.pick': {
    title: 'Switch to one scene',
    args: z.object({ sceneId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/) }).strict(),
    look: { label: 'Scene', icon: 'scene' } as DeckLook,
    states: [] as DeckStateRule[]
  },
  'live.stream.toggle': {
    title: 'Go live, or end the stream',
    args: noArgs,
    look: { label: 'Go live', icon: 'live', color: '#1d3557' } as DeckLook,
    states: [
      { when: { key: 'stream.phase', equals: 'live' }, look: { label: 'End stream', icon: 'stop', color: '#b3122e', confirm: true } },
      { when: { key: 'stream.phase', equals: 'confirm' }, look: { label: 'Confirm on PC', icon: 'wait', color: '#6b4e00', disabled: true } },
      { when: { key: 'stream.phase', equals: 'starting' }, look: { label: 'Starting…', icon: 'wait', color: '#6b4e00', disabled: true } },
      { when: { key: 'stream.phase', equals: 'stopping' }, look: { label: 'Ending…', icon: 'wait', disabled: true } }
    ] as DeckStateRule[]
  },
  'live.poll.toggle': {
    title: 'Start or end a viewer poll in the live chat',
    args: z
      .object({
        question: z.string().trim().min(3).max(90),
        options: z.array(z.string().trim().min(1).max(24)).min(2).max(4)
      })
      .strict(),
    look: { label: 'Start poll', icon: 'poll' } as DeckLook,
    states: [{ when: { key: 'poll.open', equals: true }, look: { label: 'End poll', icon: 'poll', color: '#3d2a6b', detail: 'poll.votes' } }] as DeckStateRule[]
  },
  // Start and end from the phone open the same Review stream or End stream confirm as the desktop: the owner's
  // click on the PC answers it. Neither ever goes live or ends by itself (src/main/liveStream.ts askGoLive, askEnd).
  'live.stream.start': {
    title: 'Go live (opens Review & go live on your PC)',
    args: noArgs,
    look: { label: 'Go live', icon: 'live', color: '#1d3557' } as DeckLook,
    states: [
      { when: { key: 'stream.phase', equals: 'confirm' }, look: { label: 'Confirm on PC', icon: 'wait', color: '#6b4e00', disabled: true } },
      { when: { key: 'stream.live', equals: true }, look: { label: 'Live', icon: 'live', color: '#b3122e', disabled: true } }
    ] as DeckStateRule[]
  },
  'live.stream.end': {
    title: 'End the stream (asks on your PC first)',
    args: noArgs,
    look: { label: 'End stream', icon: 'stop', color: '#b3122e' } as DeckLook,
    states: [
      { when: { key: 'stream.live', equals: false }, look: { label: 'Not live', icon: 'stop', disabled: true } },
      { when: { key: 'stream.phase', equals: 'stopping' }, look: { label: 'Ending…', icon: 'wait', disabled: true } }
    ] as DeckStateRule[]
  },
  'live.script.run': {
    title: 'Run one of this project’s stream scripts',
    args: z.object({ scriptId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/) }).strict(),
    look: { label: 'Run script', icon: 'script' } as DeckLook,
    states: [] as DeckStateRule[]
  },
  'workflow.run': {
    title: 'Run a saved workflow',
    args: z.object({ workflowId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }).strict(),
    look: { label: 'Run script', icon: 'script' } as DeckLook,
    states: [] as DeckStateRule[]
  }
} as const
export type DeckActionId = keyof typeof DECK_ACTIONS
export const DECK_ACTION_IDS = Object.keys(DECK_ACTIONS) as DeckActionId[]
export const isDeckActionId = (v: unknown): v is DeckActionId => typeof v === 'string' && Object.hasOwn(DECK_ACTIONS, v)

export const deckBindingSchema = z
  .object({
    id: z.enum(DECK_ACTION_IDS as [DeckActionId, ...DeckActionId[]]),
    args: z.record(z.string(), z.unknown()).optional()
  })
  .strict()
  .superRefine((b, ctx) => {
    const r = DECK_ACTIONS[b.id].args.safeParse(b.args ?? {})
    if (!r.success) ctx.addIssue({ code: 'custom', path: ['args'], message: `${b.id}: ${r.error.issues.map((i) => `${i.path.join('.') || 'args'} ${i.message}`).join('; ')}` })
  })
export type DeckBinding = z.infer<typeof deckBindingSchema>

export const deckButtonSchema = z
  .object({
    id: buttonId,
    row: z.number().int().min(0).max(DECK_MAX_ROWS - 1),
    col: z.number().int().min(0).max(DECK_MAX_COLS - 1),
    action: deckBindingSchema,
    look: deckLookSchema.optional(), // left out: the registry's look
    states: z.array(deckStateRuleSchema).max(DECK_MAX_STATES).optional() // left out: the registry's states
  })
  .strict()
export type DeckButton = z.infer<typeof deckButtonSchema>

// ---- The deck ----

export const deckSchema = z
  .object({
    schema: z.literal(DECK_SCHEMA),
    revision: z.number().int().min(0),
    minApp: z.number().int().min(1),
    rows: z.number().int().min(1).max(DECK_MAX_ROWS),
    cols: z.number().int().min(1).max(DECK_MAX_COLS),
    buttons: z.array(deckButtonSchema).max(DECK_MAX_BUTTONS)
  })
  .strict()
  .superRefine((d, ctx) => {
    const ids = new Set<string>()
    const cells = new Set<string>()
    d.buttons.forEach((b, i) => {
      if (ids.has(b.id)) ctx.addIssue({ code: 'custom', path: ['buttons', i, 'id'], message: `two buttons are called "${b.id}"` })
      ids.add(b.id)
      if (b.row >= d.rows || b.col >= d.cols) ctx.addIssue({ code: 'custom', path: ['buttons', i], message: `"${b.id}" sits at row ${b.row + 1}, column ${b.col + 1}, outside the ${d.rows}×${d.cols} grid` })
      const cell = `${b.row}:${b.col}`
      if (cells.has(cell)) ctx.addIssue({ code: 'custom', path: ['buttons', i], message: `"${b.id}" sits on a cell another button already uses (row ${b.row + 1}, column ${b.col + 1})` })
      cells.add(cell)
    })
  })
export type Deck = z.infer<typeof deckSchema>

export type DeckCheck = { ok: true; deck: Deck } | { ok: false; problems: string[] }

// A deck from anywhere (the file, the AI, the PC's answer to the phone): checked whole, with its problems in plain words.
export function checkDeck(raw: unknown): DeckCheck {
  const r = deckSchema.safeParse(raw)
  if (r.success) return { ok: true, deck: r.data }
  return { ok: false, problems: r.error.issues.slice(0, 8).map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)) }
}

// The deck a new install starts with: a 2×3 grid of the six everyday controls.
export function defaultDeck(): Deck {
  const b = (id: string, row: number, col: number, action: DeckBinding): DeckButton => ({ id, row, col, action })
  return {
    schema: DECK_SCHEMA,
    revision: 1,
    minApp: DECK_MIN_APP,
    rows: 2,
    cols: 3,
    buttons: [
      b('camera', 0, 0, { id: 'live.camera.toggle' }),
      b('mic', 0, 1, { id: 'live.mic.toggle' }),
      b('scene', 0, 2, { id: 'live.scene.next' }),
      b('go-live', 1, 0, { id: 'live.stream.toggle' }),
      b('poll', 1, 1, { id: 'live.poll.toggle', args: { question: 'What should we do next?', options: ['This', 'That'] } }),
      b('script', 1, 2, { id: 'workflow.run', args: { workflowId: 'pick-a-workflow' } })
    ]
  }
}

// ---- Drawing a button (both sides: the phone draws, the PC's preview draws the same) ----

export interface DeckFace {
  label: string
  icon: DeckIcon | null
  image: string | null
  color: string | null
  detail: string | null // the second line's words
  confirm: boolean
  disabled: boolean
}

// The look a button has now: the registry's look, then the button's own, then the first state rule that matches the
// PC's state (the button's own rules, or the registry's when it has none). Never a tap count.
export function deckFace(button: DeckButton, state: DeckState): DeckFace {
  const def = DECK_ACTIONS[button.action.id]
  const rules = button.states ?? def.states
  const hit = rules.find((r) => state[r.when.key] === r.when.equals)
  const look: DeckLook = { ...def.look, ...(button.look ?? {}), ...(hit?.look ?? {}) }
  const detailKey = look.detail
  const v = detailKey ? state[detailKey] : undefined
  return {
    label: look.label ?? def.title,
    icon: look.image ? null : (look.icon ?? null),
    image: look.image ?? null,
    color: look.color ?? null,
    detail: v === undefined || v === '' ? null : String(v),
    confirm: look.confirm === true,
    disabled: look.disabled === true || state['deck.ready'] === false
  }
}

// The cells in drawing order. In portrait (taller than wide) a wide deck turns: rows and columns swap, so an 8-wide
// deck becomes 8 rows of up to 3, the buttons in the same reading order (left to right, then down, becomes top to
// bottom, then right). The cell size is the smaller of width/cols and height/rows (as Android's BoxWithConstraints
// recipe does): square buttons that fit either way.
export interface DeckLayout {
  rows: number
  cols: number
  turned: boolean
  cell: number
  place: (row: number, col: number) => { row: number; col: number }
}
export function deckLayout(deck: Pick<Deck, 'rows' | 'cols'>, width: number, height: number, gap = 8): DeckLayout {
  const turned = height > width && deck.cols > deck.rows
  const rows = turned ? deck.cols : deck.rows
  const cols = turned ? deck.rows : deck.cols
  const w = Math.max(0, width - gap * (cols - 1)) / cols
  const h = Math.max(0, height - gap * (rows - 1)) / rows
  return {
    rows,
    cols,
    turned,
    cell: Math.max(0, Math.floor(Math.min(w, h))),
    place: (row, col) => (turned ? { row: col, col: row } : { row, col })
  }
}

// ---- A press from the phone ----

export const deckPressSchema = z
  .object({
    button: buttonId,
    action: z.string().max(60), // the action the phone's copy of the deck shows on that button
    revision: z.number().int().min(0),
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), // rises with every press from this phone
    at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) // when it was pressed, by the PC's clock
  })
  .strict()
export type DeckPress = z.infer<typeof deckPressSchema>

// What the PC answers a press with.
export type DeckPressResult = { ok: true; words: string } | { ok: false; error: string; code: DeckRefusal }
export type DeckRefusal = 'not-paired' | 'bad-press' | 'stale-deck' | 'not-on-deck' | 'unknown-action' | 'bad-args' | 'replay' | 'clock' | 'failed' | 'no-project' | 'busy'

// The phone's sync: it sends the revision it has; the PC answers with the deck only when its own is newer.
export interface DeckSync {
  revision: number
  deck: Deck | null // null: the phone's copy is current
  state: DeckState
  now: number // the PC's clock, so the phone stamps presses in it
  project: string | null // the project's name the deck works now (or null: no Evani.Live project yet)
}

// Words for the phone when a picture isn't there.
export const DECK_WORDS = {
  empty: 'No buttons yet. Ask the Evani.Live AI on your PC to add some.',
  offline: 'Your PC isn’t connected. The buttons come back when it is.',
  viewOnly: 'This phone can view only. To press buttons, pair it again with full access (Settings › Evani Remote on your PC).',
  tapAgain: 'Tap again to confirm',
  oldApp: 'Update the Evani Remote app to keep the screen awake while you’re live.',
  noProject: 'Open Evani.Live in a project on your PC first.'
} as const
