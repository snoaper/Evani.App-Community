// Updates keep both PCs in step, the Evani.Link part (the owner, 2026-11-19: "Also make updates keep both PCs in step";
// REPO-26 (5), docs/two-pcs.md). The PCs tell each other at once over Evani.Link's app messages, on their own channel
// "evani.update" (as Sync with… uses "evani.sync" and Allow peripherals "evani.peripherals"):
//
//   sent       "I've just sent a new version to GitHub": the other PC checks GitHub now instead of within the minute.
//   hello      "This is the build I run": sent once each time a PC's link comes up (its first link after this start, or
//              again after the link dropped), and answered with the other PC's own, so a PC that was off or unlinked
//              finds the gap on its first link (see REPO-26 for the owner's words).
//   updated    The same as hello, from a PC whose update has just finished: its first greeting to each PC after the
//              restart onto a build it hadn't run before.
//   following  "I'm updating to match you": that PC's notice, "EXAMPLE-LAPTOP is updating to match this PC".
//   done       "I've restarted on the same version as you".
//   later      "Later was chosen here; I'll update to match you later".
//   gave-up    "I couldn't update to match you" (a clash, failed checks, unsaved work, the safety check): nothing changed.
//
// A message never decides anything: "sent", "hello" and "updated" only start the same GitHub check the minute's watch
// would (PeerBuildWatch below: only when the other PC's build is one this PC's doesn't already hold, once per pair of
// builds), and the rest only raise a notice made of fixed words, the other PC's name (cleaned) and a build number. A
// commit named in a message is never fetched, merged or built; what GitHub says is all that counts (pcSyncCore.ts), so
// a PC on the same or a newer build is never moved back. A message older than STALE_MS (it waited in the agent while
// this PC was away) or dated ahead is dropped.
//
// Only between PCs signed in to the same Evani account: a message goes only to, and is only taken from, a PC whose link
// is ready and for which Evani.Link reports it checked that PC's signed same-account proof (`account_proof:
// "verified"` in GET /v1/peers, syncLinkCore.ts SyncPeer.accountProof). Anything else is refused and logged (once per PC
// per start); fail closed: when Evani.Link can't say who is linked, nothing is read until it can.
//
// Without Evani.Link (off, not paired, the other PC away, another Evani.Link version: a link only works between
// identical versions, or no verified proof) nothing is sent or heard and the GitHub check each minute still finds the
// new version: the fallback is simply what already runs. Electron-free; wired in src/main/linkPair.ts and pcSync.ts.
// Tests: tests/pcSyncFollow.test.mjs, tests/pcSyncPeers.test.mjs (two simulated PCs).

import { plainName } from '../shared/linkPeripherals'
import type { PeerUpdateKind } from '../shared/pcSync'
import type { Rel } from './pcSyncCore'

export const UPDATE_CHANNEL = 'evani.update'
export const UPDATE_VERSION = 1
// A notice about an update older than this is no news any more.
export const STALE_MS = 15 * 60_000
// "sent" starts a check at most this often, whoever sends it.
export const CHECK_AT_MOST_EVERY_MS = 30_000
// A greeting is answered with this PC's build unless this PC told that PC its build less than this long ago (both
// greeting each other as one link comes up is one exchange, not four messages).
export const ANSWER_GAP_MS = 30_000

export type UpdateKind = 'sent' | 'hello' | 'updated' | PeerUpdateKind
const KINDS: readonly UpdateKind[] = ['sent', 'hello', 'updated', 'following', 'done', 'later', 'gave-up']
// Why a PC gave up: one of these or nothing (shared/pcSync.ts gaveUpWords has their words).
const WHYS = ['merge-conflict', 'merge-checks', 'uncommitted', 'audit', 'failed'] as const
const COMMIT = /^[0-9a-f]{40}$/

export interface UpdateMessage {
  k: 'update'
  v: number
  kind: UpdateKind
  commit: string // 40 hex, or '': hello/updated name the running build's commit (compared only with this PC's own git)
  build: number | null // the build number it is about
  name: string // the sending PC's name, for the notice
  why: string // gave-up: one of WHYS, else ''
  at: number // when it was sent (ms)
  re: boolean // hello/updated: an answer to the other PC's greeting (never answered itself)
}

export type UpdateNews = Pick<UpdateMessage, 'kind'> & Partial<Pick<UpdateMessage, 'commit' | 'build' | 'why' | 're'>>

