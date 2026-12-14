// Types for buildFingerprint.mjs (used by src/main/updatePending.ts and src/main/liveUpdate.ts).

export declare const FINGERPRINT_VERSION: number
export declare const MANIFEST_FILE: string
export declare const MODULES_FILE: string
export interface FingerprintCacheEntry {
  stamp: string
  hash: string
}
export type FingerprintCache = Map<string, FingerprintCacheEntry>
export interface Fingerprint {
  fingerprint: string
  files: number
  hashes: Record<string, string> // each file's own hash (the build's manifest)
}
export declare function isBuildInput(rel: string): boolean
export declare function listBuildInputs(appDir: string): string[] | null
export declare function listBuildInputsAsync(appDir: string): Promise<string[] | null>
export declare function fingerprintFiles(appDir: string, files: string[], cache?: FingerprintCache): Fingerprint
export declare function fingerprintFilesAsync(appDir: string, files: string[], cache?: FingerprintCache): Promise<Fingerprint>
export declare function fingerprintOfHashes(hashes: Record<string, string>): string
export declare function computeFingerprint(appDir: string, cache?: FingerprintCache): Fingerprint | null
export declare function computeFingerprintAsync(appDir: string, cache?: FingerprintCache): Promise<Fingerprint | null>
export declare function newestInputTime(appDir: string, files: string[]): number
