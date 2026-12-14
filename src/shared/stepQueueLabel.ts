// "Queued · 1st", "Queued · 2nd"… for a step waiting in the Next steps send line
// (src/main/stepSendQueueCore.ts). Position counts from 1.
export function queuedLabel(position: number): string {
  const n = Math.max(1, Math.floor(position))
  const tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th')
  return `Queued · ${n}${suffix}`
}
