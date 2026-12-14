// Evani.Live Stream's YouTube side, without Electron (liveStream.ts uses it; tests fake `fetch`):
// the YouTube Data API v3 calls a live stream needs, each answer checked, and Google's errors in
// plain words.
//
//   - the signed-in channel (channels.list mine);
//   - one reusable stream (liveStreams.insert, kept for next time): its RTMPS address and key;
//   - a broadcast per go-live (liveBroadcasts.insert) with the chosen delay (ultraLow, low or
//     normal), starting and ending itself when the picture starts and stops (autoStart, autoStop),
//     viewer rewind (DVR) as chosen when it is made (YouTube refuses to change it once live, so it is
//     never updated), no preview stage; bound to the stream (bind); its state (list) and an explicit end
//     (transition complete);
//   - its title and description (update) and its thumbnail (thumbnails.set);
//   - the live chat: read by polling liveChatMessages.list at the pace YouTube asks for (never
//     faster than every few seconds, to save the daily allowance), and a message sent from the tab.
//
// The access token comes from the owner's own Google sign-in (mailOAuthCore.ts, the YouTube
// scope); nothing here stores it. A client can instead carry the owner's Google API key (quick
// connect, youtubeApiKeyCore.ts), for the public reads a key can make (the chat, viewer and
// subscriber counts): it goes in the X-Goog-Api-Key header, never in the address. Our own code,
// from Google's published API reference.

import { redactApiKey } from './youtubeApiKeyCore'
import type { ChatItem } from '../shared/liveChatEvents'
import { healthIssuesOf, type HealthIssue } from '../shared/liveQuality'

export const YT_SCOPE = 'https://www.googleapis.com/auth/youtube'
export const YT_API = 'https://www.googleapis.com/youtube/v3'
export const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3'

export type YtLatency = 'ultraLow' | 'low' | 'normal'
export type YtPrivacy = 'private' | 'unlisted' | 'public'

export interface YtClient {
  token?: () => Promise<string> // a fresh access token (refreshed by the caller when needed)
  apiKey?: () => string | null // or the owner's Google API key (public reads only)
  fetch?: typeof fetch
}

// Whether this client reads with an API key (not the sign-in).
export const usesApiKey = (c: YtClient | null | undefined): boolean => !!c?.apiKey

// A refusal that means the API key can't read this (a private broadcast, a key Google stopped
// accepting): the sign-in reads it instead, when there is one.
export const keyCantRead = (e: unknown): boolean => e instanceof YtError && [400, 401, 403, 404].includes(e.status)

// The credential, as a header: the key when the client carries one, else the sign-in's token. A
// problem's words never include the key.
async function authHeaders(c: YtClient): Promise<Record<string, string>> {
  if (c.apiKey) {
    const key = c.apiKey()
    if (!key) throw new YtError('No Google API key is connected.', 401, 'noApiKey')
    return { 'X-Goog-Api-Key': key }
  }
  if (!c.token) throw new YtError('Sign in to YouTube first (under More › YouTube in the Evani.live tab).', 401, 'authError')
  return { Authorization: `Bearer ${await c.token()}` }
}

export class YtError extends Error {
  status: number
  reason: string
  constructor(message: string, status: number, reason: string) {
    super(message)
    this.status = status
    this.reason = reason
  }
}

// Google's error reasons, in plain words for the owner (and the AI).
// `byKey`: the call used the Google API key (not the sign-in), so a refusal is about the key.
export function ytProblem(status: number, reason: string, message = '', byKey = false): string {
  const r = String(reason || '')
  message = redactApiKey(message)
  if (byKey) {
    if (r === 'quotaExceeded' || r === 'dailyLimitExceeded' || r === 'rateLimitExceeded') return 'Your Google API key’s daily YouTube allowance is used up. It resets at midnight Pacific time.'
    if (r === 'keyInvalid' || r === 'keyExpired' || /api key (not valid|expired)/i.test(message)) return 'Google no longer accepts the saved API key. Paste a new one under More › YouTube › Quick connect.'
    if (r === 'accessNotConfigured' || /has not been used in project|is disabled/i.test(message)) return 'YouTube Data API v3 is turned off for your API key’s project. Turn it on in Google Cloud, then try again.'
    if (status === 401 || status === 403) return 'Your Google API key can’t read that (it reads public and unlisted broadcasts only). Sign in with Google for the rest.'
  }
  if (r === 'quotaExceeded' || r === 'rateLimitExceeded' || r === 'userRateLimitExceeded') return 'YouTube’s daily allowance for this sign-in is used up. It resets at midnight Pacific time.'
  if (r === 'liveStreamingNotEnabled' || /live streaming is not enabled/i.test(message)) return 'This YouTube channel can’t stream yet. Turn on live streaming in YouTube Studio (it can take up to 24 hours the first time).'
  // YouTube sends these with a 403 too: the specific reason first, then the general one.
  if (r === 'invalidLatencyPreferenceOptions') return 'YouTube wouldn’t take that delay setting for this broadcast.'
  if (r === 'redundantTransition') return 'The broadcast is already in that state.'
  if (r === 'invalidTransition') return 'YouTube isn’t ready for that step yet (the picture may not have reached it).'
  if (r === 'liveChatDisabled' || r === 'liveChatEnded') return 'The live chat is off or has ended for this broadcast.'
  if (r === 'mediaBodyRequired' || r === 'uploadLimitExceeded') return 'YouTube wouldn’t take that thumbnail. Use a JPEG or PNG up to 2 MB.'
  if (r === 'insufficientPermissions' || r === 'forbidden' || status === 403) return 'YouTube said no to that. Sign in to YouTube again from the Evani.live tab and allow everything it asks.'
  if (status === 401 || r === 'authError' || r === 'invalidCredentials') return 'The YouTube sign-in has run out. Sign in again from the Evani.live tab.'
  if (status === 404 || r === 'liveBroadcastNotFound' || r === 'liveStreamNotFound' || r === 'videoNotFound') return 'YouTube couldn’t find that broadcast any more.'
  if (status >= 500) return 'YouTube had a problem on its side. Try again in a moment.'
  const m = String(message || '').replace(/<[^>]*>/g, '').trim()
  return m ? `YouTube said: ${m.slice(0, 200)}` : `YouTube answered with an error (${status}).`
}

