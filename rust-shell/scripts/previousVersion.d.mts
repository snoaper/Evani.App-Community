// Types for previousVersion.mjs (used by src/main/recover.ts).

export type KeptKind = 'app-files' | 'install' | 'release'

export interface KeptStamp {
  fingerprint?: string
  nativeFingerprint?: string
  modulesHash?: string
  short?: string
  dirty?: boolean
  changedFiles?: number
  version?: string
  product?: string
  [key: string]: unknown
}

export interface KeptRecord {
  kind: KeptKind
  version: string | null
  product: string | null
  label: string
  stamp: KeptStamp | null
  over: { fingerprint: string | null; version: string | null }
  keptAt: string
  fromRun: string | null
  installDir: string
  modules: boolean
  url?: string | null
  signature?: string | null
  sizeMb?: number | null
}

export interface PreviousLayout {
  dir: string
  file: string
  files: string
  registry: string
  install: string
}

export interface Installed {
  exists: boolean
  stamp: KeptStamp | null
  version: string | null
  product: string | null
}

export interface Build {
  fingerprint?: string
  version?: string | null
  product?: string | null
  [key: string]: unknown
}

export declare const KINDS: KeptKind[]
export declare function previousLayout(o: { dataDir: string; installDir: string }): PreviousLayout
export declare function sameBuild(a: Build | null | undefined, b: Build | null | undefined): boolean
export declare function buildOf(installed: Installed | null | undefined): Build | null
export declare function keepDecision(o: { before: Build | null; after: Build | null }): { keep: boolean; why: string }
export declare function labelOf(stamp: KeptStamp | null | undefined, version?: string | null): string
export declare function readRecord(layout: PreviousLayout): KeptRecord | null
export declare function writeRecord(layout: PreviousLayout, record: KeptRecord): void
export declare function readInstalled(installDir: string): Installed
export declare function recoverCheck(o: {
  layout: PreviousLayout
  record?: KeptRecord | null
  installed: Installed | null
  installDir?: string
  exists?: (file: string) => boolean
  readStamp?: (root: string) => KeptStamp | null
}): { ok: boolean; why: string; kind: KeptKind | null; modules: boolean; record: KeptRecord | null }
export declare function keepRelease(o: { layout: PreviousLayout; before: Build | null; after: Build | null; installDir: string; removeDir?: (dir: string) => Promise<void>; time?: string }): Promise<{ kept: 'release' | null; why: string }>
export declare function releaseFeedUrl(base: string, version: string): string
export declare function pickRelease(feed: unknown, o: { version: string; feedBase: string; platform?: string }): { ok: true; url: string; signature: string } | { ok: false; why: string }
export declare const UPDATER_FILES: string[]
