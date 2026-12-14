// Dates and times in the PC's own language, with the formatter made once and kept.
//
// `date.toLocaleTimeString(locale, options)` builds a new Intl.DateTimeFormat on every call (about 50–100 µs each), and
// the Threads rows and chat messages format hundreds of times on every redraw: that was a steady share of the window's
// work while helpers report (the 1 Nov "mouse feels juddery" measurements, scripts/pointer-lag-live.mjs). The same
// formatter for the same language and options gives exactly the same text, so each one is made once.

const formatters = new Map<string, Intl.DateTimeFormat>()
const KEEP = 64 // a handful are used; the cap only guards against a caller passing ever-new options

function formatter(locale: string | string[] | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale ?? null, options])
  let f = formatters.get(key)
  if (!f) {
    if (formatters.size >= KEEP) formatters.clear()
    f = new Intl.DateTimeFormat(locale, options)
    formatters.set(key, f)
  }
  return f
}

/**
 * The same text as `new Date(time).toLocaleString(locale, options)` / `toLocaleTimeString` / `toLocaleDateString`
 * when `options` names the fields to show (as every caller here does), from a kept formatter. An empty locale list
 * means the PC's own, as it does for toLocale*.
 */
export function formatDateTime(time: number | Date, options: Intl.DateTimeFormatOptions, locale?: string | string[]): string {
  const loc = Array.isArray(locale) && !locale.length ? undefined : locale
  const ms = typeof time === 'number' ? time : time.getTime()
  if (!Number.isFinite(ms)) return 'Invalid Date' // what toLocale* gives (format() would throw)
  return formatter(loc, options).format(ms)
}