async function call(c: YtClient, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, raw?: { data: Uint8Array; type: string }): Promise<any> {
  const f = c.fetch ?? fetch
  const headers: Record<string, string> = { ...(await authHeaders(c)), Accept: 'application/json' }
  let payload: BodyInit | undefined
  if (raw) {
    headers['Content-Type'] = raw.type
    payload = raw.data as unknown as BodyInit
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8'
    payload = JSON.stringify(body)
  }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 30_000)
  let res: Response
  try {
    res = await f(url, { method, headers, body: payload, signal: ctl.signal })
  } catch (e) {
    throw new YtError(ctl.signal.aborted ? 'YouTube didn’t answer in time.' : 'Couldn’t reach YouTube. Check the internet connection.', 0, 'network')
  } finally {
    clearTimeout(timer)
  }
  const text = await res.text().catch(() => '')
  let json: any = null
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = null
  }
  if (!res.ok) {
    const err = json?.error
    const reason = String(err?.errors?.[0]?.reason ?? err?.status ?? '')
    throw new YtError(ytProblem(res.status, reason, String(err?.message ?? ''), usesApiKey(c)), res.status, reason)
  }
  if (json === null) throw new YtError('YouTube sent an answer Evani.App couldn’t read.', res.status, 'badJson')
  return json
}

const q = (params: Record<string, string | number | boolean | undefined>): string =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')

const ID = /^[A-Za-z0-9_-]{1,128}$/
const checkId = (id: string, what: string): string => {
  if (!ID.test(String(id ?? ''))) throw new YtError(`That isn’t a YouTube ${what}.`, 0, 'badId')
  return id
}
const s = (v: unknown, max = 500): string => (typeof v === 'string' ? v.slice(0, max) : '')

// ---- The channel ----

export interface YtChannel {
  id: string
  title: string
}

export async function myChannel(c: YtClient): Promise<YtChannel | null> {
  const r = await call(c, 'GET', `${YT_API}/channels?${q({ part: 'snippet', mine: true })}`)
  const item = Array.isArray(r?.items) ? r.items[0] : null
  if (!item || !ID.test(s(item.id))) return null
  return { id: s(item.id), title: s(item.snippet?.title, 200) || 'Your channel' }
}

// ---- Numbers for the stream's banner (src/main/liveBannerDataCore.ts) ----
//
// One unit each from the daily 10,000 (channels.list, videos.list); the banner asks about every
// 5 minutes. The sign-in's scope (youtube) covers reading them.

// The channel's subscribers: YouTube rounds the count to three figures, and a channel can hide it
// (hiddenSubscriberCount), when there is no number at all.
// With an API key the channel is asked for by its id (a key has no "mine").
export async function channelSubscribers(c: YtClient, channelId?: string | null): Promise<{ subscribers: number | null; hidden: boolean }> {
  const who = channelId ? { id: checkId(channelId, 'channel') } : { mine: true }
  if (usesApiKey(c) && !channelId) throw new YtError('The API key needs the channel’s id: sign in with Google once.', 0, 'noChannelId')
  const r = await call(c, 'GET', `${YT_API}/channels?${q({ part: 'statistics', ...who })}`)
  const st = Array.isArray(r?.items) ? r.items[0]?.statistics : null
  if (!st) return { subscribers: null, hidden: false }
  if (st.hiddenSubscriberCount === true) return { subscribers: null, hidden: true }
  const n = Number(st.subscriberCount)
  return { subscribers: Number.isSafeInteger(n) && n >= 0 ? n : null, hidden: false }
}