export function updateBody(m: UpdateNews & { name: string; at: number }): string {
  return JSON.stringify({
    k: 'update',
    v: UPDATE_VERSION,
    kind: m.kind,
    commit: typeof m.commit === 'string' && COMMIT.test(m.commit) ? m.commit : '',
    build: Number.isSafeInteger(m.build) && (m.build as number) > 0 ? m.build : null,
    name: plainName(m.name),
    why: (WHYS as readonly string[]).includes(m.why ?? '') ? m.why : '',
    at: m.at,
    ...(m.re === true ? { re: true } : {})
  })
}

// Every field checked; anything else is dropped (null).
export function parseUpdate(body: unknown, now: number): UpdateMessage | null {
  if (typeof body !== 'string' || body.length > 2048) return null
  let j: any
  try {
    j = JSON.parse(body)
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.k !== 'update' || !Number.isSafeInteger(j.v) || j.v < 1) return null
  if (!KINDS.includes(j.kind)) return null
  if (!Number.isSafeInteger(j.at) || j.at > now + 60_000 || now - j.at > STALE_MS) return null
  return {
    k: 'update',
    v: j.v,
    kind: j.kind,
    commit: typeof j.commit === 'string' && COMMIT.test(j.commit) ? j.commit : '',
    build: Number.isSafeInteger(j.build) && j.build > 0 && j.build < 10_000_000 ? j.build : null,
    name: plainName(j.name),
    why: (WHYS as readonly string[]).includes(j.why) ? j.why : '',
    at: j.at,
    re: j.re === true
  }
}

// One paired PC as Evani.Link lists it. `accountProof`: Evani.Link checked, on the link that is up now, that PC's
// signed proof that it is signed in to this PC's own Evani account (syncLinkCore.ts peerOf). Left out: not proven.
export interface UpdatePeer {
  id: string
  name: string
  linked: boolean
  accountProof?: boolean
}

// The only PCs update messages go to and are taken from (the owner's brief, 2026-11-19: "Require the verified
// same-account proof before acting on any notice").
export const trustedPeer = (p: UpdatePeer | undefined | null): boolean => !!p && p.linked === true && p.accountProof === true

// The app-message calls it needs (syncLinkCore.ts makeSyncLink on UPDATE_CHANNEL gives them).
export interface UpdateLink {
  peers(): Promise<UpdatePeer[]>
  send(to: string, id: string, body: string): Promise<'delivered' | 'queued'>
  receive(after: number, waitMs: number): Promise<{ messages: { seq: number; from: string; id: string; body: string }[]; next: number }>
  ack(upTo: number): Promise<void>
}

// The build this PC runs, for the greeting: `fresh` while this start runs a build this PC hadn't run before (an update
// just finished), so its first greeting to each PC says "updated". null: nothing to tell (no version stamp, or not a copy
// that follows the other PC).
export interface MyBuild {
  commit: string
  build: number | null
  fresh: boolean
}

export interface UpdateLinkDeps {
  link: UpdateLink
  name(): string // this PC's name (its Windows name, as the owner calls it)
  now(): number
  newId(): string // 32 hex
  log(line: string): void
  // A message from a linked PC that passed the same-account check: `from` is its name as the message gives it, else as
  // Evani.Link knows it.
  heard(m: UpdateMessage, from: string): void
  myBuild?(): MyBuild | null
}

export class UpdateLinkFlow {
  private d: UpdateLinkDeps
  private after = 0
  // PCs greeted on the link that is up now: forgotten when their link drops (or loses its proof), so a reconnect greets
  // again. In memory only: every start of Evani.App greets every PC once more.
  private greeted = new Set<string>()
  // PCs this start already told "updated": a later greeting (after a reconnect) is a plain hello.
  private toldUpdated = new Set<string>()
  // When this PC last told each PC its build (a greeting or an answer).
  private toldAt = new Map<string, number>()
  // PCs whose messages were refused for want of the proof, logged once each per start.
  private refusedLogged = new Set<string>()

  constructor(d: UpdateLinkDeps) {
    this.d = d
  }

  // Tell every PC linked now that passed the same-account check. Never throws: no link, no such PC, or a refusal is 0
  // (the GitHub check still runs).
  async announce(news: UpdateNews): Promise<number> {
    let peers: UpdatePeer[] = []
    try {
      peers = (await this.d.link.peers()).filter(trustedPeer)
    } catch {
      return 0
    }
    const body = updateBody({ ...news, name: this.d.name(), at: this.d.now() })
    let told = 0
    for (const p of peers) {
      try {
        await this.d.link.send(p.id, this.d.newId(), body)
        told++
      } catch {
        this.d.log(`Couldn't tell ${plainName(p.name) || 'the other PC'} over Evani.Link (${news.kind}); the GitHub check still finds it`)
      }
    }
    if (told) this.d.log(`Told ${told} linked PC${told === 1 ? '' : 's'} over Evani.Link: ${news.kind}${news.build ? ` (build ${news.build})` : ''}`)
    return told
  }

