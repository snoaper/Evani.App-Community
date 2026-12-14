// The X API v2, as Share to X uses it: OAuth 2.0 (Authorization Code with
// PKCE, a loopback redirect URI caught in the sign-in window, never served),
// the signed-in account, chunked media upload
// (initialize / append / finalize / status) and creating posts.
//
// No Electron here: the base URLs and fetch are passed in, so tests run it
// against a local mock server (tests/xshare.test.mjs). The Electron side
// (tokens, the window, history) is in xShare.ts.

import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import type { XAccount, XErrorKind, XMediaKind } from '../shared/xshare'

export const X_AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize'
export const X_API_BASE = 'https://api.x.com'
export const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write']
export const CHUNK_BYTES = 4 * 1024 * 1024 // X asks for segments of 5 MB or less

type Fetch = typeof fetch

// ---- Errors ----

export class XApiError extends Error {
  kind: XErrorKind
  status: number
  resetAt?: number // ms, for rate limits

  constructor(message: string, kind: XErrorKind, status = 0, resetAt?: number) {
    super(message)
    this.name = 'XApiError'
    this.kind = kind
    this.status = status
    this.resetAt = resetAt
  }
}

// What X said, from its problem JSON ({ title, detail, errors: [{ message }] }) or OAuth error.
function detailOf(body: any): string {
  if (!body || typeof body !== 'object') return typeof body === 'string' ? body.slice(0, 300) : ''
  const parts = [body.detail, body.title, body.error_description, body.error, ...(body.errors ?? []).map((e: any) => e?.message ?? e?.detail)]
  return [...new Set(parts.filter((p) => typeof p === 'string' && p.trim()))].join(' ').slice(0, 400)
}

// Turn a failed response into a clear message for the panel.
export function apiError(status: number, headers: Headers, body: unknown, what: string): XApiError {
  const detail = detailOf(body)
  const said = detail ? ` X said: ${detail}` : ''
  if (status === 401)
    return new XApiError(`X no longer accepts Evani.App's login for your account (401). Reconnect in Settings → X.${said}`, 'auth', status)
  if (status === 403)
    return new XApiError(
      `X refused to ${what} (403). Check that your X app has "Read and write" permissions with OAuth 2.0 turned on, ` +
        `that you connected after setting that (reconnect if not), and that your API plan includes this.${said}`,
      'forbidden',
      status
    )
  if (status === 402)
    return new XApiError(`X needs payment to ${what} (402): your API plan or credits don't cover it.${said}`, 'payment', status)
  if (status === 429) {
    const reset = Number(headers.get('x-rate-limit-reset'))
    const resetAt = reset > 0 ? reset * 1000 : undefined
    const when = resetAt ? ` Try again after ${new Date(resetAt).toLocaleTimeString()}.` : ' Try again in a few minutes.'
    return new XApiError(`X's rate limit for this was reached (429).${when}${said}`, 'rate', status, resetAt)
  }
  if (status >= 500) return new XApiError(`X had a problem (${status}) when trying to ${what}. Try again shortly.${said}`, 'server', status)
  return new XApiError(`X couldn't ${what} (${status}).${said}`, 'invalid', status)
}

async function readBody(res: Response): Promise<any> {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function send(fetchFn: Fetch, url: string, init: RequestInit, what: string): Promise<{ res: Response; body: any }> {
  let res: Response
  try {
    res = await fetchFn(url, init)
  } catch (e) {
    throw new XApiError(`Couldn't reach X to ${what}: ${(e as Error).message}`, 'network')
  }
  const body = await readBody(res)
  return { res, body }
}

// ---- OAuth 2.0 with PKCE ----

const base64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest())
}

export function makePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = base64url(randomBytes(48)) // 64 characters, within 43..128
  return { verifier, challenge: pkceChallenge(verifier), state: base64url(randomBytes(24)) }
}

export function redirectUriFor(port: number): string {
  return `http://127.0.0.1:${port}/callback`
}