// How many are watching a live broadcast now (its video id is the broadcast's id). Null when
// YouTube doesn't say (not live yet, ended, or the count is hidden).
export async function liveViewers(c: YtClient, videoId: string): Promise<number | null> {
  const r = await call(c, 'GET', `${YT_API}/videos?${q({ part: 'liveStreamingDetails', id: checkId(videoId, 'video') })}`)
  const d = Array.isArray(r?.items) ? r.items[0]?.liveStreamingDetails : null
  const n = Number(d?.concurrentViewers)
  return d && d.concurrentViewers !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null
}

// ---- The stream (where the picture goes) ----

export interface YtStream {
  id: string
  ingestUrl: string // rtmps://…/live2/<key>: the address and key together (a secret)
  health: string | null // good, ok, bad, noData
  issues: HealthIssue[] // status.healthStatus.configurationIssues, in plain words (liveQuality.ts)
  status: string | null // active, inactive, ready, …
}

const RTMPS = /^rtmps:\/\/[a-z0-9.-]+\.(youtube\.com|google\.com)(:\d+)?\/[A-Za-z0-9/_-]*$/i
const KEY = /^[A-Za-z0-9_-]{4,128}$/

// The send address: YouTube's secure address and the stream's key.
export function ingestUrlOf(raw: any): string | null {
  const addr = s(raw?.cdn?.ingestionInfo?.rtmpsIngestionAddress, 300).replace(/\/+$/, '')
  const key = s(raw?.cdn?.ingestionInfo?.streamName, 200)
  if (!RTMPS.test(addr) || !KEY.test(key)) return null
  return `${addr}/${key}`
}

function streamOf(raw: any): YtStream | null {
  const id = s(raw?.id, 128)
  const url = ingestUrlOf(raw)
  if (!ID.test(id) || !url) return null
  return { id, ingestUrl: url, health: s(raw?.status?.healthStatus?.status, 40) || null, issues: healthIssuesOf(raw?.status?.healthStatus?.configurationIssues), status: s(raw?.status?.streamStatus, 40) || null }
}

// A stream that can be used again for every broadcast: its key stays the same.
export async function createStream(c: YtClient, title = 'Evani.Live Stream'): Promise<YtStream> {
  const r = await call(c, 'POST', `${YT_API}/liveStreams?${q({ part: 'snippet,cdn,contentDetails,status' })}`, {
    snippet: { title: s(title, 100) || 'Evani.Live Stream' },
    cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
    contentDetails: { isReusable: true }
  })
  const st = streamOf(r)
  if (!st) throw new YtError('YouTube made the stream but didn’t send its address.', 0, 'badStream')
  return st
}

export async function getStream(c: YtClient, id: string): Promise<YtStream | null> {
  const r = await call(c, 'GET', `${YT_API}/liveStreams?${q({ part: 'cdn,status', id: checkId(id, 'stream') })}`)
  const item = Array.isArray(r?.items) ? r.items[0] : null
  return item ? streamOf(item) : null
}

// ---- The broadcast (what viewers see) ----

export interface BroadcastPlan {
  title: string
  description: string
  privacy: YtPrivacy
  latency: YtLatency
  dvr?: boolean // viewers can rewind: on unless false (written once, when the broadcast is made)
  madeForKids?: boolean // YouTube's audience setting (Project Setup › Audience): not made for kids unless true
  record?: boolean // keep the replay on YouTube: on unless false (Project Setup › Playback)
  startAt?: Date
}

// The broadcast's settings: it starts when the picture arrives and ends when it stops, viewer rewind
// (DVR) on unless the owner turned it off, recorded from the start, no preview stage, captions off.
// DVR can only be chosen here: YouTube refuses to change it on a broadcast that is testing or live.
export function broadcastBody(p: BroadcastPlan): any {
  return {
    snippet: { title: s(p.title, 100) || 'Live', description: s(p.description, 5000), scheduledStartTime: (p.startAt ?? new Date()).toISOString() },
    status: { privacyStatus: p.privacy, selfDeclaredMadeForKids: p.madeForKids === true },
    contentDetails: {
      enableAutoStart: true,
      enableAutoStop: true,
      enableDvr: p.dvr !== false,
      recordFromStart: p.record !== false,
      latencyPreference: p.latency,
      enableClosedCaptions: false,
      monitorStream: { enableMonitorStream: false }
    }
  }
}

export interface YtBroadcast {
  id: string
  title: string
  description: string
  life: string // created, ready, testing, live, complete, revoked, …
  privacy: string
  liveChatId: string | null
  scheduledStart: string | null
  boundStreamId: string | null
  dvr: boolean | null // what YouTube has for viewer rewind (null: it didn't say)
}

function broadcastOf(raw: any): YtBroadcast | null {
  const id = s(raw?.id, 128)
  if (!ID.test(id)) return null
  const chat = s(raw?.snippet?.liveChatId, 200)
  return {
    id,
    title: s(raw?.snippet?.title, 200),
    description: s(raw?.snippet?.description, 6000),
    life: s(raw?.status?.lifeCycleStatus, 40),
    privacy: s(raw?.status?.privacyStatus, 20),
    liveChatId: /^[A-Za-z0-9_.-]{4,200}$/.test(chat) ? chat : null,
    scheduledStart: s(raw?.snippet?.scheduledStartTime, 40) || null,
    boundStreamId: s(raw?.contentDetails?.boundStreamId, 128) || null,
    dvr: typeof raw?.contentDetails?.enableDvr === 'boolean' ? raw.contentDetails.enableDvr : null
  }
}