  // The build exchange: each PC whose link has come up since the last look (the first time since this start, or again
  // after it dropped) and that passed the same-account check gets this PC's build once. Never throws; returns how many
  // were greeted now.
  async greet(): Promise<number> {
    let peers: UpdatePeer[]
    try {
      peers = await this.d.link.peers()
    } catch {
      return 0
    }
    const up = new Set(peers.filter(trustedPeer).map((p) => p.id))
    for (const id of [...this.greeted]) if (!up.has(id)) this.greeted.delete(id)
    let n = 0
    for (const p of peers) if (up.has(p.id) && !this.greeted.has(p.id) && (await this.greetOne(p))) n++
    return n
  }

  // False when there is nothing to tell or the send failed (then the next look tries again). `re`: an answer.
  private async greetOne(p: UpdatePeer, re = false): Promise<boolean> {
    let b: MyBuild | null = null
    try {
      b = this.d.myBuild?.() ?? null
    } catch {
      b = null
    }
    if (!b || !COMMIT.test(b.commit)) return false
    const kind: UpdateKind = b.fresh && !this.toldUpdated.has(p.id) ? 'updated' : 'hello'
    try {
      await this.d.link.send(p.id, this.d.newId(), updateBody({ kind, commit: b.commit, build: b.build, name: this.d.name(), at: this.d.now(), re }))
    } catch {
      this.d.log(`Couldn't tell ${plainName(p.name) || 'the other PC'} this PC's build over Evani.Link; it tries again shortly`)
      return false
    }
    this.greeted.add(p.id)
    this.toldAt.set(p.id, this.d.now())
    if (kind === 'updated') this.toldUpdated.add(p.id)
    this.d.log(`Told ${plainName(p.name) || 'the other PC'} this PC's build over Evani.Link: ${kind}${re ? ' (an answer)' : ''} (${b.build ? `build ${b.build}, ` : ''}${b.commit.slice(0, 8)})`)
    return true
  }

  // Read what came in, act on what is valid, fresh and from a PC that passed the same-account check, and acknowledge it
  // all. Fail closed: when Evani.Link can't say who is linked, nothing is taken and the cursor stays (read again next
  // time). Never throws.
  async poll(waitMs = 0): Promise<number> {
    let got: Awaited<ReturnType<UpdateLink['receive']>>
    try {
      got = await this.d.link.receive(this.after, waitMs)
    } catch {
      return 0
    }
    let peers = new Map<string, UpdatePeer>()
    if (got.messages.length) {
      try {
        peers = new Map((await this.d.link.peers()).map((p) => [p.id, p]))
      } catch {
        return 0
      }
    }
    let n = 0
    for (const m of got.messages) {
      const u = parseUpdate(m.body, this.d.now())
      if (!u) continue
      const p = peers.get(m.from)
      if (!trustedPeer(p)) {
        if (!this.refusedLogged.has(m.from)) {
          this.refusedLogged.add(m.from)
          const who = plainName(p?.name ?? '') || u.name || 'a paired PC'
          this.d.log(`Refused an update message (${u.kind}) from ${who}: Evani.Link hasn't confirmed it is signed in to your Evani account on a link that is up now. Nothing was done; the GitHub check still runs`)
        }
        continue
      }
      n++
      try {
        this.d.heard(u, u.name || plainName(p!.name))
      } catch {}
      // A greeting (not itself an answer) is answered with this PC's build, so the PC that greeted learns it too: that
      // PC may have just started while its link stayed up, so this PC's own greeting reached it while its app was closed
      // and went stale. Not when this PC told it moments ago (both greeting as one link comes up).
      const lastTold = this.toldAt.get(m.from)
      if ((u.kind === 'hello' || u.kind === 'updated') && !u.re && (lastTold === undefined || this.d.now() - lastTold >= ANSWER_GAP_MS)) await this.greetOne(p!, true)
    }
    if (got.next > this.after) {
      this.after = got.next
      try {
        await this.d.link.ack(got.next)
      } catch {}
    }
    return n
  }
}

// "sent" starts at most one check per CHECK_AT_MOST_EVERY_MS (a burst, or a PC sending it again and again, is one check).
export function checkGate(every = CHECK_AT_MOST_EVERY_MS): (now: number) => boolean {
  let last = -Infinity
  return (now) => {
    if (now - last < every) return false
    last = now
    return true
  }
}

