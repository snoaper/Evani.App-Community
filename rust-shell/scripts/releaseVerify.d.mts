// Types for releaseVerify.mjs (used by src/main/recover.ts).

export declare const RELEASE_PUBKEY: string
export declare function trustedVersion(trusted: string | null | undefined): string | null
export declare function verifyRelease(
  file: string,
  signature: string,
  o?: { pubkey?: string; expectVersion?: string | null }
): Promise<{ ok: boolean; why: string; version: string | null }>
