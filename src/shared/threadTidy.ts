// Thread tidy's plain words, shared by the main process (src/main/threadTidyCore.ts)
// and the Threads tab (ThreadsPanel.tsx).

import type { EndedHow } from './types'

// How a worker ended when it wasn't its own final report.
export const END_WHY: Record<EndedHow, string> = {
  stopped: 'It was stopped before it reported back.',
  failed: 'It failed before it reported back (Claude Code reported an error).',
  lost: 'It ended without reporting back.',
  closed: "Its orchestrator's session ended while it worked.",
  interrupted: 'Evani.App closed or restarted while it worked.'
}

// The quiet line in Threads after an automatic tidy (shown for a day).
export const TIDIED_SHOWN_MS = 24 * 3600_000
export const tidiedText = (count: number): string => `Tidied ${count} leftover thread${count === 1 ? '' : 's'}`