export async function createBroadcast(c: YtClient, p: BroadcastPlan): Promise<YtBroadcast> {
  const r = await call(c, 'POST', `${YT_API}/liveBroadcasts?${q({ part: 'snippet,status,contentDetails' })}`, broadcastBody(p))
  const b = broadcastOf(r)
  if (!b) throw new YtError('YouTube made the broadcast but didn’t say which one.', 0, 'badBroadcast')
  return b
}

export async function bindBroadcast(c: YtClient, broadcastId: string, streamId: string): Promise<YtBroadcast> {
  const r = await call(c, 'POST', `${YT_API}/liveBroadcasts/bind?${q({ id: checkId(broadcastId, 'broadcast'), streamId: checkId(streamId, 'stream'), part: 'id,snippet,status,contentDetails' })}`)
  const b = broadcastOf(r)
  if (!b) throw new YtError('YouTube didn’t confirm the broadcast and the stream were joined.', 0, 'badBind')
  return b
}

export async function getBroadcast(c: YtClient, id: string): Promise<YtBroadcast | null> {
  const r = await call(c, 'GET', `${YT_API}/liveBroadcasts?${q({ part: 'snippet,status,contentDetails', id: checkId(id, 'broadcast') })}`)
  const item = Array.isArray(r?.items) ? r.items[0] : null
  return item ? broadcastOf(item) : null
}

export async function transitionBroadcast(c: YtClient, id: string, to: 'testing' | 'live' | 'complete'): Promise<YtBroadcast | null> {
  const r = await call(c, 'POST', `${YT_API}/liveBroadcasts/transition?${q({ broadcastStatus: to, id: checkId(id, 'broadcast'), part: 'snippet,status,contentDetails' })}`)
  return broadcastOf(r)
}

// A broadcast that never started (only "Upcoming" on the channel), removed after a failed or stopped start.
export async function deleteBroadcast(c: YtClient, id: string): Promise<void> {
  await call(c, 'DELETE', `${YT_API}/liveBroadcasts?${q({ id: checkId(id, 'broadcast') })}`)
}

