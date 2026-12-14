import type { Project } from './types'

// Codex reports the size of the latest request as well as cumulative usage. Only
// the former measures the active context. No Claude window, cache TTL or price applies.
export interface CodexContext {
  used: number
  window?: number
  cached?: number
  total?: number
}

const tokens = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

export function codexContextOf(usage: unknown): CodexContext | undefined {
  const u = usage as { last?: { totalTokens?: unknown; cachedInputTokens?: unknown }; total?: { totalTokens?: unknown }; modelContextWindow?: unknown } | null
  const used = u?.last?.totalTokens
  if (!tokens(used)) return
  const window = u?.modelContextWindow, cached = u?.last?.cachedInputTokens, total = u?.total?.totalTokens
  return {
    used,
    ...(tokens(window) && window > 0 ? { window } : {}),
    ...(tokens(cached) && cached <= used ? { cached } : {}),
    ...(tokens(total) && total >= used ? { total } : {})
  }
}

type Threads = Pick<Project, 'chatAccount' | 'codexSessionIds' | 'codexSessionStartedAt' | 'codexEarlierThreads'>

// Keep the previous thread's address, not a second copy of its text or attachments.
// The saved account has to match at the instant a new conversation takes its first turn.
export function saveCodexThread(project: Threads, account: string, previous: string | undefined, id: string, at: number): void {
  if (project.chatAccount !== account || project.codexSessionIds?.[account] !== previous) throw new Error('Chat changed before dispatch.')
  if (previous && previous !== id) {
    const earlier = project.codexEarlierThreads?.[account] ?? []
    if (!earlier.some(t => t.id === previous)) {
      project.codexEarlierThreads = { ...project.codexEarlierThreads,
        [account]: [...earlier, { id: previous, at: project.codexSessionStartedAt?.[account] ?? at }] }
    }
  }
  project.codexSessionIds = { ...project.codexSessionIds, [account]: id }
  project.codexSessionStartedAt = { ...project.codexSessionStartedAt, [account]: at }
}

// Transcript links may select only threads saved for this project and this sign-in.
export function codexThreads(project: Threads): { id: string; at: number; current: boolean }[] {
  const key = project.chatAccount
  if (!key) return []
  const active = project.codexSessionIds?.[key]
  const older = project.codexEarlierThreads?.[key] ?? []
  return [
    ...(active ? [{ id: active, at: project.codexSessionStartedAt?.[key] ?? 0, current: true }] : []),
    ...older.filter(t => t.id !== active).map(t => ({ ...t, current: false }))
  ]
}
