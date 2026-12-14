// Types for envAliases.mjs (used by src/main/health.ts).

export declare const NEW_PREFIX: string
export declare const OLD_PREFIX: string
export declare const ALIASED_NAMES: readonly string[]
export declare function applyEnvAliases(env?: Record<string, string | undefined>): string[]
