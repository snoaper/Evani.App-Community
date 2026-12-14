// Types for shellFingerprint.mjs (used by src/main/updatePending.ts).

import type { Fingerprint, FingerprintCache } from '../../scripts/buildFingerprint.mjs'

export interface ShellFingerprint extends Fingerprint {
  native: string // only the shell's own inputs (equal: no cargo needed)
}
export declare function isNativeInput(rel: string): boolean
export declare function isBridgeInput(rel: string): boolean
export declare function isShellBuildInput(rel: string): boolean
export declare function listShellBuildInputs(root: string): string[] | null
export declare function listShellBuildInputsAsync(root: string): Promise<string[] | null>
export declare function shellFingerprintOf(root: string, files: string[], cache?: FingerprintCache): ShellFingerprint
export declare function shellFingerprintOfAsync(root: string, files: string[], cache?: FingerprintCache): Promise<ShellFingerprint>
export declare function computeShellFingerprint(root: string, cache?: FingerprintCache): ShellFingerprint | null
export declare function computeShellFingerprintAsync(root: string, cache?: FingerprintCache): Promise<ShellFingerprint | null>
