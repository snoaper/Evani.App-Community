// Types for dataFolder.mjs (used by src/main/health.ts, dataGuard.ts, store.ts and tessCommands.ts).

export declare const DATA_FOLDER_NAME: string
export declare const LEGACY_DATA_FOLDER_NAME: string
export declare function dataFolderPaths(appData: string): { current: string; legacy: string }
export declare function pickDataFolder(appData: string, fs?: unknown): string
export declare function isStandardDataFolder(dir: string, appData: string, platform?: string): boolean
export declare function samePath(a: string, b: string, platform?: string): boolean
export type DataFolderOutcome = 'moved' | 'already-moved' | 'nothing-to-move' | 'both-exist' | 'locked' | 'link-failed' | 'link-failed-kept'
export interface DataFolderMove {
  dir: string
  outcome: DataFolderOutcome
  message: string
  warning?: string
}
export declare function moveDataFolder(options: { appData: string; fs?: unknown; tries?: number; waitMs?: number }): DataFolderMove
export interface LegacyPathOptions {
  appData: string
  active: string
  platform?: string
}
export declare function resolveLegacyDataPath<T>(p: T, options: LegacyPathOptions): T
export declare function resolveLegacyDataPaths<T>(value: T, options: LegacyPathOptions): T