// Signing out also cancels the sign-in with Google (best effort: false when Google couldn't be told).
export const GOOGLE_REVOKE = 'https://oauth2.googleapis.com/revoke'
export async function revokeSignIn(token: string, f: typeof fetch = fetch): Promise<boolean> {
  if (!token) return false
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 15_000)
  try {
    const res = await f(GOOGLE_REVOKE, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}`, signal: ctl.signal })
    // 400 invalid_token: Google has already forgotten it.
    return res.ok || res.status === 400
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

// A new title or description: YouTube wants the whole snippet back, so the start time it has is kept.
export async function updateBroadcastText(c: YtClient, current: YtBroadcast, change: { title?: string; description?: string }): Promise<YtBroadcast> {
  const title = change.title !== undefined ? s(change.title, 100) : current.title
  const description = change.description !== undefined ? s(change.description, 5000) : current.description
  const r = await call(c, 'PUT', `${YT_API}/liveBroadcasts?${q({ part: 'snippet' })}`, {
    id: checkId(current.id, 'broadcast'),
    snippet: { title: title || 'Live', description, scheduledStartTime: current.scheduledStart || new Date().toISOString() }
  })
  return broadcastOf(r) ?? { ...current, title, description }
}

// Who can watch, changed on a broadcast (live or not): YouTube wants the status part's changeable
// fields back, so "made for kids" stays the no it was made with.
export async function updateBroadcastPrivacy(c: YtClient, current: YtBroadcast, privacy: YtPrivacy): Promise<YtBroadcast> {
  if (!['private', 'unlisted', 'public'].includes(privacy)) throw new YtError('That isn’t a YouTube privacy setting.', 0, 'badPrivacy')
  const r = await call(c, 'PUT', `${YT_API}/liveBroadcasts?${q({ part: 'status' })}`, {
    id: checkId(current.id, 'broadcast'),
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: false }
  })
  const b = broadcastOf(r)
  return b ? { ...current, privacy: b.privacy || privacy } : { ...current, privacy }
}

// The broadcast's picture before anyone presses play.
export function imageType(data: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  return null
}

export async function setThumbnail(c: YtClient, videoId: string, data: Uint8Array): Promise<void> {
  const type = imageType(data)
  if (!type) throw new YtError('The thumbnail must be a JPEG or PNG picture.', 0, 'badImage')
  if (data.length > 2 * 1024 * 1024) throw new YtError('The thumbnail is bigger than YouTube’s 2 MB limit.', 0, 'tooBig')
  await call(c, 'POST', `${YT_UPLOAD}/thumbnails/set?${q({ videoId: checkId(videoId, 'video'), uploadType: 'media' })}`, undefined, { data, type })
}

export const watchUrl = (id: string): string => `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`
export const studioUrl = (id: string): string => `https://studio.youtube.com/video/${encodeURIComponent(id)}/livestreaming`

// ---- Live chat ----

export interface YtChatMessage {
  id: string
  author: string
  text: string
  at: number
  owner: boolean // the channel's own message
  authorId?: string // the writer's channel id (what a time-out or ban names)
  role?: 'owner' | 'mod' | 'member' | 'viewer'
}

// A YouTube poll in the chat (a pollEvent message): its question, answers and, when YouTube sends them, the votes.
export interface YtChatPoll {
  id: string
  question: string
  options: { text: string; votes: number | null }[]
  active: boolean
  at: number
}

export function pollOfItem(it: any): YtChatPoll | null {
  if (typeKey(s(it?.snippet?.type, 60)) !== 'pollevent') return null
  const id = s(it?.id, 200)
  const d = it?.snippet?.pollDetails ?? {}
  const md = d.metadata ?? {}
  if (!id) return null
  const options = (Array.isArray(md.options) ? md.options : []).slice(0, 5).map((o: any) => {
    const n = Number(o?.tally)
    return { text: clean(s(o?.optionText, 200), 35), votes: o?.tally !== undefined && Number.isFinite(n) ? n : null }
  })
  const at = Date.parse(s(it?.snippet?.publishedAt, 40))
  return { id, question: clean(s(md.questionText, 300), 100), options, active: s(d.status, 20).toLowerCase() !== 'closed', at: Number.isFinite(at) ? at : Date.now() }
}

export interface YtChatPage {
  messages: YtChatMessage[]
  // The same page for interactive banners (src/main/liveChatBannerCore.ts hashes the ids before a
  // banner sees anything): chat and Super Chats, memberships, deletions and bans, with the author's
  // role. Read from the page above: no extra call.
  items: ChatItem[]
  polls?: YtChatPoll[] // YouTube polls started or closed on this page
  next: string | null
  waitMs: number // when to ask again
  ended: boolean
}

// The list call writes types as "textMessageEvent"; the stream may write "TEXT_MESSAGE_EVENT".
const typeKey = (t: string) => t.replace(/_/g, '').toLowerCase()
const ITEM_TYPE: Record<string, ChatItem['type']> = {
  textmessageevent: 'chat',
  superchatevent: 'superchat',
  superstickerevent: 'superchat',
  newsponsorevent: 'member',
  membermilestonechatevent: 'member',
  membershipgiftingevent: 'member',
  messagedeletedevent: 'delete',
  tombstone: 'delete',
  userbannedevent: 'ban'
}

// One chat page item as a ChatItem (null: a kind banners don't get, or a broken one).
export function chatItemOf(it: any): ChatItem | null {
  const key = typeKey(s(it?.snippet?.type, 60))
  const type = ITEM_TYPE[key]
  const id = s(it?.id, 200)
  if (!type || !id) return null
  const a = it?.authorDetails ?? {}
  const sn = it?.snippet ?? {}
  const at = Date.parse(s(sn.publishedAt, 40))
  const role: ChatItem['role'] = a.isChatOwner === true ? 'owner' : a.isChatModerator === true ? 'mod' : 'viewer'
  const base: ChatItem = { platform: 'youtube', type, id, authorId: s(a.channelId, 120) || s(sn.authorChannelId, 120), name: clean(s(a.displayName, 120), 80), text: '', role, ts: Number.isFinite(at) ? at : Date.now() }
  if (type === 'chat') base.text = clean(s(sn.textMessageDetails?.messageText, 1000) || s(sn.displayMessage, 1000), 500)
  else if (type === 'superchat') {
    const d = sn.superChatDetails ?? sn.superStickerDetails ?? {}
    base.text = clean(s(d.userComment, 1000) || s(d.superStickerMetadata?.altText, 200), 500)
    base.amount = clean(s(d.amountDisplayString, 40), 24)
  } else if (type === 'member') base.text = clean(s(sn.memberMilestoneChatDetails?.userComment, 1000), 500)
  else if (type === 'delete') base.targetId = key === 'tombstone' ? id : s(sn.messageDeletedDetails?.deletedMessageId, 200)
  else if (type === 'ban') {
    base.bannedId = s(sn.userBannedDetails?.bannedUserDetails?.channelId, 120)
    base.bannedName = clean(s(sn.userBannedDetails?.bannedUserDetails?.displayName, 120), 80)
    if (!base.bannedId) return null
  }
  if (type === 'delete' && !base.targetId) return null
  if (type === 'chat' && !base.text) return null
  return base
}

const clean = (t: string, max: number) => [...t.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('')

// The pace: what YouTube asks for, but never faster than every 6 s, and slower (up to 15 s) while
// nobody writes, so a long stream stays inside the daily allowance.
export function chatWaitMs(askedMs: number, quietPolls: number): number {
  const asked = Number.isFinite(askedMs) && askedMs > 0 ? askedMs : 6000
  const quiet = Math.min(15_000, 6000 + Math.max(0, quietPolls) * 1500)
  return Math.round(Math.min(60_000, Math.max(asked, quiet)))
}

export function chatPageOf(raw: any, quietPolls = 0): YtChatPage {
  const messages: YtChatMessage[] = []
  const items: ChatItem[] = []
  const polls: YtChatPoll[] = []
  for (const it of Array.isArray(raw?.items) ? raw.items : []) {
    const item = chatItemOf(it)
    if (item) items.push(item)
    const poll = pollOfItem(it)
    if (poll) polls.push(poll)
    const type = typeKey(s(it?.snippet?.type, 60))
    if (type && type !== 'textmessageevent' && type !== 'superchatevent') continue
    const id = s(it?.id, 200)
    const text = clean(s(it?.snippet?.displayMessage, 1000) || s(it?.snippet?.textMessageDetails?.messageText, 1000), 500)
    if (!id || !text) continue
    const at = Date.parse(s(it?.snippet?.publishedAt, 40))
    const a = it?.authorDetails ?? {}
    const authorId = s(a.channelId, 120) || s(it?.snippet?.authorChannelId, 120)
    const role: YtChatMessage['role'] = a.isChatOwner === true ? 'owner' : a.isChatModerator === true ? 'mod' : a.isChatSponsor === true ? 'member' : 'viewer'
    messages.push({ id, author: clean(s(a.displayName, 120), 80) || 'Someone', text, at: Number.isFinite(at) ? at : Date.now(), owner: a.isChatOwner === true, ...(authorId && /^[A-Za-z0-9_-]{4,120}$/.test(authorId) ? { authorId } : {}), role })
  }
  const ended = Boolean(raw?.offlineAt)
  return { messages, items, ...(polls.length ? { polls } : {}), next: s(raw?.nextPageToken, 400) || null, waitMs: chatWaitMs(Number(raw?.pollingIntervalMillis), messages.length ? 0 : quietPolls), ended }
}

export async function readChat(c: YtClient, liveChatId: string, pageToken: string | null, quietPolls = 0): Promise<YtChatPage> {
  if (!/^[A-Za-z0-9_.-]{4,200}$/.test(liveChatId)) throw new YtError('That isn’t a YouTube live chat.', 0, 'badId')
  const r = await call(c, 'GET', `${YT_API}/liveChat/messages?${q({ liveChatId, part: 'snippet,authorDetails', maxResults: 200, pageToken: pageToken ?? undefined })}`)
  return chatPageOf(r, quietPolls)
}

// ---- Live chat as it happens (liveChatMessages.streamList) ----
//
// The same request over the web: GET youtube.googleapis.com/youtube/v3/liveChat/messages/stream
// (in Google's published API description, youtube.v3.liveChat.messages.stream). The answer is a JSON
// array sent a piece at a time: "[{…page…}\n,{…page…}\n…]", each element one chat page (the
// liveChatMessages.list shape), the connection held open while the broadcast runs. An error comes
// as "[{"error": {…}}]". When it closes, ask again from the last nextPageToken; if it can't be used
// at all, readChat polling takes over (liveStream.ts).

export const YT_STREAM_API = 'https://youtube.googleapis.com/youtube/v3'

// Splits a streamed JSON array into its elements as they arrive (objects and arrays only).
export function createJsonArrayReader(onItem: (value: unknown) => void) {
  let opened = false
  let closed = false
  let depth = 0
  let inString = false
  let escaped = false
  let buf = ''
  const MAX = 8 * 1024 * 1024 // one page is far smaller; anything bigger is dropped
  return {
    feed(chunk: string): void {
      for (const ch of String(chunk ?? '')) {
        if (closed) return
        if (!opened) {
          if (ch === '[') opened = true
          continue
        }
        if (depth === 0) {
          if (ch === ']') {
            closed = true
            return
          }
          if (ch !== '{' && ch !== '[') continue // spaces and commas between elements
        }
        buf += ch
        if (buf.length > MAX) {
          buf = ''
          depth = 0
          inString = false
          escaped = false
          continue
        }
        if (inString) {
          if (escaped) escaped = false
          else if (ch === '\\') escaped = true
          else if (ch === '"') inString = false
          continue
        }
        if (ch === '"') inString = true
        else if (ch === '{' || ch === '[') depth++
        else if (ch === '}' || ch === ']') {
          depth--
          if (depth === 0) {
            const text = buf
            buf = ''
            let value: unknown
            try {
              value = JSON.parse(text)
            } catch {
              continue
            }
            onItem(value)
          }
        }
      }
    },
    get done(): boolean {
      return closed
    }
  }
}

export const chatStreamUrl = (liveChatId: string, pageToken: string | null): string =>
  `${YT_STREAM_API}/liveChat/messages/stream?${q({ liveChatId, pageToken: pageToken ?? undefined })}&part=snippet&part=authorDetails`

// Reads the chat as it is written until YouTube closes the connection (or `signal` stops it). Each
// page goes to onPage as it arrives. Answers where to carry on from, and whether the chat has ended.
export async function streamChat(c: YtClient, liveChatId: string, pageToken: string | null, onPage: (p: YtChatPage) => void, signal?: AbortSignal): Promise<{ next: string | null; ended: boolean; pages: number }> {
  if (!/^[A-Za-z0-9_.-]{4,200}$/.test(liveChatId)) throw new YtError('That isn’t a YouTube live chat.', 0, 'badId')
  const f = c.fetch ?? fetch
  const auth = await authHeaders(c)
  let res: Response
  try {
    res = await f(chatStreamUrl(liveChatId, pageToken), { method: 'GET', headers: { ...auth, Accept: 'application/json' }, signal })
  } catch {
    if (signal?.aborted) return { next: pageToken, ended: false, pages: 0 }
    throw new YtError('Couldn’t reach YouTube. Check the internet connection.', 0, 'network')
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let j: any = null
    try {
      j = JSON.parse(text)
    } catch {
      j = null
    }
    const err = (Array.isArray(j) ? j[0] : j)?.error
    const reason = String(err?.errors?.[0]?.reason ?? err?.status ?? '')
    throw new YtError(ytProblem(res.status, reason, String(err?.message ?? ''), usesApiKey(c)), res.status, reason)
  }
  let next = pageToken
  let ended = false
  let pages = 0
  let problem: YtError | null = null
  const reader = createJsonArrayReader((item: any) => {
    if (item?.error) {
      const reason = String(item.error?.errors?.[0]?.reason ?? item.error?.status ?? '')
      problem ??= new YtError(ytProblem(Number(item.error?.code) || 0, reason, String(item.error?.message ?? ''), usesApiKey(c)), Number(item.error?.code) || 0, reason)
      return
    }
    const page = chatPageOf(item)
    pages++
    if (page.next) next = page.next
    if (page.ended) ended = true
    onPage(page)
  })
  const decoder = new TextDecoder()
  const body = res.body as ReadableStream<Uint8Array> | null
  if (!body) reader.feed(await res.text().catch(() => ''))
  else {
    const r = body.getReader()
    try {
      for (;;) {
        const { value, done } = await r.read()
        if (done) break
        if (value) reader.feed(decoder.decode(value, { stream: true }))
        if (problem || reader.done) break
      }
    } catch {
      // The connection dropped (or was stopped): carry on from the last page next time.
    } finally {
      r.cancel().catch(() => undefined)
    }
  }
  if (problem) throw problem
  return { next, ended, pages }
}

export const CHAT_MAX = 200

export async function sendChat(c: YtClient, liveChatId: string, text: string): Promise<void> {
  const t = clean(String(text ?? ''), CHAT_MAX)
  if (!t) throw new YtError('There’s nothing to send.', 0, 'empty')
  if (!/^[A-Za-z0-9_.-]{4,200}$/.test(liveChatId)) throw new YtError('That isn’t a YouTube live chat.', 0, 'badId')
  await call(c, 'POST', `${YT_API}/liveChat/messages?${q({ part: 'snippet' })}`, { snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: t } } })
}

