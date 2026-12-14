// Helpers' file searches skip git-ignored folders (N2, docs/refactor/stage4-audit.md fault 13;
// docs/spec/tools.md TOOLS-038). No Electron: tests/searchSkips.test.mjs.
//
// Why: Claude Code's Glob tool runs its built-in ripgrep with --no-ignore --hidden, because
// CLAUDE_CODE_GLOB_NO_IGNORE defaults to true, and --sort=modified, which walks on one thread. In a
// project holding millions of git-ignored files (test copies in .evani/tmp, build output, packages,
// old worktrees) a search of the project gives up after 20 s ("Ripgrep search timed out"), even for an
// exact path: 610 times in the week of 2026-10-21. Claude Code's Grep already respects ignore files.
//
// The fix: every Claude process Evani.App starts gets CLAUDE_CODE_GLOB_NO_IGNORE=false (claude.ts
// claudeEnv), so Glob skips git-ignored folders the way Grep does. An explicit path into an ignored
// folder (node_modules/x, .evani/tmp/<name>) is still searched. Because ripgrep also reads `.ignore`
// files, which win over .gitignore, each project's `.evani/.ignore` (src/shared/evaniDir.ts
// EVANI_SEARCH_IGNORE) keeps screenshots in .evani/shots findable while skipping .evani/tmp.
// A pattern that matches everything (`*`, `**/*`) still lists ignored folders (ripgrep lets the
// pattern win over ignore rules), so the big test copies also move out of the project (scripts/devWork.mjs).
//
// Switch tools.searchSkips (src/shared/earlySwitches.ts, on). The owner's own value of the variable,
// set in Windows before Evani.App starts, always wins.

export const GLOB_NO_IGNORE = 'CLAUDE_CODE_GLOB_NO_IGNORE'

// Add the setting to a Claude process's environment (changed in place).
export function applySearchSkips(env: Record<string, string>, on: boolean): Record<string, string> {
  if (on && env[GLOB_NO_IGNORE] === undefined) env[GLOB_NO_IGNORE] = 'false'
  return env
}

// Folder names that are git-ignored almost everywhere (packages, build output, test copies).
const IGNORED_SEGMENT = /^(node_modules|out|dist|target|\.tmp-[^/]*|\.evani-tmp-[^/]*|worktrees)$/i
const GLOB_CHARS = /[*?[\]{}!]/

// A Glob from the project folder whose pattern runs into a folder like that (node_modules/electron/
// package.json, .evani/tmp/x/*.log) now answers "no files" at once instead of timing out, because Glob
// skips git-ignored folders. Its step gets one line saying how to look inside (the folder as the
// search's path, or Read), so the agent doesn't take "no files" for "not there". Null otherwise.
export function ignoredFolderHint(tool: string, input: unknown): string | null {
  if (tool !== 'Glob') return null
  const i = (input ?? {}) as { pattern?: unknown; path?: unknown }
  if (typeof i.pattern !== 'string' || (typeof i.path === 'string' && i.path.trim() && i.path.trim() !== '.')) return null
  const segs = i.pattern.replace(/\\/g, '/').replace(/^\.\//, '').split('/')
  const literal: string[] = []
  for (const s of segs.slice(0, -1)) {
    if (!s || GLOB_CHARS.test(s)) break
    literal.push(s)
  }
  const at = literal.findIndex((s, n) => IGNORED_SEGMENT.test(s) || (s === 'tmp' && literal[n - 1] === '.evani'))
  if (at < 0) return null
  const ignored = literal.slice(0, at + 1).join('/')
  const folder = literal.join('/')
  const rest = segs.slice(literal.length).join('/') || '*'
  return `Evani.App tip: file search skips git-ignored folders such as ${ignored} when it searches the whole project, so "no files" here doesn't mean they're missing; to look inside, give the folder as the search's path (path "${folder}", pattern "${rest}"), or Read the file directly.`
}