// ---- What another PC's build means for this one ("sent", "hello", "updated") ----
//
// `rel`: where this PC's running build stands against the other PC's, by this PC's own git (pcSyncCore.ts relation):
// 'ahead' (the other PC's build is in this one's history), 'same', 'behind', 'diverged', or 'unknown' (that commit
// isn't in this folder yet). Never a downgrade: same or ahead does nothing (the other PC catches up by itself when it
// hears this PC's build). Otherwise this PC runs its own update check once for that pair of builds: GitHub (its own
// trusted source) decides whether there is anything to follow; nothing from the message is fetched, merged or built.
export type PeerBuildAction =
  | { kind: 'same' } // both on one build: nothing to do
  | { kind: 'ahead' } // this PC is newer: never moved back
  | { kind: 'check'; rel: Rel } // the other PC has something this PC's build doesn't: its own update check
  | { kind: 'repeat' } // already checked for exactly this pair of builds: nothing (no loop)
  | { kind: 'no-build' } // nothing to compare (no build named, or no version stamp here)

export function peerBuildAction(o: { mine: string | null; theirs: string; rel: Rel; asked: boolean }): PeerBuildAction {
  if (!o.mine || !COMMIT.test(o.theirs)) return { kind: 'no-build' }
  if (o.mine === o.theirs || o.rel === 'same') return { kind: 'same' }
  if (o.rel === 'ahead') return { kind: 'ahead' }
  if (o.asked) return { kind: 'repeat' }
  return { kind: 'check', rel: o.rel }
}

export interface PeerBuildDeps {
  installed(): string | null // the commit this PC's running build was made from
  relate(mine: string, theirs: string): Promise<Rel> // pcSyncCore.ts relation, in this PC's own folder
  check(why: string): void // start this PC's own update check (pcSync.ts checkPcSync): its own pipeline and source
  log(line: string): void
  now(): number
}

// Hears "sent", "hello" and "updated" (pcSync.ts pcSyncHeard). Remembers, for this start, each pair of builds it
// already checked for, so a greeting repeated on every reconnect, or two PCs greeting each other, start one check at
// most; a version that failed to install is then not tried again by the check either (pcSyncCore.ts decideSync,
// lastFollow).
export class PeerBuildWatch {
  private d: PeerBuildDeps
  private asked = new Set<string>()
  private sentGate = checkGate()

  constructor(d: PeerBuildDeps) {
    this.d = d
  }

  async heard(m: UpdateMessage, from: string): Promise<PeerBuildAction> {
    if (m.kind !== 'sent' && m.kind !== 'hello' && m.kind !== 'updated') return { kind: 'no-build' }
    const who = from || 'the other PC'
    const mine = this.d.installed()
    // "sent" without a commit (an older PC): the check as before, at most once per CHECK_AT_MOST_EVERY_MS.
    if (m.kind === 'sent' && !m.commit) {
      if (!this.sentGate(this.d.now())) return { kind: 'repeat' }
      this.d.check(`${who} sent a new version to GitHub`)
      return { kind: 'check', rel: 'unknown' }
    }
    let rel: Rel = 'unknown'
    if (mine && m.commit) {
      try {
        rel = await this.d.relate(mine, m.commit)
      } catch {
        rel = 'unknown'
      }
    }
    const pair = `${mine}>${m.commit}`
    const a = peerBuildAction({ mine, theirs: m.commit, rel, asked: this.asked.has(pair) })
    const which = `${m.build ? `build ${m.build}, ` : ''}${m.commit.slice(0, 8)}`
    switch (a.kind) {
      case 'same':
        this.d.log(`${who} runs the same build as this PC (${which}): nothing to do`)
        break
      case 'ahead':
        this.d.log(`${who} runs an older build (${which}) than this PC's: nothing to do here; it catches up by itself`)
        break
      case 'repeat':
        break
      case 'no-build':
        break
      case 'check':
        // "sent" keeps its rate limit; a hello or updated is limited by the pair alone.
        if (m.kind === 'sent' && !this.sentGate(this.d.now())) return { kind: 'repeat' }
        this.asked.add(pair)
        this.d.log(`${who} ${m.kind === 'updated' ? 'has just updated to' : m.kind === 'sent' ? 'sent' : 'runs'} ${which}, which this PC's build doesn't have (${rel}): checking for an update now`)
        this.d.check(`${who} ${m.kind}`)
        break
    }
    return a
  }
}