// ---- Moderation (the chat's owner or a moderator: liveChatMessages.delete, liveChatBans.insert) ----

const CHAT_ID = /^[A-Za-z0-9_.-]{4,200}$/

export async function deleteChatMessage(c: YtClient, messageId: string): Promise<void> {
  if (!/^[A-Za-z0-9_.=-]{4,200}$/.test(String(messageId ?? ''))) throw new YtError('That isn’t a chat message.', 0, 'badId')
  await call(c, 'DELETE', `${YT_API}/liveChat/messages?${q({ id: messageId })}`)
}

/** A time-out (seconds) or, with seconds null, a ban for good from this channel's chats. */
export async function banFromChat(c: YtClient, liveChatId: string, channelId: string, seconds: number | null): Promise<void> {
  if (!CHAT_ID.test(liveChatId)) throw new YtError('That isn’t a YouTube live chat.', 0, 'badId')
  checkId(channelId, 'channel')
  const snippet: Record<string, unknown> = { liveChatId, type: seconds ? 'temporary' : 'permanent', bannedUserDetails: { channelId } }
  if (seconds) snippet.banDurationSeconds = Math.max(10, Math.min(86_400, Math.round(seconds)))
  await call(c, 'POST', `${YT_API}/liveChat/bans?${q({ part: 'snippet' })}`, { snippet })
}

