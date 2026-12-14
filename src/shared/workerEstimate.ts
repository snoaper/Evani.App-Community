// Usage estimates for a worker: what an agent run of a model, effort and size
// is expected to use, in % of the 5-hour session limit. Shared by Next steps
// (src/main/nextsteps.ts), the prompt engineer's card (promptEngineerCore.ts)
// and the usage forecast (shared/usageForecast.ts).
//
// The reference figures (UsageReference, worked out in nextsteps.ts) are the
// medians of measured past runs: by model + effort (+ size) once a model has
// been measured, and by effort (+ size) for Opus, which every run used before
// workers could run other models. A model that hasn't been measured at an
// effort gets Opus's figure scaled by its price (relativePrice in usageCost.ts).
// Runtime imports: usageCost.ts and workers.ts only (both import-free), so it
// loads in Node tests and the renderer.

import type { ChatEffort, StepSize, UsageReference } from './types'
import { relativePrice } from './usageCost'
import { WORKER_MODEL_INFO, type WorkerModel } from './workers'

// Rough % of the session limit per Opus agent run, used until runs have been measured.
// Max (a Max worker, only on the user's ask): about one and a half times xhigh until runs are measured.
export const ROUGH: Record<ChatEffort, number> = { low: 0.3, medium: 0.8, high: 2, xhigh: 4, max: 6 }
export const SIZE_SCALE: Record<StepSize, number> = { S: 0.5, M: 1, L: 2.5, XL: 5 }

const round2 = (n: number) => Math.round(n * 100) / 100

// A model's cost per run compared with Opus 5.5 (1 for Opus).
export const modelRatio = (model: WorkerModel | undefined): number => (!model || model === 'opus' ? 1 : relativePrice(WORKER_MODEL_INFO[model].id))

type Ref = Pick<UsageReference, 'calibrating' | 'byEffort' | 'bySize' | 'byWorker' | 'byWorkerSize'>

export interface WorkerEstimate {
  estimate?: number
  note: string
  basis: 'measured' | 'scaled' | 'rough' | 'none'
}

// The estimate for one run. `rough`: use the rough defaults when nothing has
// been measured for this effort ('calibrating': only while nothing at all has
// been measured, as Next steps does; 'always': as the prompt engineer does).
export function estimateRun(ref: Ref, effort: ChatEffort, size: StepSize, model: WorkerModel = 'opus', rough: 'calibrating' | 'always' = 'always'): WorkerEstimate {
  const who = model === 'opus' ? `${effort} effort` : `${WORKER_MODEL_INFO[model].short} ${effort}`
  // Measured runs of this very model (Opus: the effort-only figures cover them).
  if (model !== 'opus') {
    const exact = ref.byWorkerSize?.[`${model}/${effort}/${size}`]
    if (exact) return { estimate: exact.median, note: `median of past ${who}, size ${size} agent runs`, basis: 'measured' }
    const base = ref.byWorker?.[`${model}/${effort}`]?.median
    if (base !== undefined) return { estimate: round2(base * SIZE_SCALE[size]), note: `past ${who} runs, scaled for size ${size}`, basis: 'measured' }
  }
  const ratio = modelRatio(model)
  const priced = model === 'opus' ? '' : `, at ${WORKER_MODEL_INFO[model].short}'s price (×${ratio.toFixed(2)})`
  const exact = ref.bySize[`${effort}/${size}`]
  if (exact) return { estimate: round2(exact.median * ratio), note: `median of past ${effort} effort, size ${size} agent runs${priced}`, basis: model === 'opus' ? 'measured' : 'scaled' }
  const base = ref.byEffort[effort]?.median
  if (base !== undefined) return { estimate: round2(base * SIZE_SCALE[size] * ratio), note: `past ${effort} effort runs, scaled for size ${size}${priced}`, basis: model === 'opus' ? 'measured' : 'scaled' }
  if (rough === 'always' || ref.calibrating) return { estimate: round2(ROUGH[effort] * SIZE_SCALE[size] * ratio), note: `rough default (no measured agent runs yet${priced})`, basis: 'rough' }
  return { note: 'not measured yet', basis: 'none' }
}

// Expected total for a working agent (the usage forecast): the larger of its
// effort's median and the median for the size it has reached so far; nothing
// to go on: undefined.
export function expectedRunTotal(ref: Ref, effort?: ChatEffort, size?: StepSize, model: WorkerModel = 'opus'): number | undefined {
  if (!effort) return undefined
  const pick = (base?: number, sized?: number, ratio = 1) =>
    base === undefined && sized === undefined ? undefined : Math.max(base ?? 0, sized ?? 0) * ratio
  if (model !== 'opus') {
    const own = pick(ref.byWorker?.[`${model}/${effort}`]?.median, size ? ref.byWorkerSize?.[`${model}/${effort}/${size}`]?.median : undefined)
    if (own !== undefined) return own
  }
  return pick(ref.byEffort[effort]?.median, size ? ref.bySize[`${effort}/${size}`]?.median : undefined, modelRatio(model))
}