export function authorizeUrl(p: { clientId: string; redirectUri: string; state: string; challenge: string; scopes?: string[]; base?: string }): string {
  const url = new URL(p.base ?? X_AUTHORIZE_URL)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', p.clientId)
  url.searchParams.set('redirect_uri', p.redirectUri)
  url.searchParams.set('scope', (p.scopes ?? X_SCOPES).join(' '))
  url.searchParams.set('state', p.state)
  url.searchParams.set('code_challenge', p.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

export interface XCredentials {
  clientId: string
  clientSecret?: string // confidential apps (Web App / Automated App) only
}

export interface XTokens {
  accessToken: string
  refreshToken?: string
  expiresAt: number // ms
  scope: string
}

// Confidential apps authenticate with Basic auth; public apps (Native App)
// send client_id in the body. Sending client_id as well is allowed for both.
async function tokenRequest(fetchFn: Fetch, apiBase: string, creds: XCredentials, params: Record<string, string>, what: string): Promise<XTokens> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (creds.clientSecret) {
    const basic = Buffer.from(`${encodeURIComponent(creds.clientId)}:${encodeURIComponent(creds.clientSecret)}`).toString('base64')
    headers.Authorization = `Basic ${basic}`
  }
  const body = new URLSearchParams({ ...params, client_id: creds.clientId })
  const { res, body: json } = await send(fetchFn, `${apiBase}/2/oauth2/token`, { method: 'POST', headers, body }, what)
  if (!res.ok) {
    // The token endpoint answers 400 for a bad or expired refresh token: that means reconnect.
    if (res.status === 400 || res.status === 401) {
      const detail = detailOf(json)
      throw new XApiError(
        `X didn't accept the ${params.grant_type === 'refresh_token' ? 'saved login' : 'sign-in'} (${res.status}). ` +
          `Reconnect in Settings → X.${detail ? ` X said: ${detail}` : ''}`,
        'auth',
        res.status
      )
    }
    throw apiError(res.status, res.headers, json, what)
  }
  if (!json?.access_token) throw new XApiError(`X's token response had no access token.`, 'invalid', res.status)
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + (Number(json.expires_in) || 7200) * 1000,
    scope: json.scope ?? ''
  }
}

export function exchangeCode(p: { fetch?: Fetch; apiBase?: string; creds: XCredentials; code: string; verifier: string; redirectUri: string }): Promise<XTokens> {
  return tokenRequest(
    p.fetch ?? fetch,
    p.apiBase ?? X_API_BASE,
    p.creds,
    { grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier },
    'sign you in'
  )
}

// X rotates refresh tokens: keep the new one.
export async function refreshTokens(p: { fetch?: Fetch; apiBase?: string; creds: XCredentials; refreshToken: string }): Promise<XTokens> {
  const tokens = await tokenRequest(
    p.fetch ?? fetch,
    p.apiBase ?? X_API_BASE,
    p.creds,
    { grant_type: 'refresh_token', refresh_token: p.refreshToken },
    'refresh the login'
  )
  return { ...tokens, refreshToken: tokens.refreshToken ?? p.refreshToken }
}

export async function revokeToken(p: { fetch?: Fetch; apiBase?: string; creds: XCredentials; token: string; hint: 'access_token' | 'refresh_token' }): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (p.creds.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(p.creds.clientId)}:${encodeURIComponent(p.creds.clientSecret)}`).toString('base64')}`
  const body = new URLSearchParams({ token: p.token, token_type_hint: p.hint, client_id: p.creds.clientId })
  await send(p.fetch ?? fetch, `${p.apiBase ?? X_API_BASE}/2/oauth2/revoke`, { method: 'POST', headers, body }, 'sign out')
}

// The redirect back from X. X sends you to the redirect URI registered for
// the app (http://127.0.0.1:<port>/callback) with the code. Evani.App never
// opens that address or listens on it: the sign-in window (in the project's
// own X session, xWeb.ts authorizeInProjectWindow) stops the navigation and
// reads the code from it. Only that exact address with the state Evani.App
// started with is accepted.
export type OAuthCallback = { code: string } | { error: string; kind: 'denied' | 'failed' } | { ignored: 'state' }