// ---- Polls (liveChatMessages.insert with a pollEvent; liveChatMessages.transition closes it) ----

export async function startChatPoll(c: YtClient, liveChatId: string, question: string, options: readonly string[]): Promise<YtChatPoll> {
  if (!CHAT_ID.test(liveChatId)) throw new YtError('That isn’t a YouTube live chat.', 0, 'badId')
  const qt = clean(String(question ?? ''), 100)
  const opts = options.map((o) => clean(String(o ?? ''), 35)).filter(Boolean).slice(0, 5)
  if (!qt || opts.length < 2) throw new YtError('A poll needs a question and at least two answers.', 0, 'badPoll')
  const r = await call(c, 'POST', `${YT_API}/liveChat/messages?${q({ part: 'snippet' })}`, {
    snippet: { liveChatId, type: 'pollEvent', pollDetails: { metadata: { questionText: qt, options: opts.map((optionText) => ({ optionText })) } } }
  })
  return pollOfItem(r) ?? { id: s(r?.id, 200), question: qt, options: opts.map((text) => ({ text, votes: null })), active: true, at: Date.now() }
}

export async function endChatPoll(c: YtClient, pollMessageId: string): Promise<void> {
  if (!/^[A-Za-z0-9_.=-]{4,200}$/.test(String(pollMessageId ?? ''))) throw new YtError('That isn’t a poll.', 0, 'badId')
  await call(c, 'POST', `${YT_API}/liveChat/messages/transition?${q({ id: pollMessageId, status: 'closed', part: 'snippet' })}`)
}

