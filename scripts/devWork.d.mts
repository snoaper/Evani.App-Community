// Types for devWork.mjs (Evani.App's own work folder outside the project), so the app's code can use the one rule too
// (src/main/fileDesk.ts: copies made by Evani.App, Stage 5b C5; src/main/diskContainCore.ts: where Disk clean-up may clean).
export function devWorkBase(env?: Record<string, string | undefined>): string
export function madeBy(env?: Record<string, string | undefined>): { by: string; job?: string }
export function devWorkRoot(repoRoot: string, env?: Record<string, string | undefined>): string
export const MERGE_LINE_FOLDER: string
export function devWorkDir(repoRoot: string, name: string, env?: Record<string, string | undefined>): string
export function linkPackages(dir: string, repoRoot: string): string
export function linkPlatformPackages(dir: string, repoRoot: string): boolean
export function mainCheckoutOf(dir: string): string | null
