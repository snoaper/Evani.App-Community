// browser_make_image: a helper (Claude or Codex) gets a picture made by Google AI Mode (google.com/search?udm=50)
// through Evani.App's own Browser tab, in a tab of its own, hidden and muted, with no card per picture (see TOOL-34).
// The order is always the owner's: the art style first, then the template or reference picture, then the request.
// It uses the Google account signed in in the Browser tab and never signs in, accepts terms or answers a bot check:
// on any of those it stops and says what appeared.
//
// Pure (no Electron, no Node): the settings switch, the limits, the texts, the tool's description and how a snapshot
// of the page is read. The page work is src/main/googlePictureCore.ts; the wiring is src/main/googlePictureDesk.ts.
// Tests: tests/googlePicture.test.mjs.

export const GOOGLE_PICTURE_TOOL = 'browser_make_image'
export const GOOGLE_PICTURE_TOOL_FULL_NAME = `mcp__vibedeck__${GOOGLE_PICTURE_TOOL}`

// Google AI Mode's own address (not gemini.google.com: the owner's words, "i want it done in gogole AI").
export const GOOGLE_AI_MODE_URL = 'https://www.google.com/search?udm=50'

// ---- The Settings switch (Settings › Computer & browser › Browser) ----

export const GOOGLE_PICTURES_SETTING_LABEL = 'Let helpers make pictures with Google in the Browser tab'
export const GOOGLE_PICTURES_SETTING_LINE =
  'Helpers ask Google AI Mode for a picture in a hidden tab of their own, with no card each time. It uses the Google account signed in to the Browser tab, and Google’s own terms apply.'

/** On unless turned off (the owner asked for it to work without asking). */
export const googlePicturesOn = (settings: { googlePictures?: unknown } | null | undefined): boolean => settings?.googlePictures !== false

// ---- Polite use: one picture at a time on this PC and a generous hourly cap (no pause between requests) ----

export const GOOGLE_PICTURE_LIMITS = {
  perHour: 20, // pictures started in any rolling hour, every project together (each is three short Google turns)
  pictureWaitMs: 180_000, // the most Google may take to draw it
  stepWaitMs: 60_000, // the most one text turn may take
  readyWaitMs: 20_000 // the most the page may take to open and be ready
} as const

// ---- The lines a helper passes on ----

export const GOOGLE_TEXT = {
  off: 'Making pictures with Google is turned off in Settings (Computer & browser, “Let helpers make pictures with Google in the Browser tab”). Use generate_image instead, or tell the user they can turn it on.',
  signedOut: 'Sign in to Google in Evani’s Browser tab once, then try again. (Nobody is signed in to Google there, so Google AI Mode can’t make pictures. Don’t sign in for the user: they do it themselves.)',
  consent: 'Google showed its “Before you continue” consent page. The user needs to answer it once in Evani’s Browser tab (open google.com there); nothing was accepted for them. Try again afterwards.',
  botCheck: 'Google showed a check that this is a person (an “unusual traffic” page or a captcha), so this stopped. It wasn’t answered or worked around. Wait a while before trying again, or use generate_image.',
  busy: 'Another picture is being made with Google on this PC right now (one at a time). Try again in a minute, or use generate_image.',
  noPicture: 'Google answered but didn’t make a picture. Read its reply below; try once with clearer words, or use generate_image.',
  frozen: 'Google’s page in the Browser tab stopped answering (pages can pause while the Browser tab is hidden), so this stopped. Try once more; if it happens again, the user can show the Browser tab once, or use generate_image.',
  tabsFull: 'The Browser tab has too many tabs open to add one for the picture. Close a tab there (or ask the user to), then try again.'
} as const

export const capText = (perHour: number, waitMin: number) =>
  `${perHour} pictures were already made with Google in the last hour on this PC, the most allowed per hour. Try again in about ${Math.max(1, waitMin)} minute${waitMin === 1 ? '' : 's'}, or use generate_image.`

export const GOOGLE_PICTURE_DESCRIPTION =
  'Make a picture with Google AI Mode (google.com, free with the Google account signed in to Evani’s Browser tab), in a hidden tab of its own: no card, nothing shown over the user’s tab. ' +
  'It sends three turns in this order: the art style (style), the template or reference picture from the project (template, optional), then the request (request); waits for the picture; saves the full-size picture into the project (save_to, default generated-images/<a few words>/) and answers with its path and Google’s reply. ' +
  'One picture at a time on this PC, at most ' +
  GOOGLE_PICTURE_LIMITS.perHour +
  ' an hour; it never retries by itself. A refusal means it isn’t available now (the Settings switch is off, nobody is signed in to Google there, Google showed a consent page or a bot check, or the cap is reached): pass its line on and carry on as your task says; never sign in, accept or work around anything for the user. ' +
  'TMS reference sheets follow the order their own instructions give; other pictures keep the usual order (TOOL-11, TOOL-24).'

// ---- Saving ----

