// Which graphics card Evani.App and its helpers use (Settings › Computer use ›
// Speed › Graphics card, all projects). Pure: the main process (gpuGuard.ts,
// gpuPickNow.ts), the window (GraphicsSetting.tsx) and tests/gpuPick.test.mjs
// all load it.
//
// The choices:
//   auto      Automatic: the window uses the graphics card and stops using it when
//             its driver keeps failing (gpuGuardCore.ts); helpers pick as they like.
//   all       All graphics cards: the window always uses the graphics card; helpers
//             may use any card. (The old "Always use the graphics card", 'hardware'.)
//   card:<id> One card only: every helper is told to use only that card, and the
//             programs Evani.App starts get CUDA_VISIBLE_DEVICES set to it. The
//             window keeps Automatic's behaviour (WebView2 can't be pointed at one card).
//   software  Never use the graphics card: the window draws without it, helpers are
//             told to work on the CPU.

import { GPU_BOUNDED_RULE, gpuRuleText } from './bible/safety' // words: the Evani Bible

export interface GpuCard {
  id: string // stable: 'nv:<NVIDIA UUID>' or 'pnp:<Windows device id>'
  name: string
  vendor: 'nvidia' | 'amd' | 'intel' | 'other'
  memoryMb?: number
  cudaIndex?: number // nvidia-smi's index (PCI bus order, as CUDA with CUDA_DEVICE_ORDER=PCI_BUS_ID)
  uuid?: string // NVIDIA: GPU-xxxxxxxx-...
  pciBus?: string // NVIDIA: 00000000:01:00.0
  driver?: string // AMD: the Adrenalin version (AMD Software's own numbering, e.g. 26.2.2), from the driver's RadeonSoftwareVersion
}

export type GpuChoiceValue = 'auto' | 'all' | 'software' | `card:${string}`

const MAX_ID = 300

export const isCardChoice = (c: string | undefined): c is `card:${string}` => typeof c === 'string' && c.startsWith('card:') && c.length > 5
export const cardIdOf = (c: string | undefined): string | undefined => (isCardChoice(c) ? c.slice(5) : undefined)

// A saved or asked-for choice; the old 'hardware' ("Always use the graphics card") is 'all'.
export function normalizeGpuChoice(raw: unknown): GpuChoiceValue | undefined {
  if (raw === 'auto' || raw === 'all' || raw === 'software') return raw
  if (raw === 'hardware') return 'all'
  if (typeof raw === 'string' && isCardChoice(raw) && raw.length <= MAX_ID + 5 && !/[\r\n]/.test(raw)) return raw
  return undefined
}

