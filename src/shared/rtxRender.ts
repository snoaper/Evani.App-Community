// RTX acceleration for Blender Cycles renders (Settings › Computer & browser › Speed ›
// RTX acceleration; the owner's rule: the Evani Bible, SAFE-27). Pure: the main process
// (src/main/rtxRenderNow.ts), the Settings row (RtxSetting.tsx) and tests/rtxRender.test.mjs
// all load it.
//
// What it decides:
//   - whether this PC has an NVIDIA RTX card with a driver new enough for OptiX (495.89+),
//     from nvidia-smi (NVIDIA_SMI_RTX_ARGS), respecting the owner's Graphics card choice
//     (src/shared/gpuPick.ts): Never, or a chosen card that isn't an RTX card, means no RTX;
//   - the device order for a Cycles render: OPTIX, then CUDA, then CPU; null means "leave the
//     render exactly as it was" (switch Off, no RTX card, old driver);
//   - the environment the programs Evani.App starts inherit (EVANI_RTX, EVANI_CYCLES_ORDER, ...),
//     read by the Blender device script and the render runner (src/shared/cyclesToolsSource.ts);
//     the runner does the fallback (a failed or timed-out attempt tries the next device, a GPU
//     out of memory goes straight to the CPU) and writes the timing log line.
// Blender 4.4 or newer is needed for the RTX path (the owner's pick, 2026-11-12, research
// option 2); the device script checks bpy.app.version inside Blender. EEVEE and Workbench
// renders never use OptiX and are left alone.

export type RtxSetting = 'auto' | 'off'

// Off until the owner turns it on (his card answer, 2026-11-12: "LET BUILD AND WAIT TO
// IMPLEMENT"): installing an update never changes anyone's renders by itself.
export const RTX_DEFAULT: RtxSetting = 'off'

export const normalizeRtxSetting = (raw: unknown): RtxSetting | undefined => (raw === 'auto' || raw === 'off' ? raw : undefined)
export const rtxSettingOf = (s: { rtxAcceleration?: unknown } | null | undefined): RtxSetting => normalizeRtxSetting(s?.rtxAcceleration) ?? RTX_DEFAULT

export const OPTIX_MIN_DRIVER = '495.89'
export const OPTIX_MIN_BLENDER = '4.4'

// nvidia-smi's own answer, one line per NVIDIA card: "0, GPU-…, NVIDIA GeForce RTX 4060 Ti, 610.88, 8188".
export const NVIDIA_SMI_RTX_ARGS = ['--query-gpu=index,uuid,name,driver_version,memory.total', '--format=csv,noheader,nounits']
export const NVIDIA_SMI_TIMEOUT_MS = 8000

export interface NvidiaCard {
  index: number
  uuid: string
  name: string
  driver: string
  memoryMb?: number
  rtx: boolean
}

