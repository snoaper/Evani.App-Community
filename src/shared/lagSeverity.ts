export const WARNING_LAG_MS = 50
export const HANG_MS = 5000

export function lagSeverity(ms: number): string | undefined {
  if (ms >= HANG_MS) return 'hang'
  if (ms >= 1000) return 'critical'
  if (ms >= 500) return 'severe'
  if (ms >= 250) return 'significant'
  if (ms >= 100) return 'degraded'
  if (ms >= WARNING_LAG_MS) return 'warning'
}
