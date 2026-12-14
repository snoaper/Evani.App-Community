// Evani.Live Stream: which graphics card draws the stream's picture and which one encodes it (the
// Go live step's Details › Graphics cards; docs/concepts/evani-live-stream-experience.md, theme 3).
// What the window and the main side share: the two choices, cleaned, and the view's shape. The
// choosing itself (the encoder chain, Automatic, the plain words) is src/main/liveGpuCore.ts.
// Settings › Speed › Graphics card stays the everyday choice; this one is for the stream only.
// Pure: no Electron, no React (tests/liveGpu.test.mjs).

export type LiveDrawChoice = 'auto' | `card:${string}`
export type LiveEncodeChoice = 'auto' | `card:${string}` | 'windows' | 'cpu'

export interface LiveGpuSettings {
  draw: LiveDrawChoice // capture, layout and banner
  encode: LiveEncodeChoice // turning the picture into video for YouTube
}

export const DEFAULT_LIVE_GPU: LiveGpuSettings = { draw: 'auto', encode: 'auto' }

const CARD = /^card:[^\r\n]{1,300}$/

export function cleanLiveGpu(raw: unknown, base: LiveGpuSettings = DEFAULT_LIVE_GPU): LiveGpuSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = { ...base }
  if (r.draw === 'auto' || (typeof r.draw === 'string' && CARD.test(r.draw))) out.draw = r.draw as LiveDrawChoice
  if (r.encode === 'auto' || r.encode === 'windows' || r.encode === 'cpu' || (typeof r.encode === 'string' && CARD.test(r.encode))) out.encode = r.encode as LiveEncodeChoice
  return out
}

export interface LiveGpuCardView {
  id: string
  name: string
  memory: string // "16 GB", "" when unknown
  screens: string[] // the screens it drives ("Screen 1")
  shares: boolean // it drives the screen being shared
  roles: ('Drawing' | 'Encoding')[]
  failed: boolean // its video encoder stopped working this stream
  encoder: string | null // "NVENC", "Quick Sync", "AMF"; null: it has none that works here
}

export interface LiveGpuPickRow {
  value: string // 'auto', 'card:<id>', 'windows', 'cpu'
  title: string
  sub: string
  best: boolean // "best for this screen": never on a row whose encoder stopped working
  failed: boolean
  recommended?: boolean // Automatic
  disabled?: boolean
}

export interface LiveEncodeTestView {
  state: 'running' | 'smooth' | 'slow' | 'failed'
  words: string
  progress?: number // 0..1 while running
}

export interface LiveGpuView {
  cards: LiveGpuCardView[]
  sharing: string | null // the shared screen's name, or the screen the shared window is on
  draw: { choice: LiveDrawChoice; rows: LiveGpuPickRow[] }
  encode: { choice: LiveEncodeChoice; rows: LiveGpuPickRow[] }
  chain: { id: string; label: string; state: 'now' | 'failed' | 'next' }[] // if a card stops working
  details: string // "Drawing: RTX 4060 Ti · Encoding: RTX 4060 Ti (NVENC) · sharing Screen 1"
  switched: string | null // the last switch while live, in plain words
  test: LiveEncodeTestView | null // the 3-second test
  note: string | null // why something can't be chosen yet
}
