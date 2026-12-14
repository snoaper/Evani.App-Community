// Which changed files can be a page a user sees. "Compare before & after"
// (visualReview.ts) and the ready card's offer for it use this, so a test
// sample page, a build copy or a tool's temp folder is never shown as a
// changed page. Pure, no imports.

// Folder names (any depth, any case) whose pages are never shown to users.
const HIDDEN_DIRS = new Set([
  'tests', 'test', '__tests__', 'fixtures', '__fixtures__', 'e2e', 'spec', 'specs', 'mocks', '__mocks__',
  'node_modules',
  // generated output (the project map: `out/` is build output)
  'out', 'dist', 'coverage'
])

// True when a repo-relative path could be a page users see (false for test
// pages, fixtures, mocks, dependencies, dot-folders and generated output).
export function isUserFacingPath(rel: string): boolean {
  const parts = String(rel ?? '').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.')
  if (!parts.length) return false
  // Every folder above the file (not the file name itself).
  return !parts.slice(0, -1).some((p) => p.startsWith('.') || HIDDEN_DIRS.has(p.toLowerCase()))
}

// What "Compare before & after" says when there is nothing to compare.
export const NO_PAGES_TO_COMPARE = 'This work has no pages to compare; it changes how the app works behind the scenes.'

// The compare's decision for a set of changed pages: show them, or say there is nothing.
export function compareDecision(pages: readonly string[]): { show: true } | { show: false; why: string } {
  return pages.some(isUserFacingPath) ? { show: true } : { show: false, why: NO_PAGES_TO_COMPARE }
}
