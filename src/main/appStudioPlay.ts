// Uploading an App Studio bundle (AAB) to Google Play, with the Play
// Developer API (androidpublisher v3) and a service account the user set up
// and gave Evani.App (kept encrypted in its app data; never in a project).
//
//   token   a signed JWT (RS256, the service account's key) exchanged for an
//           access token with the androidpublisher scope
//   edit    edits.insert -> bundles.upload (the AAB) -> tracks.update
//           (internal: completed; production: draft, so it's rolled out in
//           Play Console) -> edits.commit
// Only appStudio.ts calls this, after the build's confirmation and a second,
// explicit one for the upload. The app must already exist in Play Console
// (the API can't create one, and the first upload of a new app is made
// there by hand). No Electron here; the tests pass a fake fetch.

import crypto from 'node:crypto'
import fs from 'node:fs'
import type { PlayTrack } from '../shared/appStudio'

export const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications'

export interface ServiceAccount {
  client_email: string
  private_key: string
  token_uri: string
  project_id?: string
}

// A Google Cloud service account key file (JSON), checked.
export function parseServiceAccount(text: string): ServiceAccount {
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('That isn’t a service account key file (it should be the JSON file Google Cloud gives you).')
  }
  if (raw?.type !== 'service_account' || typeof raw.client_email !== 'string' || typeof raw.private_key !== 'string' || !raw.private_key.includes('PRIVATE KEY')) {
    throw new Error('That JSON file isn’t a service account key (it needs "type": "service_account", a client_email and a private_key).')
  }
  const tokenUri = typeof raw.token_uri === 'string' && /^https:\/\/oauth2\.googleapis\.com\//.test(raw.token_uri) ? raw.token_uri : 'https://oauth2.googleapis.com/token'
  return { client_email: raw.client_email, private_key: raw.private_key, token_uri: tokenUri, ...(typeof raw.project_id === 'string' ? { project_id: raw.project_id } : {}) }
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

export function signedJwt(sa: ServiceAccount, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: PLAY_SCOPE, aud: sa.token_uri, iat: nowSeconds, exp: nowSeconds + 3600 }))
  const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(sa.private_key)
  return `${header}.${claims}.${b64url(signature)}`
}

type Fetch = typeof fetch

async function json(res: Response, what: string): Promise<any> {
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { raw: text }
  }
  if (!res.ok) {
    const message = body?.error?.message || body?.error_description || body?.error || text.slice(0, 300) || res.statusText
    throw new PlayError(`${what}: ${message}`, res.status)
  }
  return body
}

export class PlayError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export async function accessToken(sa: ServiceAccount, f: Fetch = fetch): Promise<string> {
  const res = await f(sa.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedJwt(sa) }).toString()
  })
  const body = await json(res, 'Signing in to Google Play')
  if (typeof body.access_token !== 'string') throw new PlayError('Signing in to Google Play: no access token came back.', 500)
  return body.access_token
}

export interface UploadInput {
  sa: ServiceAccount
  packageName: string
  aabPath: string
  track: PlayTrack
  releaseName: string
  fetch?: Fetch
  onStep?: (text: string) => void
}

export interface UploadResult {
  versionCode: number
  track: PlayTrack
  status: 'completed' | 'draft'
}

// Upload one bundle and put it on a track. Internal testing goes out to the
// testers ("completed"); production is created as a draft to roll out in Play
// Console. A draft-only app (never published) gets a draft on either track.
export async function uploadBundle(i: UploadInput): Promise<UploadResult> {
  const f = i.fetch ?? fetch
  if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(i.packageName)) throw new Error('Not an Android app id.')
  const step = (t: string) => i.onStep?.(t)
  step('Signing in to Google Play')
  const token = await accessToken(i.sa, f)
  const auth = { authorization: `Bearer ${token}` }
  const app = `${API}/${encodeURIComponent(i.packageName)}`
  step('Starting an edit')
  const edit = await json(await f(`${app}/edits`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' }), 'Starting a Play edit')
  const editId = String(edit.id)
  step('Uploading the bundle')
  const data = await fs.promises.readFile(i.aabPath)
  const uploaded = await json(
    await f(`${UPLOAD}/${encodeURIComponent(i.packageName)}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      body: data as unknown as BodyInit
    }),
    'Uploading the bundle'
  )
  const versionCode = Number(uploaded.versionCode)
  let status: UploadResult['status'] = i.track === 'internal' ? 'completed' : 'draft'
  const setTrack = async () =>
    json(
      await f(`${app}/edits/${encodeURIComponent(editId)}/tracks/${i.track}`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ track: i.track, releases: [{ name: i.releaseName.slice(0, 50), versionCodes: [String(versionCode)], status }] })
      }),
      'Putting it on the track'
    )
  step(`Putting it on the ${i.track === 'internal' ? 'internal testing' : 'production'} track`)
  try {
    await setTrack()
  } catch (e) {
    if (status === 'completed' && /draft app|status draft/i.test((e as Error).message)) {
      status = 'draft'
      await setTrack()
    } else throw e
  }
  step('Saving the release')
  await json(await f(`${app}/edits/${encodeURIComponent(editId)}:commit`, { method: 'POST', headers: auth }), 'Saving the release')
  return { versionCode, track: i.track, status }
}
