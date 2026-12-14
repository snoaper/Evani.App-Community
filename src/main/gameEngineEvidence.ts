import type { GameEngine } from '../shared/gameEnginePolicy'

// Pure, Electron-free helpers for the game-engine policy's completion (Stop) check.
// Two things made that check misfire on Evani.App's own harness work and loop:
//  1. A package.json dependency alone was read as "the project's game engine". Evani.App
//     lists "three" for UI visuals, so the whole app counted as a three.js game.
//  2. A block that no reply can satisfy was repeated on every Stop. A block is useful once;
//     after that it only traps the turn.

// Host apps (desktop shells, editor extensions) bundle engine libraries as tooling or UI.
// Their dependency lists say nothing about which engine a game in the project runs on.
const HOST_APP_DEPS = ['electron', 'electron-builder', '@tauri-apps/api', '@tauri-apps/cli', '@neutralinojs/lib', 'nw']
const ENGINE_DEPS: [string, GameEngine][] = [['phaser', 'phaser'], ['three', 'three.js'], ['@babylonjs/core', 'babylon.js'], ['babylonjs', 'babylon.js']]

export function engineFromPackage(pkg: unknown): GameEngine | undefined {
  if (!pkg || typeof pkg !== 'object') return undefined
  const p = pkg as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; engines?: Record<string, unknown> }
  const deps: Record<string, unknown> = { ...p.devDependencies, ...p.dependencies }
  if (HOST_APP_DEPS.some((name) => name in deps) || (p.engines && typeof p.engines === 'object' && 'vscode' in p.engines)) return undefined
  return ENGINE_DEPS.find(([name]) => name in deps)?.[1]
}

// Say a policy block once per unchanged state. `mark` identifies the state (task, how much
// game work was done, whether files changed); a new mark means something new happened and
// the check may speak again. A passing check forgets the run.
export function createStopOnce(limit = 200) {
  const seen = new Map<string, string>()
  return {
    filter(runKey: string, mark: string, reason: string | null): string | null {
      if (!reason) { seen.delete(runKey); return null }
      if (seen.get(runKey) === mark) return null
      seen.delete(runKey); seen.set(runKey, mark)
      while (seen.size > limit) seen.delete(seen.keys().next().value!)
      return reason
    }
  }
}
