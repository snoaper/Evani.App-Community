// The X tab's bookkeeping, without Electron (tests load it directly; xWeb.ts
// wires it to the page, the cards and the window):
//
//   createXWebStore       per project, in userData/x-web/<project id>/:
//                           state.json     posting mode, the handle last seen
//                           login.bin      the saved username and password,
//                                          encrypted (safeStorage); the
//                                          project's id is sealed inside, so a
//                                          file copied to another project is refused.
//                                          Limit: safeStorage ties it to your Windows
//                                          user, so any program running as you can
//                                          decrypt it (docs/roadmap-transformation.md F7)
//                           posts.json     Claude's drafts and what became of them
//                           approvals.json the approvals still live, signed with a
//                                          key held in memory only (never saved)
//                           activity.json  everything Evani.App did with the account
//   createActionQueue     one action at a time in each project's page
//   createXWebController  drafts, the posting mode, your decisions, publishing
//                         (only ever after your Approve, or your own "Post now"
//                         on a draft), the gap between posts, the daily cap and
//                         scheduled posts; and a draft you posted yourself
//                         from the X tab (Show draft) recorded as posted
//
// Nothing here ever hands the saved login to anything but `login()`, which
// only xWeb.ts's sign-in calls.

import fs from 'node:fs'
import path from 'node:path'
import {
  DRAFTS_MAX,
  DRAFT_ARCHIVE_DAYS,
  DRAFT_STATES,
  OPEN_STATES,
  SHOWABLE_STATES,
  X_WEB_LIMITS,
  checkDraft,
  defaultRunMode,
  draftKey,
  draftPreview,
  parseStatusUrl,
  type XApprovalSeen,
  type XDraftSource,
  type XRunMode,
  type XWebActivity,
  type XWebActivityKind,
  type XWebPost,
  type XWebReplyTo
} from '../shared/xweb'
import { redactSecrets } from './secretRedact'

export const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/
const KEEP_POSTS = 200
const KEEP_ACTIVITY = 300

export interface XWebState {
  runMode?: XRunMode // you chose it
  handle?: string // the account last seen signed in
  signedInAt?: number // first time it was seen signed in (the default mode then becomes "approve")
  lastPublishAt?: number
}

export interface XWebStoreDeps {
  root: string // userData/x-web
  canEncrypt(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
  now(): number
  newId(): string
}

function readJson<T>(file: string, fallback: T): T {
  // Windows: a file held for a moment (virus scanner, indexer) is read again,
  // never taken as empty (that would write the drafts list back without them).
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) return fallback
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  // Windows: a virus scanner or the indexer can hold the file for a moment (EPERM / EBUSY): try again briefly.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

export function createXWebStore(d: XWebStoreDeps) {
  const dirOf = (projectId: string): string => {
    if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) throw new Error('Unknown project.')
    return path.join(d.root, projectId)
  }
  const file = (projectId: string, name: string) => path.join(dirOf(projectId), name)
  // Projects whose records were wiped: nothing writes them back (an action still finishing, say).
  const gone = new Set<string>()
  const put = (projectId: string, name: string, value: unknown) => {
    if (!gone.has(projectId)) writeJson(file(projectId, name), value)
  }

  function state(projectId: string): XWebState {
    const s = readJson<XWebState>(file(projectId, 'state.json'), {})
    return s && typeof s === 'object' ? s : {}
  }

  function setState(projectId: string, change: (s: XWebState) => void): XWebState {
    const s = state(projectId)
    change(s)
    put(projectId, 'state.json', s)
    return s
  }

  // ---- The saved login ----

  function saveLogin(projectId: string, username: string, password: string): void {
    const u = typeof username === 'string' ? username.trim() : ''
    const p = typeof password === 'string' ? password : ''
    if (!u || u.length > 100 || /[\r\n]/.test(u)) throw new Error('Type the X username, email or phone number (up to 100 characters).')
    if (!p || p.length > 200 || /[\r\n]/.test(p)) throw new Error('Type the password (up to 200 characters).')
    if (!d.canEncrypt()) throw new Error("This computer can't encrypt a saved login for Evani.App, so nothing was saved. Sign in by hand in the X tab instead.")
    if (gone.has(projectId)) throw new Error('Unknown project.')
    const sealed = d.encrypt(JSON.stringify({ v: 1, projectId, username: u, password: p, savedAt: d.now() }))
    fs.mkdirSync(dirOf(projectId), { recursive: true })
    const target = file(projectId, 'login.bin')
    fs.writeFileSync(`${target}.tmp`, sealed)
    fs.renameSync(`${target}.tmp`, target)
  }

  // The project's own login, or null. A file sealed for another project is refused.
  function login(projectId: string): { username: string; password: string } | null {
    const sealed = file(projectId, 'login.bin')
    let raw: Buffer
    try {
      raw = fs.readFileSync(sealed)
    } catch {
      return null
    }
    try {
      const data = JSON.parse(d.decrypt(raw))
      if (data?.v !== 1 || data.projectId !== projectId) return null
      if (typeof data.username !== 'string' || typeof data.password !== 'string' || !data.username || !data.password) return null
      return { username: data.username, password: data.password }
    } catch {
      return null // copied from another computer, or damaged
    }
  }

  // Only whether one is saved: the username and password never leave the main process.
  function loginInfo(projectId: string): { saved: boolean } {
    return { saved: !!login(projectId) }
  }

  function forgetLogin(projectId: string): void {
    fs.rmSync(file(projectId, 'login.bin'), { force: true })
  }

  // ---- Posts and the activity log ----

  function posts(projectId: string): XWebPost[] {
    const list = readJson<XWebPost[]>(file(projectId, 'posts.json'), [])
    return Array.isArray(list) ? list.filter((p) => p && p.projectId === projectId) : []
  }

