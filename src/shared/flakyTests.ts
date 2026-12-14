// Test files that failed in a run but passed when re-run alone at low priority are "unreliable under load", not failures
// (owner's card, 2026-11-09: "Stop busy-PC false alarms"; the runner is scripts/flakyRetry.mjs, rule TEST-04). The run
// prints one line naming them; the merge guard reads it back so the merge and the report can list them.
// Electron-free; no imports.

/** The one line the runner prints (scripts/flakyRetry.mjs FLAKY_LINE): the names follow its colon, comma-separated. */
const FLAKY_LINE_RE = /^\[flaky\] unreliable under load[^:\r\n]*:\s*(.+?)\s*$/gm

/** The test files a check's output names as unreliable under load, in order, without repeats. */
export function flakyFilesOf(output: string | null | undefined): string[] {
  const names: string[] = []
  for (const m of String(output ?? '').matchAll(FLAKY_LINE_RE)) {
    for (const name of m[1].split(',').map((n) => n.trim()).filter(Boolean)) if (!names.includes(name)) names.push(name)
  }
  return names
}

/** How the merge and the report say it (never the word "failed": a green run is read for failure words). */
export const flakyNote = (files: readonly string[]): string =>
  files.length ? `unreliable under load, passed when re-run alone: ${files.join(', ')}` : ''
