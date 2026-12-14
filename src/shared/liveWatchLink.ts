// The stream's watch address as shown in the Live Stream top bar: "youtube.com/watch?v=…".
// Only http(s) addresses count; anything else (or nothing) means no link is shown.

export function watchLinkText(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return `${u.host.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}${u.search}`
  } catch {
    return null
  }
}