  function savePosts(projectId: string, list: XWebPost[]): void {
    const open = list.filter((p) => OPEN_STATES.includes(p.state))
    const done = list.filter((p) => !OPEN_STATES.includes(p.state)).sort((a, b) => b.updatedAt - a.updatedAt)
    const kept = [...open, ...done.slice(0, Math.max(0, KEEP_POSTS - open.length))].sort((a, b) => b.createdAt - a.createdAt)
    put(projectId, 'posts.json', kept)
  }

  function activity(projectId: string): XWebActivity[] {
    const list = readJson<XWebActivity[]>(file(projectId, 'activity.json'), [])
    return Array.isArray(list) ? list : []
  }

  function log(projectId: string, kind: XWebActivityKind, text: string, extra: Partial<Pick<XWebActivity, 'url' | 'postId' | 'by'>> = {}): XWebActivity {
    const entry: XWebActivity = { id: d.newId(), at: d.now(), kind, text: text.slice(0, 500), by: extra.by ?? 'vibedeck', ...(extra.url ? { url: extra.url } : {}), ...(extra.postId ? { postId: extra.postId } : {}) }
    put(projectId, 'activity.json', [entry, ...activity(projectId)].slice(0, KEEP_ACTIVITY))
    return entry
  }

  // The approvals still live (approved, not yet posted, cancelled or failed), as
  // the controller wrote them (sealed there). Raw: the controller checks the seal.
  function approvals(projectId: string): unknown {
    return readJson<unknown>(file(projectId, 'approvals.json'), null)
  }

  function saveApprovals(projectId: string, value: unknown): void {
    put(projectId, 'approvals.json', value)
  }

  // Everything kept for a project (it was removed from Evani.App).
  function wipe(projectId: string): void {
    gone.add(projectId)
    fs.rmSync(dirOf(projectId), { recursive: true, force: true })
  }

  function projects(): string[] {
    try {
      return fs
        .readdirSync(d.root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && PROJECT_ID.test(e.name))
        .map((e) => e.name)
    } catch {
      return []
    }
  }

  return { state, setState, saveLogin, login, loginInfo, forgetLogin, posts, savePosts, activity, log, approvals, saveApprovals, wipe, projects }
}

export type XWebStore = ReturnType<typeof createXWebStore>

// ---- The approved media, as sent ----
//
// Copied into a new folder of its own just before sending, and each copy checked
// against the fingerprint you approved. X is given the copies, so a file changed
// (or swapped for a link to another file) after the check isn't what goes out.
// `dir` must not exist yet; the caller removes it after sending.

export const MEDIA_CHANGED = 'A media file changed after you approved it, so it wasn’t posted. Approve it again if it’s right.'

export function stageMedia(files: string[], hashes: string[] | undefined, dir: string, fileHash: (file: string) => string | null): string[] {
  if (!files.length) return []
  fs.mkdirSync(dir, { recursive: true })
  return files.map((src, i) => {
    const dest = path.join(dir, `${i}${path.extname(src).toLowerCase()}`)
    fs.copyFileSync(src, dest)
    if (!hashes?.[i] || fileHash(dest) !== hashes[i]) throw new Error(MEDIA_CHANGED)
    return dest
  })
}

// ---- One action at a time in each project's page ----

export function createActionQueue() {
  const tails = new Map<string, Promise<unknown>>()
  const depth = new Map<string, number>()
  function run<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const before = tails.get(projectId) ?? Promise.resolve()
    const next = before.catch(() => {}).then(fn)
    const settled = next.catch(() => {})
    tails.set(projectId, settled)
    depth.set(projectId, (depth.get(projectId) ?? 0) + 1)
    void settled.then(() => {
      depth.set(projectId, (depth.get(projectId) ?? 1) - 1)
      if (tails.get(projectId) === settled) tails.delete(projectId)
    })
    return next
  }
  return { run, busy: (projectId: string) => (depth.get(projectId) ?? 0) > 0, idle: (projectId: string) => tails.get(projectId) ?? Promise.resolve() }
}

export type ActionQueue = ReturnType<typeof createActionQueue>

// ---- Hands off the page while you write a shown draft ----
//
// While a draft is in X's post box for you (Show draft), anything that would
// take the project's page elsewhere waits: Claude's reads and sign-in (a
// moment, then they're told the page is busy), approved posts of other drafts
// and automatic sign-in (until you've posted, closed the box, or the watch
// ended). `start`/`end`: the watch began / ended.

export function createPageHold() {
  const on = new Set<string>()
  const waiters = new Map<string, Set<() => void>>()
  const waiting = new Map<string, number>()

  function end(projectId: string): void {
    on.delete(projectId)
    for (const wake of [...(waiters.get(projectId) ?? [])]) wake()
  }

  // Resolves true once the page is free (at once if it is), false if it still isn't after `maxMs`.
  function wait(projectId: string, maxMs: number): Promise<boolean> {
    if (!on.has(projectId)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const set = waiters.get(projectId) ?? new Set<() => void>()
      waiters.set(projectId, set)
      waiting.set(projectId, (waiting.get(projectId) ?? 0) + 1)
      const done = (free: boolean) => {
        clearTimeout(timer)
        if (!set.delete(wake)) return
        waiting.set(projectId, (waiting.get(projectId) ?? 1) - 1)
        resolve(free)
      }
      const wake = () => done(true)
      const timer = setTimeout(() => done(!on.has(projectId)), maxMs)
      set.add(wake)
    })
  }

  return {
    start: (projectId: string) => void on.add(projectId),
    end,
    active: (projectId: string) => on.has(projectId),
    wait,
    waiting: (projectId: string) => waiting.get(projectId) ?? 0
  }
}

