// The real mouse and keyboard gate: a PreToolUse hook (it runs in every
// permission mode, bypass included) that holds each tool call that would drive
// your real mouse or keyboard (src/shared/realInput.ts realInputKind) until you
// answer its card. The rules:
//   - Only your own answer on the card allows it (answered() with auto false).
//     No agent, tool, EVANI AI or "I'm away" decision reaches it; while you're away
//     it is refused at once (no card), like publishing.
//   - "Allow for this test" opens a session for that agent of that project: its
//     next real-input steps go ahead without a new card until the session ends:
//     30 minutes after you allowed it, "Free my mouse" (Ctrl+Alt+Shift+F) or the
//     banner's Stop, or the work being paused or stopped.
//   - An allowed step gets no decision from here ({}), so Claude Code's own
//     permission prompts and your safety level still apply to it as before
//     (desktop control's and Chrome's own switches are untouched).
//   - Anything else (Not now, no answer in time, the call cancelled) is a refusal.
// No Electron imports, so tests/realInputGate.test.mjs runs it in Node.

import { REAL_INPUT_REFUSED, REAL_INPUT_SESSION_MS, realInputKind, type RealInputKind } from '../shared/realInput'

export interface RealInputAsk {
  key: string
  projectId: string
  agentId: string
  kind: RealInputKind
}

export interface RealInputSession {
  projectId: string
  agentId: string
  what: RealInputKind['what']
  since: number
  until: number
}

export interface RealInputGateDeps {
  away(): boolean // "I'm away" is on
  ask(ask: RealInputAsk): boolean // put the card in front of you; false when it can't be shown
  close(key: string, why: string): void // close the card without an answer (the reason is shown on it)
  waitMs(): number
  later(ms: number, fn: () => void): () => void
  now(): number
  newId(): string
  changed?(sessions: RealInputSession[]): void // the banner
  log?(message: string): void
  sessionMs?: number
  // Stage 6 T4 (src/main/ownerGrants.ts): the owner's own typed message named this step ("you can use my mouse for this
  // test"): the line to say ("Approved by your message at 14:02."), or null. Only the owner-message intake makes these.
  ownerWord?(projectId: string, agentId: string, tool: string, input: unknown): string | null
}

interface Waiter {
  projectId: string
  agentId: string
  kind: RealInputKind
  step?: string
  finish(allow: boolean, reason?: string): void
}

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })

export const realInputKey = (projectId: string, id: string) => `realinput:${projectId}:${id}`
const sessionKey = (projectId: string, agentId: string) => `${projectId}/${agentId}`

