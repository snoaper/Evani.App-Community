// The Evani.dev tab's Look Lab: the live controls beside the running game
// (EvaniDevLab.tsx), driven through the engine's own control API. The contract is
// Evani.Dev's docs/LIVE_API.md (protocol evani-live/1); this file only mirrors the
// shapes the tab reads, and ignores anything else (5.1: unknown fields are fine).
//
// The main process (src/main/evaniDevControl.ts) holds the one connection to the
// live server's /ctl socket with the dev token; the window sees LabState and asks
// for commands by name. Nothing here names a module, effect or tier the running
// build didn't report in schema.get.

export const LIVE_PROTOCOL = 'evani-live/1'

// ---- schema.get (6.1) ----

export type ParamType = 'f32' | 'i32' | 'bool' | 'vec2' | 'vec3' | 'vec4' | 'color' | 'enum'
export type ParamValue = number | boolean | string | number[]

export interface LabParam {
  name: string
  type: ParamType
  min?: number | null
  max?: number | null
  step?: number | null
  default?: ParamValue
  value: ParamValue
  unit?: string
  desc?: string
  owner?: string
  options?: string[]
  bake?: string
}

export interface LabSlot {
  name: string
  lang: 'wgsl' | 'expr'
  signature: string
  owner?: string
  desc?: string
  hash?: string
  default_hash?: string
  vars?: string[]
}

export interface LabCurve {
  name: string
  x: { name?: string; min: number | null; max: number | null }
  y: { name?: string; min: number | null; max: number | null }
  points: [number, number][]
  max_points: number
  owner?: string
  desc?: string
}

export interface LabEffect {
  name: string
  on: boolean
  cost_points: number
  value_weight?: number
  passes?: string[]
  vr_comfort_off?: boolean
}

export interface LabSchema {
  protocol: string
  schema_version: string
  game: string
  build: { modules: string[]; effects: string[]; look?: string | null; kit?: string | null }
  params: LabParam[]
  slots: LabSlot[]
  curves: LabCurve[]
  effects: LabEffect[]
  tiers: { active: string; available: string[]; points: Record<string, number> }
  policy?: { params: string[]; weights: string[] }
}

// ---- Telemetry (6.12) ----

export interface LabTelemetry {
  t: number
  frame: number
  tier: string
  fps: number
  frame_ms?: { avg: number; p95?: number; max?: number }
  cpu_ms?: { avg: number }
  gpu_ms?: { avg_total: number; passes: Record<string, number> } | null
  draw_calls?: number
  triangles?: number
  sprites?: number
  budget?: { used: number; limit: number }
  render_scale?: number
}

// ---- History (6.22) and snapshots (6.18) ----

export interface LabHistoryEntry {
  tx: number
  at: string
  cmd: string
  source: string
  note: string
  summary: string
  state: 'applied' | 'undone' | 'auto_reverted' | string
  revert_reason?: string | null
  mine?: boolean // made from this tab
}

export interface LabSnapshot {
  snapshot: string
  name: string
  tx: number
  at: string
  note?: string
}

// ---- The state the window sees ----

export type LabConn = 'off' | 'connecting' | 'waiting' | 'ready' | 'error'

export interface LabNote {
  id: number
  at: number
  kind: 'change' | 'revert' | 'info' | 'error'
  who?: string // "AI", "You", "Game panel", "Script"
  text: string
  why?: string
  tx?: number
}

export interface LabState {
  conn: LabConn
  reason?: string // plain words: why it's waiting or what went wrong
  fix?: string // the one thing to do about it
  root?: string
  game?: string
  schema: LabSchema | null
  telemetry: LabTelemetry | null
  history: { head: number; can_undo: boolean; can_redo: boolean; entries: LabHistoryEntry[] } | null
  snapshots: LabSnapshot[]
  policy: Record<string, unknown> | null
  busy: { what: string; until_ms?: number; progress?: number } | null
  watch: { tx?: number; auto_revert?: string; target_ms?: number; limit_ms?: number; over?: boolean } | null
  notes: LabNote[] // the newest changes and reverts, newest last
  updatedAt: number
}

export const EMPTY_LAB: LabState = { conn: 'off', schema: null, telemetry: null, history: null, snapshots: [], policy: null, busy: null, watch: null, notes: [], updatedAt: 0 }

// ---- Commands the window may ask for (6); telemetry belongs to the main process ----

export const LAB_COMMANDS = [
  'schema.get',
  'param.get',
  'param.set',
  'slot.get',
  'slot.set',
  'curve.get',
  'curve.set',
  'policy.get',
  'policy.set',
  'effect.toggle',
  'tier.set',
  'capture.frame',
  'bench.run',
  'compare.ab',
  'snapshot.save',
  'snapshot.list',
  'snapshot.restore',
  'history.undo',
  'history.redo',
  'history.list',
  'bake.export',
  'batch',
  'session.status'
] as const
export type LabCommand = (typeof LAB_COMMANDS)[number]

// Mutating commands need a note (5.3); undo and redo take an optional one.
export const NOTE_REQUIRED = new Set<string>(['param.set', 'slot.set', 'curve.set', 'policy.set', 'effect.toggle', 'tier.set', 'snapshot.restore', 'batch'])
export const CHANGES_STATE = new Set<string>([...NOTE_REQUIRED, 'history.undo', 'history.redo'])

export const isLabCommand = (x: unknown): x is LabCommand => typeof x === 'string' && (LAB_COMMANDS as readonly string[]).includes(x)

export interface LabError {
  code: string
  message: string
  data?: Record<string, unknown> | null
}

export type LabReply = { ok: true; result: any } | { ok: false; error: LabError }

