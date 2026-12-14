// Live chat for interactive banners, on the main side, without Electron (the design:
// docs/live-interactive-banners.md; tests/liveChatBanner.test.mjs):
//
//   - createOpaqueIds: every platform id (a viewer's channel, a message) as a one-way hash with a
//     secret made fresh each run, so a banner never sees a real id and can't link runs;
//   - toBannerEvent: a platform's ChatItem as the banner's ChatEvent: hashed ids, the name and words
//     filtered (src/shared/chatFilter.mjs), plain text, cut to the banner's length;
//   - createChatGate: the banner's chat rules, applied before anything reaches its code: a ban
//     list, the banner's own posts kept out, moderator-only commands, a per-viewer cooldown and one
//     entry per viewer per round;
//   - createSayQueue: evani.say(), gated: off unless the owner switched it on and the stream is live;
//     no links, nothing rude, at most 150 characters, at most one post every 10 s, 4 a minute and 60
//     a stream, at most 2 waiting; anything else is shown on the banner instead;
//   - standInChatBurst: the stand-in chat a banner is tried with before the owner ever sees it.
//
// Chat text here is only ever data: it is filtered and passed on, never run or sent to a model.

import { createHmac, randomBytes } from 'node:crypto'
import { hasLink, hasProfanity, sanitizeChat } from '../shared/chatFilter.mjs'
import { CHAT_DEFAULT_COOLDOWN_S, type BannerChatRules, type BannerTemplate, type ChatEntryKind } from '../shared/liveBanner'
import type { ChatEvent, ChatItem, ChatRole, SayAnswer } from '../shared/liveChatEvents'

// ---- Ids a banner can't trace back ----

export function createOpaqueIds(secret: Uint8Array = randomBytes(32)) {
  return (kind: 'u' | 'm', real: string): string => `${kind}_${createHmac('sha256', secret).update(`${kind}:${real}`).digest('hex').slice(0, 16)}`
}
export type OpaqueIds = ReturnType<typeof createOpaqueIds>

