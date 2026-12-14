// Does the Claude Code bundled with Evani.App know a model yet? Read straight
// from the installed Agent SDK's files, so no Claude session (and no cost) is needed.
//
// The SDK's sdk.mjs carries Claude Code's table of known model ids (a list like
// "claude-haiku-4-5","claude-opus-5-5","claude-sonnet-5-5", ...), built from the
// same source as the claude.exe it ships with (they share one version). When a
// Claude Code update adds "claude-haiku-5-5" to that table, it can run Haiku 5.5
// workers, and the roster switches (setHaiku55 in src/shared/workers.ts).
// Checked once at start: a Restart & update that brings a newer SDK re-checks.
//
// No Electron imports: tests load it directly (tests/workers.test.mjs).

import fs from 'node:fs'
import path from 'node:path'

export const HAIKU_5_5_ID = 'claude-haiku-5-5'

// Whether this SDK source names the model id as a quoted string.
export function sourceKnowsModel(source: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`["'\`]${escaped}["'\`]`).test(source)
}

// Whether the Agent SDK installed in `sdkDir` knows `id`: sdk.mjs first, then
// its other top-level .mjs chunks (a future build may move the table). Missing
// or unreadable files count as "no", so Evani.App keeps today's roster.
export function sdkKnowsModel(sdkDir: string, id: string): boolean {
  let files: string[]
  try {
    files = fs.readdirSync(sdkDir).filter((f) => f.endsWith('.mjs'))
  } catch {
    return false
  }
  files.sort((a, b) => Number(b === 'sdk.mjs') - Number(a === 'sdk.mjs'))
  for (const name of files) {
    try {
      if (sourceKnowsModel(fs.readFileSync(path.join(sdkDir, name), 'utf8'), id)) return true
    } catch {
      // unreadable: try the next
    }
  }
  return false
}

// Haiku 5.5 support: VIBEDECK_HAIKU_55=1 or 0 forces it (for testing),
// otherwise the installed SDK decides.
export function detectHaiku55(sdkDir: string, env: Record<string, string | undefined> = process.env): boolean {
  const forced = env.VIBEDECK_HAIKU_55
  if (forced === '1') return true
  if (forced === '0') return false
  return sdkKnowsModel(sdkDir, HAIKU_5_5_ID)
}
