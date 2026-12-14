// The frames a built-in tab may show (tab 1.5.143, "Build your own scene": the scene window's 3D view). A tab's page has
// no frames (customTabsCore.ts customTabCsp: frame-src 'none'), and a frame inside an artifact may only go to its own
// origin (artifactViewerCore.ts frameNavigationAllowed). The one exception: a page Evani.App itself serves for the
// Evani.commons tab on its capability server (htmlServeCore.ts: 127.0.0.1 only, a secret path, sandboxed, read only).
//
// Each address is allowed by its exact prefix ("http://127.0.0.1:<port>/<token>/"), recorded here when Evani.App hands it
// to the tab, and only for a built-in tab's page (the page's CSP lets it frame 127.0.0.1 at all; this list decides which).
// Nothing a tab or a page says adds to it. No Electron.

export const TAB_FRAME_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/([A-Za-z0-9_-]{16,128})\/$/
const MAX_KEPT = 200
const allowed: string[] = []

// The prefix of an address Evani.App's capability server gave ("http://127.0.0.1:<port>/<token>/…"), or null.
export function framePrefixOf(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || u.username || u.password) return null
  const token = u.pathname.split('/')[1] ?? ''
  const prefix = `http://127.0.0.1:${u.port}/${token}/`
  return TAB_FRAME_ORIGIN_RE.test(prefix) ? prefix : null
}
export function allowTabFrame(url: string): boolean {
  const prefix = framePrefixOf(url)
  if (!prefix) return false
  const at = allowed.indexOf(prefix)
  if (at >= 0) allowed.splice(at, 1)
  allowed.push(prefix)
  if (allowed.length > MAX_KEPT) allowed.splice(0, allowed.length - MAX_KEPT)
  return true
}
// May a frame go there? Only an address under a prefix Evani.App handed out, with no ".." or backslash tricks.
export function tabFrameAllowed(target: string): boolean {
  if (typeof target !== 'string' || target.length > 2000 || /\\|%2e%2e|%5c/i.test(target)) return false
  const prefix = framePrefixOf(target)
  if (!prefix || !allowed.includes(prefix)) return false
  let u: URL
  try {
    u = new URL(target)
  } catch {
    return false
  }
  return !u.pathname.split('/').some((p) => p === '..' || p === '.')
}
// The page CSP's frame source for a built-in tab that shows such frames.
export const TAB_FRAME_SOURCE = 'http://127.0.0.1:*'
// For tests.
export const forgetTabFrames = (): void => void allowed.splice(0, allowed.length)
