// Signing in to Microsoft (Outlook, Hotmail, Microsoft 365) and Google (Gmail)
// for the Mail tab: OAuth 2.0 authorization code with PKCE (RFC 7636), the
// browser handing the code back to a one-off page on this computer
// (http://127.0.0.1:<port>/, RFC 8252), and our own token requests with fetch.
// The sign-in key (client ID, and Google's client secret) is the user's own.
//
//   signInWithBrowser  start the one-off page, open the browser, wait for the
//                      code, swap it for tokens
//   refreshTokens      a fresh access token before each connection
//   xoauth2            the SASL string IMAP and SMTP sign in with
//
// No Electron here, so tests run it in Node with a stand-in token endpoint.

import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'

export type OAuthProvider = 'microsoft' | 'google'

export interface OAuthEndpoints {
  authorize: string
  token: string
}

export const OAUTH_SCOPES: Record<OAuthProvider, string[]> = {
  microsoft: ['offline_access', 'https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send'],
  google: ['https://mail.google.com/']
}

// The real endpoints, or a stand-in on this computer for a test copy (testBase).
export function oauthEndpoints(provider: OAuthProvider, testBase?: string): OAuthEndpoints {
  if (testBase) {
    const b = testBase.replace(/\/+$/, '')
    return { authorize: `${b}/${provider}/authorize`, token: `${b}/${provider}/token` }
  }
  return provider === 'microsoft'
    ? { authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token' }
    : { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' }
}

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export interface Pkce {
  verifier: string
  challenge: string
  state: string
}

export function makePkce(random: (n: number) => Buffer = randomBytes): Pkce {
  const verifier = b64url(random(32)) // 43 characters
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, state: b64url(random(16)) }
}

// scopes: what to ask for (default: the Mail tab's; the Live Stream tab asks for YouTube's).
export function authorizeUrl(o: { provider: OAuthProvider; ep: OAuthEndpoints; clientId: string; redirectUri: string; pkce: Pkce; loginHint?: string; scopes?: string[] }): string {
  const q = new URLSearchParams({
    client_id: o.clientId,
    response_type: 'code',
    redirect_uri: o.redirectUri,
    scope: (o.scopes?.length ? o.scopes : OAUTH_SCOPES[o.provider]).join(' '),
    state: o.pkce.state,
    code_challenge: o.pkce.challenge,
    code_challenge_method: 'S256'
  })
  if (o.loginHint) q.set('login_hint', o.loginHint)
  if (o.provider === 'google') {
    q.set('access_type', 'offline')
    q.set('prompt', 'consent')
  } else q.set('prompt', 'select_account')
  return `${o.ep.authorize}?${q.toString()}`
}

export interface TokenSet {
  accessToken: string
  refreshToken: string
  expiresAt: number // ms
}

export class OAuthError extends Error {
  kind: 'denied' | 'expired' | 'timeout' | 'config' | 'network' | 'server'
  constructor(kind: OAuthError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>

function plainTokenError(provider: OAuthProvider, body: any, status: number): OAuthError {
  const code = String(body?.error ?? '')
  const who = provider === 'microsoft' ? 'Microsoft' : 'Google'
  if (code === 'invalid_grant') return new OAuthError('expired', `${who} says the sign-in has expired or was withdrawn. Sign in again.`)
  if (code === 'invalid_client' || code === 'unauthorized_client') return new OAuthError('config', `${who} didn’t accept the sign-in key. Check the client ID${provider === 'google' ? ' and secret' : ''} in the setup steps.`)
  if (code === 'invalid_scope') return new OAuthError('config', `${who} refused the permissions Evani.App asked for. Check the app’s API permissions in the setup steps.`)
  return new OAuthError('server', `${who} couldn’t finish the sign-in (${code || `error ${status}`}).`)
}

async function tokenRequest(fetchFn: FetchLike, provider: OAuthProvider, ep: OAuthEndpoints, form: Record<string, string>, now: () => number): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  let res
  try {
    res = await fetchFn(ep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000)
    })
  } catch (e) {
    throw new OAuthError('network', `Couldn’t reach ${provider === 'microsoft' ? 'Microsoft' : 'Google'} to sign in (${(e as Error).message}).`)
  }
  let body: any = null
  try {
    body = await res.json()
  } catch {
    // not JSON
  }
  if (!res.ok || !body?.access_token) throw plainTokenError(provider, body, res.status)
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600
  return { accessToken: String(body.access_token), ...(body.refresh_token ? { refreshToken: String(body.refresh_token) } : {}), expiresAt: now() + expiresIn * 1000 }
}

export interface ClientKey {
  clientId: string
  clientSecret?: string // Google desktop clients have one
}

export async function exchangeCode(o: { fetch: FetchLike; provider: OAuthProvider; ep: OAuthEndpoints; key: ClientKey; code: string; redirectUri: string; verifier: string; now?: () => number }): Promise<TokenSet> {
  const form: Record<string, string> = { client_id: o.key.clientId, grant_type: 'authorization_code', code: o.code, redirect_uri: o.redirectUri, code_verifier: o.verifier }
  if (o.key.clientSecret) form.client_secret = o.key.clientSecret
  if (o.provider === 'microsoft') form.scope = OAUTH_SCOPES.microsoft.join(' ')
  const t = await tokenRequest(o.fetch, o.provider, o.ep, form, o.now ?? Date.now)
  if (!t.refreshToken) throw new OAuthError('config', 'The sign-in worked but gave no lasting permission (no refresh token). Try again; for Google, make sure the app is a Desktop app.')
  return { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt }
}

