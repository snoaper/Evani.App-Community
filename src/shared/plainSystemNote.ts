// Notices Claude Code writes into a conversation (for example "Compacted while idle, before the prompt
// cache expired · turn off with "idleCompaction": false in settings.json", or a hint to "/config") can end
// with an instruction for its own terminal. Evani.App has no /config and no settings file the user edits,
// so the chat shows the plain part only. Idle compaction itself is set off by Evani.App (orchestrator.ts).
//
// No Electron imports: tests load it directly (tests/plainSystemNote.test.mjs).

// A clause that points at /config, settings.json or the idleCompaction setting.
const POINTER = /\/config|settings\.json|idleCompaction/i

export function plainSystemNote(text: string): string {
  if (!POINTER.test(text)) return text
  let s = text.replace(/ /g, ' ').trim()
  // A trailing clause after a separator: "... expired · turn off with ...", "... (disable in /config)".
  for (let i = 0; i < 3 && POINTER.test(s); i++) {
    const next = s
      .replace(/\s*[·•|]\s*[^·•|\n]*$/, (m) => (POINTER.test(m) ? '' : m))
      .replace(/\s*\([^()\n]*\)\s*$/, (m) => (POINTER.test(m) ? '' : m))
    if (next === s) break
    s = next.trim()
  }
  // Anything left that still points at it: drop those sentences (or lines).
  if (POINTER.test(s)) {
    s = s
      .split(/\n+/)
      .map((line) =>
        line
          .split(/(?<=[.!?])\s+/)
          .filter((sentence) => !POINTER.test(sentence))
          .join(' ')
      )
      .filter((line) => line.trim())
      .join('\n')
      .trim()
  }
  return s.replace(/[\s·•|,;:-]+$/, '').trim()
}
