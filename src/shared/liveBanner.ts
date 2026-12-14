// The Evani banner template: what a Live Stream banner is made of, as data only (no code), so an
// owner, a template file or an AI can make one and it can be switched in the middle of a show.
// Pure: no Electron, no React (tests/liveBanner.test.mjs). The format for people and AIs:
// docs/live-banner.md; its JSON Schema: docs/live-banner/banner-template.schema.json (made from
// BANNER_SPEC below by scripts/live-banner-schema.mjs; a test keeps them the same).
//
//   - The format: formatVersion, id, name, canvas (its own design size and where it likes to dock),
//     options (colours, words and numbers an owner may change), assets (pictures in its folder),
//     bindings (named live numbers from a CLOSED list of sources: never a web address or code) and
//     layers: shape, text, image, logo (the Evani wordmark) and group, each with "in", "loop" and
//     "out" moves or keyframes, drawn by src/shared/liveBannerDraw.mjs (Evani.Motion's curves).
//   - checkBannerTemplate: the older formats moved up (one step per version), then every field
//     checked against the spec (anything unknown is refused, with the place and plain words), then
//     the rules a schema can't say (a slot names a real binding, a picture is in the assets…), with
//     caps on everything. Then the lint: hard-to-read text, text that won't fit, layers off the
//     banner, which the AI (part 2) is told to fix.
//   - Bindings: name -> { source, field, format, fallback }. Templates hold binding names only,
//     never tokens; the values are fetched by the main side (src/main/liveBannerData.ts) and reach
//     the banner as plain words.
//
// The approach (a versioned manifest with a declared data schema, StreamElements-style named
// fields) is borrowed from the EBU's OGraf graphics standard (https://github.com/ebu/ograf, MIT);
// no OGraf code is copied, and unlike OGraf a template here never runs code.

import { timing, IN_PRESETS, LOOP_PRESETS, OUT_PRESETS, EASES } from './liveBannerDraw.mjs'

export const BANNER_FORMAT_VERSION = 1
export const BANNER_SCHEMA_ID = 'https://evani.app/schemas/live-banner-template-1.json'

// ---- Caps ----

export const BANNER_CAPS = {
  jsonBytes: 256 * 1024,
  layers: 64, // every layer, groups' layers included
  topLayers: 48,
  groupLayers: 32,
  groupDepth: 3,
  keyframes: 32,
  points: 32,
  stops: 8,
  text: 200,
  options: 16,
  assets: 16,
  bindings: 24,
  assetBytes: 2 * 1024 * 1024,
  assetsBytes: 8 * 1024 * 1024,
  canvasW: 3840,
  canvasH: 2160,
  // An interactive banner's code (docs/live-interactive-banners.md): its size, the options it sets,
  // its moderator commands.
  script: 48_000,
  drives: 16,
  modCommands: 8
} as const

// ---- Types (what a checked template is) ----

export type BannerDockHint = 'bottom' | 'top' | 'left' | 'right' | 'free'
export interface BannerCanvas {
  width: number
  height: number
  dock?: BannerDockHint
}
export type BannerColor = string // #rrggbb, #rrggbbaa or {{colourOption}}
export type BannerFill = BannerColor | { type: 'linear' | 'radial'; angle?: number; stops: [number, BannerColor][] }
export interface BannerShadow {
  color?: BannerColor
  blur?: number
  x?: number
  y?: number
}
export interface BannerStroke {
  color?: BannerColor
  width: number
}
export interface BannerAnimate {
  in?: { preset: string; delay?: number; duration?: number; ease?: string }
  loop?: { preset: string; period?: number; amount?: number; delay?: number }
  out?: { preset: string; duration?: number }
  keyframes?: { t: number; x?: number; y?: number; scale?: number; rotate?: number; opacity?: number; ease?: string }[]
  repeat?: number
}
// Who may change a part (src/shared/liveParts.ts): locked: only the owner; position: its words,
// number or colour may change, not its place or size; free: the Evani.live AI may change or move it.
export type PartLock = 'locked' | 'position' | 'free'
export const PART_LOCKS: readonly PartLock[] = ['locked', 'position', 'free']
interface LayerBase {
  id?: string
  note?: string
  lock?: PartLock
  x: number
  y: number
  w?: number
  h?: number
  opacity?: number
  rotate?: number
  visible?: boolean
  animate?: BannerAnimate
}
export interface ShapeLayer extends LayerBase {
  type: 'shape'
  shape: 'rect' | 'roundRect' | 'pill' | 'ellipse' | 'line' | 'polygon'
  w: number
  h: number
  radius?: number
  points?: [number, number][]
  fill?: BannerFill
  stroke?: BannerStroke
  shadow?: BannerShadow
  meter?: string // "{{numberOption}}": only that share of the width is drawn (a vote bar, a timer)
}
export interface TextLayer extends LayerBase {
  type: 'text'
  text: string
  w: number
  font?: 'display' | 'body' | 'mono'
  size?: number
  weight?: number
  color?: BannerColor
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'middle' | 'bottom'
  letterSpacing?: number
  maxLines?: number
  fit?: 'shrink' | 'clip' | 'none'
  uppercase?: boolean
  stroke?: BannerStroke
  shadow?: BannerShadow
}
export interface ImageLayer extends LayerBase {
  type: 'image'
  asset: string
  w: number
  h: number
  fit?: 'contain' | 'cover' | 'fill'
}
export interface LogoLayer extends LayerBase {
  type: 'logo'
  h: number
  variant?: 'color' | 'white' | 'ink' | 'accent'
  color?: BannerColor
}
export interface GroupLayer extends LayerBase {
  type: 'group'
  clip?: boolean
  layers: BannerLayer[]
}
export type BannerLayer = ShapeLayer | TextLayer | ImageLayer | LogoLayer | GroupLayer

export type BannerOption =
  | { type: 'color'; label: string; default: string }
  | { type: 'text'; label: string; default: string; max?: number }
  | { type: 'number'; label: string; default: number; min?: number; max?: number }

export type BindingFormat = 'number' | 'compact' | 'text'
export interface BannerBinding {
  source: BannerSourceId
  field: string
  format?: BindingFormat
  fallback?: string
  sample?: string
  value?: string
}

export interface BannerTemplate {
  $schema?: string
  formatVersion: 1
  id: string
  name: string
  description?: string
  canvas: BannerCanvas
  options?: Record<string, BannerOption>
  assets?: Record<string, { file: string; note?: string }>
  bindings?: Record<string, BannerBinding>
  // The only colours a change may use ("make it pink" means the brand's pink): name -> #rrggbb.
  brand?: { palette: Record<string, string> }
  layers: BannerLayer[]
  // A banner that plays with live chat (docs/live-interactive-banners.md). Left out: data only.
  interactive?: BannerInteractive
}

// What counts as a viewer's entry in a round: one letter, a number, one word, any message, or nothing.
export type ChatEntryKind = 'letter' | 'number' | 'word' | 'any' | 'none'
export const CHAT_ENTRY_KINDS: readonly ChatEntryKind[] = ['letter', 'number', 'word', 'any', 'none']
export interface BannerChatRules {
  entry?: ChatEntryKind
  oncePerRound?: boolean // one entry per viewer per round (the code starts rounds: evani.newRound())
  cooldownSeconds?: number // between one viewer's messages reaching the banner (default 2; the owner and moderators: none)
  modCommands?: string[] // "newword": "!newword" works only for the owner and moderators
  maxChars?: number // longer messages are cut (default 200)
}
export interface BannerInteractive {
  script: string // the banner's own code: runs sealed off (a Worker in a sandboxed frame, no network)
  drives: string[] // the options the code sets while it runs
  chat?: BannerChatRules
  say?: boolean // the code may ask to post in chat (still off until the owner switches it on)
  note?: string // how to play, in plain words
}
export const CHAT_DEFAULT_COOLDOWN_S = 2

