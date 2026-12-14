// Optional owner settings. Zero leaves the corresponding limit off.
export interface HelperLimits {
  parallel: number
  minutes: number
  tokens: number
  dollars: number
}

export function helperLimits(value?: Partial<HelperLimits> | null): HelperLimits {
  const limit = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : 0
  return {
    parallel: Math.ceil(limit(value?.parallel)),
    minutes: Math.ceil(limit(value?.minutes)),
    tokens: Math.ceil(limit(value?.tokens)),
    dollars: Math.ceil(limit(value?.dollars) * 100) / 100
  }
}

export interface HelperMeter {
  request: string
  startedAt: number
  tokens: number
  dollars: number
}