// A command the engine doesn't have yet (capture, bench and A/B before they land:
// `unknown_command` with data.planned, or an older `unknown_cmd`).
export const notBuiltYet = (e: LabError | null | undefined): boolean => !!e && (e.code === 'unknown_command' || e.code === 'unknown_cmd' || e.data?.planned === true)

// One plain line for an error the engine sent (5.5), for the window.
export function labErrorText(e: LabError, what = 'That'): string {
  if (notBuiltYet(e)) return `${what} isn’t in this engine build yet (planned in its live API).`
  switch (e.code) {
    case 'busy':
      return `The engine is busy with a bench or A/B run${typeof e.data?.until_ms === 'number' ? ` for about ${Math.ceil(Number(e.data.until_ms) / 1000)} s more` : ''}. Try again when it’s done.`
    case 'no_engine':
      return 'The game page isn’t connected to the live server right now.'
    case 'compile_error':
      return 'The shader didn’t compile. The old one keeps running.'
    case 'history_empty':
      return 'Nothing to undo or redo.'
    case 'not_compiled_in':
      return 'That isn’t compiled into this game.'
    case 'timeout':
      return 'The game didn’t answer in time. Nothing changed.'
    case 'paused': // Windows paused the page (shared/evaniDevHidden.ts): the message says why
      return `${(e.message || 'The game is paused.').slice(0, 300)} Nothing changed.`
    case 'unauthorized':
      return 'The live server refused the dev token. Reconnecting…'
    case 'device_lost':
      return 'The GPU device was lost during the change; it was rolled back.'
    default: {
      const msg = (e.message || e.code || 'unknown error').slice(0, 300)
      return `${what} didn’t work: ${msg}`
    }
  }
}

// ---- Grouping parameters for the window (effect, look, kit, tier, engine) ----

export interface ParamGroup {
  key: string
  kind: 'effect' | 'look' | 'kit' | 'tier' | 'engine'
  label: string
  params: LabParam[]
}

const KIND_ORDER: Record<ParamGroup['kind'], number> = { effect: 0, look: 1, kit: 2, tier: 3, engine: 4 }

// Policy params (aq.*) have their own editor, so they aren't repeated here.
export function groupParams(params: LabParam[], tierOrder: string[] = []): ParamGroup[] {
  const groups = new Map<string, ParamGroup>()
  for (const p of params) {
    if (typeof p?.name !== 'string' || p.name.startsWith('aq.')) continue
    const [head, second] = p.name.split('.')
    let kind: ParamGroup['kind'] = 'engine'
    let label = 'Engine'
    let key = 'engine'
    if (head === 'fx' && second) {
      kind = 'effect'
      key = `fx.${second}`
      label = `Effect · ${second}`
    } else if (head === 'look' && second) {
      kind = 'look'
      key = `look.${second}`
      label = `Look · ${second}`
    } else if (head === 'kit' && second) {
      kind = 'kit'
      key = `kit.${second}`
      label = `Kit · ${second}`
    } else if (head === 'tier' && second) {
      kind = 'tier'
      key = `tier.${second}`
      label = `Tier · ${second}`
    }
    const g = groups.get(key) ?? { key, kind, label, params: [] }
    g.params.push(p)
    groups.set(key, g)
  }
  const tierIndex = (k: string) => {
    const i = tierOrder.indexOf(k.slice(5))
    return i < 0 ? 99 : i
  }
  return [...groups.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.kind === 'tier' ? tierIndex(a.key) - tierIndex(b.key) : a.key.localeCompare(b.key)))
}

// A number kept inside the param's range (the engine clamps too; this keeps the slider honest).
export function clampToParam(p: Pick<LabParam, 'type' | 'min' | 'max'>, n: number): number {
  if (!Number.isFinite(n)) return typeof p.min === 'number' ? p.min : 0
  let v = n
  if (typeof p.min === 'number') v = Math.max(p.min, v)
  if (typeof p.max === 'number') v = Math.min(p.max, v)
  return p.type === 'i32' ? Math.round(v) : v
}

// A slider step that fits the range when the schema gives none.
export function paramStep(p: Pick<LabParam, 'type' | 'min' | 'max' | 'step'>): number {
  if (typeof p.step === 'number' && p.step > 0) return p.step
  if (p.type === 'i32') return 1
  const span = typeof p.min === 'number' && typeof p.max === 'number' ? p.max - p.min : 1
  return span > 0 ? Math.pow(10, Math.floor(Math.log10(span)) - 2) : 0.01
}

// Linear RGB (the engine's colours) <-> the colour picker's sRGB hex.
const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
export function linearToHex(rgb: unknown): string {
  const a = Array.isArray(rgb) ? rgb : []
  return (
    '#' +
    [0, 1, 2]
      .map((i) => {
        const v = Math.round(Math.min(1, Math.max(0, toSrgb(Number(a[i]) || 0))) * 255)
        return v.toString(16).padStart(2, '0')
      })
      .join('')
  )
}
export function hexToLinear(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  const ch = (shift: number) => Math.round(toLinear(((n >> shift) & 255) / 255) * 10000) / 10000
  return [ch(16), ch(8), ch(0)]
}

// "Bloom intensity 0.6 → 0.9": the short label of a param name.
export const shortName = (name: string): string => name.split('.').slice(-1)[0].replace(/_/g, ' ')

// Who made a history entry, in the tab's words.
export function whoMade(source: string, mine?: boolean): string {
  if (mine) return 'You'
  if (source === 'mcp') return 'AI'
  if (source === 'page') return 'Game panel'
  return 'Script'
}

// The note the tab writes for its own changes (5.3: every change carries why).
export const tabNote = (what: string): string => `Evani.dev tab: ${what}`.slice(0, 500)

export const fmtMs = (n: unknown, digits = 1): string => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : '–')

export const LAB_UPDATE = 'evaniDev:labUpdate'