export type PageHold = ReturnType<typeof createPageHold>

// ---- Evani.App acting in the page (reading, signing in, Show draft, posting) ----
//
// While it acts, the page says so (`busy`, the X tab's banner) and is kept
// running even when it isn't on screen: X tab › Drafts, another tab or another
// project in front. Without that a hidden page is paused (the Rust shell only
// keeps a hidden page running when it asks, webContents.setBackgroundThrottling(false)),
// so X's post box never drew and the draft wasn't typed until the page showed
// again. Afterwards the page may rest again. `busy` is always cleared, however
// the action ends (done, failed or timed out).

export interface AwakePage {
  setBackgroundThrottling(allowed: boolean): void
}

export async function actInPage<T>(o: { live: { busy?: string }; label: string; page?: AwakePage | null; emit: () => void }, fn: () => Promise<T>): Promise<T> {
  const awake = (on: boolean) => {
    try {
      o.page?.setBackgroundThrottling(!on)
    } catch {
      // The page is gone.
    }
  }
  o.live.busy = o.label
  awake(true)
  o.emit()
  try {
    return await fn()
  } finally {
    o.live.busy = undefined
    awake(false)
    o.emit()
  }
}

// A step that may never answer (a load the page refuses, a paused page) ends
// with an error after `ms` instead of holding the page for good.
export function withinTime<T>(work: Promise<T>, ms: number, error: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error()), ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

// ---- Drafts, decisions and publishing ----

export interface DraftRequest {
  kind: 'post' | 'reply'
  text: string
  media?: string[] // as given (relative to the project or absolute)
  replyTo?: string // the post's address (replies)
  replyText?: string // what that post says, as read (for the card)
  note?: string
  at?: number // post at this time, once approved
  replaces?: string // an earlier waiting draft (its id) this one replaces, in place
  thread?: string // who drafted it (the thread's name), for the Drafts list
  source?: XDraftSource
}

// A draft from the older Share to X route (the x-share server's file), moved
// into the X tab's Drafts list.
export interface ShareDraftIn {
  id: string
  text: string
  media: string[] // full paths: checked like any draft's (inside the project), never deleted
  replies?: string[]
  note?: string
  createdAt?: number
  replaces?: string
  thread?: string
}

export type DraftOutcome = { post: XWebPost; message: string; duplicate?: boolean; replaced?: boolean }

// A Share to X draft file that can't go into the Drafts list (media from outside
// the project, more media than X takes, too many drafts waiting). Its file is
// set aside, never retried; the message says why in plain words.
export class ShareDraftRefused extends Error {}

// What became of a Share to X draft file: in the Drafts list now; refused (set
// aside); or kept where it is (its project unknown: the Share to X dialog lists it).
export type ShareDraftImport = 'imported' | 'refused' | 'kept'

export interface XWebControllerDeps {
  store: XWebStore
  queue: ActionQueue
  base: string
  now(): number
  newId(): string
  sleep(ms: number): Promise<void>
  // Media for a post: inside the project folder, real files. Full paths, or why not.
  checkMedia(projectId: string, paths: string[]): { media: string[] } | { error: string }
  // The account the project's page is signed in to, if known.
  handle(projectId: string): string | undefined
  // The "Post this to @handle?" card, and clearing it.
  raiseCard(post: XWebPost, handle: string | undefined, why?: string): void
  settleCard(postId: string, why: string): void
  // Your approval's seal (an HMAC with a key kept in memory only, never saved),
  // and a file's fingerprint (its contents), so what's posted is what you approved.
  seal(data: string): string
  fileHash(path: string): string | null
  // Type and send it in the project's page; `stillApproved` is asked right before Post is pressed.
  publish(post: XWebPost, stillApproved: () => boolean): Promise<{ url?: string }>
  changed(projectId: string): void
  notify(projectId: string, title: string, body: string): void
}

const DAY = 24 * 3600_000

// What an approval covers.
export const sealData = (p: XWebPost): string =>
  JSON.stringify([p.id, p.projectId, p.kind, p.text, p.media, p.mediaHashes ?? [], p.replyTo?.url ?? null, p.account ?? null, p.at ?? null])

// What you were shown when you approved (shared/xweb.ts XApprovalSeen).
export type ApprovalSeen = XApprovalSeen

const CHANGED_SINCE_SHOWN = 'It changed since it was shown to you, so it wasn’t approved. Look at it again.'

function differsFromSeen(post: XWebPost, seen: ApprovalSeen, edited: boolean): boolean {
  if (!edited && typeof seen.text === 'string' && seen.text !== post.text) return true
  if (seen.media !== undefined && JSON.stringify(seen.media) !== JSON.stringify(post.media)) return true
  if (seen.replyTo !== undefined && (seen.replyTo ?? null) !== (post.replyTo?.url ?? null)) return true
  if (seen.at !== undefined && (seen.at ?? null) !== (post.at ?? null)) return true
  return !!seen.account && !!post.account && seen.account.toLowerCase() !== post.account.toLowerCase()
}

