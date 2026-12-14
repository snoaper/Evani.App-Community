// Evani.Live Stream's quick connect: the owner's own Google API key, pasted on the Live Stream tab's
// YouTube card (src/renderer/src/components/LiveStreamPanel.tsx), without Electron (liveStream.ts uses
// it; tests fake `fetch`).
//
//   - The key is checked here, in the main process, with one real YouTube Data API v3 call before it
//     is kept: i18nLanguages.list (part=snippet, 1 unit of the key's project's daily 10,000). The key
//     goes in the X-Goog-Api-Key header, never in the address, so it can't be echoed back in an error.
//   - Only after Google accepts it is it kept, in the same encrypted file as the YouTube sign-in and the
//     stream key (liveStudioCore.ts createLiveSecrets: Windows' own protection, Evani.App only; never the
//     key vault, so no project, agent, MCP tool, key_list or key_get can be given it). The window gets
//     back only whether it is connected and a masked hint ("AIza…•••• 4f2c").
//   - Google's error words are cleaned of the key (and of any key=… or header echo) before they reach
//     the window or a log.
//
// What a key alone can do (Google's API reference: a key identifies the project, it signs no one in):
// public reads. Here: the live chat's messages (liveChatMessages.list), how many are watching
// (videos.list liveStreamingDetails) and the channel's subscriber count (channels.list by id), for a
// public or unlisted broadcast. Going live (liveStreams, liveBroadcasts insert/bind/transition), the
// stream key, the thumbnail, a private broadcast's reads and posting in the chat need the Google
// sign-in. Where both can read, the key goes first: it spends its own project's allowance, not the
// sign-in's.

export const YT_KEY_CHECK_URL = 'https://www.googleapis.com/youtube/v3/i18nLanguages?part=snippet&hl=en_US'
export const ENABLE_API_URL = 'https://console.cloud.google.com/apis/library/youtube.googleapis.com'
export const CREDENTIALS_URL = 'https://console.cloud.google.com/apis/credentials'

// A Google API key: "AIza" and 35 more of letters, digits, - and _ (39 in all). A little room either way.
const KEY_SHAPE = /^AIza[0-9A-Za-z_-]{30,60}$/

