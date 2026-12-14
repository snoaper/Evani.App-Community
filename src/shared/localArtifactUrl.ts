// Markdown names are data, never browser file URLs. The main process still
// resolves the returned path against the current project's permission boundary.
const PREFIX = 'evani-local-artifact:'
const EXT = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|mp4|webm|mov|mp3|wav|ogg|oga|m4a|flac|aac|opus|weba|md|markdown|txt|json|csv|log|html?|pdf)$/i
export function localArtifactPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\x00-\x1f\x7f]/.test(value)) return null
  let text = value.trim()
  try {
    if (text.startsWith(PREFIX)) text = decodeURIComponent(text.slice(PREFIX.length))
    else if (/^file:/i.test(text)) {
      const url = new URL(text)
      if (url.protocol !== 'file:' || url.hostname || url.username || url.password || url.search || url.hash) return null
      text = decodeURIComponent(url.pathname)
    } else text = decodeURIComponent(text)
  } catch { return null }
  if (/[\x00-\x1f\x7f?#]/.test(text) || /^[\\/]{2}/.test(text)) return null
  text = text.replace(/\\/g, '/')
  text = text.replace(/^\.\//, '')
  if (/^\/[A-Za-z]:\//.test(text)) text = text.slice(1)
  if (/^[A-Za-z]:/.test(text) && !/^[A-Za-z]:\//.test(text)) return null
  if (!/^[A-Za-z]:\//.test(text) && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)) return null
  if (!EXT.test(text)) return null
  const parts = text.replace(/^[A-Za-z]:\//, '').replace(/^\//, '').split('/')
  if (parts.some(part => !part || part === '..' || /[:*?"<>|]/.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) || part.toLowerCase() === '.git')) return null
  return text.replace(/^\.\//, '')
}
export function localArtifactMarker(path: string): string { return PREFIX + encodeURIComponent(path) }
export function isLocalArtifactMarker(value: unknown): value is string { return typeof value === 'string' && value.startsWith(PREFIX) && localArtifactPath(value) !== null }
export const LOCAL_ARTIFACT_UNAVAILABLE = 'This local artifact is unavailable in this project or view.'
// Base64 image plus encrypted transport wrapping remains well below the relay's
// 16 MiB PC-frame limit. This is a read cap, not a new filesystem permission.
export const MAX_REMOTE_ARTIFACT_BYTES = 4 * 1024 * 1024
export type LocalArtifactResult =
  | { action: 'image'; name: string; src: string }
  | { action: 'video'; name: string; src: string }
  | { action: 'audio'; name: string; src: string }
  | { action: 'markdown'; name: string; text: string; clipped: boolean }
  | { action: 'browser'; url: string }
  | { action: 'error'; message: string; missing?: true }
