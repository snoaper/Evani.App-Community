// Shred project's first step (no Electron): stop ALL of the project's work, paused and running, and wait (bounded)
// until it is really gone (the owner's answer of 2026-11-28 is in the Evani Bible's SAFE-28); the wiring is shred.ts.
//
//   1. stopWork: Evani.App's own Stop for the project, without its undo offers (stopWork.ts stopAllForShred): its paused
//      and running helpers, its chat, its pauses and pending resumes, open asks, queue places and merge line;
//   2. its process sessions (procOwner.ts: each session's whole job, so its builds, tests, dev servers, background
//      commands and hidden browsers go with it), ended by their recorded ids, never by a program's name;
//   3. a bounded wait until none of it works and no session of it is left; what is still there then is named back, and
//      the shred stops before anything is removed (shredCore.ts runShred).
// Only this project's: everything here is asked for by its project id. Tests: tests/shredPausedWork.test.mjs.

export interface ShredStopDeps {
  stopWork: () => Promise<{ stopped: readonly string[] }> // the helpers it stopped (run ids)
  working: () => { id: string; label: string }[] // what of it still works (a helper, its chat)
  sessions: () => Promise<{ id: string; label: string }[] | null> // its process sessions still there; null: couldn't ask
  stopSession: (id: string) => Promise<{ ok: boolean; why?: string }>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number // the bounded wait (default 30 s)
  pollMs?: number
  log?: (line: string) => void
}

export interface ShredStopResult {
  stopped: number
  still: { what: string; why: string }[]
}

export const STOP_WHY = {
  helper: 'It didn’t stop when asked.',
  session: (why?: string) => `Its programs didn’t end${why ? ` (${why})` : ''}.`,
  unknown: 'Couldn’t check that its programs ended.'
} as const

export async function stopForShred(d: ShredStopDeps): Promise<ShredStopResult> {
  const now = d.now ?? Date.now
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const log = d.log ?? (() => {})
  const until = now() + (d.waitMs ?? 30_000)
  const poll = d.pollMs ?? 500
  const stopped = new Set<string>()
  try {
    for (const id of (await d.stopWork()).stopped) stopped.add(id)
  } catch (e) {
    log(`[shred] stopping its work: ${(e as Error)?.message ?? e}`)
  }
  const lastWhy = new Map<string, string | undefined>()
  const endSessions = async (list: { id: string }[]): Promise<void> => {
    await Promise.all(
      list.map(async (s) => {
        try {
          const r = await d.stopSession(s.id)
          if (!r.ok) lastWhy.set(s.id, r.why)
        } catch (e) {
          lastWhy.set(s.id, (e as Error)?.message ?? String(e))
        }
      })
    )
  }
  let sessions = await d.sessions().catch(() => null)
  if (sessions?.length) await endSessions(sessions)
  for (;;) {
    const working = d.working()
    for (const w of working) stopped.add(w.id)
    sessions = await d.sessions().catch(() => null)
    if (!working.length && sessions && !sessions.length) return { stopped: stopped.size, still: [] }
    if (now() >= until) {
      const still = [
        ...working.map((w) => ({ what: w.label, why: STOP_WHY.helper })),
        ...(sessions === null ? [{ what: 'Its programs', why: STOP_WHY.unknown }] : sessions.map((s) => ({ what: s.label, why: STOP_WHY.session(lastWhy.get(s.id)) })))
      ]
      log(`[shred] ${still.length} part${still.length === 1 ? '' : 's'} of its work didn’t stop within ${Math.round((d.waitMs ?? 30_000) / 1000)} s`)
      return { stopped: stopped.size, still }
    }
    // Asked again: a session that slipped in, or one that ignored the first ask.
    if (sessions?.length) await endSessions(sessions)
    await sleep(poll)
  }
}