// ---- The closed list of data sources ----
//
// Nothing else can be bound: no addresses, no code. Each field says what it is and whether the
// owner must tick it first (YouTube's numbers are opt-in). The main side fetches only what a
// template in use binds, about every 5 minutes and once on going live.

export type BannerSourceId = 'youtube' | 'evani' | 'app' | 'stream' | 'own' | 'shop' | 'option' | 'static'
export interface BannerField {
  key: string // "youtube.subscribers": the data store's name for it
  label: string
  kind: 'number' | 'text'
  optIn?: 'subscribers' | 'viewers'
  note?: string
}
export const BANNER_SOURCES: Record<Exclude<BannerSourceId, 'option' | 'static'>, { label: string; fields: Record<string, BannerField> }> = {
  youtube: {
    label: 'YouTube (your channel)',
    fields: {
      subscribers: { key: 'youtube.subscribers', label: 'Subscribers', kind: 'number', optIn: 'subscribers', note: 'YouTube rounds it to 3 figures (12,345 shows as 12,300); "compact" suits it. A channel that hides it shows the fallback.' },
      liveViewers: { key: 'youtube.liveViewers', label: 'Live viewers', kind: 'number', optIn: 'viewers', note: 'Only while live, and only when YouTube shares it.' },
      channel: { key: 'youtube.channel', label: 'Channel name', kind: 'text' }
    }
  },
  evani: {
    label: 'Evani Center (owner only)',
    fields: {
      liveNow: { key: 'evani.liveNow', label: 'Evani.App copies live right now', kind: 'number' },
      last24h: { key: 'evani.last24h', label: 'Copies used in the last 24 hours', kind: 'number' },
      last7d: { key: 'evani.last7d', label: 'Copies used in the last 7 days', kind: 'number' },
      people30d: { key: 'evani.people30d', label: 'People using the desktop app (30 days)', kind: 'number' },
      trialStarts30d: { key: 'evani.trialStarts30d', label: 'Premium trial starts (30 days)', kind: 'number' },
      activeTrials: { key: 'evani.activeTrials', label: 'Active Premium trials', kind: 'number' }
    }
  },
  app: {
    label: 'Evani.App',
    fields: { version: { key: 'app.version', label: 'Evani.App version (the Launch Pad’s current release)', kind: 'text' } }
  },
  stream: {
    label: 'This stream',
    fields: {
      title: { key: 'stream.title', label: 'The stream’s title', kind: 'text' },
      tagline: { key: 'stream.tagline', label: 'The tagline', kind: 'text' }
    }
  },
  // The owner's own numbers, typed in the Live numbers step (or bumped with +1): no account needed.
  own: {
    label: 'Your own',
    fields: {
      number: { key: 'own.number', label: 'A number you type', kind: 'number' },
      goal: { key: 'own.goal', label: 'A goal with a target', kind: 'text', note: 'Shows “<your label>: 42 / 100”.' }
    }
  },
  // No shop can be connected yet: it always shows its fallback, never a made-up number.
  shop: {
    label: 'Shop',
    fields: { salesToday: { key: 'shop.salesToday', label: 'Sales today', kind: 'number', note: 'Not connected yet: shows the fallback until a shop can be connected.' } }
  }
}
export const BANNER_SOURCE_IDS: readonly BannerSourceId[] = ['youtube', 'evani', 'app', 'stream', 'own', 'shop', 'option', 'static']
export type BannerDataKey = string // a BannerField's key
export const ALL_DATA_KEYS: readonly string[] = Object.values(BANNER_SOURCES).flatMap((s) => Object.values(s.fields).map((f) => f.key))

export function fieldOf(b: Pick<BannerBinding, 'source' | 'field'>): BannerField | null {
  if (b.source === 'option' || b.source === 'static') return null
  const src = (BANNER_SOURCES as Record<string, { fields: Record<string, BannerField> }>)[b.source]
  return src && Object.prototype.hasOwnProperty.call(src.fields, b.field) ? src.fields[b.field] : null
}

// ---- The spec: one description, two uses (the checker below, and the JSON Schema) ----

type Spec =
  | { k: 'str'; max: number; min?: number; re?: RegExp; en?: readonly string[]; d?: string }
  | { k: 'num'; min: number; max: number; int?: boolean; en?: readonly number[]; d?: string }
  | { k: 'bool'; d?: string }
  | { k: 'obj'; props: Record<string, Spec>; req?: readonly string[]; d?: string }
  | { k: 'map'; key: RegExp; val: Spec; max: number; d?: string }
  | { k: 'arr'; of: Spec; max: number; min?: number; d?: string }
  | { k: 'tuple'; of: readonly Spec[]; d?: string }
  | { k: 'either'; of: readonly Spec[]; d?: string } // a string or an object (told apart by kind)
  | { k: 'tagged'; tag: string; cases: Record<string, Extract<Spec, { k: 'obj' }>>; d?: string }
  | { k: 'ref'; name: string }
  | { k: 'const'; v: number }

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const COLOR_RE = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|\{\{\s*[A-Za-z][A-Za-z0-9_]{0,31}\s*\}\})$/
const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/
const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/
const LAYER_ID_RE = /^[A-Za-z0-9_-]{1,40}$/
const SLOT_ONLY_RE = /^\{\{\s*[A-Za-z][A-Za-z0-9_]{0,31}\s*\}\}$/
const COMMAND_RE = /^[a-z][a-z0-9]{0,19}$/
export const ASSET_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(png|jpe?g|webp|svg)$/i
const DOCKS = ['bottom', 'top', 'left', 'right', 'free'] as const

const n = (min: number, max: number, d?: string): Spec => ({ k: 'num', min, max, d })
const pos = { x: n(-8000, 8000, 'Left edge, in the template canvas’s pixels.'), y: n(-8000, 8000, 'Top edge, in the template canvas’s pixels.') }
const color: Spec = { k: 'ref', name: 'color' }
const common = (extra: Record<string, Spec>): Record<string, Spec> => ({
  id: { k: 'str', max: 40, re: LAYER_ID_RE, d: 'A name for this layer (unique in the template).' },
  note: { k: 'str', max: 200, d: 'A comment for people; never drawn.' },
  ...pos,
  w: n(0, 8000, 'Width.'),
  h: n(0, 8000, 'Height.'),
  opacity: n(0, 1),
  rotate: n(-360, 360, 'Degrees, clockwise, around the layer’s middle.'),
  visible: { k: 'bool' },
  lock: { k: 'str', max: 10, en: PART_LOCKS, d: 'Who may change this part: locked (only the owner), position (words, number or colour may change, not its place or size), free (the AI may change or move it). Left out: free.' },
  animate: { k: 'ref', name: 'animate' },
  ...extra
})
const shadow: Spec = { k: 'obj', props: { color, blur: n(0, 200), x: n(-200, 200), y: n(-200, 200) }, d: 'A drop shadow.' }
const stroke: Spec = { k: 'obj', props: { color, width: n(0, 200) }, req: ['width'], d: 'An outline.' }

