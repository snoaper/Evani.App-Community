// Types for pendingRestore.mjs (used by src/main/health.ts and the restore minder).

export declare const PENDING_DIR: string
export declare const MARKER: string
export declare const LOCK: string
export declare const STALE_LOCK_MS: number
export interface PendingRestore {
  version: 1
  id: string
  note?: string
  settings: {
    addProjects: { id: string; name: string; path: string; sessionId?: string; accountId?: string }[]
    insertAfterProjectName?: string
    addAccounts: { id: string; label?: string; [k: string]: unknown }[]
    relabelAccounts: { id: string; from: string; to: string }[]
    mergeToursSeen?: Record<string, unknown>
    // Sidebar groups and project order (src/shared/projectGroups.ts), set only when there are none now.
    setProjectGroups?: { id: string; name: string; collapsed?: boolean; projectIds: string[] }[]
    setProjectOrder?: string[]
  }
  threads: { file: string; staged: string }[]
}
export declare function parsePendingRestore(value: unknown): PendingRestore | null
export declare function mergeSettings<T>(live: T, restore: PendingRestore, folderExists?: (p: string) => boolean): { out: T; did: string[] }
export declare function mergeThreads(liveBuf: Uint8Array | null, staged: { runs: unknown[] }): { text: string; count: number; how: string }
export type PendingRestoreStatus = 'none' | 'busy' | 'invalid' | 'applied' | 'app-running' | 'failed'
export declare function applyPendingRestore(
  dataDir: string,
  deps?: {
    fs?: unknown
    now?: () => number
    log?: (kind: string, data: Record<string, unknown>) => void
    folderExists?: (p: string) => boolean
    appRunning?: () => boolean
  }
): { status: PendingRestoreStatus; did?: string[]; backup?: string; why?: string }