export function createXWebController(d: XWebControllerDeps) {
  const cancelled = new Set<string>() // posts stopped while being typed
  const inflight = new Map<string, Promise<void>>()

  // ---- Live approvals ----
  //
  // Each project's approvals that are still live (approved, and not yet posted,
  // failed, rejected or cancelled): post id -> its seal. Kept in memory and in
  // approvals.json, signed with the same key as the seals. A post publishes only
  // while its approval is live, and the approval is used up the moment Evani.App
  // starts sending it (or it's rejected, cancelled or fails). So a post put back
  // to "scheduled" in the posts file can't go out again, and a cancelled one
  // can't come back. A missing or altered approvals file means nothing is
  // approved. The key is in memory only, so after a restart nothing is approved
  // either: recover() asks again for every scheduled post.
  const live = new Map<string, Map<string, string>>()
  const ledgerMac = (projectId: string, entries: [string, string][]) => d.seal(JSON.stringify(['approvals', projectId, entries]))

  function approvalsOf(projectId: string): Map<string, string> {
    const known = live.get(projectId)
    if (known) return known
    const m = new Map<string, string>()
    const raw = d.store.approvals(projectId) as { live?: unknown; mac?: unknown } | null
    const entries = (Array.isArray(raw?.live) ? (raw.live as unknown[]) : []).filter(
      (e): e is [string, string] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string'
    )
    if (raw && typeof raw.mac === 'string' && raw.mac === ledgerMac(projectId, entries)) for (const [id, s] of entries) m.set(id, s)
    live.set(projectId, m)
    return m
  }

  function saveApprovals(projectId: string, m: Map<string, string>): void {
    const entries = [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    d.store.saveApprovals(projectId, { v: 1, live: entries, mac: ledgerMac(projectId, entries) })
  }

  function grant(projectId: string, postId: string, seal: string): void {
    const m = approvalsOf(projectId)
    m.set(postId, seal)
    saveApprovals(projectId, m)
  }

  // Used up (sent, failed, rejected, cancelled) or withdrawn.
  function revoke(projectId: string, postId: string): void {
    const m = approvalsOf(projectId)
    if (m.delete(postId)) saveApprovals(projectId, m)
  }

  const approvedNow = (projectId: string, post: XWebPost): boolean => {
    const s = approvalsOf(projectId).get(post.id)
    return !!s && !!post.seal && s === post.seal && post.seal === d.seal(sealData(post))
  }

  // Posts that went out as this account (any project signed in to it), for the
  // daily cap and the gap between posts: they're per X account, not per project.
  function postedAs(projectId: string, account: string | undefined): XWebPost[] {
    const own = d.store.posts(projectId).filter((p) => p.state === 'posted')
    if (!account) return own
    const who = account.toLowerCase()
    const others = d.store
      .projects()
      .filter((id) => id !== projectId)
      .flatMap((id) => d.store.posts(id))
      .filter((p) => p.state === 'posted' && p.account?.toLowerCase() === who)
    return [...own, ...others]
  }

  function runMode(projectId: string): { mode: XRunMode; chosen: boolean } {
    const s = d.store.state(projectId)
    return s.runMode ? { mode: s.runMode, chosen: true } : { mode: defaultRunMode(!!s.signedInAt), chosen: false }
  }

  function setRunMode(projectId: string, mode: XRunMode): void {
    if (mode !== 'drafts' && mode !== 'approve') throw new Error('Unknown posting mode.')
    d.store.setState(projectId, (s) => (s.runMode = mode))
    d.store.log(projectId, 'mode', mode === 'approve' ? 'Posting mode: approve each post.' : 'Posting mode: drafts only.', { by: 'user' })
    d.changed(projectId)
  }

  // The page was seen signed in: remember the account (the default mode becomes "approve").
  function noteSignedIn(projectId: string, handle: string | undefined): void {
    const s = d.store.state(projectId)
    if (s.signedInAt && (!handle || s.handle === handle)) return
    d.store.setState(projectId, (x) => {
      x.signedInAt ??= d.now()
      if (handle) x.handle = handle
    })
  }

  const find = (projectId: string, postId: string): XWebPost | undefined => d.store.posts(projectId).find((p) => p.id === postId)

  function update(projectId: string, postId: string, change: (p: XWebPost) => void): XWebPost {
    const list = d.store.posts(projectId)
    const post = list.find((p) => p.id === postId)
    if (!post) throw new Error('That post is gone.')
    change(post)
    post.updatedAt = d.now()
    d.store.savePosts(projectId, list)
    d.changed(projectId)
    return post
  }

  // Claude (or you) drafted something: into the X tab's Drafts list, quietly
  // (no approval card, whatever the posting mode). Nothing is posted until the
  // user posts it from there (Open in X, or Post now and confirm).
  function draft(projectId: string, input: DraftRequest, by: 'agent' | 'user'): DraftOutcome {
    const kind = input.kind === 'reply' ? 'reply' : 'post'
    // A key-vault secret never goes into a post (secretRedact.ts).
    const text = typeof input.text === 'string' ? redactSecrets(input.text) : ''
    const problem = checkDraft({ text, media: input.media })
    if (problem) throw new Error(problem)
    let media: string[] = []
    if (input.media?.length) {
      const checked = d.checkMedia(projectId, input.media)
      if ('error' in checked) throw new Error(checked.error)
      media = checked.media
    }
    let replyTo: XWebReplyTo | undefined
    if (kind === 'reply') {
      const target = parseStatusUrl(input.replyTo ?? '', d.base)
      if (!target) throw new Error('replyTo must be the address of a post on X (like https://x.com/name/status/123), as the read tools give it.')
      replyTo = { ...target, ...(input.replyText ? { text: input.replyText.slice(0, 600) } : {}) }
      if (media.length) throw new Error('Replies are text only here.')
    }
    const at = input.at !== undefined ? Number(input.at) : undefined
    if (at !== undefined && !(Number.isFinite(at) && at > d.now() && at < d.now() + 60 * DAY)) throw new Error('postAt must be a time in the next 60 days.')
    const list = d.store.posts(projectId)
    const note = input.note?.trim() ? redactSecrets(input.note.trim().slice(0, 1000)) : undefined
    const thread = input.thread?.trim() ? input.thread.trim().slice(0, 120) : undefined

    // A newer version of an earlier draft that's still waiting: changed in place.
    if (input.replaces) {
      const old = list.find((p) => p.id === input.replaces && DRAFT_STATES.includes(p.state))
      if (!old) throw new Error(`No waiting draft ${input.replaces} (it may have been posted or discarded). Nothing was saved: draft it again without "replaces".`)
      if (old.kind !== kind) throw new Error(`${input.replaces} is a ${old.kind}; replace it with the same kind of draft.`)
      if (old.by === 'user') throw new Error(`${input.replaces} is the user's own draft; draft a new one instead.`)
      const next = update(projectId, old.id, (p) => {
        p.text = text
        p.media = media
        if (replyTo) p.replyTo = replyTo
        if (note) p.note = note
        else delete p.note
        if (at) p.at = at
        else delete p.at
        if (thread) p.thread = thread
        delete p.edited
      })
      d.store.log(projectId, 'drafted', `Claude updated a draft: ${draftPreview(text)}`, { postId: old.id, by })
      if (next.state === 'pending') {
        d.settleCard(old.id, 'Claude replaced it with a newer version.')
        d.raiseCard(next, next.account ?? d.handle(projectId))
      }
      return { post: next, replaced: true, message: `Updated your earlier draft ${old.id} in place in the X tab's Drafts list. It has NOT been posted.` }
    }

    // The same draft is already waiting: kept once.
    const key = draftKey({ kind, text, media, replyTo })
    const same = list.find((p) => DRAFT_STATES.includes(p.state) && draftKey(p) === key)
    if (same) {
      const next = update(projectId, same.id, () => {})
      return {
        post: next,
        duplicate: true,
        message: `That exact draft is already waiting in the X tab's Drafts list (post ${same.id}), so it was kept once. It has NOT been posted. To change it, call again with replaces: "${same.id}".`
      }
    }

    if (list.filter((p) => p.state === 'draft').length >= DRAFTS_MAX)
      throw new Error(`${DRAFTS_MAX} drafts are already waiting in the X tab. Replace one of your own (replaces), or wait for the user to post or discard some first.`)
    const account = d.handle(projectId)
    const post: XWebPost = {
      id: d.newId(),
      projectId,
      kind,
      text,
      media,
      ...(account ? { account } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(note ? { note } : {}),
      ...(at ? { at } : {}),
      state: 'draft',
      by,
      source: input.source ?? 'x-tab',
      ...(thread ? { thread } : {}),
      createdAt: d.now(),
      updatedAt: d.now()
    }
    d.store.savePosts(projectId, [post, ...list])
    const what = kind === 'reply' ? `a reply to @${replyTo!.handle}` : 'a post'
    d.store.log(projectId, 'drafted', `${by === 'agent' ? 'Claude drafted' : 'You drafted'} ${what}: ${text.slice(0, 140)}`, { postId: post.id, by })
    d.changed(projectId)
    const message = `Saved as a draft in the X tab's Drafts list (post ${post.id}). It has NOT been posted; the user reviews it there and posts it themselves. To change it later, call again with replaces: "${post.id}".`
    return { post, message }
  }

  // A Share to X draft (the x-share server's file) into the Drafts list: quietly
  // (a draft, never a card). Moved once: the same file again is the same draft.
  // An identical waiting draft is kept once. Checked like Claude's other drafts:
  // the text and media (checkDraft), real files inside this project's folder
  // within X's limits (checkMedia), and the cap on waiting drafts. A file that
  // fails is refused (ShareDraftRefused) and noted in the project's activity, so
  // a draft file written by anything else can't attach files from elsewhere.
  function importShareDraft(projectId: string, input: ShareDraftIn): (DraftOutcome & { already?: boolean }) | null {
    const id = typeof input.id === 'string' && /^[\w-]{8,64}$/.test(input.id) ? input.id : null
    if (!id) return null
    const list = d.store.posts(projectId)
    const before = list.find((p) => p.importedFrom === id)
    if (before) return { post: before, already: true, message: `Already in the X tab's Drafts list (post ${before.id}).` }
    const text = typeof input.text === 'string' ? redactSecrets(input.text.slice(0, X_WEB_LIMITS.textMax)) : ''
    // A few past X's 4, so too many is refused below rather than quietly cut.
    const named = (Array.isArray(input.media) ? input.media : []).filter((m) => typeof m === 'string' && m.trim()).slice(0, 8)
    if (!text.trim() && !named.length) return null
    const refuse = (why: string): never => {
      d.store.log(projectId, 'failed', `A draft from the Share to X tool wasn't added to Drafts: ${why}`, { by: 'agent' })
      d.changed(projectId)
      throw new ShareDraftRefused(why)
    }
    const problem = checkDraft({ text, media: named })
    if (problem) refuse(problem)
    let media: string[] = []
    if (named.length) {
      const checked = d.checkMedia(projectId, named)
      if ('error' in checked) refuse(checked.error)
      else media = checked.media
    }
    const replies = (Array.isArray(input.replies) ? input.replies : [])
      .filter((r) => typeof r === 'string' && r.trim())
      .slice(0, 25)
      .map((r) => redactSecrets(r.slice(0, X_WEB_LIMITS.textMax)))
    const note = typeof input.note === 'string' && input.note.trim() ? redactSecrets(input.note.trim().slice(0, 1000)) : undefined
    const thread = input.thread?.trim() ? input.thread.trim().slice(0, 120) : undefined
    // A newer version of one of Claude's waiting drafts.
    const old = input.replaces ? list.find((p) => p.id === input.replaces && DRAFT_STATES.includes(p.state) && p.by === 'agent' && p.kind === 'post') : undefined
    if (old) {
      const next = update(projectId, old.id, (p) => {
        p.text = text
        p.media = media
        p.importedFrom = id
        if (replies.length) p.replies = replies
        else delete p.replies
        if (note) p.note = note
        else delete p.note
        if (thread) p.thread = thread
        delete p.edited
      })
      d.store.log(projectId, 'drafted', `Claude updated a draft (Share to X): ${draftPreview(text)}`, { postId: old.id, by: 'agent' })
      if (next.state === 'pending') {
        d.settleCard(old.id, 'Claude replaced it with a newer version.')
        d.raiseCard(next, next.account ?? d.handle(projectId))
      }
      return { post: next, replaced: true, message: `Updated draft ${old.id} in place.` }
    }
    const same = list.find((p) => DRAFT_STATES.includes(p.state) && draftKey(p) === draftKey({ kind: 'post', text, media }))
    if (same) {
      const next = update(projectId, same.id, (p) => {
        p.importedFrom ??= id
        if (replies.length && !p.replies?.length) p.replies = replies
      })
      return { post: next, duplicate: true, message: `The same draft is already waiting (post ${same.id}); kept once.` }
    }
    if (list.filter((p) => p.state === 'draft').length >= DRAFTS_MAX) refuse(`${DRAFTS_MAX} drafts are already waiting in the X tab. Post or discard some first.`)
    const created = Number(input.createdAt)
    const post: XWebPost = {
      // The Share to X draft's own id, so the id Claude was given still names it.
      id: list.some((p) => p.id === id) ? d.newId() : id,
      projectId,
      kind: 'post',
      text,
      media,
      ...(replies.length ? { replies } : {}),
      ...(note ? { note } : {}),
      state: 'draft',
      by: 'agent',
      source: 'share',
      ...(thread ? { thread } : {}),
      importedFrom: id,
      createdAt: Number.isFinite(created) && created > 0 ? Math.min(created, d.now()) : d.now(),
      updatedAt: d.now()
    }
    d.store.savePosts(projectId, [post, ...list])
    d.store.log(projectId, 'drafted', `Claude drafted a post (Share to X): ${draftPreview(text)}`, { postId: post.id, by: 'agent' })
    d.changed(projectId)
    return { post, message: `Saved in the X tab's Drafts list (post ${post.id}).` }
  }

  // Your edit of a waiting draft (no posting). A card waiting for Approve shows the new text.
  function editDraft(projectId: string, postId: string, rawText: string): XWebPost {
    const post = find(projectId, postId)
    if (!post || !DRAFT_STATES.includes(post.state)) throw new Error('That draft isn’t waiting any more.')
    const text = typeof rawText === 'string' ? rawText : ''
    const problem = checkDraft({ text, media: post.media })
    if (problem) throw new Error(problem)
    if (text === post.text) return post
    const next = update(projectId, postId, (p) => {
      p.text = text
      p.edited = true
    })
    d.store.log(projectId, 'edited', `You edited a draft: ${draftPreview(text)}`, { postId, by: 'user' })
    if (next.state === 'pending') {
      d.settleCard(postId, 'You edited it in the X tab.')
      d.raiseCard(next, next.account ?? d.handle(projectId))
    }
    return next
  }

  // Undo a discard (or bring back an archived draft): waiting again, quietly, as a draft.
  function restore(projectId: string, postId: string): XWebPost {
    const post = find(projectId, postId)
    if (!post || post.state !== 'rejected') throw new Error('Only a discarded draft can be brought back.')
    if (d.store.posts(projectId).filter((p) => p.state === 'draft').length >= DRAFTS_MAX)
      throw new Error(`${DRAFTS_MAX} drafts are already waiting. Post or discard some first.`)
    const next = update(projectId, postId, (p) => {
      p.state = 'draft'
      delete p.discardedAt
      delete p.archived
      delete p.decidedAt
      delete p.error
    })
    d.store.log(projectId, 'restored', `Brought back a draft: ${draftPreview(post.text)}`, { postId, by: 'user' })
    return next
  }

  // Tidy: drafts nobody touched for DRAFT_ARCHIVE_DAYS go to Discarded (restorable;
  // their media files stay where they are). Returns how many.
  function archiveStale(projectIds: string[], maxAgeMs = DRAFT_ARCHIVE_DAYS * DAY): number {
    const cutoff = d.now() - maxAgeMs
    let count = 0
    for (const projectId of projectIds) {
      const list = d.store.posts(projectId)
      const stale = list.filter((p) => DRAFT_STATES.includes(p.state) && p.updatedAt < cutoff)
      if (!stale.length) continue
      for (const p of stale) {
        p.state = 'rejected'
        p.archived = true
        p.discardedAt = d.now()
        p.updatedAt = d.now()
        d.settleCard(p.id, `Set aside after ${DRAFT_ARCHIVE_DAYS} days untouched. It's in the X tab's Drafts, under Discarded.`)
      }
      d.store.savePosts(projectId, list)
      d.store.log(projectId, 'archived', `Set aside ${stale.length} draft${stale.length === 1 ? '' : 's'} untouched for ${DRAFT_ARCHIVE_DAYS} days (under Discarded; nothing deleted).`)
      d.changed(projectId)
      count += stale.length
    }
    return count
  }

  // Your decision, from the card or the X tab. Approve publishes it (or schedules it).
  // `seen`: what you were shown (the card, or the post in the X tab); Approve
  // covers exactly that. Without it, the post must already name its account.
  function decide(projectId: string, postId: string, decision: 'approve' | 'reject', editedText?: string, seen?: ApprovalSeen): XWebPost {
    const post = find(projectId, postId)
    if (!post) throw new Error('That post is gone.')
    const decidable = decision === 'reject' ? ['draft', 'pending', 'scheduled', 'failed'] : ['draft', 'pending', 'failed']
    if (!decidable.includes(post.state)) throw new Error(`It is already ${post.state}.`)
    if (decision === 'reject') {
      revoke(projectId, postId)
      const next = update(projectId, postId, (p) => {
        p.state = 'rejected'
        p.decidedAt = d.now()
        p.discardedAt = d.now()
        delete p.seal
      })
      d.store.log(projectId, 'rejected', `You rejected ${post.kind === 'reply' ? 'a reply' : 'a post'}: ${post.text.slice(0, 140)}`, { postId, by: 'user' })
      d.settleCard(postId, post.state === 'scheduled' ? 'You cancelled it.' : 'You rejected it. Nothing was posted.')
      return next
    }
    const text = typeof editedText === 'string' ? editedText : post.text
    const problem = checkDraft({ text, media: post.media })
    if (problem) throw new Error(problem)
    if (seen && differsFromSeen(post, seen, typeof editedText === 'string')) throw new Error(CHANGED_SINCE_SHOWN)
    // Only as a named account you were shown: the one the post already names,
    // or the one the card or the X tab showed you. Never one filled in afterwards.
    const account = post.account ?? seen?.account
    if (!account) throw new Error('Sign in to X in the X tab first, so Evani.App knows which account it goes out as.')
    // The files as they are now are what you approve.
    const mediaHashes = post.media.map((m) => d.fileHash(m))
    if (mediaHashes.some((h) => !h)) throw new Error('A media file is missing or unreadable now, so it can’t be approved.')
    const scheduled = !!post.at && post.at > d.now() + 30_000
    const next = update(projectId, postId, (p) => {
      if (text !== p.text) {
        p.text = text
        p.edited = true
      }
      p.state = scheduled ? 'scheduled' : 'posting'
      p.decidedAt = d.now()
      p.account = account
      p.mediaHashes = mediaHashes as string[]
      delete p.error
      p.seal = d.seal(sealData(p))
    })
    grant(projectId, postId, next.seal!)
    d.store.log(projectId, 'approved', `You approved ${post.kind === 'reply' ? 'a reply' : 'a post'}${next.edited ? ' (edited)' : ''}${scheduled ? `, to post at ${new Date(post.at!).toLocaleString()}` : ''}.`, {
      postId,
      by: 'user'
    })
    if (scheduled) d.settleCard(postId, `Approved. It will be posted at ${new Date(post.at!).toLocaleString()}.`)
    else {
      d.settleCard(postId, 'Approved. Evani.App is posting it.')
      startPublish(projectId, postId)
    }
    return next
  }

  // Stop a post that is scheduled, or being typed (before Post is pressed).
  function cancel(projectId: string, postId: string): XWebPost {
    const post = find(projectId, postId)
    if (!post) throw new Error('That post is gone.')
    if (post.state === 'posting') {
      cancelled.add(postId)
      return post
    }
    return decide(projectId, postId, 'reject')
  }

  function startPublish(projectId: string, postId: string): void {
    const job = d.queue.run(projectId, () => publishNow(projectId, postId)).catch(() => {})
    inflight.set(postId, job)
    void job.then(() => inflight.delete(postId))
  }

  async function publishNow(projectId: string, postId: string): Promise<void> {
    let post = find(projectId, postId)
    if (!post || post.state !== 'posting') return
    let attempted = false
    // Every way out of here uses the approval up: approving again is a new decision.
    const settle = (change: (p: XWebPost) => void) => {
      revoke(projectId, postId)
      update(projectId, postId, (p) => {
        change(p)
        delete p.seal
      })
    }
    const fail = (error: string) => {
      settle((p) => {
        p.state = 'failed'
        p.error = error
      })
      d.store.log(projectId, 'failed', `Couldn't post: ${error}`, { postId })
      d.notify(projectId, 'X: not posted', error)
    }
    try {
      // A safety cap, even with every post approved: per X account, across projects.
      const sent = postedAs(projectId, post.account)
      const day = sent.filter((p) => (p.postedAt ?? 0) > d.now() - DAY).length
      if (day >= X_WEB_LIMITS.postsPerDay) return fail(`${X_WEB_LIMITS.postsPerDay} posts in the last 24 hours is Evani.App's limit per account. Try again later.`)
      // Human pace: never two posts back to back (from any project on this account).
      const last = Math.max(d.store.state(projectId).lastPublishAt ?? 0, ...sent.map((p) => p.postedAt ?? 0))
      const wait = last + X_WEB_LIMITS.publishGapMs - d.now()
      if (wait > 0) await d.sleep(wait)
      post = find(projectId, postId)
      if (!post || post.state !== 'posting') return
      // Exactly what you approved, and still approved: the sealed text, account,
      // time and media, an approval not yet used, and the files unchanged.
      if (!approvedNow(projectId, post)) return fail('It changed after you approved it (or was never approved, or its approval was already used), so it wasn’t posted. Approve it again if it’s right.')
      if (post.media.some((m, i) => d.fileHash(m) !== post!.mediaHashes?.[i])) return fail(MEDIA_CHANGED)
      if (cancelled.has(postId)) {
        cancelled.delete(postId)
        settle((p) => (p.state = 'rejected'))
        d.store.log(projectId, 'rejected', 'You stopped it before it was sent.', { postId, by: 'user' })
        return
      }
      attempted = true
      // Used up now: whatever happens next, this approval can't send it twice.
      revoke(projectId, postId)
      const result = await d.publish(post, () => !cancelled.has(postId) && find(projectId, postId)?.state === 'posting')
      settle((p) => {
        p.state = 'posted'
        p.postedAt = d.now()
        if (result.url) p.url = result.url
      })
      d.store.log(projectId, 'posted', `Posted ${post.kind === 'reply' ? `a reply to @${post.replyTo?.handle}` : 'a post'}: ${post.text.slice(0, 140)}`, { postId, url: result.url })
    } catch (e) {
      const message = (e as Error)?.message || 'Something went wrong.'
      if ((e as { code?: string })?.code === 'cancelled') {
        settle((p) => (p.state = 'rejected'))
        d.store.log(projectId, 'rejected', 'You stopped it before it was sent.', { postId, by: 'user' })
      } else fail(message)
    } finally {
      cancelled.delete(postId)
      // It may have gone out even if X didn't confirm it: keep the gap either way.
      if (attempted) d.store.setState(projectId, (s) => (s.lastPublishAt = d.now()))
    }
  }

  // You pressed Post yourself in the X tab after Show draft, and the page showed
  // it going out: the draft is posted (Evani.App never pressed Post for it).
  // Only a draft still waiting: one that Approve has taken meanwhile is that
  // flow's to record, so nothing is counted twice. null: nothing changed.
  function markPostedByYou(projectId: string, postId: string, seen: { url?: string; text?: string; edited?: boolean }): XWebPost | null {
    const post = find(projectId, postId)
    if (!post || !SHOWABLE_STATES.includes(post.state)) return null
    const url = seen.url && parseStatusUrl(seen.url, d.base) ? parseStatusUrl(seen.url, d.base)!.url : undefined
    const next = update(projectId, postId, (p) => {
      p.state = 'posted'
      p.postedAt = d.now()
      p.decidedAt = d.now()
      p.manual = true
      if (url) p.url = url
      if (seen.edited) p.editedInX = true
      if (typeof seen.text === 'string') p.postedText = seen.text.slice(0, X_WEB_LIMITS.textMax)
      delete p.error
    })
    // A post from the account all the same: the gap before Evani.App's next one counts from now.
    d.store.setState(projectId, (s) => (s.lastPublishAt = d.now()))
    const what = post.kind === 'reply' ? `a reply to @${post.replyTo?.handle}` : 'a post'
    d.store.log(projectId, 'posted', `You posted ${what} yourself from the X tab${seen.edited ? ' (edited before posting)' : ''}: ${(seen.text ?? post.text).slice(0, 140)}`, {
      postId,
      by: 'user',
      ...(url ? { url } : {})
    })
    d.settleCard(postId, `You posted it yourself in the X tab${seen.edited ? ' (edited before posting)' : ''}.`)
    return next
  }

  // Scheduled posts that are due. Very late ones (Evani.App was closed) ask again.
  function tick(projectIds: string[]): void {
    const now = d.now()
    for (const projectId of projectIds) {
      for (const p of d.store.posts(projectId)) {
        if (p.state !== 'scheduled' || !p.at || p.at > now) continue
        if (now - p.at > X_WEB_LIMITS.overdueMs) {
          // Asked again: the old approval is withdrawn, so only a new Approve sends it.
          revoke(projectId, p.id)
          const next = update(projectId, p.id, (x) => {
            x.state = 'pending'
            delete x.seal
          })
          d.raiseCard(next, d.handle(projectId), `It was due ${new Date(p.at).toLocaleString()}, while Evani.App wasn't running. Post it now?`)
        } else {
          update(projectId, p.id, (x) => (x.state = 'posting'))
          startPublish(projectId, p.id)
        }
      }
    }
  }

  // After a restart: a post that was being typed when Evani.App closed isn't
  // retried. A scheduled post whose approval didn't survive the restart (the key
  // approvals are sealed with lives in memory only, xWeb.ts sealKey) asks again
  // now, with a card, instead of failing when it's due.
  function recover(projectIds: string[]): void {
    const now = d.now()
    for (const projectId of projectIds) {
      for (const p of d.store.posts(projectId)) {
        if (p.state === 'scheduled' && !approvedNow(projectId, p)) {
          revoke(projectId, p.id)
          const next = update(projectId, p.id, (x) => {
            x.state = 'pending'
            delete x.seal
          })
          const overdue = !!p.at && now - p.at > X_WEB_LIMITS.overdueMs
          d.raiseCard(
            next,
            d.handle(projectId),
            overdue
              ? `It was due ${new Date(p.at!).toLocaleString()}, while Evani.App wasn't running. Post it now?`
              : 'Evani.App restarted after you approved it, so it needs your OK again before it goes out.'
          )
          continue
        }
        if (p.state !== 'posting') continue
        revoke(projectId, p.id)
        update(projectId, p.id, (x) => {
          delete x.seal
          x.state = 'failed'
          x.error = 'Evani.App closed while posting it. Check X before trying again: it may or may not have been sent.'
        })
      }
    }
  }

  // Every open draft and card goes (the account was switched or the project removed).
  function dropOpen(projectId: string, why: string): void {
    const list = d.store.posts(projectId)
    let changed = false
    for (const p of list) {
      if (p.state === 'draft' || p.state === 'pending' || p.state === 'scheduled') {
        revoke(projectId, p.id)
        p.state = 'rejected'
        p.error = why
        p.updatedAt = d.now()
        delete p.seal
        d.settleCard(p.id, why)
        changed = true
      }
    }
    if (changed) d.store.savePosts(projectId, list)
  }

  return {
    runMode,
    setRunMode,
    noteSignedIn,
    draft,
    importShareDraft,
    editDraft,
    restore,
    archiveStale,
    decide,
    cancel,
    markPostedByYou,
    tick,
    recover,
    dropOpen,
    // Tests and the test hook: wait for posts being sent.
    settled: async (projectId: string) => {
      await Promise.all([...inflight.values()])
      await d.queue.idle(projectId)
    }
  }
}

export type XWebController = ReturnType<typeof createXWebController>