export const BANNER_DEFS: Record<string, Spec> = {
  color: { k: 'str', max: 40, re: COLOR_RE, d: '#rrggbb, #rrggbbaa (aa = see-through, 00 invisible to ff solid), or {{name}} of a colour option.' },
  fill: {
    k: 'either',
    of: [
      { k: 'ref', name: 'color' },
      {
        k: 'obj',
        props: {
          type: { k: 'str', max: 10, en: ['linear', 'radial'] },
          angle: n(-360, 360, 'Linear only: 0 runs left to right, 90 top to bottom.'),
          stops: { k: 'arr', min: 2, max: BANNER_CAPS.stops, of: { k: 'tuple', of: [n(0, 1, 'Where, 0 to 1.'), { k: 'ref', name: 'color' }] } }
        },
        req: ['type', 'stops'],
        d: 'A gradient.'
      }
    ]
  },
  animate: {
    k: 'obj',
    d: 'How the layer moves. Times in seconds from when the banner appears.',
    props: {
      in: { k: 'obj', props: { preset: { k: 'str', max: 20, en: IN_PRESETS }, delay: n(0, 30), duration: n(0.05, 10), ease: { k: 'str', max: 10, en: EASES } }, req: ['preset'], d: 'How it arrives (pop and spring are Evani.Motion’s springy moves; typed is for text).' },
      loop: { k: 'obj', props: { preset: { k: 'str', max: 20, en: LOOP_PRESETS }, period: n(0.2, 60), amount: n(-1000, 1000), delay: n(0, 30) }, req: ['preset'], d: 'A gentle move that repeats after it has arrived (keeps the banner drawing all the time).' },
      out: { k: 'obj', props: { preset: { k: 'str', max: 20, en: OUT_PRESETS }, duration: n(0.05, 5) }, req: ['preset'], d: 'How it leaves when another template takes its place.' },
      keyframes: {
        k: 'arr',
        max: BANNER_CAPS.keyframes,
        of: { k: 'obj', props: { t: n(0, 600, 'Seconds.'), x: n(-8000, 8000, 'Offset.'), y: n(-8000, 8000, 'Offset.'), scale: n(0, 10), rotate: n(-360, 360), opacity: n(0, 1), ease: { k: 'str', max: 10, en: EASES } }, req: ['t'] },
        d: 'Values at moments, in time order; between two, the value eases across.'
      },
      repeat: n(0, 600, 'Start the keyframes over every this many seconds (0: once).')
    }
  },
  layer: {
    k: 'tagged',
    tag: 'type',
    d: 'One thing drawn. Later layers are drawn on top.',
    cases: {
      shape: {
        k: 'obj',
        props: common({
          type: { k: 'str', max: 10, en: ['shape'] },
          shape: { k: 'str', max: 12, en: ['rect', 'roundRect', 'pill', 'ellipse', 'line', 'polygon'] },
          radius: n(0, 4000, 'roundRect corners.'),
          points: { k: 'arr', max: BANNER_CAPS.points, of: { k: 'tuple', of: [n(-8000, 8000), n(-8000, 8000)] }, d: 'polygon corners, from the layer’s x, y.' },
          fill: { k: 'ref', name: 'fill' },
          stroke,
          shadow,
          meter: { k: 'str', max: 40, re: SLOT_ONLY_RE, d: '{{name}} of a number option: only that share of the width is drawn, between the option’s min (default 0) and max (default 1). For vote bars, timers and goals.' }
        }),
        req: ['type', 'shape', 'x', 'y', 'w', 'h']
      },
      text: {
        k: 'obj',
        props: common({
          type: { k: 'str', max: 10, en: ['text'] },
          text: { k: 'str', max: BANNER_CAPS.text, d: 'The words; {{name}} puts in a binding or a text option.' },
          font: { k: 'str', max: 10, en: ['display', 'body', 'mono'], d: 'display: Evani.Motion’s chunky headline font (Arial Black); body: Segoe UI; mono: Cascadia Code.' },
          size: n(6, 600, 'Font size in pixels (default 32).'),
          weight: { k: 'num', min: 100, max: 900, en: [400, 500, 600, 700, 800, 900] },
          color,
          align: { k: 'str', max: 10, en: ['left', 'center', 'right'] },
          valign: { k: 'str', max: 10, en: ['top', 'middle', 'bottom'] },
          letterSpacing: n(-0.2, 1, 'In ems.'),
          maxLines: { k: 'num', min: 1, max: 3, int: true },
          fit: { k: 'str', max: 10, en: ['shrink', 'clip', 'none'], d: 'shrink (default): smaller until it fits w; clip: cut at w; none: may run past.' },
          uppercase: { k: 'bool' },
          stroke,
          shadow
        }),
        req: ['type', 'text', 'x', 'y', 'w']
      },
      image: {
        k: 'obj',
        props: common({
          type: { k: 'str', max: 10, en: ['image'] },
          asset: { k: 'str', max: 32, re: NAME_RE, d: 'A name from assets.' },
          fit: { k: 'str', max: 10, en: ['contain', 'cover', 'fill'] }
        }),
        req: ['type', 'asset', 'x', 'y', 'w', 'h']
      },
      logo: {
        k: 'obj',
        props: common({
          type: { k: 'str', max: 10, en: ['logo'] },
          variant: { k: 'str', max: 10, en: ['color', 'white', 'ink', 'accent'], d: 'The Evani wordmark: color (its five letters’ colours), white, ink (outline only) or accent (one colour, see color).' },
          color
        }),
        req: ['type', 'x', 'y', 'h']
      },
      group: {
        k: 'obj',
        props: common({
          type: { k: 'str', max: 10, en: ['group'] },
          clip: { k: 'bool', d: 'Hide what falls outside w x h.' },
          layers: { k: 'arr', min: 1, max: BANNER_CAPS.groupLayers, of: { k: 'ref', name: 'layer' } }
        }),
        req: ['type', 'x', 'y', 'layers']
      }
    }
  },
  option: {
    k: 'tagged',
    tag: 'type',
    d: 'Something the owner may change without rewriting the template.',
    cases: {
      color: { k: 'obj', props: { type: { k: 'str', max: 10, en: ['color'] }, label: { k: 'str', max: 40 }, default: { k: 'str', max: 9, re: HEX_RE } }, req: ['type', 'label', 'default'] },
      text: { k: 'obj', props: { type: { k: 'str', max: 10, en: ['text'] }, label: { k: 'str', max: 40 }, default: { k: 'str', max: 80 }, max: { k: 'num', min: 1, max: 200, int: true } }, req: ['type', 'label', 'default'] },
      number: { k: 'obj', props: { type: { k: 'str', max: 10, en: ['number'] }, label: { k: 'str', max: 40 }, default: n(-1e9, 1e9), min: n(-1e9, 1e9), max: n(-1e9, 1e9) }, req: ['type', 'label', 'default'] }
    }
  }
}