// A fresh access token. Microsoft may hand back a new refresh token too: keep it.
export async function refreshTokens(o: { fetch: FetchLike; provider: OAuthProvider; ep: OAuthEndpoints; key: ClientKey; refreshToken: string; now?: () => number }): Promise<TokenSet> {
  const form: Record<string, string> = { client_id: o.key.clientId, grant_type: 'refresh_token', refresh_token: o.refreshToken }
  if (o.key.clientSecret) form.client_secret = o.key.clientSecret
  if (o.provider === 'microsoft') form.scope = OAUTH_SCOPES.microsoft.join(' ')
  const t = await tokenRequest(o.fetch, o.provider, o.ep, form, o.now ?? Date.now)
  return { accessToken: t.accessToken, refreshToken: t.refreshToken ?? o.refreshToken, expiresAt: t.expiresAt }
}

// Refresh when the token has less than five minutes left.
export const needsRefresh = (t: { accessToken?: string; expiresAt?: number } | undefined, now: number, marginMs = 5 * 60_000): boolean =>
  !t?.accessToken || !t.expiresAt || t.expiresAt - marginMs <= now

export const xoauth2 = (user: string, accessToken: string): string => Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64')

// ---- The one-off page the browser comes back to ----

const DONE_PAGE = (ok: boolean, words: string) =>
  `<!doctype html><meta charset="utf-8"><title>Evani.App</title><body style="font:16px system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#222">` +
  `<h1 style="font-size:22px">${ok ? 'You’re signed in' : 'The sign-in didn’t finish'}</h1><p>${words}</p></body>`

export interface RedirectWaiter {
  redirectUri: string
  code: Promise<string>
  close: () => void
}

// Listens on 127.0.0.1 (a free port) for the browser coming back with ?code=…&state=….
// host: the name in the address the provider sends you back to. Microsoft's app page
// only takes "http://localhost" (any port) without hand-editing the app's manifest,
// so its sign-in comes back to localhost, which is this computer too.
export function listenForRedirect(state: string, timeoutMs = 5 * 60_000, host: '127.0.0.1' | 'localhost' = '127.0.0.1'): Promise<RedirectWaiter> {
  return new Promise((resolveListen, rejectListen) => {
    let settle: { resolve: (c: string) => void; reject: (e: Error) => void }
    const code = new Promise<string>((resolve, reject) => (settle = { resolve, reject }))
    code.catch(() => undefined)
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/') {
        res.writeHead(404).end()
        return
      }
      const got = url.searchParams
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      if (got.get('state') !== state) {
        res.writeHead(400).end(DONE_PAGE(false, 'This page didn’t come from the sign-in Evani.App started. Go back to Evani.App and try again.'))
        return
      }
      if (got.get('error')) {
        res.writeHead(200).end(DONE_PAGE(false, 'The sign-in was cancelled or refused. You can close this tab and go back to Evani.App.'))
        finish(new OAuthError('denied', got.get('error') === 'access_denied' ? 'The sign-in was cancelled.' : `The sign-in was refused (${got.get('error')}).`))
        return
      }
      const c = got.get('code')
      if (!c) {
        res.writeHead(400).end(DONE_PAGE(false, 'No sign-in code came back. Go back to Evani.App and try again.'))
        return
      }
      res.writeHead(200).end(DONE_PAGE(true, 'You can close this tab and go back to Evani.App.'))
      finish(null, c)
    })
    let finished = false
    const finish = (err: Error | null, c?: string) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      setTimeout(() => server.close(), 200).unref()
      if (err) settle.reject(err)
      else settle.resolve(c!)
    }
    const timer = setTimeout(() => finish(new OAuthError('timeout', 'The sign-in took too long. Try again.')), timeoutMs)
    timer.unref()
    server.on('error', (e) => rejectListen(e))
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolveListen({ redirectUri: `http://${host}:${port}/`, code, close: () => finish(new OAuthError('denied', 'The sign-in was cancelled.')) })
    })
  })
}

export async function signInWithBrowser(o: {
  provider: OAuthProvider
  ep: OAuthEndpoints
  key: ClientKey
  loginHint?: string
  scopes?: string[]
  openBrowser: (url: string) => void | Promise<void>
  fetch: FetchLike
  timeoutMs?: number
  now?: () => number
}): Promise<TokenSet> {
  if (!o.key.clientId.trim()) throw new OAuthError('config', 'Add the sign-in key (client ID) first: see “How to set this up”.')
  const pkce = makePkce()
  const waiter = await listenForRedirect(pkce.state, o.timeoutMs, o.provider === 'microsoft' ? 'localhost' : '127.0.0.1')
  try {
    await o.openBrowser(authorizeUrl({ provider: o.provider, ep: o.ep, clientId: o.key.clientId.trim(), redirectUri: waiter.redirectUri, pkce, loginHint: o.loginHint, scopes: o.scopes }))
    const code = await waiter.code
    return await exchangeCode({ fetch: o.fetch, provider: o.provider, ep: o.ep, key: o.key, code, redirectUri: waiter.redirectUri, verifier: pkce.verifier, now: o.now })
  } finally {
    waiter.close()
  }
}
