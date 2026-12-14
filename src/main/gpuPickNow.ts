// The graphics card choice as it applies right now (src/shared/gpuPick.ts),
// kept up to date by gpuGuard.ts. Two effects, both for every project:
//   - Evani.App's own environment gets CUDA_VISIBLE_DEVICES / CUDA_DEVICE_ORDER
//     for a chosen card, so every program it starts inherits them (agent
//     sessions, Codex, the terminal, the local video model and ComfyUI, test
//     browsers). A value the user or the system set before Evani.App started is
//     never changed.
//   - gpuRuleNow(): the line every worker, orchestrator and Chat is told
//     (orchestrator.ts, codexSharedTools.ts).
// No Electron, no side effects on import.

import { GPU_ENV_KEYS, applyGpuEnv, gpuBoundedRule, gpuChildEnv, gpuRule, resolveGpuPick, type GpuPick } from '../shared/gpuPick'
import { rtxRuleNow, setRtxGpuNow } from './rtxRenderNow'

let pick: GpuPick = resolveGpuPick('auto', [])
const owned = new Set<string>()
let envSet = true

export function setGpuPickNow(next: GpuPick, env: Record<string, string | undefined> = process.env): void {
  pick = next
  const want = gpuChildEnv(next)
  const r = applyGpuEnv(env, want, owned)
  envSet = r.kept.length === 0
  // RTX acceleration follows the card choice (Never, or one card only: rtxRenderNow.ts).
  setRtxGpuNow({ choice: next.choice, ...(next.card ? { cardId: next.card.id } : {}) }, env)
}

export const gpuPickNow = (): GpuPick => pick
// With RTX acceleration on and an RTX card found, its line joins this one (SAFE-27, rtxRenderNow.ts).
export const gpuRuleNow = (): string => [gpuRule(pick, envSet), rtxRuleNow()].filter(Boolean).join(' ')
// SAFE-17: use the card with bounded load (empty when the owner chose Never).
export const gpuBoundedRuleNow = (): string => gpuBoundedRule(pick)

// Settings: the user's own values that were kept (the More text says so).
export const gpuEnvKeptByUser = (env: Record<string, string | undefined> = process.env): string[] =>
  GPU_ENV_KEYS.filter((k) => env[k] !== undefined && !owned.has(k) && gpuChildEnv(pick)[k] !== undefined)