// null: not the callback address (the window carries on).
export function parseOAuthCallback(url: string, redirectUri: string, state: string): OAuthCallback | null {
  let u: URL
  let r: URL
  try {
    u = new URL(url)
    r = new URL(redirectUri)
  } catch {
    return null
  }
  if (u.origin !== r.origin || u.pathname !== r.pathname) return null
  // Something else coming back (an old or forged link): not this sign-in.
  if (!state || u.searchParams.get('state') !== state) return { ignored: 'state' }
  const error = u.searchParams.get('error')
  const code = u.searchParams.get('code')
  if (error === 'access_denied') return { error: 'You cancelled the sign-in on X.', kind: 'denied' }
  if (error || !code) return { error: `X returned an error: ${error ?? 'no code'}`, kind: 'failed' }
  return { code }
}

// ---- The API, signed in ----

// Gives the current access token; `force` refreshes it first (after a 401).
export type TokenSource = (force?: boolean) => Promise<string>

export interface UploadFile {
  path: string
  size: number
  mime: string
  kind: XMediaKind
}

export interface UploadProgress {
  phase: 'upload' | 'processing'
  fraction: number
}

const CATEGORY: Record<XMediaKind, string> = { image: 'tweet_image', gif: 'tweet_gif', video: 'tweet_video' }

export function createXClient(p: { token: TokenSource; apiBase?: string; fetch?: Fetch; sleep?: (ms: number) => Promise<void>; chunkBytes?: number }) {
  const apiBase = p.apiBase ?? X_API_BASE
  const fetchFn = p.fetch ?? fetch
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const chunkBytes = p.chunkBytes ?? CHUNK_BYTES

  // One request with the user's token; a 401 refreshes the token once and retries.
  async function request(method: string, path: string, what: string, body?: { json?: unknown; form?: FormData }): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Authorization: `Bearer ${await p.token(attempt > 0)}` }
      let payload: BodyInit | undefined
      if (body?.json !== undefined) {
        headers['Content-Type'] = 'application/json'
        payload = JSON.stringify(body.json)
      } else if (body?.form) payload = body.form
      const { res, body: json } = await send(fetchFn, `${apiBase}${path}`, { method, headers, body: payload }, what)
      if (res.status === 401 && attempt === 0) continue
      if (!res.ok) throw apiError(res.status, res.headers, json, what)
      return json
    }
  }

  async function me(): Promise<Omit<XAccount, 'connectedAt' | 'checkedAt'>> {
    const json = await request('GET', '/2/users/me?user.fields=subscription_type,verified_type,verified', 'read your account')
    const u = json?.data
    if (!u?.id) throw new XApiError("X didn't return your account.", 'invalid')
    const subscription: string | undefined = u.subscription_type
    const verifiedType: string | undefined = u.verified_type
    const longVideo = /premium/i.test(subscription ?? '') || ['blue', 'business', 'government'].includes(verifiedType ?? '')
    return { id: u.id, username: u.username, name: u.name ?? u.username, subscription, verifiedType, longVideo }
  }

  // Chunked upload: initialize, append each segment, finalize, then wait while
  // X processes it (videos and GIFs). Returns the media id.
  async function uploadMedia(file: UploadFile, onProgress?: (p: UploadProgress) => void): Promise<string> {
    const what = 'upload the media'
    const init = await request('POST', '/2/media/upload/initialize', what, {
      json: { media_type: file.mime, total_bytes: file.size, media_category: CATEGORY[file.kind] }
    })
    const id: string | undefined = init?.data?.id
    if (!id) throw new XApiError("X didn't start the upload (no media id).", 'invalid')

    const handle = await fs.promises.open(file.path, 'r')
    try {
      let offset = 0
      let segment = 0
      onProgress?.({ phase: 'upload', fraction: 0 })
      while (offset < file.size) {
        const length = Math.min(chunkBytes, file.size - offset)
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        if (bytesRead !== length) throw new XApiError('The file changed while uploading.', 'invalid')
        const form = new FormData()
        form.append('segment_index', String(segment))
        form.append('media', new Blob([buffer], { type: 'application/octet-stream' }), 'blob')
        await request('POST', `/2/media/upload/${encodeURIComponent(id)}/append`, what, { form })
        offset += length
        segment++
        onProgress?.({ phase: 'upload', fraction: offset / file.size })
      }
    } finally {
      await handle.close()
    }

    const fin = await request('POST', `/2/media/upload/${encodeURIComponent(id)}/finalize`, what)
    let info = fin?.data?.processing_info
    const started = Date.now()
    while (info && (info.state === 'pending' || info.state === 'in_progress')) {
      onProgress?.({ phase: 'processing', fraction: (Number(info.progress_percent) || 0) / 100 })
      if (Date.now() - started > 20 * 60_000) throw new XApiError('X is taking too long to process the video.', 'processing')
      await sleep(Math.min(Math.max(Number(info.check_after_secs) || 1, 1), 10) * 1000)
      const status = await request('GET', `/2/media/upload?command=STATUS&media_id=${encodeURIComponent(id)}`, 'check the upload')
      info = status?.data?.processing_info
    }
    if (info?.state === 'failed') {
      const message = info.error?.message || info.error?.name || 'unknown reason'
      throw new XApiError(`X couldn't process the media: ${message}`, 'processing')
    }
    onProgress?.({ phase: 'processing', fraction: 1 })
    return id
  }

  async function createPost(input: { text: string; mediaIds?: string[]; replyTo?: string }): Promise<{ id: string; text: string }> {
    const body: Record<string, unknown> = { text: input.text }
    if (input.mediaIds?.length) body.media = { media_ids: input.mediaIds }
    if (input.replyTo) body.reply = { in_reply_to_tweet_id: input.replyTo }
    const json = await request('POST', '/2/tweets', input.replyTo ? 'post the reply' : 'post', { json: body })
    if (!json?.data?.id) throw new XApiError("X didn't return the new post's id.", 'invalid')
    return { id: json.data.id, text: json.data.text ?? input.text }
  }

  return { request, me, uploadMedia, createPost }
}