export const cardMemoryText = (mb: number | undefined): string =>
  mb && mb > 0 ? (mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${Math.round(mb)} MB`) : ''

// "NVIDIA GeForce RTX 4090 (24 GB)"
export const cardLabel = (c: Pick<GpuCard, 'name' | 'memoryMb'>): string => {
  const mem = cardMemoryText(c.memoryMb)
  return mem ? `${c.name} (${mem})` : c.name
}

// The choice as it applies now: the chosen card when it is found on this PC.
export interface GpuPick {
  choice: GpuChoiceValue
  card?: GpuCard // the chosen card, found
  missingName?: string // chosen, but not found on this PC now (it then works as Automatic)
  cards: GpuCard[]
}

export function resolveGpuPick(choice: GpuChoiceValue | undefined, cards: GpuCard[], rememberedName?: string): GpuPick {
  const c = choice ?? 'auto'
  const id = cardIdOf(c)
  if (!id) return { choice: c, cards }
  const card = cards.find((k) => k.id === id)
  return card ? { choice: c, card, cards } : { choice: c, missingName: rememberedName || 'the chosen graphics card', cards }
}

// The dropdown: Automatic, All, one per card, Never; a chosen card that isn't found stays listed.
export function gpuChoiceOptions(cards: GpuCard[], choice: GpuChoiceValue | undefined, rememberedName?: string): { value: GpuChoiceValue; label: string }[] {
  const out: { value: GpuChoiceValue; label: string }[] = [{ value: 'auto', label: 'Automatic (recommended)' }]
  out.push({ value: 'all', label: cards.length > 1 ? 'All graphics cards' : 'Always use the graphics card' })
  if (cards.length > 1) for (const c of cards) out.push({ value: `card:${c.id}`, label: `${cardLabel(c)} only` })
  const id = cardIdOf(choice)
  if (id && !out.some((o) => o.value === choice)) {
    const known = cards.find((c) => c.id === id)
    out.push({ value: choice as GpuChoiceValue, label: known ? `${cardLabel(known)} only` : `${rememberedName || 'Chosen graphics card'} only (not found now)` })
  }
  out.push({ value: 'software', label: 'Never use the graphics card' })
  return out
}

// ---- What the programs Evani.App starts get ----

export const GPU_ENV_KEYS = ['CUDA_VISIBLE_DEVICES', 'CUDA_DEVICE_ORDER'] as const
export type GpuEnvKey = (typeof GPU_ENV_KEYS)[number]

// The variables a pick wants set (absent: not set by Evani.App).
//   An NVIDIA card with its UUID: CUDA sees only it (the UUID survives reordering).
//   Another card while NVIDIA cards are present: CUDA sees none ("only that card").
export function gpuChildEnv(pick: GpuPick): Partial<Record<GpuEnvKey, string>> {
  const card = pick.card
  if (!card) return {}
  if (card.vendor === 'nvidia') {
    if (card.uuid) return { CUDA_VISIBLE_DEVICES: card.uuid, CUDA_DEVICE_ORDER: 'PCI_BUS_ID' }
    if (card.cudaIndex !== undefined) return { CUDA_VISIBLE_DEVICES: String(card.cudaIndex), CUDA_DEVICE_ORDER: 'PCI_BUS_ID' }
    return {}
  }
  return pick.cards.some((c) => c.vendor === 'nvidia') ? { CUDA_VISIBLE_DEVICES: '-1' } : {}
}

// Apply `want` to an environment (Evani.App's own process.env, which every child
// inherits). A variable already there that Evani.App didn't set (the user's or the
// system's) is never changed; one Evani.App set and no longer wants is removed.
// `owned` is the set of keys Evani.App set; it is updated. Returns what changed.
export function applyGpuEnv(env: Record<string, string | undefined>, want: Partial<Record<GpuEnvKey, string>>, owned: Set<string>): { set: string[]; removed: string[]; kept: string[] } {
  const r = { set: [] as string[], removed: [] as string[], kept: [] as string[] }
  for (const k of GPU_ENV_KEYS) {
    const theirs = env[k] !== undefined && !owned.has(k)
    if (theirs) {
      if (want[k] !== undefined) r.kept.push(k)
      continue
    }
    const v = want[k]
    if (v !== undefined) {
      if (env[k] !== v) r.set.push(k)
      env[k] = v
      owned.add(k)
    } else if (owned.has(k)) {
      delete env[k]
      owned.delete(k)
      r.removed.push(k)
    }
  }
  return r
}

// ---- What every agent is told ----

// The rule for every worker, orchestrator and Chat (orchestrator.ts, codexSharedTools.ts).
// Empty for Automatic or a chosen card that isn't found (nothing to say).
// `envSet`: Evani.App put CUDA_VISIBLE_DEVICES in the environment itself (false when
// the user's own value was kept).
export function gpuRule(pick: GpuPick, envSet = true): string {
  return gpuRuleText(pick, envSet, gpuChildEnv(pick), cardLabel)
}

// Use the graphics card, with bounded load (SAFE-17, owner 2026-11-03), for every choice but the owner's own "Never"
// (then the line above says to work on the CPU, and this one is left out).
export function gpuBoundedRule(pick: Pick<GpuPick, 'choice'>): string {
  return pick.choice === 'software' ? '' : GPU_BOUNDED_RULE
}