const MAX_CARDS = 16
const clean = (s: unknown, max = 120): string => (typeof s === 'string' ? s.replace(/[\r\n\t|"\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')

// RTX cards have RT cores: GeForce RTX, Quadro RTX, RTX A4000, RTX 4000 Ada, TITAN RTX. A GTX
// (GTX 1080 Ti, GTX 1660: no RT cores, "Error initializing RTX library") is never one.
export const isRtxName = (name: string): boolean => /(^|[^a-z])rtx([^a-z]|$)/i.test(name) && !/(^|[^a-z])gtx([^a-z]|$)/i.test(name)

export function parseRtxSmi(text: string): NvidiaCard[] {
  const out: NvidiaCard[] = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim())
    if (parts.length < 4) continue
    const [index, uuid, name, driver, mem] = parts
    const i = Number(index)
    if (!Number.isInteger(i) || i < 0 || !/^GPU-[0-9a-f-]{8,}$/i.test(uuid) || !name || !/^\d+(\.\d+)*$/.test(driver)) continue
    const mb = Number(mem)
    const n = clean(name)
    out.push({ index: i, uuid, name: n, driver, rtx: isRtxName(n), ...(Number.isFinite(mb) && mb > 0 ? { memoryMb: Math.round(mb) } : {}) })
    if (out.length >= MAX_CARDS) break
  }
  return out.sort((a, b) => a.index - b.index)
}

// "610.88" >= "495.89"; parts compared as numbers ("495.100" > "495.89").
export function versionAtLeast(v: string, min: string): boolean {
  const a = String(v).split('.').map((x) => Number(x) || 0)
  const b = String(min).split('.').map((x) => Number(x) || 0)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

export type RtxWhy = 'ok' | 'off' | 'never-gpu' | 'no-nvidia' | 'not-rtx' | 'old-driver' | 'picked-other-card'

export interface RtxDetection {
  why: RtxWhy
  cards: NvidiaCard[] // every NVIDIA card nvidia-smi listed
  use: NvidiaCard[] // the RTX cards a render may use ('ok' only)
}

// The owner's Graphics card choice, as src/shared/gpuPick.ts keeps it.
export interface GpuChoiceView {
  choice: string // 'auto' | 'all' | 'software' | 'card:<id>'
  cardId?: string // the chosen card, when it is found on this PC ('nv:<UUID>' or 'pnp:<…>')
}

export function detectRtx(cards: NvidiaCard[], setting: RtxSetting, gpu: GpuChoiceView = { choice: 'auto' }): RtxDetection {
  const no = (why: RtxWhy): RtxDetection => ({ why, cards, use: [] })
  if (gpu.choice === 'software') return no('never-gpu')
  let pool = cards
  if (gpu.choice.startsWith('card:') && gpu.cardId) {
    // A laptop with two cards, or a desktop with two: only the one the owner picked.
    pool = cards.filter((c) => `nv:${c.uuid}` === gpu.cardId)
    if (!pool.length) return setting === 'off' ? no('off') : no(cards.length ? 'picked-other-card' : 'no-nvidia')
  }
  if (!cards.length) return no(setting === 'off' ? 'off' : 'no-nvidia')
  const rtx = pool.filter((c) => c.rtx)
  if (!rtx.length) return no(setting === 'off' ? 'off' : 'not-rtx')
  const fresh = rtx.filter((c) => versionAtLeast(c.driver, OPTIX_MIN_DRIVER))
  if (!fresh.length) return no(setting === 'off' ? 'off' : 'old-driver')
  if (setting === 'off') return { why: 'off', cards, use: fresh }
  return { why: 'ok', cards, use: fresh }
}

export type CyclesDevice = 'OPTIX' | 'CUDA' | 'CPU'
export const CYCLES_ORDER: readonly CyclesDevice[] = ['OPTIX', 'CUDA', 'CPU']

export interface RenderPlan {
  order: CyclesDevice[]
  cards: string[] // card names the device script enables (only these; never another vendor's card)
}

// null: leave the render exactly as it was (no device script changes anything).
export const renderPlan = (d: RtxDetection): RenderPlan | null => (d.why === 'ok' && d.use.length ? { order: [...CYCLES_ORDER], cards: [...new Set(d.use.map((c) => c.name))] } : null)

// ---- What the programs Evani.App starts inherit ----

export const RTX_ENV_KEYS = ['EVANI_RTX', 'EVANI_CYCLES_ORDER', 'EVANI_RTX_CARDS', 'EVANI_RENDER_LOG'] as const
export type RtxEnvKey = (typeof RTX_ENV_KEYS)[number]

export function rtxChildEnv(setting: RtxSetting, plan: RenderPlan | null, logFile?: string): Partial<Record<RtxEnvKey, string>> {
  // Off, or no RTX card: nothing but the log's place (renders run exactly as before; the runner still times them).
  const out: Partial<Record<RtxEnvKey, string>> = {}
  if (plan && setting === 'auto') {
    out.EVANI_RTX = 'auto'
    out.EVANI_CYCLES_ORDER = plan.order.join(',')
    out.EVANI_RTX_CARDS = plan.cards.map((c) => clean(c)).join('|')
  }
  if (logFile) out.EVANI_RENDER_LOG = logFile
  return out
}

// Apply `want` to an environment (Evani.App's own process.env, which every child inherits).
// A variable Evani.App didn't set is never changed; one it set and no longer wants is removed.
export function applyRtxEnv(env: Record<string, string | undefined>, want: Partial<Record<RtxEnvKey, string>>, owned: Set<string>): void {
  for (const k of RTX_ENV_KEYS) {
    if (env[k] !== undefined && !owned.has(k)) continue
    const v = want[k]
    if (v !== undefined) {
      env[k] = v
      owned.add(k)
    } else if (owned.has(k)) {
      delete env[k]
      owned.delete(k)
    }
  }
}

// The timing log: one JSON line per render attempt, written by the render runner and the device script
// (src/shared/cyclesToolsSource.ts), in <data folder>/logs/rtx-renders.jsonl. No paths, no secrets.
export const RENDER_LOG_NAME = 'rtx-renders.jsonl'

// ---- The Settings row's one line ----

export function rtxStatusText(setting: RtxSetting, d: RtxDetection | null): string {
  const card = d?.use[0]?.name
  if (!d) return setting === 'auto' ? 'On. Looking for an RTX graphics card…' : 'Off. Renders work as they always have.'
  switch (d.why) {
    case 'ok':
      return `On. Blender Cycles renders use the ${card}'s RTX cores, and go back to the normal way by themselves if that fails.`
    case 'off':
      return card ? `Off. This PC's ${card} could make Blender Cycles renders faster.` : 'Off. Renders work as they always have.'
    case 'never-gpu':
      return 'Not used while Graphics card is set to Never. Renders work as they always have.'
    case 'no-nvidia':
      return 'This PC has no NVIDIA RTX graphics card, so renders work as they always have.'
    case 'not-rtx':
      return 'This PC’s NVIDIA graphics card has no RTX cores, so renders work as they always have.'
    case 'old-driver':
      return 'The NVIDIA graphics driver is too old for RTX rendering, so renders work as they always have. A driver update would turn it on.'
    case 'picked-other-card':
      return 'The graphics card chosen above isn’t an NVIDIA RTX card, so renders work as they always have.'
  }
}