/** The folder to save in, inside the project: a relative path with no hidden ('.') or '..' parts; null when it isn't one. */
export function saveFolderOf(raw: unknown, fallbackWords: string): string | null {
  const words = String(fallbackWords || 'picture')
  if (raw === undefined || raw === null || raw === '') return `generated-images/${words}`
  if (typeof raw !== 'string' || raw.length > 300) return null
  const parts = raw.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.')
  if (!parts.length || /^[a-z]:$/i.test(parts[0]) || raw.startsWith('/') || raw.startsWith('\\')) return null
  if (parts.some((p) => p === '..' || p.startsWith('.') || /[<>:"|?*\u0000-\u001f]/.test(p))) return null
  return parts.join('/')
}

export const PICTURE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/** The saved file's type from its first bytes (what Google really sent), else the type the page said. */
export function pictureExt(bytes: Uint8Array, said?: string): string | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'webp'
  if (bytes.length > 6 && String.fromCharCode(...bytes.slice(0, 3)) === 'GIF') return 'gif'
  return said ? (PICTURE_TYPES[said.split(';')[0].trim().toLowerCase()] ?? null) : null
}

// ---- The three turns (the owner's order: style, template, request) ----

export function stepTexts(o: { style: string; request: string; template: boolean }): string[] {
  const steps = [`Step 1 of ${o.template ? 3 : 2}, the artistic style (please don’t make a picture yet, just confirm you have it): ${o.style.trim()}`]
  if (o.template)
    steps.push('Step 2 of 3, the template: the attached picture is the layout to follow, not the subject. Keep its layout, panels and labels. Please don’t make a picture yet, just confirm.')
  steps.push(`Step ${o.template ? 3 : 2} of ${o.template ? 3 : 2}, the request: make the picture now, in the style above${o.template ? ', laid out exactly like the template' : ''}: ${o.request.trim()}`)
  return steps
}

// ---- Reading the page ----

// What the page script (googlePictureCore.ts SNAPSHOT) reports.
export interface PageSnapshot {
  url: string
  title?: string
  ready?: boolean // document.readyState is complete or interactive
  signedIn?: boolean // an account button (accounts.google.com/SignOutOptions, "Google Account")
  signInLink?: boolean // a "Sign in" link to accounts.google.com
  consentForm?: boolean // the "Before you continue" form (consent.google.com or its dialog)
  captcha?: boolean // a reCAPTCHA frame, or the /sorry/ page's form
  unusualText?: boolean // "unusual traffic" words
  box?: boolean // the AI Mode message box, found and usable
  busy?: boolean // Google is still writing (a Stop button, a progress mark)
  textLen?: number // how much the answer area says
  pictures?: { id: string; w: number; h: number; made?: boolean; data?: boolean }[] // big pictures in the answers (ids it marked; made: alt "AI generated image"; data: its bytes are in the page)
  attached?: number // pictures waiting by the box (blob: or data: thumbnails): the template once Google has it
  sendButton?: boolean // the box's Send button (marked data-evani-send)
}

export type PageState = 'consent' | 'botCheck' | 'signedOut' | 'loading' | 'busy' | 'ready'

export function pageStateOf(s: PageSnapshot): PageState {
  let host = ''
  let pathName = ''
  try {
    const u = new URL(s.url)
    host = u.hostname.toLowerCase()
    pathName = u.pathname
  } catch {
    // Not loaded yet.
  }
  if (host.startsWith('consent.') || s.consentForm) return 'consent'
  if (pathName.startsWith('/sorry') || s.captcha || (s.unusualText && !s.box)) return 'botCheck'
  if (host === 'accounts.google.com') return 'signedOut'
  if (!s.ready) return 'loading'
  if (!s.signedIn && s.signInLink) return 'signedOut'
  if (s.busy) return 'busy'
  return s.box ? 'ready' : 'loading'
}

export const stopTextOf = (state: PageState): string | null =>
  state === 'consent' ? GOOGLE_TEXT.consent : state === 'botCheck' ? GOOGLE_TEXT.botCheck : state === 'signedOut' ? GOOGLE_TEXT.signedOut : null

// The answer is finished once Google stopped writing and what it shows hasn't changed for `quietMs`.
export function settledSince(prev: { key: string; since: number } | null, s: PageSnapshot, now: number): { key: string; since: number } {
  const key = `${s.busy ? 1 : 0}|${s.textLen ?? 0}|${(s.pictures ?? []).map((p) => `${p.id}:${p.w}x${p.h}`).join(',')}`
  return prev && prev.key === key ? prev : { key, since: now }
}

export const QUIET_MS = { text: 1_200, picture: 1_500 } as const

export function resultText(o: { rel: string; full: string; width: number; height: number; reply: string; ms: { open: number; ready: number; firstSent: number; total: number; drawing: number } }): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  return [
    `Saved picture: ${o.rel}`,
    `Full path: ${o.full}`,
    `Size: ${o.width}×${o.height} (the full-size picture Google sent).`,
    `Time: ${secs(o.ms.total)} in all (tab open ${secs(o.ms.open)}, page ready ${secs(o.ms.ready)}, first turn sent ${secs(o.ms.firstSent)}; Google drawing the picture ${secs(o.ms.drawing)}).`,
    'Made by Google AI Mode: it carries Google’s invisible SynthID mark.',
    o.reply ? `Google’s reply: ${o.reply}` : 'Google added no words.'
  ].join('\n')
}
