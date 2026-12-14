// The Evani server resting after unusual traffic (platform/server/src/apiGuard.ts; docs/api-attack-cost.md), as Evani.App
// tells it. Two answers mean it:
//   - the attack guard's own, from inside the server: a 503 with error "resting" and retry_at (when to try again), for
//     the one part that rests (browsing, signing in or signed-in work). The guard itself never switches the address off.
//   - AWS's bare {"message":"Not Found"} 404, while the API's address is switched off: only ever by the owner's by-hand
//     emergency stop or the hard daily spending stop (the design note says which exist). Every answer of the Evani
//     server's own carries an `error` code, AWS's never does. Without this Evani.App read it as "not found" (an item
//     "may have been removed", a commons hand-in "not received": the guard's first review, M1).
// Both become one plain 503 "resting" answer, so every caller waits and tries again, and the sign-in is kept.

export interface ServerReply {
  status: number
  data: any
}

export const restingWords = (until: number | null, now: number, timeOf: (t: number) => string = clockTime): string =>
  until && until > now ? `Evani is resting after unusual traffic; try again at ${timeOf(until)}.` : 'Evani is resting after unusual traffic; try again in a few minutes.'
const clockTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

// AWS's own bare 404: the address is switched off.
export const awsResting = (r: ServerReply): boolean => r.status === 404 && !!r.data && typeof r.data === 'object' && !Array.isArray(r.data) && r.data.message === 'Not Found' && r.data.error === undefined && Object.keys(r.data).length === 1

// The reply as callers should read it: a resting server becomes a 503 "resting" with plain words; anything else unchanged.
export function asResting<R extends ServerReply>(r: R, now: number, timeOf?: (t: number) => string): R {
  if (awsResting(r)) return { ...r, status: 503, data: { error: 'resting', message: restingWords(null, now, timeOf) } }
  if (r.status === 503 && r.data && typeof r.data === 'object' && r.data.error === 'resting') {
    const until = Number(r.data.retry_at)
    const browsing = typeof r.data.message === 'string' && r.data.message.startsWith('Browsing')
    return { ...r, data: { ...r.data, message: browsing ? r.data.message : restingWords(Number.isFinite(until) ? until : null, now, timeOf) } }
  }
  return r
}
