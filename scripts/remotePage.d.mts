// Types for remotePage.mjs (used by electron.vite.config.ts).

import type { Plugin, Rollup } from 'vite'

export declare const ANDROID_APP_FILES: string[]
export declare function sourceFiles(output: Rollup.OutputBundle, files: Set<string>, root?: string): void
export declare function buildRemotePage(o: {
  viteBuild: (config: object) => Promise<unknown>
  react: () => Plugin | Plugin[]
  root: string
  mode: string
  outDir: string
  sourcemap: boolean | 'hidden' | 'inline'
}): Promise<Set<string>>
export declare function addToModuleList(rendererOut: string, files: Iterable<string>): void
