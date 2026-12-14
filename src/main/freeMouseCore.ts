// "Free my mouse" (Ctrl+Alt+Shift+F, or Stop on the "Using your mouse and
// keyboard" banner): whatever holds your mouse or keyboard lets go, in this
// order, each step on its own so one failing never stops the rest:
//   1. every allowed real-input session ends, and waiting cards are refused
//      (realInputGateCore.ts endAll);
//   2. desktop control's running session stops;
//   3. every Browser-tab page lets go of its mouse lock (browser.ts);
//   4. every page in Evani.App's own windows exits pointer lock;
//   5. Windows' cursor box is cleared: ClipCursor(NULL), which only ever frees
//      the cursor (it never sets a box).
// Then the "Mouse freed" notice. No Electron imports: tests load it in Node.

import type { MouseFreed } from '../shared/realInput'

export interface FreeMouseDeps {
  endSessions(): number
  stopDesktop(): void
  freeBrowser(): number
  exitOwnLocks(): void
  clearClip(): Promise<boolean>
  freed(result: MouseFreed): void
  now(): number
  log?(message: string): void
}

// The one-shot script that clears the cursor box: a null rectangle, nothing else.
export const CLEAR_CLIP_SCRIPT =
  "Add-Type -Namespace Evani.App -Name Cursor -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ClipCursor(System.IntPtr rect);'; " +
  "if ([VibeDeck.Cursor]::ClipCursor([IntPtr]::Zero)) { 'cleared' } else { 'failed' }"

export function createFreeMouse(d: FreeMouseDeps) {
  const step = <T>(name: string, fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch (e) {
      d.log?.(`Free my mouse: ${name} failed: ${(e as Error)?.message ?? e}`)
      return fallback
    }
  }

  let running: Promise<MouseFreed> | null = null

  async function free(why: string): Promise<MouseFreed> {
    // Pressed twice quickly: the one already running answers both.
    if (running) return running
    running = (async () => {
      d.log?.(`Free my mouse (${why})`)
      const sessions = step('ending sessions', d.endSessions, 0)
      step('stopping desktop control', d.stopDesktop, undefined)
      const pages = step('the Browser tab', d.freeBrowser, 0)
      step("Evani.App's windows", d.exitOwnLocks, undefined)
      const clipCleared = await d.clearClip().catch(() => false)
      const result: MouseFreed = { at: d.now(), sessions, pages, clipCleared }
      step('the notice', () => d.freed(result), undefined)
      return result
    })()
    try {
      return await running
    } finally {
      running = null
    }
  }

  return { free }
}
