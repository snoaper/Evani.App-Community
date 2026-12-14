// Evani.Live's own log (userData/logs/live.log): every go-live step, every note the Live tab shows,
// and ffmpeg's last words when a stream stops, so a go-live that fails can be read afterwards
// (before this, Evani.Live wrote only to the console and a failure left no trace). Never a stream
// key: RTMP addresses lose their key, and the caller also masks Evani.Live's own secrets.

export const LIVE_LOG = 'live.log'
export const LIVE_LOG_OLD = 'live.log.1'
export const LIVE_LOG_MAX = 1_000_000 // bytes; then the file moves to live.log.1 (one kept)
const LINE_MAX = 4000

// rtmp(s)://host/app/<key> -> rtmp(s)://host/app/… ; a key in a query string goes too.
export function maskStreamUrls(text: string): string {
  return String(text ?? '')
    .replace(/(rtmps?:\/\/[^\s"'/]+(?:\/[^\s"'/]+)*?)\/[^\s"'/]{4,}(?=[\s"']|$)/gi, '$1/…')
    .replace(/([?&](?:key|token|stream_?key|access_token)=)[^&\s"']+/gi, '$1…')
}

// One line of the log: the time, then the words on one line (ffmpeg's lines joined with " | ").
export function liveLogLine(at: number, words: string, mask: (t: string) => string = (t) => t): string {
  const flat = String(words ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' | ')
  const safe = maskStreamUrls(mask(flat))
  return `${new Date(at).toISOString()} ${safe.length > LINE_MAX ? `${safe.slice(0, LINE_MAX)}…` : safe}\n`
}

// The file grew past its cap: move it aside first (one old copy kept).
export const liveLogRotates = (size: number): boolean => size > LIVE_LOG_MAX