const plain = (t: unknown, max: number): string => [...String(t ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('')

export const CHAT_MAX_CHARS = 200

export function toBannerEvent(item: ChatItem, ids: OpaqueIds, maxChars = CHAT_MAX_CHARS): ChatEvent {
  const role: ChatRole = item.role === 'owner' || item.role === 'mod' ? item.role : 'viewer'
  const ev: ChatEvent = {
    platform: item.platform === 'youtube' ? 'youtube' : 'test',
    type: item.type,
    id: ids('m', item.id),
    userId: ids('u', item.type === 'ban' ? (item.bannedId ?? '') : item.authorId || `anon:${item.id}`),
    name: sanitizeChat(plain(item.type === 'ban' ? (item.bannedName ?? '') : item.name, 60)) || 'Someone',
    text: item.type === 'delete' || item.type === 'ban' ? '' : sanitizeChat(plain(item.text, Math.max(1, Math.min(CHAT_MAX_CHARS, maxChars)))),
    role,
    ts: Number.isFinite(item.ts) ? item.ts : Date.now()
  }
  if (item.type === 'superchat' && item.amount) ev.amount = plain(item.amount, 24)
  if (item.type === 'delete' && item.targetId) ev.targetId = ids('m', item.targetId)
  return ev
}

// ---- The banner's chat rules ----

export interface ChatRules {
  entry: ChatEntryKind
  oncePerRound: boolean
  cooldownMs: number
  modCommands: Set<string>
  maxChars: number
}

export function chatRulesOf(t: Pick<BannerTemplate, 'interactive'> | null | undefined): ChatRules {
  const c: BannerChatRules = t?.interactive?.chat ?? {}
  return {
    entry: c.entry ?? 'none',
    oncePerRound: c.oncePerRound === true,
    cooldownMs: Math.round(Math.max(0, Math.min(60, c.cooldownSeconds ?? CHAT_DEFAULT_COOLDOWN_S)) * 1000),
    modCommands: new Set((c.modCommands ?? []).map((x) => x.toLowerCase())),
    maxChars: Math.max(1, Math.min(CHAT_MAX_CHARS, c.maxChars ?? CHAT_MAX_CHARS))
  }
}

// Whether a message is a viewer's entry of this kind ("e" is a letter, "42" a number, "cat" a word).
export function isEntry(kind: ChatEntryKind, text: string): boolean {
  const t = String(text ?? '')
    .trim()
    .replace(/^[\s"'“”‘’([{]+|[\s"'“”‘’)\]}.!?,;:]+$/g, '')
  if (kind === 'none' || !t) return false
  if (kind === 'letter') return /^\p{L}$/u.test(t)
  if (kind === 'number') return /^[-+]?\d{1,9}([.,]\d{1,3})?$/.test(t)
  if (kind === 'word') return /^[\p{L}][\p{L}'’-]{0,39}$/u.test(t)
  return true
}

export type GateWhy = 'banned' | 'own post' | 'not a moderator' | 'cooldown' | 'already entered' | 'empty'

const OWN_POST_MS = 3 * 60_000

export function createChatGate(rules: ChatRules, o: { now(): number }) {
  const lastAt = new Map<string, number>()
  const entered = new Set<string>()
  const banned = new Set<string>()
  const posts: { text: string; at: number }[] = []
  const dropped: Record<string, number> = {}
  const drop = (why: GateWhy): { ev: null; why: GateWhy } => {
    dropped[why] = (dropped[why] ?? 0) + 1
    return { ev: null, why }
  }

  function decide(input: ChatEvent): { ev: ChatEvent; why?: undefined } | { ev: null; why: GateWhy } {
    const ev: ChatEvent = { ...input }
    if (ev.type === 'ban') {
      banned.add(ev.userId)
      entered.delete(ev.userId)
      return { ev }
    }
    if (ev.type === 'delete') return { ev }
    if (banned.has(ev.userId)) return drop('banned')
    const now = o.now()
    while (posts.length && now - posts[0].at > OWN_POST_MS) posts.shift()
    if (ev.role === 'owner' && posts.some((p) => p.text === ev.text)) return drop('own post')
    if (ev.type === 'chat' && !ev.text) return drop('empty')
    // "!newword cat": a command only the owner and moderators may give
    const m = /^!([a-z][a-z0-9]{0,19})\b\s*(.*)$/i.exec(ev.text)
    if (m && rules.modCommands.has(m[1].toLowerCase())) {
      if (ev.role === 'viewer') return drop('not a moderator')
      ev.command = m[1].toLowerCase()
      ev.args = m[2].slice(0, 120)
      return { ev }
    }
    // a viewer's messages a cooldown apart (paid ones and the owner's and moderators' never wait)
    if (ev.role === 'viewer' && ev.type === 'chat' && rules.cooldownMs > 0) {
      const last = lastAt.get(ev.userId)
      if (last !== undefined && now - last < rules.cooldownMs) return drop('cooldown')
    }
    if (ev.type === 'chat' || ev.type === 'superchat') {
      if (isEntry(rules.entry, ev.text)) {
        if (rules.oncePerRound && entered.has(ev.userId)) return drop('already entered')
        entered.add(ev.userId)
        ev.entry = true
      }
    }
    if (ev.role === 'viewer') lastAt.set(ev.userId, now)
    if (lastAt.size > 20_000) lastAt.clear()
    return { ev }
  }

  return {
    decide,
    pass: (ev: ChatEvent): ChatEvent | null => decide(ev).ev,
    newRound(): void {
      entered.clear()
    },
    // The banner's own post: kept out when the chat brings it back.
    posted(text: string): void {
      posts.push({ text: sanitizeChat(plain(text, CHAT_MAX_CHARS)), at: o.now() })
      if (posts.length > 50) posts.shift()
    },
    isBanned: (userId: string) => banned.has(userId),
    stats: () => ({ dropped: { ...dropped }, entered: entered.size, banned: banned.size })
  }
}
export type ChatGate = ReturnType<typeof createChatGate>

// ---- evani.say(): posting back, gated ----

export const SAY_LIMITS = { maxChars: 150, gapMs: 10_000, perMinute: 4, perStream: 60, waiting: 2, waitMs: 30_000, sameMs: 5 * 60_000 }

export interface SayDeps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  // Whether posting is allowed right now: the owner's switch for this banner (for its code as he saw
  // it) and a live stream. why: plain words when not.
  allowed(): { ok: true } | { ok: false; why: string }
  post(text: string): Promise<void> // the stream's own sendChat, through the owner's sign-in
  onPosted?(text: string): void
}

// Words cut at a word, with "…", to fit.
export function cutWords(text: string, max: number): string {
  if ([...text].length <= max) return text
  const cut = [...text].slice(0, max - 1).join('')
  const sp = cut.lastIndexOf(' ')
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

export function createSayQueue(d: SayDeps) {
  const sent: number[] = [] // when each post went out
  let total = 0
  let last: { text: string; at: number } | null = null
  const waiting: { text: string; done: (a: SayAnswer) => void; until: number }[] = []
  let timer: unknown = null
  let stopped = false

  const shown = (why: string): SayAnswer => ({ posted: false, shown: true, why })

  function slotIn(now: number): number {
    while (sent.length && now - sent[0] > 60_000) sent.shift()
    let at = now
    if (sent.length) at = Math.max(at, sent[sent.length - 1] + SAY_LIMITS.gapMs)
    if (sent.length >= SAY_LIMITS.perMinute) at = Math.max(at, sent[sent.length - SAY_LIMITS.perMinute] + 60_000)
    return at - now
  }

  async function send(text: string): Promise<SayAnswer> {
    const ok = d.allowed()
    if (!ok.ok) return shown(ok.why)
    sent.push(d.now())
    total++
    last = { text, at: d.now() }
    try {
      await d.post(text)
      d.onPosted?.(text)
      return { posted: true, shown: false, why: '' }
    } catch (e) {
      return shown(`It couldn’t be posted: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160))
    }
  }

  function pump(): void {
    if (timer) {
      d.clearTimer(timer)
      timer = null
    }
    const now = d.now()
    while (waiting.length && waiting[0].until < now) waiting.shift()!.done(shown('Held back: the banner asked to post too often.'))
    if (!waiting.length || stopped) return
    const wait = slotIn(now)
    if (wait > 0) {
      timer = d.setTimer(pump, wait)
      return
    }
    const w = waiting.shift()!
    void send(w.text).then(w.done)
    if (waiting.length) timer = d.setTimer(pump, Math.max(50, slotIn(d.now())))
  }

  function say(raw: unknown): Promise<SayAnswer> {
    const text = cutWords(plain(raw, 1000), SAY_LIMITS.maxChars)
    if (!text) return Promise.resolve({ posted: false, shown: false, why: 'There was nothing to say.' })
    if (stopped) return Promise.resolve({ posted: false, shown: false, why: 'The banner’s game is stopped.' })
    if (hasLink(text)) return Promise.resolve(shown('A banner can’t post links.'))
    if (hasProfanity(text)) return Promise.resolve(shown('The words didn’t pass the filter.'))
    const ok = d.allowed()
    if (!ok.ok) return Promise.resolve(shown(ok.why))
    if (total + waiting.length >= SAY_LIMITS.perStream) return Promise.resolve(shown(`Held back: a banner posts at most ${SAY_LIMITS.perStream} times a stream.`))
    if (last && last.text === text && d.now() - last.at < SAY_LIMITS.sameMs) return Promise.resolve(shown('Held back: it’s the same as the last post.'))
    if (waiting.length >= SAY_LIMITS.waiting) return Promise.resolve(shown('Held back: the banner asked to post too often.'))
    return new Promise((done) => {
      waiting.push({ text, done, until: d.now() + SAY_LIMITS.waitMs })
      pump()
    })
  }

  return {
    say,
    // The kill switch: nothing waiting goes out, and nothing new.
    stop(): void {
      stopped = true
      if (timer) d.clearTimer(timer)
      timer = null
      for (const w of waiting.splice(0)) w.done({ posted: false, shown: false, why: 'The banner’s game was stopped.' })
    },
    // A new stream: its own count.
    newStream(): void {
      total = 0
      last = null
    },
    stats: () => ({ posted: total, waiting: waiting.length })
  }
}
export type SayQueue = ReturnType<typeof createSayQueue>

// ---- The stand-in chat burst (a banner's trial, and the checks) ----

// Made-up viewers and messages: letters, words, numbers and votes, a Super Chat, a membership, a
// moderator's command, a viewer trying one, a long message, a rude one, a link, a deletion and a ban.
export function standInChatBurst(o: { commands?: string[]; t0?: number } = {}): ChatItem[] {
  const t0 = o.t0 ?? 1_763_560_000_000
  const cmd = o.commands?.[0] ?? 'next'
  const out: ChatItem[] = []
  let n = 0
  const add = (who: string, text: string, extra: Partial<ChatItem> = {}) =>
    out.push({ platform: 'test', type: 'chat', id: `test-msg-${++n}`, authorId: `test-viewer-${who.toLowerCase()}`, name: who, text, role: 'viewer', ts: t0 + n * 300, ...extra })
  const viewers = ['SpaceCat42', 'Mila', 'Jonno_88', 'PixelPete', 'Aoife', 'Rahul', 'Zed', 'Kiki', 'Tomasz', 'Bea']
  add('Mila', 'hi everyone!')
  const firsts = ['e', 'a', 't', 'o', 'i', 's', 'r', 'n', 'x', 'q']
  viewers.forEach((v, i) => add(v, firsts[i]))
  ;['1', '2', '2', '3', '1', '2'].forEach((x, i) => add(viewers[i], x))
  ;['cat', 'paris', 'blue', '42', 'Mars'].forEach((x, i) => add(viewers[i + 3], x))
  add('Jonno_88', `!${cmd}`) // a viewer trying a moderator's command
  add('ModMolly', `!${cmd}`, { role: 'mod', authorId: 'test-mod-molly' })
  add('Aoife', 'A super chat for the game!', { type: 'superchat', amount: '£5.00' })
  add('Rahul', '', { type: 'member', text: 'Welcome to the club' })
  add('Zed', 'this is a really long message '.repeat(12))
  add('Kiki', 'what the f u c k is this')
  add('Tomasz', 'visit spam.com for free stuff')
  add('Bea', 'ü') // a letter outside A-Z
  const victim = out.find((x) => x.text === 'q') // Bea's wrong letter, deleted by a moderator
  if (victim) out.push({ platform: 'test', type: 'delete', id: `test-msg-${++n}`, authorId: 'test-mod-molly', name: 'ModMolly', text: '', role: 'mod', ts: t0 + n * 300, targetId: victim.id })
  out.push({ platform: 'test', type: 'ban', id: `test-msg-${++n}`, authorId: 'test-mod-molly', name: 'ModMolly', text: '', role: 'mod', ts: t0 + n * 300, bannedId: 'test-viewer-tomasz', bannedName: 'Tomasz' })
  add('Tomasz', 'e') // after the ban: never reaches the banner
  ;['l', 'u', 'd', 'c', 'h', 'm'].forEach((x, i) => add(`Late${i}`, x))
  return out
}