export type XClient = ReturnType<typeof createXClient>

// Upload the media, create the post, then each reply under the one before.
// A failed reply doesn't undo what's posted: it comes back as partialError.
export async function publishThread(
  client: XClient,
  input: { text: string; media: UploadFile[]; replies: string[] },
  onProgress?: (label: string, phase: 'upload' | 'processing' | 'post', fraction?: number) => void
): Promise<{ id: string; replyIds: string[]; partialError?: string }> {
  const mediaIds: string[] = []
  for (const [i, file] of input.media.entries()) {
    const n = input.media.length > 1 ? ` ${i + 1} of ${input.media.length}` : ''
    mediaIds.push(
      await client.uploadMedia(file, (p) =>
        onProgress?.(p.phase === 'upload' ? `Uploading media${n}` : `X is processing the media${n}`, p.phase, p.fraction)
      )
    )
  }
  onProgress?.('Posting', 'post')
  const main = await client.createPost({ text: input.text, mediaIds })
  const replyIds: string[] = []
  let previous = main.id
  for (const [i, text] of input.replies.entries()) {
    onProgress?.(`Posting reply ${i + 1} of ${input.replies.length}`, 'post')
    try {
      previous = (await client.createPost({ text, replyTo: previous })).id
      replyIds.push(previous)
    } catch (e) {
      return { id: main.id, replyIds, partialError: `The post is up, but reply ${i + 1} failed: ${(e as Error).message}` }
    }
  }
  return { id: main.id, replyIds }
}

export function postUrl(username: string, id: string): string {
  return `https://x.com/${username}/status/${id}`
}
