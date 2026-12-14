// A project map per repo: a short, maintained page on where things live, how
// to run, test and build, and the conventions, so every agent starts from it
// instead of re-exploring the repo. It lives in .vibedeck/PROJECT_MAP.md (not
// in CLAUDE.md, so it never fights the user's own content); CLAUDE.md gets a
// short marked reference to it. Worker prompts say to read it first, and the
// orchestrator refreshes it when it notices it's out of date.
//
// Made on demand ("Create project map" in Threads) by one cheap run (Sonnet,
// low effort, read-only tools); Evani.App writes the file itself
// (src/main/projectMap.ts, projectMapCore.ts). No imports, so tests load it directly.

export const MAP_DIR = '.vibedeck'
export const MAP_FILE = 'PROJECT_MAP.md'
export const MAP_REL = `${MAP_DIR}/${MAP_FILE}`
import { MAP_MAX_WORDS } from './bible/names' // words: the Evani Bible
export { MAP_MAX_WORDS }
export const MAP_MODEL = 'claude-sonnet-5-5'
export const MAP_EFFORT = 'low'
export const MAP_TIMEOUT_MS = 6 * 60 * 1000
export const MAP_TOOLS = ['Read', 'Glob', 'Grep']

export const MAP_HEADINGS = ['Where things live', 'Run, test and build', 'Conventions', 'Watch out for']

// The system prompt for the run that writes it.
export const MAP_SYSTEM =
  'You write a short project map for coding agents that are about to work in this repository. ' +
  'You can only read files (Read, Glob, Grep). Look at the top-level layout, the package or build files, the README and ' +
  'CLAUDE.md, and enough of the source tree to know where each area lives. Then reply with only the map, in Markdown, ' +
  `at most ${MAP_MAX_WORDS} words, starting with the line "# Project map" and using exactly these sections:\n` +
  MAP_HEADINGS.map((h) => `## ${h}`).join('\n') +
  '\nWhere things live: the main folders and key files, one short line each, with relative paths. ' +
  'Run, test and build: the exact commands. Conventions: language, style, patterns and rules the code follows. ' +
  'Watch out for: anything an agent could easily get wrong here. Be concrete; no filler, no preamble, no closing remarks.'

export function mapPrompt(projectName: string, existing?: string): string {
  const base = `Write the project map for "${projectName}" (the current folder).`
  return existing?.trim()
    ? `${base} This is the current map; keep what's still right and fix what's out of date:\n\n${existing.trim()}`
    : base
}

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length

// The run's reply as the file: from "# Project map" on, without code fences around it,
// cut to the word limit (whole lines) if it ran over. Empty: not a map.
export function cleanMap(reply: string): string {
  let t = String(reply ?? '').replace(/\r\n/g, '\n').trim()
  const at = t.search(/^# Project map\b/im)
  if (at < 0) return ''
  // In a code fence (perhaps after a line of preamble): up to where the fence closes.
  const fenced = /^```/m.test(t.slice(0, at))
  t = t.slice(at)
  if (fenced) {
    const end = t.search(/^```\s*$/m)
    if (end >= 0) t = t.slice(0, end)
  }
  t = t.trim()
  if (wordCount(t) <= MAP_MAX_WORDS + 40) return `${t}\n`
  const kept: string[] = []
  let words = 0
  for (const line of t.split('\n')) {
    const n = wordCount(line)
    if (words + n > MAP_MAX_WORDS) break
    kept.push(line)
    words += n
  }
  return `${kept.join('\n').trim()}\n`
}

// ---- The reference in CLAUDE.md ----

export const MAP_MARKER = '<!-- vibedeck:project-map -->'
export const MAP_REFERENCE =
  `${MAP_MARKER}\n` +
  `Project map: \`${MAP_REL}\` says where things live, how to run, test and build, and the conventions. Read it first; keep it up to date (at most ${MAP_MAX_WORDS} words) when you move things.`

// CLAUDE.md with the reference added at the end, or null if it already refers to the map.
export function withMapReference(claudeMd: string | null | undefined): string | null {
  const text = String(claudeMd ?? '')
  if (text.includes(MAP_MARKER) || text.includes(MAP_REL)) return null
  const body = text.replace(/\s+$/, '')
  return body ? `${body}\n\n${MAP_REFERENCE}\n` : `${MAP_REFERENCE}\n`
}

// ---- Prompt lines ----

// For each worker, when the project has a map.
import { workerMapNote, orchestratorMapNote } from './bible/reports' // words: the Evani Bible
export { workerMapNote, orchestratorMapNote }

// For the orchestrator, when the project has a map.