// ---- Scheduled broadcasts and the video's category and tags ----

/** The channel's upcoming broadcasts (made in YouTube Studio or scheduled from the planner), soonest first. */
export async function upcomingBroadcasts(c: YtClient): Promise<YtBroadcast[]> {
  const r = await call(c, 'GET', `${YT_API}/liveBroadcasts?${q({ part: 'snippet,status,contentDetails', broadcastStatus: 'upcoming', broadcastType: 'all', maxResults: 25 })}`)
  const out = (Array.isArray(r?.items) ? r.items : []).map(broadcastOf).filter((b: YtBroadcast | null): b is YtBroadcast => !!b)
  return out.sort((a: YtBroadcast, b: YtBroadcast) => Date.parse(a.scheduledStart ?? '') - Date.parse(b.scheduledStart ?? ''))
}

/** Several broadcasts in one call (1 unit): each id's broadcast, or null when YouTube no longer has it. */
export async function getBroadcasts(c: YtClient, ids: readonly string[]): Promise<Map<string, YtBroadcast | null>> {
  const want = [...new Set(ids)].slice(0, 50).map((id) => checkId(id, 'broadcast'))
  const out = new Map<string, YtBroadcast | null>(want.map((id) => [id, null]))
  if (!want.length) return out
  const r = await call(c, 'GET', `${YT_API}/liveBroadcasts?${q({ part: 'snippet,status,contentDetails', id: want.join(','), maxResults: 50 })}`)
  for (const raw of Array.isArray(r?.items) ? r.items : []) {
    const b = broadcastOf(raw)
    if (b && out.has(b.id)) out.set(b.id, b)
  }
  return out
}

/**
 * A scheduled (not yet started) event's time, words and privacy (liveBroadcasts.update, parts snippet and
 * status). YouTube needs scheduledStartTime whenever the snippet is sent; "made for kids" can't be changed in
 * an update, so it is left out.
 */
export async function updateScheduled(c: YtClient, id: string, d: { title: string; description: string; startAt: Date; privacy: YtPrivacy }): Promise<YtBroadcast | null> {
  if (!['private', 'unlisted', 'public'].includes(d.privacy)) throw new YtError('That isn’t a YouTube privacy setting.', 0, 'badPrivacy')
  const r = await call(c, 'PUT', `${YT_API}/liveBroadcasts?${q({ part: 'snippet,status' })}`, {
    id: checkId(id, 'broadcast'),
    snippet: { title: s(d.title, 100) || 'Live', description: s(d.description, 5000), scheduledStartTime: d.startAt.toISOString() },
    status: { privacyStatus: d.privacy }
  })
  return broadcastOf(r)
}

/** Who can watch, on a broadcast about to go live: only the privacy (made-for-kids can't change in an update). */
export async function setBroadcastPrivacy(c: YtClient, id: string, privacy: YtPrivacy): Promise<void> {
  if (!['private', 'unlisted', 'public'].includes(privacy)) throw new YtError('That isn’t a YouTube privacy setting.', 0, 'badPrivacy')
  await call(c, 'PUT', `${YT_API}/liveBroadcasts?${q({ part: 'status' })}`, { id: checkId(id, 'broadcast'), status: { privacyStatus: privacy } })
}

/** The broadcast's video: its title, description, category and tags (videos.update wants the whole snippet). */
export async function setVideoDetails(c: YtClient, videoId: string, d: { title: string; description: string; categoryId: string; tags: readonly string[] }): Promise<void> {
  if (!/^\d{1,3}$/.test(d.categoryId)) throw new YtError('That isn’t a YouTube category.', 0, 'badCategory')
  await call(c, 'PUT', `${YT_API}/videos?${q({ part: 'snippet' })}`, {
    id: checkId(videoId, 'video'),
    snippet: { title: s(d.title, 100) || 'Live', description: s(d.description, 5000), categoryId: d.categoryId, tags: d.tags.slice(0, 60).map((t) => s(t, 100)) }
  })
}