export function createRealInputGate(d: RealInputGateDeps) {
  const waiting = new Map<string, Waiter>()
  const sessions = new Map<string, RealInputSession & { cancel(): void }>()
  const sessionMs = d.sessionMs ?? REAL_INPUT_SESSION_MS

  const list = (): RealInputSession[] => [...sessions.values()].map(({ cancel: _c, ...s }) => s)
  const changed = () => d.changed?.(list())

  function endSession(key: string, why: string): boolean {
    const s = sessions.get(key)
    if (!s) return false
    sessions.delete(key)
    s.cancel()
    d.log?.(`Real-input session ended (${why}): ${key}`)
    return true
  }

  function live(projectId: string, agentId: string): boolean {
    const key = sessionKey(projectId, agentId)
    const s = sessions.get(key)
    if (!s) return false
    if (s.until > d.now()) return true
    endSession(key, 'expired')
    changed()
    return false
  }

  // A hook event from a project's orchestrator or one of its workers: {} or a refusal.
  async function hook(projectId: string | null, input: any, signal?: AbortSignal): Promise<object> {
    if (input?.hook_event_name !== 'PreToolUse') return {}
    const kind = realInputKind(input.tool_name, input.tool_input)
    if (!kind) return {}
    const agentId = String(input.agent_id || 'orchestrator')
    const who = `${projectId ?? 'no project'}/${agentId}`
    if (!projectId) return deny(REAL_INPUT_REFUSED.nowhere)
    if (live(projectId, agentId)) return {}
    // The owner's own message named it (Stage 6 T4): the same session "Allow for this test" opens, with no card, also
    // while they're away (they said so themselves). Anything else still asks.
    const said = d.ownerWord?.(projectId, agentId, String(input.tool_name ?? ''), input.tool_input)
    if (said) {
      d.log?.(`Allowed ${input.tool_name} (real input) by the owner's message: ${who}`)
      openSession(projectId, agentId, kind.what)
      return {}
    }
    if (d.away()) {
      d.log?.(`Refused ${input.tool_name} (real input) while away: ${who}`)
      return deny(REAL_INPUT_REFUSED.away)
    }
    const key = realInputKey(projectId, String(input.tool_use_id || d.newId()))
    if (waiting.has(key)) return deny(REAL_INPUT_REFUSED.declined)
    return new Promise((resolve) => {
      let cancelTimer = () => {}
      let removeAbort = () => {}
      let settled = false
      const finish = (ok: boolean, reason?: string) => {
        if (settled) return
        settled = true
        waiting.delete(key)
        cancelTimer()
        removeAbort()
        resolve(ok ? {} : deny(reason ?? REAL_INPUT_REFUSED.declined))
      }
      waiting.set(key, { projectId, agentId, kind, ...(input.tool_use_id ? { step: String(input.tool_use_id) } : {}), finish })
      if (!d.ask({ key, projectId, agentId, kind })) return finish(false, REAL_INPUT_REFUSED.nowhere)
      cancelTimer = d.later(d.waitMs(), () => {
        d.close(key, 'No answer in time, so your mouse and keyboard were not used.')
        finish(false, REAL_INPUT_REFUSED.timeout)
      })
      if (signal) {
        const onAbort = () => {
          d.close(key, 'The step was cancelled, so your mouse and keyboard were not used.')
          finish(false, REAL_INPUT_REFUSED.released)
        }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
  }

  // Your answer on the card. `auto`: decided by anything but you (away, EVANI AI): never allows.
  // "Allow for this test": a session for that agent of that project (its banner, its 30 minutes, Free my mouse).
  function openSession(projectId: string, agentId: string, what: RealInputKind['what']): void {
    const sk = sessionKey(projectId, agentId)
    endSession(sk, 'replaced')
    const since = d.now()
    const cancel = d.later(sessionMs, () => {
      if (endSession(sk, 'expired')) changed()
    })
    sessions.set(sk, { projectId, agentId, what, since, until: since + sessionMs, cancel })
    changed()
  }

  function answered(key: string, allow: boolean, auto = false): boolean {
    const w = waiting.get(key)
    if (!w) return false
    const ok = allow && !auto
    if (ok) openSession(w.projectId, w.agentId, w.kind.what)
    w.finish(ok, ok ? undefined : REAL_INPUT_REFUSED.declined)
    return true
  }

  // The card closed some other way (the project was removed, a restart...).
  function closed(key: string): void {
    waiting.get(key)?.finish(false, REAL_INPUT_REFUSED.released)
  }

  // Work paused or stopped: refuse what's waiting and end the sessions (in `projectIds`
  // only, if given; only `agentId`'s, if given). Returns the steps it refused.
  function release(projectIds?: string[], agentId?: string): string[] {
    const steps: string[] = []
    for (const [key, w] of [...waiting]) {
      if (projectIds && !projectIds.includes(w.projectId)) continue
      if (agentId && w.agentId !== agentId) continue
      if (w.step) steps.push(w.step)
      d.close(key, 'The work was paused or stopped, so your mouse and keyboard were not used.')
      w.finish(false, REAL_INPUT_REFUSED.released)
    }
    let ended = false
    for (const [key, s] of [...sessions]) {
      if (projectIds && !projectIds.includes(s.projectId)) continue
      if (agentId && s.agentId !== agentId) continue
      ended = endSession(key, 'released') || ended
    }
    if (ended) changed()
    return steps
  }

  // "Free my mouse" (the hotkey or the banner's Stop): every session ends and
  // every waiting card is refused. Returns how many sessions ended.
  function endAll(): number {
    for (const [key, w] of [...waiting]) {
      d.close(key, 'You pressed Free my mouse, so your mouse and keyboard were not used.')
      w.finish(false, REAL_INPUT_REFUSED.freed)
    }
    let n = 0
    for (const key of [...sessions.keys()]) if (endSession(key, 'freed')) n++
    if (n) changed()
    return n
  }

  return {
    hook,
    answered,
    closed,
    release,
    endAll,
    sessions: () => list().filter((s) => s.until > d.now()),
    waiting: () => waiting.size,
    isWaiting: (key: string) => waiting.has(key)
  }
}

export type RealInputGate = ReturnType<typeof createRealInputGate>