export const BANNER_SPEC: Spec = {
  k: 'obj',
  d: 'An Evani banner template (data, no web addresses; only an "interactive" block carries code, which runs sealed off).',
  props: {
    $schema: { k: 'str', max: 200 },
    formatVersion: { k: 'const', v: BANNER_FORMAT_VERSION },
    id: { k: 'str', max: 40, re: ID_RE, d: 'Lower-case letters, digits and dashes; also its folder’s name.' },
    name: { k: 'str', min: 1, max: 60 },
    description: { k: 'str', max: 300 },
    canvas: {
      k: 'obj',
      props: { width: { k: 'num', min: 16, max: BANNER_CAPS.canvasW, int: true }, height: { k: 'num', min: 16, max: BANNER_CAPS.canvasH, int: true }, dock: { k: 'str', max: 10, en: DOCKS, d: 'Where it is meant to sit; the owner can still put it anywhere.' } },
      req: ['width', 'height'],
      d: 'The template’s own design size. A bottom strip: 1920 x 140. It is scaled to fit where the owner puts it.'
    },
    options: { k: 'map', key: NAME_RE, max: BANNER_CAPS.options, val: { k: 'ref', name: 'option' } },
    assets: { k: 'map', key: NAME_RE, max: BANNER_CAPS.assets, val: { k: 'obj', props: { file: { k: 'str', max: 68, re: ASSET_FILE_RE, d: 'A PNG, JPEG, WebP or SVG file in the template’s folder (see-through PNGs work).' }, note: { k: 'str', max: 200 } }, req: ['file'] } },
    bindings: {
      k: 'map',
      key: NAME_RE,
      max: BANNER_CAPS.bindings,
      val: {
        k: 'obj',
        props: {
          source: { k: 'str', max: 10, en: BANNER_SOURCE_IDS },
          field: { k: 'str', max: 40, re: /^[A-Za-z][A-Za-z0-9_]{0,39}$/ },
          format: { k: 'str', max: 10, en: ['number', 'compact', 'text'], d: 'number: 12,345; compact: 12.3K; text: as it is.' },
          fallback: { k: 'str', max: 40, d: 'Shown when the source isn’t connected (default “Unavailable”).' },
          sample: { k: 'str', max: 40, d: 'A made-up value for previews.' },
          value: { k: 'str', max: 80, d: 'source static only: the words themselves.' }
        },
        req: ['source', 'field']
      },
      d: 'Named live values. A text layer says {{name}}.'
    },
    brand: { k: 'obj', props: { palette: { k: 'map', key: NAME_RE, max: 12, val: { k: 'str', max: 7, re: /^#[0-9a-fA-F]{6}$/ } } }, req: ['palette'], d: 'The brand’s colours, by name: the only colours a change may use.' },
    layers: { k: 'arr', min: 1, max: BANNER_CAPS.topLayers, of: { k: 'ref', name: 'layer' } },
    interactive: {
      k: 'obj',
      d: 'Makes the banner play with live chat. Its own code runs sealed off (no network, no page, no storage but evani.store), gets chat events and sets the options named in "drives". Leave it out for a data-only banner. See docs/live-interactive-banners.md.',
      props: {
        script: { k: 'str', min: 1, max: BANNER_CAPS.script, d: 'The banner’s code: plain JavaScript using addEventListener("onWidgetLoad" / "onEventReceived") and the evani object.' },
        drives: { k: 'arr', min: 1, max: BANNER_CAPS.drives, of: { k: 'str', max: 32, re: NAME_RE }, d: 'The options the code sets while it runs (evani.set). The owner’s inputs for them are hidden.' },
        chat: {
          k: 'obj',
          d: 'What Evani.App lets through to the code.',
          props: {
            entry: { k: 'str', max: 10, en: CHAT_ENTRY_KINDS, d: 'What counts as a viewer’s entry: letter (one letter), number, word (one word), any (any message), none.' },
            oncePerRound: { k: 'bool', d: 'One entry per viewer per round; a second is dropped. The code starts the next round with evani.newRound().' },
            cooldownSeconds: n(0, 60, 'Between one viewer’s messages reaching the banner (default 2). The owner and moderators have none.'),
            modCommands: { k: 'arr', max: BANNER_CAPS.modCommands, of: { k: 'str', max: 20, re: COMMAND_RE }, d: 'Commands only the owner and moderators can use: "newword" means a chat message starting "!newword".' },
            maxChars: { k: 'num', min: 1, max: 200, int: true, d: 'Longer messages are cut (default 200).' }
          }
        },
        say: { k: 'bool', d: 'The code may ask to post in chat with evani.say(). It still can’t until the owner switches posting on for this banner.' },
        note: { k: 'str', max: 200, d: 'How to play, in plain words, for the owner.' }
      },
      req: ['script', 'drives']
    }
  },
  req: ['formatVersion', 'id', 'name', 'canvas', 'layers']
}

// ---- The JSON Schema (draft 2020-12) ----

function toSchema(s: Spec): Record<string, unknown> {
  const d = 'd' in s && s.d ? { description: s.d } : {}
  switch (s.k) {
    case 'str':
      return { type: 'string', ...(s.min ? { minLength: s.min } : {}), maxLength: s.max, ...(s.re ? { pattern: s.re.source } : {}), ...(s.en ? { enum: [...s.en] } : {}), ...d }
    case 'num':
      return { type: s.int ? 'integer' : 'number', minimum: s.min, maximum: s.max, ...(s.en ? { enum: [...s.en] } : {}), ...d }
    case 'bool':
      return { type: 'boolean', ...d }
    case 'const':
      return { const: s.v }
    case 'obj':
      return { type: 'object', properties: Object.fromEntries(Object.entries(s.props).map(([k, v]) => [k, toSchema(v)])), ...(s.req?.length ? { required: [...s.req] } : {}), additionalProperties: false, ...d }
    case 'map':
      return { type: 'object', propertyNames: { pattern: s.key.source }, maxProperties: s.max, additionalProperties: toSchema(s.val), ...d }
    case 'arr':
      return { type: 'array', items: toSchema(s.of), ...(s.min ? { minItems: s.min } : {}), maxItems: s.max, ...d }
    case 'tuple':
      return { type: 'array', prefixItems: s.of.map(toSchema), items: false, minItems: s.of.length, maxItems: s.of.length, ...d }
    case 'either':
      return { anyOf: s.of.map(toSchema), ...d }
    case 'tagged':
      return { anyOf: Object.values(s.cases).map(toSchema), ...d }
    case 'ref':
      return { $ref: `#/$defs/${s.name}` }
  }
}

export function bannerJsonSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: BANNER_SCHEMA_ID,
    title: 'Evani banner template',
    ...toSchema(BANNER_SPEC),
    $defs: Object.fromEntries(Object.entries(BANNER_DEFS).map(([k, v]) => [k, toSchema(v)]))
  }
}

// ---- Checking ----

export interface BannerIssue {
  level: 'error' | 'warning'
  path: string // "layers[2].fill", "" for the whole template
  message: string // plain words, for the owner and for the AI that fixes it
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const at = (path: string, key: string | number) => (typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key)
const where = (path: string) => (path ? `${path}: ` : '')
const shown = (v: unknown) => (typeof v === 'string' ? `“${v.length > 40 ? `${v.slice(0, 40)}…` : v}”` : JSON.stringify(v)?.slice(0, 40) ?? String(v))

// The closest known name to a mistyped one ("colour" → "color"), for the message.
function nearest(word: string, known: readonly string[]): string | null {
  let best: string | null = null
  let bestD = 3
  const lw = word.toLowerCase()
  for (const k of known) {
    const lk = k.toLowerCase()
    if (lk === lw) return k
    const dist = editDistance(lw, lk)
    if (dist < bestD || (lk.startsWith(lw.slice(0, 4)) && lw.length >= 4 && dist < 4)) {
      bestD = dist
      best = k
    }
  }
  return best
}
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 9
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return row[b.length]
}

function check(s: Spec, v: unknown, path: string, out: BannerIssue[]): void {
  const err = (message: string): void => {
    out.push({ level: 'error', path, message: `${where(path)}${message}` })
  }
  switch (s.k) {
    case 'ref':
      return check(BANNER_DEFS[s.name], v, path, out)
    case 'const':
      if (v !== s.v) err(`must be ${s.v}.`)
      return
    case 'str':
      if (typeof v !== 'string') return err(`must be words in quotes, not ${shown(v)}.`)
      if (s.min && v.length < s.min) return err('must not be empty.')
      if (v.length > s.max) return err(`is too long (${v.length} characters; at most ${s.max}).`)
      if (s.en && !s.en.includes(v)) {
        const near = nearest(v, s.en)
        return err(`${shown(v)} isn’t one of: ${s.en.join(', ')}.${near ? ` Did you mean “${near}”?` : ''}`)
      }
      if (s.re && !s.re.test(v)) return err(`${shown(v)} isn’t in the right form${s === BANNER_DEFS.color ? ' (a colour is #rrggbb, #rrggbbaa or {{colourOption}})' : ''}.`)
      return
    case 'num':
      if (typeof v !== 'number' || !Number.isFinite(v)) return err(`must be a number, not ${shown(v)}.`)
      if (s.int && !Number.isInteger(v)) return err(`must be a whole number, not ${v}.`)
      if (v < s.min || v > s.max) return err(`${v} is outside ${s.min} to ${s.max}.`)
      if (s.en && !s.en.includes(v)) return err(`must be one of ${s.en.join(', ')}.`)
      return
    case 'bool':
      if (typeof v !== 'boolean') err(`must be true or false, not ${shown(v)}.`)
      return
    case 'obj': {
      if (!isObj(v)) return err(`must be an object ({ … }), not ${shown(v)}.`)
      const known = Object.keys(s.props)
      for (const k of Object.keys(v)) {
        if (!Object.prototype.hasOwnProperty.call(s.props, k)) {
          const near = nearest(k, known)
          out.push({ level: 'error', path: at(path, k), message: `${where(at(path, k))}unknown field${near ? ` (did you mean “${near}”?)` : ''}. Allowed here: ${known.join(', ')}.` })
        } else check(s.props[k], v[k], at(path, k), out)
      }
      for (const r of s.req ?? []) if (v[r] === undefined) out.push({ level: 'error', path: at(path, r), message: `${where(at(path, r))}is missing (it is required).` })
      return
    }
    case 'map': {
      if (!isObj(v)) return err(`must be an object of named entries, not ${shown(v)}.`)
      const keys = Object.keys(v)
      if (keys.length > s.max) err(`has ${keys.length} entries; at most ${s.max}.`)
      for (const k of keys.slice(0, s.max)) {
        if (!s.key.test(k)) out.push({ level: 'error', path: at(path, k), message: `${where(at(path, k))}isn’t a usable name (a letter, then letters, digits or _; up to 32).` })
        else check(s.val, v[k], at(path, k), out)
      }
      return
    }
    case 'arr': {
      if (!Array.isArray(v)) return err(`must be a list ([ … ]), not ${shown(v)}.`)
      if (s.min && v.length < s.min) err(`needs at least ${s.min} ${s.min === 1 ? 'entry' : 'entries'}.`)
      if (v.length > s.max) err(`has ${v.length} entries; at most ${s.max}.`)
      v.slice(0, s.max).forEach((x, i) => check(s.of, x, at(path, i), out))
      return
    }
    case 'tuple': {
      if (!Array.isArray(v) || v.length !== s.of.length) return err(`must be a list of exactly ${s.of.length} values.`)
      s.of.forEach((x, i) => check(x, v[i], at(path, i), out))
      return
    }
    case 'either': {
      const want = typeof v === 'string' ? 'str' : 'obj'
      const pick = s.of.find((x) => (x.k === 'ref' ? BANNER_DEFS[x.name].k : x.k) === want)
      if (!pick) return err(`isn’t a colour or a gradient: ${shown(v)}.`)
      return check(pick, v, path, out)
    }
    case 'tagged': {
      if (!isObj(v)) return err(`must be an object ({ … }), not ${shown(v)}.`)
      const tag = v[s.tag]
      const cases = Object.keys(s.cases)
      if (typeof tag !== 'string' || !Object.prototype.hasOwnProperty.call(s.cases, tag)) {
        const near = typeof tag === 'string' ? nearest(tag, cases) : null
        return err(`its "${s.tag}" must be one of: ${cases.join(', ')}${tag === undefined ? '' : ` (it is ${shown(tag)})`}.${near ? ` Did you mean “${near}”?` : ''}`)
      }
      return check(s.cases[tag], v, path, out)
    }
  }
}

// ---- Versions: each older format moved up one step at a time ----
//
// Version 1 is the first. When the format changes, BANNER_FORMAT_VERSION goes up and
// MIGRATIONS[old] turns an old template into the next version's shape; older files keep working.

const MIGRATIONS: Record<number, (t: Record<string, unknown>) => Record<string, unknown>> = {}

export function migrateBannerTemplate(raw: unknown): { ok: true; template: Record<string, unknown>; from: number } | { ok: false; issues: BannerIssue[] } {
  const fail = (message: string) => ({ ok: false as const, issues: [{ level: 'error' as const, path: '', message }] })
  if (!isObj(raw)) return fail('This isn’t an Evani banner template: it must be a JSON object.')
  const v = raw.formatVersion
  if (typeof v !== 'number' || !Number.isInteger(v)) return fail('This isn’t an Evani banner template: it has no formatVersion (it must be 1).')
  if (v > BANNER_FORMAT_VERSION) return fail(`This template was made for a newer Evani.App (format ${v}; this one reads up to ${BANNER_FORMAT_VERSION}). Update Evani.App to use it.`)
  if (v < 1) return fail(`formatVersion ${v} doesn’t exist; it must be 1.`)
  let t: Record<string, unknown> = structuredClone(raw)
  for (let at = v; at < BANNER_FORMAT_VERSION; at++) {
    const step = MIGRATIONS[at]
    if (!step) return fail(`Evani.App can’t move a format ${at} template up to format ${at + 1}.`)
    t = { ...step(t), formatVersion: at + 1 }
  }
  return { ok: true, template: t, from: v }
}

const SLOT_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g
const slotsIn = (text: string): string[] => [...String(text).matchAll(SLOT_RE)].map((m) => m[1])
const colourRef = (c: unknown): string | null => (typeof c === 'string' ? (/^\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}$/.exec(c)?.[1] ?? null) : null)

function walkLayers(layers: BannerLayer[], path: string, fn: (l: BannerLayer, path: string, depth: number) => void, depth = 0): void {
  layers.forEach((l, i) => {
    const p = at(path, i)
    fn(l, p, depth)
    if (l.type === 'group') walkLayers(l.layers, `${p}.layers`, fn, depth + 1)
  })
}

// The rules a schema can't say: names that must exist, caps across the whole tree, sensible
// combinations.
function crossCheck(t: BannerTemplate): BannerIssue[] {
  const out: BannerIssue[] = []
  const err = (path: string, message: string) => out.push({ level: 'error', path, message: `${where(path)}${message}` })
  const options = t.options ?? {}
  const assets = t.assets ?? {}
  const bindings = t.bindings ?? {}
  for (const [name, b] of Object.entries(bindings)) {
    const p = at('bindings', name)
    if (Object.prototype.hasOwnProperty.call(options, name)) err(p, `“${name}” is both a binding and an option; give them different names.`)
    if (b.source === 'option') {
      if (!Object.prototype.hasOwnProperty.call(options, b.field)) err(at(p, 'field'), `there is no option called “${b.field}”.`)
    } else if (b.source === 'static') {
      if (typeof b.value !== 'string') err(at(p, 'value'), 'a static binding needs its words in "value".')
    } else if (!fieldOf(b)) {
      const src = (BANNER_SOURCES as Record<string, { fields: Record<string, BannerField> }>)[b.source]
      const near = src ? nearest(b.field, Object.keys(src.fields)) : null
      err(at(p, 'field'), `${b.source} has no “${b.field}”. It has: ${src ? Object.keys(src.fields).join(', ') : 'nothing'}.${near ? ` Did you mean “${near}”?` : ''}`)
    }
    if (b.value !== undefined && b.source !== 'static') err(at(p, 'value'), 'only a static binding has a value.')
  }
  for (const [name, o] of Object.entries(options)) {
    if (o.type === 'number' && typeof o.min === 'number' && typeof o.max === 'number' && o.min > o.max) err(at('options', name), 'its min is above its max.')
    if (o.type === 'text' && o.max && o.default.length > o.max) err(at('options', name), 'its default is longer than its max.')
  }
  let count = 0
  const ids = new Set<string>()
  walkLayers(t.layers, 'layers', (l, p, depth) => {
    count++
    if (depth >= BANNER_CAPS.groupDepth && l.type === 'group') err(p, `groups go at most ${BANNER_CAPS.groupDepth} deep.`)
    if (l.id) {
      if (ids.has(l.id)) err(at(p, 'id'), `the id “${l.id}” is used twice.`)
      ids.add(l.id)
    }
    const colours: [string, unknown][] = []
    const add = (k: string, c: unknown) => colours.push([at(p, k), c])
    if ('color' in l) add('color', l.color)
    if ('stroke' in l && l.stroke) add('stroke.color', l.stroke.color)
    if ('shadow' in l && l.shadow) add('shadow.color', l.shadow.color)
    if (l.type === 'shape' && l.fill) {
      if (typeof l.fill === 'string') add('fill', l.fill)
      else l.fill.stops.forEach((s, i) => add(`fill.stops[${i}]`, s[1]))
    }
    for (const [cp, c] of colours) {
      const ref = colourRef(c)
      if (ref && options[ref]?.type !== 'color') err(cp, `{{${ref}}} isn’t a colour option.`)
    }
    if (l.type === 'text')
      for (const s of slotsIn(l.text)) if (!bindings[s] && !(options[s] && options[s].type !== 'color')) err(at(p, 'text'), `{{${s}}} isn’t a binding or a text option.`)
    if (l.type === 'image' && !assets[l.asset]) err(at(p, 'asset'), `there is no asset called “${l.asset}”.`)
    if (l.type === 'shape' && l.shape === 'polygon' && (!l.points || l.points.length < 3)) err(at(p, 'points'), 'a polygon needs at least 3 points.')
    if (l.type === 'shape' && l.meter) {
      const ref = colourRef(l.meter)
      if (!ref || options[ref]?.type !== 'number') err(at(p, 'meter'), `{{${ref ?? ''}}} isn’t a number option.`)
    }
    if (l.animate?.in?.preset === 'typed' && l.type !== 'text') err(at(p, 'animate.in.preset'), 'typed is for text layers only.')
    const kf = l.animate?.keyframes
    if (kf) for (let i = 1; i < kf.length; i++) if (kf[i].t < kf[i - 1].t) err(at(p, `animate.keyframes[${i}].t`), 'keyframes must be in time order.')
  })
  if (count > BANNER_CAPS.layers) err('layers', `has ${count} layers in all; at most ${BANNER_CAPS.layers}.`)
  const it = t.interactive
  if (it) {
    const seen = new Set<string>()
    it.drives.forEach((d, i) => {
      if (!Object.prototype.hasOwnProperty.call(options, d)) err(`interactive.drives[${i}]`, `there is no option called “${d}”: the code can only set the template’s own options (add it to "options").`)
      if (seen.has(d)) err(`interactive.drives[${i}]`, `“${d}” is listed twice.`)
      seen.add(d)
    })
    for (const why of bannerScriptProblems(it.script)) err('interactive.script', why)
  }
  return out
}

// ---- An interactive banner's code: the plain-words check (the weakest wall on purpose) ----
//
// The sandbox (a Worker in a sandboxed frame under a no-network policy: docs/live-interactive-
// banners.md) is what keeps the code in. This scan only refuses code that tries to get out, early
// and in plain words, so the AI can fix it before it is ever run.

const SCRIPT_BANS: [RegExp, string][] = [
  [/\bfetch\s*\(/, 'fetch (the network)'],
  [/\b(XMLHttpRequest|WebSocket|EventSource|WebTransport|sendBeacon)\b/, 'a network connection'],
  [/\bRTC[A-Z][A-Za-z]*\b/, 'WebRTC (the network)'],
  [/\bimportScripts\b|(^|[^.\w$])import\s*[(*{'"]|(^|[^.\w$])import\s+[\w$]+\s+from\b|\bimport\.meta\b|(^|[^.\w$])export\s+(default|const|let|var|function|class|\{)/m, 'imports or exports (loading other code)'],
  [/\beval\b|\bFunction\s*\(|\b(setTimeout|setInterval)\s*\(\s*['"`]/, 'running words as code (eval, Function, a timer given words)'],
  [/\b(document|globalThis|parent|top|opener|frames|frameElement|self)\s*(\.\s*[A-Za-z_$]|\[)|\bwindow\s*\[|\bwindow\s*\.\s*(?!addEventListener\b)[A-Za-z_$]/, 'reaching the page (only addEventListener and the evani object are there)'],
  [/\b(localStorage|sessionStorage|indexedDB)\b|\bcaches\s*\.\s*[A-Za-z_$]|\.cookie\b/, 'storage outside evani.store'],
  [/\b(Worker|SharedWorker|ServiceWorker|serviceWorker|WebAssembly)\b/, 'starting other code'],
  [/\bpostMessage\b/, 'postMessage (use evani.set and evani.say)'],
  [/\blocation\s*(\.\s*[A-Za-z_$]|=[^=]|\[)|\bnavigator\s*\.\s*[A-Za-z_$]/, 'the page’s address or the browser'],
  [/\b__proto__\b|\bconstructor\s*\.\s*constructor\b|\[\s*['"`]constructor['"`]\s*\]|\b__defineGetter__\b/, 'reaching around the rules']
]

// Why an interactive banner's code can't be used, in plain words (empty: it passes the scan).
export function bannerScriptProblems(script: unknown): string[] {
  if (typeof script !== 'string' || !script.trim()) return ['the code is empty.']
  if (script.length > BANNER_CAPS.script) return [`the code is too long (${script.length} characters; at most ${BANNER_CAPS.script}).`]
  const out: string[] = []
  for (const [re, what] of SCRIPT_BANS) if (re.test(script)) out.push(`the code uses ${what}. A banner’s code runs sealed off: it gets chat through addEventListener("onEventReceived") and changes the banner only through evani.set, evani.say, evani.store and evani.newRound. Don’t use or even mention those names, and don’t name variables window, self, top, parent or document.`)
  return out
}

export const isInteractive = (t: Pick<BannerTemplate, 'interactive'> | null | undefined): boolean => !!t?.interactive

// A data-only banner whose words or options talk about chat or a game (yesterday's "Evani hangman"):
// the Layout panel offers to make a playing copy of it.
const CHAT_GAME_WORDS = /\b(chat|hangman|poll|polls|vote|votes|voting|trivia|quiz|guess|guesses|letter|letters|winner)\b/i
export function mentionsChatGame(t: Pick<BannerTemplate, 'name' | 'description' | 'layers' | 'options' | 'interactive'>): boolean {
  if (t.interactive) return false
  const words = [t.name, t.description ?? '', ...Object.values(t.options ?? {}).map((o) => `${o.label} ${typeof o.default === 'string' ? o.default : ''}`)]
  const walk = (layers: BannerLayer[]): void => {
    for (const l of layers) {
      if (l.type === 'text') words.push(l.text)
      else if (l.type === 'group') walk(l.layers)
    }
  }
  walk(t.layers)
  return words.some((w) => CHAT_GAME_WORDS.test(w))
}

export type BannerCheck = { ok: true; template: BannerTemplate; warnings: BannerIssue[]; migratedFrom: number } | { ok: false; errors: BannerIssue[]; warnings: BannerIssue[] }

// Everything a template must pass before it is saved, shown or streamed: moved up to this format,
// checked field by field, cross-checked, then linted. Errors stop it; warnings are advice.
export function checkBannerTemplate(raw: unknown, o: { jsonBytes?: number; lint?: boolean } = {}): BannerCheck {
  if (o.jsonBytes !== undefined && o.jsonBytes > BANNER_CAPS.jsonBytes) return { ok: false, errors: [{ level: 'error', path: '', message: `The template file is too big (${Math.round(o.jsonBytes / 1024)} KB; at most ${BANNER_CAPS.jsonBytes / 1024} KB).` }], warnings: [] }
  const m = migrateBannerTemplate(raw)
  if (!m.ok) return { ok: false, errors: m.issues, warnings: [] }
  const issues: BannerIssue[] = []
  check(BANNER_SPEC, m.template, '', issues)
  if (issues.length) return { ok: false, errors: issues.slice(0, 40), warnings: [] }
  const t = m.template as unknown as BannerTemplate
  const cross = crossCheck(t)
  if (cross.length) return { ok: false, errors: cross.slice(0, 40), warnings: [] }
  return { ok: true, template: t, warnings: o.lint === false ? [] : lintBannerTemplate(t), migratedFrom: m.from }
}

// Parse and check a template file's text.
export function parseBannerTemplate(text: string, o: { lint?: boolean } = {}): BannerCheck {
  const bytes = new TextEncoder().encode(String(text ?? '')).length
  let raw: unknown
  try {
    raw = JSON.parse(String(text ?? ''))
  } catch (e) {
    return { ok: false, errors: [{ level: 'error', path: '', message: `The template isn’t valid JSON: ${e instanceof Error ? e.message : String(e)}` }], warnings: [] }
  }
  return checkBannerTemplate(raw, { jsonBytes: bytes, lint: o.lint })
}

// ---- Lint: it works, but people will struggle to see it ----

function hexRgb(c: string): [number, number, number, number] | null {
  const m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(c)
  if (!m) return null
  const v = parseInt(m[1], 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, m[2] ? parseInt(m[2], 16) / 255 : 1]
}
function luminance([r, g, b]: [number, number, number, number]): number {
  const f = (x: number) => {
    const s = x / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
// WCAG's contrast ratio, 1 to 21.
export function contrastRatio(a: string, b: string): number | null {
  const x = hexRgb(a)
  const y = hexRgb(b)
  if (!x || !y) return null
  const l1 = luminance(x)
  const l2 = luminance(y)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}
function resolveColour(c: unknown, options: Record<string, BannerOption>, values?: Record<string, string | number>): string | null {
  const ref = colourRef(c)
  if (ref) {
    const v = values?.[ref] ?? (options[ref]?.type === 'color' ? options[ref].default : null)
    return typeof v === 'string' ? v : null
  }
  return typeof c === 'string' ? c : null
}
// The colour a fill looks like on the whole (a gradient's stops averaged).
function fillColour(f: BannerFill | undefined, options: Record<string, BannerOption>): string | null {
  if (!f) return null
  if (typeof f === 'string') return resolveColour(f, options)
  const cs = f.stops.map((s) => hexRgb(resolveColour(s[1], options) ?? '')).filter(Boolean) as [number, number, number, number][]
  if (!cs.length) return null
  const avg = [0, 1, 2].map((i) => Math.round(cs.reduce((a, c) => a + c[i], 0) / cs.length))
  return `#${avg.map((x) => x.toString(16).padStart(2, '0')).join('')}`
}

const CHAR_W: Record<string, number> = { display: 0.72, body: 0.55, mono: 0.6 }

// A text layer's words with made-up values in the slots (binding samples, or the fallback).
export function sampleText(t: BannerTemplate, text: string, sample?: Record<string, string>): string {
  return text.replace(SLOT_RE, (_, name: string) => {
    if (sample?.[name] !== undefined) return sample[name]
    const b = t.bindings?.[name]
    if (b) return b.sample ?? (b.source === 'static' ? (b.value ?? '') : b.source === 'option' ? String(t.options?.[b.field]?.default ?? '') : (b.fallback ?? (fieldOf(b)?.kind === 'number' ? '12,345' : 'Unavailable')))
    const o = t.options?.[name]
    return o ? String(o.default) : ''
  })
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}
function layerBox(l: BannerLayer, ox: number, oy: number): Box | null {
  if (l.type === 'group') return null
  if (l.type === 'logo') return { x: ox + l.x, y: oy + l.y, w: l.h * 3.2, h: l.h }
  if (l.type === 'text') return { x: ox + l.x, y: oy + l.y, w: l.w, h: l.h ?? (l.size ?? 32) * 1.15 * (l.maxLines ?? 1) }
  return { x: ox + l.x, y: oy + l.y, w: l.w ?? 0, h: l.h ?? 0 }
}

export function lintBannerTemplate(t: BannerTemplate, o: { sample?: Record<string, string>; measure?: (l: TextLayer, text: string) => number } = {}): BannerIssue[] {
  const out: BannerIssue[] = []
  const warn = (path: string, message: string) => out.push({ level: 'warning', path, message: `${where(path)}${message}` })
  const options = t.options ?? {}
  const W = t.canvas.width
  const H = t.canvas.height
  const drawn: { box: Box; colour: string | null }[] = [] // what lies under later layers, in order
  const used = new Set<string>()
  const visit = (layers: BannerLayer[], path: string, ox: number, oy: number) => {
    layers.forEach((l, i) => {
      const p = at(path, i)
      if (l.type === 'group') return visit(l.layers, `${p}.layers`, ox + l.x, oy + l.y)
      const b = layerBox(l, ox, oy)
      if (!b) return
      const moves = !!l.animate?.keyframes?.length
      if (!moves && l.visible !== false) {
        if (b.x >= W || b.y >= H || b.x + b.w <= 0 || b.y + b.h <= 0) warn(p, 'is entirely outside the banner, so it never shows.')
        else if (b.x < -1 || b.y < -1 || b.x + b.w > W + 1 || b.y + b.h > H + 1) warn(p, `runs past the banner’s edge (the banner is ${W} x ${H}); the part outside is cut off.`)
      }
      if (l.type === 'text') {
        for (const s of slotsIn(l.text)) used.add(s)
        const text = sampleText(t, l.uppercase ? l.text.toUpperCase() : l.text, o.sample)
        const size = l.size ?? 32
        const width = o.measure ? o.measure(l, text) : [...text].length * size * (CHAR_W[l.font ?? 'body'] ?? 0.55)
        const room = l.w * (l.maxLines ?? 1)
        if (width > room * 1.02) {
          if ((l.fit ?? 'shrink') === 'shrink') {
            if (width > room / 0.6) warn(p, `“${text}” has to shrink a lot to fit ${l.w} px; it will be hard to read. Make the box wider or the words shorter.`)
          } else warn(p, `“${text}” is wider than its box (about ${Math.round(width)} px in ${room} px) and will be ${l.fit === 'clip' ? 'cut off' : 'drawn past it'}.`)
        }
        if (size < 14) warn(at(p, 'size'), `text at ${size} px is too small to read on a stream; use 18 or more.`)
        const fg = resolveColour(l.color ?? '#ffffff', options)
        const under = [...drawn].reverse().find((d) => d.colour && b.x + b.w / 2 >= d.box.x && b.x + b.w / 2 <= d.box.x + d.box.w && b.y + b.h / 2 >= d.box.y && b.y + b.h / 2 <= d.box.y + d.box.h)
        const outlined = !!l.stroke && l.stroke.width >= 2
        if (fg && under?.colour && !outlined) {
          const r = contrastRatio(fg.slice(0, 7), under.colour.slice(0, 7))
          const need = size >= 36 ? 3 : 4.5
          if (r !== null && r < need) warn(at(p, 'color'), `“${text.slice(0, 30)}” is hard to read on its background (contrast ${r.toFixed(1)}:1; aim for at least ${need}:1). Use a lighter or darker colour, or an outline.`)
        }
      }
      if (l.type === 'shape') {
        const mr = l.meter ? colourRef(l.meter) : null
        if (mr) used.add(mr)
        const c = l.shape === 'line' ? null : fillColour(l.fill, options)
        const alpha = c ? (hexRgb(c)?.[3] ?? 1) : 0
        drawn.push({ box: b, colour: c && alpha > 0.6 ? c : null })
      } else if (l.type === 'image') drawn.push({ box: b, colour: null }) // unknown colours: stop looking further down
    })
  }
  visit(t.layers, 'layers', 0, 0)
  for (const name of Object.keys(t.bindings ?? {})) if (!used.has(name)) warn(at('bindings', name), 'isn’t used by any text layer.')
  // an interactive banner's code may read an option (evani.fields) or set it (drives)
  const byCode = (name: string) => !!t.interactive && (t.interactive.drives.includes(name) || new RegExp(`\\b${name}\\b`).test(t.interactive.script))
  for (const [name, op] of Object.entries(options)) {
    if (op.type === 'color') continue
    if (!used.has(name) && !byCode(name) && !Object.values(t.bindings ?? {}).some((b) => b.source === 'option' && b.field === name)) warn(at('options', name), 'isn’t used anywhere.')
  }
  return out
}

// ---- Values: what a binding shows ----

export type BannerValueState = 'fresh' | 'stale' | 'unavailable'
export interface BannerValue {
  value: number | string | null
  state: BannerValueState
  at: number | null // when it was read
  why?: string // plain words when it isn't available: "not signed in", "hidden by the channel"…
}
export const UNAVAILABLE = 'Unavailable'

const NUMBER = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 })
const COMPACT = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 })

export function formatBannerValue(v: number | string | null, format: BindingFormat | undefined, kind: 'number' | 'text'): string {
  if (v === null || v === undefined || v === '') return ''
  const f = format ?? (kind === 'number' ? 'number' : 'text')
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (f === 'compact') return COMPACT.format(v).toUpperCase() // 12.3K, 1.2M: how channels show it
    if (f === 'number') return NUMBER.format(v)
    return String(v)
  }
  return String(v)
}

// Every binding's words for one frame. Option values: the owner's (else the defaults). A source
// that isn't connected, or a YouTube number the owner hasn't ticked, shows the binding's fallback
// ("Unavailable" unless it says otherwise). `sample`: previews use the samples instead of missing
// values.
// A number older than this is never shown as if it were current: the slot shows its fallback.
export const STALE_SHOWN_MS = 30 * 60_000

export function resolveBannerTexts(t: BannerTemplate, data: Record<string, BannerValue | undefined>, o: { options?: Record<string, string | number>; optIn?: { subscribers: boolean; viewers: boolean }; sample?: boolean; now?: number } = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, b] of Object.entries(t.bindings ?? {})) {
    const fallback = b.fallback ?? UNAVAILABLE
    if (b.source === 'static') {
      out[name] = b.value ?? ''
      continue
    }
    if (b.source === 'option') {
      const op = t.options?.[b.field]
      out[name] = String(o.options?.[b.field] ?? (op ? op.default : ''))
      continue
    }
    const f = fieldOf(b)
    if (!f) {
      out[name] = fallback
      continue
    }
    const allowed = !f.optIn || (o.optIn?.[f.optIn] ?? false)
    const v = allowed ? data[f.key] : undefined
    const tooOld = !!v && v.state === 'stale' && v.at !== null && (o.now ?? Date.now()) - v.at > STALE_SHOWN_MS
    const words = v && v.state !== 'unavailable' && !tooOld ? formatBannerValue(v.value, b.format, f.kind) : ''
    out[name] = words || (o.sample && b.sample !== undefined ? b.sample : fallback)
  }
  return out
}

// The option values a template draws with: the owner's, checked against the option, else defaults.
export function bannerOptionValues(t: BannerTemplate, saved: Record<string, unknown> | undefined): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  for (const [name, op] of Object.entries(t.options ?? {})) {
    const v = saved?.[name]
    if (op.type === 'color') out[name] = typeof v === 'string' && HEX_RE.test(v) ? v : op.default
    else if (op.type === 'text') out[name] = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, op.max ?? 80) : op.default
    else out[name] = typeof v === 'number' && Number.isFinite(v) ? Math.min(op.max ?? Infinity, Math.max(op.min ?? -Infinity, v)) : op.default
  }
  return out
}

// The data store's keys a template reads (so only those are fetched).
export function bannerDataKeys(t: BannerTemplate): string[] {
  const keys = new Set<string>()
  for (const b of Object.values(t.bindings ?? {})) {
    const f = fieldOf(b)
    if (f) keys.add(f.key)
  }
  return [...keys]
}

// ---- Pace: draw only while something moves ----

export const BANNER_FPS_MAX = 30
export const BANNER_LOOP_FPS = 15

// How long until the next frame, at t seconds after the banner appeared: the stream's rate (at
// most 30) while it arrives or a keyframe plays, 15 a second while only a loop moves, and none at
// all once it is still (a new value or template asks for one frame then).
export function bannerFrameDelay(t: BannerTemplate, at: number, fps: number, leaving: number | null = null): number | null {
  const tm = timing(t)
  const fast = 1000 / Math.max(1, Math.min(BANNER_FPS_MAX, fps))
  if (leaving !== null && leaving < tm.out) return fast
  if (at < tm.settle) return fast
  if (tm.loops) return 1000 / BANNER_LOOP_FPS
  return null
}

// ---- The banner's default and sample templates are in src/main/live-banner/ ----