// The pasted text, tidied (spaces, quotes, a "key=" or "X-Goog-Api-Key:" someone copied with it).
export function cleanApiKey(raw: unknown): { key: string } | { error: string } {
  let t = typeof raw === 'string' ? raw : ''
  if (t.length > 400) return { error: 'That’s far too long to be a Google API key. Copy just the key (it starts with AIza).' }
  t = t.trim().replace(/^["'`]+|["'`]+$/g, '').trim()
  t = t.replace(/^(?:x-goog-api-key\s*:\s*|key\s*=\s*)/i, '').trim()
  if (!t) return { error: 'Paste your Google API key first.' }
  if (/^GOCSPX-/i.test(t)) return { error: 'That’s an OAuth client secret, not an API key. In Google Cloud › Credentials, make an “API key” and paste that (it starts with AIza).' }
  if (/^ya29\./.test(t) || /^1\/\//.test(t)) return { error: 'That’s a sign-in token, not an API key. Paste a Google API key (it starts with AIza).' }
  if (!KEY_SHAPE.test(t)) return { error: 'That doesn’t look like a Google API key. They start with AIza and are 39 letters and numbers: check you copied it all.' }
  return { key: t }
}

// What the window shows instead of the key: its first four and last four, never more.
export function maskApiKey(key: string | null | undefined): string | null {
  const k = typeof key === 'string' ? key : ''
  if (k.length < 12) return null
  return `${k.slice(0, 4)}…•••• ${k.slice(-4)}`
}

// Google's words with the key taken out: the key itself, and anything that looks like a key or a
// key=… / X-Goog-Api-Key echo, so no error text carries it to the window or a log.
export function redactApiKey(text: unknown, key?: string | null): string {
  let t = typeof text === 'string' ? text : String(text ?? '')
  if (key && key.length >= 8) t = t.split(key).join('[key hidden]')
  t = t.replace(/([?&](?:key|api_key)=)[^&\s"'<>]+/gi, '$1[key hidden]')
  t = t.replace(/(x-goog-api-key\s*[:=]\s*)[^\s,"'<>]+/gi, '$1[key hidden]')
  t = t.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[key hidden]')
  return t
}

export type ApiKeyProblem = 'invalid' | 'expired' | 'disabled' | 'restricted' | 'offline' | 'google'

export type ApiKeyCheck =
  | { ok: true; note?: string }
  | { ok: false; problem: ApiKeyProblem; error: string; enableUrl?: string }

// Google's error, in plain words, from the answer's JSON (errors[].reason and the newer
// details[].reason, ErrorInfo).
export function apiKeyProblemOf(status: number, json: any, key?: string | null): ApiKeyCheck {
  const err = json?.error ?? (Array.isArray(json) ? json[0]?.error : null)
  const reasons: string[] = []
  for (const e of Array.isArray(err?.errors) ? err.errors : []) if (typeof e?.reason === 'string') reasons.push(e.reason)
  let consumer = ''
  for (const d of Array.isArray(err?.details) ? err.details : []) {
    if (typeof d?.reason === 'string') reasons.push(d.reason)
    if (typeof d?.metadata?.consumer === 'string') consumer = d.metadata.consumer
  }
  if (typeof err?.status === 'string') reasons.push(err.status)
  const has = (...r: string[]) => r.some((x) => reasons.includes(x))
  const message = redactApiKey(String(err?.message ?? ''), key)
  if (has('API_KEY_EXPIRED') || /api key expired/i.test(message)) return { ok: false, problem: 'expired', error: 'That key has expired in Google Cloud. Make a new API key (Credentials › Create credentials › API key) and paste it here.' }
  if (has('API_KEY_INVALID', 'keyInvalid') || /api key not valid/i.test(message)) return { ok: false, problem: 'invalid', error: 'That key wasn’t accepted by Google: check you copied it all.' }
  if (has('SERVICE_DISABLED', 'accessNotConfigured') || /has not been used in project|is disabled/i.test(message)) {
    const project = /^projects\/([A-Za-z0-9-]{1,64})$/.exec(consumer)?.[1] ?? /in project ([A-Za-z0-9-]{1,64})\b/.exec(message)?.[1] ?? ''
    return {
      ok: false,
      problem: 'disabled',
      error: 'Google knows the key, but YouTube Data API v3 isn’t turned on for its project. Press “Turn it on”, click Enable, wait a minute, then Check & connect again.',
      enableUrl: project ? `${ENABLE_API_URL}?project=${encodeURIComponent(project)}` : ENABLE_API_URL
    }
  }
  if (has('API_KEY_SERVICE_BLOCKED')) return { ok: false, problem: 'restricted', error: 'The key is limited to other Google services. In Google Cloud › Credentials, edit the key and add “YouTube Data API v3” under API restrictions (or pick “Don’t restrict key”).' }
  if (has('API_KEY_HTTP_REFERRER_BLOCKED', 'ipRefererBlocked') || /referr?er/i.test(message)) return { ok: false, problem: 'restricted', error: 'The key only works from certain websites, so this app is blocked. In Google Cloud › Credentials, edit the key and set Application restrictions to “None” (keep the API restriction to YouTube Data API v3).' }
  if (has('API_KEY_IP_ADDRESS_BLOCKED')) return { ok: false, problem: 'restricted', error: 'The key only works from certain internet addresses, and this computer isn’t one of them. In Google Cloud › Credentials, edit the key and set Application restrictions to “None”, or add this computer’s address.' }
  if (has('API_KEY_ANDROID_APP_BLOCKED', 'API_KEY_IOS_APP_BLOCKED')) return { ok: false, problem: 'restricted', error: 'The key is limited to a phone app, so this app is blocked. In Google Cloud › Credentials, edit the key and set Application restrictions to “None”.' }
  if (has('quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'))
    // Google only counts a key it accepts: the key is good, its allowance for today is used up.
    return { ok: true, note: 'Google accepted the key, but its project’s YouTube allowance for today is used up. It resets at midnight Pacific time.' }
  if (status === 403 || has('forbidden', 'PERMISSION_DENIED')) return { ok: false, problem: 'restricted', error: 'Google accepted the key but won’t let it read YouTube. In Google Cloud › Credentials, check the key’s restrictions allow YouTube Data API v3 and no application limits apply.' }
  if (status === 400) return { ok: false, problem: 'invalid', error: 'That key wasn’t accepted by Google: check you copied it all.' }
  if (status >= 500) return { ok: false, problem: 'google', error: 'Google had a problem on its side. Try again in a moment.' }
  const m = message.replace(/<[^>]*>/g, '').trim().slice(0, 200)
  return { ok: false, problem: 'google', error: m ? `Google said: ${m}` : `Google answered with an error (${status}).` }
}

// The real check: one cheap read with the key in the header. True only when YouTube answered with data.
export async function checkApiKey(key: string, f: typeof fetch = fetch, timeoutMs = 20_000): Promise<ApiKeyCheck> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let res: Response
  try {
    res = await f(YT_KEY_CHECK_URL, { method: 'GET', headers: { 'X-Goog-Api-Key': key, Accept: 'application/json' }, signal: ctl.signal })
  } catch {
    return { ok: false, problem: 'offline', error: ctl.signal.aborted ? 'Google didn’t answer in time. Check the internet connection and try again.' : 'Couldn’t reach Google. Check the internet connection and try again.' }
  } finally {
    clearTimeout(timer)
  }
  const text = await res.text().catch(() => '')
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  if (!res.ok) return apiKeyProblemOf(res.status, json, key)
  if (!json || json.kind !== 'youtube#i18nLanguageListResponse') return { ok: false, problem: 'google', error: 'Google answered, but not the way YouTube does. Check the internet connection (a sign-in page or filter may be in the way) and try again.' }
  return { ok: true }
}

// The card's one line about the key, with or without the sign-in.
export function apiKeyStatusWords(connected: boolean, signedIn: boolean): string {
  if (!connected) return ''
  return signedIn ? 'Connected: chat and viewer counts use your key; going live uses your Google sign-in.' : 'Connected for chat and viewer counts. To go live, also sign in with Google.'
}

// "How to get your key": fixed words posted in the project's chat as Evani.App's own card (no model).
export const API_KEY_GUIDE_TITLE = 'How to get a Google API key for YouTube'
export const API_KEY_GUIDE = [
  `**${API_KEY_GUIDE_TITLE}**`,
  '',
  '1. Open Google Cloud and sign in with the Google account that owns your YouTube channel: [console.cloud.google.com](https://console.cloud.google.com/).',
  '2. Make a project: [Create a project](https://console.cloud.google.com/projectcreate). Give it any name (for example “Evani Live”) and press **Create**. Make sure it’s the project picked at the top of the page.',
  '3. Turn on YouTube: open [YouTube Data API v3 in the API library](https://console.cloud.google.com/apis/library/youtube.googleapis.com) and press **Enable**.',
  '4. Open [Credentials](https://console.cloud.google.com/apis/credentials), press **Create credentials**, then **API key**. Google shows the new key (it starts with AIza).',
  '5. Keep it safe: on that key, press **Edit API key** (or the key’s name). Under **API restrictions**, choose **Restrict key** and tick only **YouTube Data API v3**. Leave **Application restrictions** on **None**, then **Save**.',
  '6. Copy the key, go back to the Evani.live tab › More › YouTube, paste it into **Quick connect** and press **Check & connect**.',
  '',
  'The key reads the live chat and viewer counts. Going live (making the broadcast and getting the stream key) still needs the sign-in steps on the same card, under “To go live, sign in with Google”.',
  '',
  'Evani.App keeps the key encrypted on this computer for its own use only; no project or agent can be given it. Don’t paste it into a chat or share it.'
].join('\n')

// The guide card: posted in the project's chat (opened without starting a session when it isn't
// open yet), and only that: no model, no message sent. True when the card is in the chat.
export interface GuideChat {
  isOpen: (projectId: string) => boolean
  openIdle: () => Promise<void>
  post: (projectId: string, item: { kind: 'guide'; id: string; title: string; text: string }) => void
  has: (projectId: string, itemId: string) => boolean
}

export async function postApiKeyGuide(d: GuideChat, projectId: string, now = Date.now()): Promise<boolean> {
  if (!d.isOpen(projectId)) {
    try {
      await d.openIdle()
    } catch {
      return false
    }
  }
  const id = `guide-youtube-key-${now}`
  d.post(projectId, { kind: 'guide', id, title: API_KEY_GUIDE_TITLE, text: API_KEY_GUIDE })
  return d.has(projectId, id)
}
