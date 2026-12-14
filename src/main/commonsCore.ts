// Evani.commons in Evani.App, without Electron (docs/evani-commons.md section 5; the model: src/shared/commons.ts;
// wired in commons.ts). It answers the built-in tab's "commons" ability:
//
//   status, list, item, published   reads from the Evani server (the public routes; no card)
//   download                        a published version, checked (its size, SHA-256, the strict ZIP read, every
//                                   package rule and the server's content hash), written into the project at
//                                   evani/commons/<asset>/<style>/<hash12>/, never over an existing folder
//   share                           the folder is checked like the server checks it, and the round's trust record
//                                   (see REPO-09), then the Share card (source 'commons'). Only the owner's
//                                   own click on Share uploads, only the files the card showed (the ZIP's fingerprint),
//                                   as the account the card named; never an answer decided while he was away (the
//                                   evani_publish card's rules). An uncertified round is an own version: refused here
//   autoShare                       a better Official catalogue round scored by a trusted reviewer, sent with no
//                                   card (the owner's card answer, 2026-11-07: "Yes, send automatically"; Bible
//                                   REPO-09): always on since 2026-11-21 (no switch, no ask), the same folder, package and trust checks as
//                                   share, an Official item on the server, a trusted reviewer, a score above the
//                                   published one, once per package (its content hash). The server holds every
//                                   certified version for the owner's approval. Since 2026-11-12 (his card "Yes, send on its own",
//                                   REPO-22): also a round that reached its column's goal; a wait is { waiting,
//                                   retry_after_ms }, never a failure; the same package is { already, submission }
//   autoShareSetting                kept for older tab copies only: sending is always on (the owner, 2026-11-21, REPO-09),
//                                   so it changes nothing and answers { on: true, always: true }
//   reportError                     the tab's error report (an outage, a failed send), kept with Evani.App's own error
//                                   reports; no card, sent only with the owner's consent
//   submissions, follow             a send's progress (waiting for the owner, live, refused), pushed to the tab (evani.on("commons"))
//   mine, mine/add, mine/use, mine/replace   My items (unofficial, commonsMineCore.ts): the owner's own items on this PC, the same
//                                   list in every project; add and use (it copies the reference into the project) need a
//                                   click. Never shared: share and the upload refuse them (-32012), the server is never asked
//   loadInDev                       Load in Evani.dev (commonsLoadCore.ts): the item's load plan built and shown in the
//                                   project's Evani.dev tab; only from a real click (-32007), -32003 when that tab is hidden,
//                                   or once, with no new click, on that click's grant (loadInDevAfter, commonsLoadCore.ts)
//   loadInDevAfter                  the grant: from the owner's click on Load when the tab packs or repairs first
//
// No token, key or signed link ever reaches the tab or a card.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { checkCommonsFiles, hash12Of, halfStars, readTrustBlock, trustSendProblem, trustPackageProblem, trustPromptProblem, firstVersionPrompt, trustedModelOf, modelIdentity, NOT_CERTIFIED_LEAD, modelsDisagree, firstMakerProblem, type TrustBlock, type CertifiedPrompt, MAX_COMMONS_FILES, MAX_COMMONS_ZIP_BYTES, PACKAGE_FILES, readCommonsZip, ASSET_KEY_RE, STYLE_RE, HASH12_RE, FINAL_STATES, commonsFolderProblem, commonsPathProblem, trustedReviewer, goalReached, goalWords, readAutoGoal, readTotal100, type AutoGoal, type AutoSendRule } from '../../platform/protocol/commons'
import { writeStoredZip, type ZipFile } from '../../platform/protocol/strictZip'
import {
  COMMONS_CLICK_METHODS,
  COMMONS_EVENT_CHANNEL,
  COMMONS_METHODS,
  COMMONS_TAB_ID,
  COMMONS_RPC,
  COMMONS_SHARE_OPTIONS,
  commonsCardWords,
  commonsDownloadFolder,
  submissionWords,
  withTriangleBudget,
  type CommonsEvent,
  type CommonsShareCard,
  type CommonsSubmissionView
} from '../shared/commons'
import type { AskRequest } from '../shared/askUser'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { isMyItemKey, myItemShareWords } from '../shared/commonsMine'
import type { RaiseInput } from './askUserCore'
import type { MyItems } from './commonsMineCore'
import type { LockEntry } from '../shared/commonsLock'
import type { MyScenes } from './commonsScenesCore'
import type { SceneDesk } from './commonsSceneDeskCore'
import type { CommonsCatalogue } from './commonsLiveCore'
import { createReads, READ_JSON_TTL_MS, READ_MISS_TTL_MS, READ_PICTURE_TTL_MS, type ReadsDeps } from './commonsReads'
import type { CommonsLoad } from './commonsLoadCore'
import type { CommonsManifest } from '../../platform/protocol/commons'

// The part of the library client this uses (evaniPlatformCore.ts EvaniPlatformClient).
export interface CommonsClient {
  localStatus(): Promise<{ signedIn: boolean; handle?: string }>
  commonsPublic(p: string, query?: Record<string, string | undefined>): Promise<any>
  // trust: the round's trust record (checked here first: trustFor); the server refuses a send without a certified one.
  commonsShare(zip: Buffer, x: { asset: string; style: string; area: string; contentHash: string; trust: unknown; trustSeen?: unknown; auto?: { reviewerModel: string; goal?: AutoGoal; total?: number; rule?: AutoSendRule } }): Promise<any>
  // What the server does with a send (GET /v1/harness/commons/abilities, 2026-11-12); an older server throws (not found).
  commonsAbilities?(): Promise<{ send?: Record<string, unknown> } | null>
  commonsSubmission(id: string): Promise<any>
  // The owner's new certified reference prompt (POST /v1/harness/commons/admin/<asset>/<style>/prompt; his account only).
  commonsUpdatePrompt?(asset: string, style: string, x: { promptId: string; fromVersion: number; text: string }): Promise<{ ok: true; prompt_id: string; prompt_version: number; prompt_sha256: string }>
  commonsRollback?(asset: string, style: string, x: { why: string; toEngine?: boolean }): Promise<{ ok: boolean; why: string; to?: string | null }>
  commonsMine(): Promise<any[]>
  commonsPackage(asset: string, style: string, version: string): Promise<{ zip: Buffer; contentHash: string }>
  commonsPicture(publicPath: string, maxBytes?: number): Promise<string | null>
}

export interface CommonsDeskDeps {
  client(): CommonsClient
  server(): string | null
  projectDir(projectId: string): string
  raise(input: RaiseInput): AskRequest | null
  settle(match: (r: AskRequest) => boolean, why: string): void
  // To the tab's page in that project (rides the agent-event channel, channel: "commons").
  emit(projectId: string, tabId: string, event: CommonsEvent): void
  newId(): string
  now(): number
  later?(fn: () => void, ms: number): void // the follow-up timer (tests drive it by hand)
  log?(line: string): void
  // How the server reads are paced (commonsReads.ts); tests pass a fast sleep. The defaults are right for the app.
  reads?: Pick<ReadsDeps, 'sleep' | 'delaysMs' | 'atOnce'>
  // The auto-share switch and what went out automatically, kept by Evani.App (never by the tab). Without these, in memory.
  loadAuto?(): unknown
  saveAuto?(s: AutoShareState): void
  // A package that must never leave this PC (an unofficial My item: commonsMineCore.ts myItemShareBlock), or null.
  shareBlock?(files: ZipFile[]): string | null
  // My items (unofficial, commonsMineCore.ts): the owner's own items, one list for the PC. Never shared: share and
  // the upload after the card refuse their packages (shareBlock), and the server is never asked about them.
  mine?: MyItems
  // The project's Evani.commons register (TOOL-43; commonsRegisterCore.ts): an item this desk brought into a project.
  recordUse?(projectId: string, entry: Partial<LockEntry> & { id: string }): void
  // The register view and the owner's Not now (commonsRegister.ts).
  register?: { view(projectId: string, told?: unknown): unknown; notNow(projectId: string, id: unknown, ref: unknown): unknown }
  // Scenes of your own (commonsScenesCore.ts): one list for the PC, community scenes, never sent from here.
  scenes?: MyScenes
  // "Build your own scene" (commonsSceneDeskCore.ts): the scene window's chat, its AI helper and its 3D view. `helperOf`:
  // Evani.App's own record of an agent's action call → the tab helper it is (its agent id), never an argument.
  sceneDesk?(): SceneDesk | null
  helperOf?(who: string): { tabId: string; projectId: string; agentId?: string } | null
  // The live library (commonsLiveCore.ts) and which copy of the tab runs (tabBundlesCore.ts).
  catalogue?: Pick<CommonsCatalogue, 'answer'>
  tabCopy?(tabId: string): { version: string | null; from: 'update' | 'shipped' }
  // The tab's error report (reportError): kept with Evani.App's own error reports (crashReport.ts recordCrash), which go
  // out only with the owner's consent. Its id, or null when it wasn't kept.
  reportError?(r: CommonsErrorReport): string | null
  // Load in Evani.dev (commonsLoadCore.ts): build the item's load plan and show it in the project's Evani.dev tab.
  load?: Pick<CommonsLoad, 'load' | 'grant'>
  // Evani.App's own record of the reviewer helper that scored a round (Evani.Dev's v2 note: "the reviewer model confirmed
  // from Evani.App's OWN record of the reviewer helper session"): a helper Evani.App started for this tab in this project,
  // read from its own session (commons.ts: commonsAttestCore.ts readReviewerSession), which must hold its own review of
  // that round; `model`: the exact id every response reported. Without it nothing is certified (no send goes).
  reviewerSeen?(projectId: string, tabId: string, agentId: string, round: number | null): { model: string } | { why: string } | Promise<{ model: string } | { why: string }>
  // The review of that round Evani.App saw that helper post through the tab, with the model it recorded from its own record of
  // the session then (commonsReviewSeenCore.ts); null when it saw none. Checked before reviewerSeen.
  reviewRecord?(projectId: string, tabId: string, item: string, thread: string, round: number | null, column?: number | null): { model: string; score: number | null; scores?: number[]; author: string | null; selfReview: boolean } | null
  // The model of the helper that MADE a round, from Evani.App's own record of its session (commons.ts: commonsAttestCore.ts
  // authorModelSeen). A first version's maker must be trusted (REPO-09): without it no first version is sent.
  authorSeen?(projectId: string, tabId: string, agentId: string, round: number | null): { model: string } | { why: string } | Promise<{ model: string } | { why: string }>
}

export interface CommonsErrorReport {
  kind: 'server-unreachable' | 'send-failed' | 'server-check-wait'
  item: string | null // asset@style
  round: number | null
  message: string
  tries: number | null
  at: string // ISO
  line: string // the whole report in one plain line
}

// ---- The trust record (see REPO-09; protocol/commonsTrust.ts; Evani.Dev's v2 note) ----
// What the tab sent with a round, read and checked as the server checks it: a certified record (v 2) whose reviewer is a
// trusted model from the provider it names (any model may make it), naming the item's certified reference prompt and
// locked reference, waiting for the owner, and agreeing with the package's own score and models. The problem, in plain
// words, starts "Not certified, so it is an own version". The item's own prompt and lock are checked once it is read
// (promptOf, lockedOf), and the reviewer's model against Evani.App's own record of its helper (confirmReviewer).
export function trustFor(raw: unknown, m: CommonsManifest): { trust: TrustBlock } | { problem: string } {
  const t = readTrustBlock(raw)
  const sendProblem = trustSendProblem(t)
  if (sendProblem || !t || typeof t === 'string') return { problem: sendProblem ?? 'Not certified, so it is an own version.' }
  // The package's own reference stands in for the lock here; the item's locked one is checked once it is read.
  const pkg = trustPackageProblem(t, { locked: t.reference_sha256, manifest: m })
  return pkg ? { problem: pkg } : { trust: t }
}
// The item's certified reference prompt from the server's public item view ({ item: { prompt_id, prompt_version,
// prompt_sha256 } }), or null (an older server, or no item).
export function promptOf(v: unknown): CertifiedPrompt | null {
  const it = (v as { item?: { prompt_id?: unknown; prompt_version?: unknown; prompt_sha256?: unknown } } | null)?.item
  if (!it || typeof it.prompt_id !== 'string' || !Number.isInteger(it.prompt_version) || typeof it.prompt_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(it.prompt_sha256)) return null
  return { id: it.prompt_id, version: it.prompt_version as number, sha256: it.prompt_sha256 }
}
// The item's locked reference SHA-256 from the server's public item view ({ item: { reference: { sha256 } } }), or null.
export function lockedOf(v: unknown): string | null {
  const sha = (v as { item?: { reference?: { sha256?: unknown } } } | null)?.item?.reference?.sha256
  return typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha) ? sha : null
}
// What a send is checked against: the item's certified prompt and locked picture; or, for an item Evani.app holds nothing of
// (`view` null: its read answered not-found), the package's own prompt as version 1 and its own picture, which become the new
// Community item's when the first send creates it (REPO-22, the owner's card of 2026-11-22). A first version is always for the
// Community area (only the owner makes Official items). first: true when it is one.
export function sendAgainst(view: unknown, m: CommonsManifest): { held: CertifiedPrompt | null; locked: string | null; first: boolean } {
  if (view) return { held: promptOf(view), locked: lockedOf(view), first: false }
  const prompt = typeof m.reference?.prompt === 'string' ? m.reference.prompt.trim() : ''
  return { held: prompt ? firstVersionPrompt(`${m.asset.key}@${m.asset.style}`, sha256Of(Buffer.from(prompt, 'utf8'))) : null, locked: m.reference?.sha256 ?? null, first: true }
}
const sha256Of = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
// A first version sent as Official would be refused by the server ("Official items are made by the owner"): said here first.
export const FIRST_AS_OFFICIAL = `${NOT_CERTIFIED_LEAD}: Evani.app has nothing of this item yet, so its first version goes to the Community area, where it waits for the owner’s approval; this package says Official, and only the owner makes Official items.`

// The old MCP submit tool (evani_commons_submit) and its read of Evani.Dev's checker are gone: the tool is switched off
// (the owner's own card answer, 29 Nov 2026; Bible TOOL-05) and only refuses (commonsOldRetiredCore.ts retiredSubmitAnswer).

// "The server has no engine pack for engine commit <12 hex>, …": that commit's prefix, or null.
export const engineGapOf = (reason: unknown): string | null => /no engine pack for engine commit ([0-9a-f]{7,40})\b/.exec(String(reason ?? ''))?.[1] ?? null

// What autoShare keeps: `on` (always true since 2026-11-21: a round that beats the website is sent, never asked; REPO-09),
// and per asset@style the last round sent
// (one send per asset, style and round) and the last try (a pause between tries, so a failing send never storms).
// sent[key].contentHash (2026-11-12): the package that went; the same package again answers { already }, a re-packed
// round (a new hash) goes again. Older records have only the round: the server's own same-package check decides those.
export interface AutoShareState {
  on: boolean
  // author: the author's model as signed (family@major.minor); authorWhy: why none was, though the tab named its thread.
  sent: Record<string, { round: number; at: number; id: string; contentHash?: string; author?: string; authorWhy?: string }>
  tried: Record<string, number>
  recent: number[] // when each automatic send went out, the last hour's
}
export const AUTO_SHARE_GAP_MS = 10 * 60 * 1000 // between two tries for the same asset and style
export const AUTO_SHARE_PER_HOUR = 60 // in all: a one-time catch-up of every catalogue item fits, a runaway doesn't
// A refusal that isn't the round's fault and passes by itself: an older server can't build the engine commit yet, it can't be
// reached, or it's busy. The answer then says "try again later", which the tab reads as "wait and send it again by
// itself" (its daily-limit path), never "press Share": an eligible automatic send never needs the owner's click.
export const autoShareWaits = (why: string): boolean => /no engine pack for engine commit|Can’t reach the Evani server|try again later|\b(429|502|503|504)\b|busy/i.test(why)
export const autoShareLater = (why: string): string => `Evani.app can’t take it yet: ${why.replace(/[.\s]+$/, '')}. Nothing is lost; try again later (it is sent again by itself, no click needed).`
const HOUR_MS = 60 * 60 * 1000
// How long a waiting send waits before the tab sends it again (retry_after_ms). The engine gap (only from a server from
// before the trusted models) is long, so the tab's resend shouldn't use up the day's uploads.
export const ENGINE_WAIT_MS = 3 * HOUR_MS
export const SERVER_WAIT_MS = 5 * 60 * 1000 // the server busy or out of reach
export const SENDING_WAIT_MS = 60 * 1000 // a round of the same item is on its way now
export const SEND_READY_MS = 10 * 60 * 1000 // how often status() asks the server what it does with a send
export const REPORT_AGAIN_MS = 30 * 60 * 1000 // the same error report (kind, item, round) is kept once in this time
export const REPORTS_PER_HOUR = 20

export function readAutoShareState(raw: unknown): AutoShareState {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
  const sent: AutoShareState['sent'] = {}
  for (const [k, v] of Object.entries<any>(o.sent && typeof o.sent === 'object' ? o.sent : {})) if (v && Number.isInteger(v.round) && Number.isFinite(v.at)) sent[k] = { round: v.round, at: v.at, id: String(v.id ?? ''), ...(typeof v.contentHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(v.contentHash) ? { contentHash: v.contentHash } : {}), ...(typeof v.author === 'string' && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(v.author) ? { author: v.author } : {}), ...(typeof v.authorWhy === 'string' && v.authorWhy ? { authorWhy: v.authorWhy.slice(0, 300) } : {}) }
  const tried: AutoShareState['tried'] = {}
  for (const [k, v] of Object.entries<any>(o.tried && typeof o.tried === 'object' ? o.tried : {})) if (Number.isFinite(v)) tried[k] = v
  return { on: true, sent, tried, recent: Array.isArray(o.recent) ? o.recent.filter((t: unknown) => Number.isFinite(t)).slice(-500) : [] }
}

type Answer = { result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }
const err = (code: number, message: string, data?: Record<string, unknown>): Answer => ({ error: { code, message, ...(data ? { data } : {}) } })
const sha256Hex = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
const plain = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 400)
const FOLLOW_MS = 20_000
const FOLLOW_FOR_MS = 3 * 60 * 60 * 1000

// A folder inside the project (its real path too: no link out), or why not.
export function folderInProject(projectDir: string, rel: unknown): { abs: string; rel: string } | string {
  if (typeof rel !== 'string' || !rel.trim() || rel.length > 300 || path.isAbsolute(rel) || /^[a-z]:/i.test(rel)) return 'Give the package folder as a path inside this project.'
  const clean = rel.replace(/\\/g, '/').replace(/\/+$/, '')
  if (clean.split('/').some((s) => s === '..' || s === '')) return 'Give the package folder as a path inside this project.'
  const abs = path.resolve(projectDir, clean)
  let real: string
  let root: string
  try {
    real = fs.realpathSync(abs)
    root = fs.realpathSync(projectDir)
  } catch {
    return `There is no folder “${clean}” in this project.`
  }
  const inside = (base: string, p: string) => {
    const r = path.relative(base, p)
    return !!r && !r.startsWith('..') && !path.isAbsolute(r)
  }
  if (!inside(root, real)) return 'That folder isn’t inside this project.'
  if (!fs.statSync(real).isDirectory()) return `“${clean}” isn’t a folder.`
  return { abs: real, rel: clean }
}

// The package's files from a folder: only the names the format allows, plain files only, within the limits.
export function readPackageFolder(dir: string): { files: ZipFile[] } | { problems: string[] } {
  const files: ZipFile[] = []
  const problems: string[] = []
  let total = 0
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        problems.push(`${r} is a link; a package holds plain files only.`)
        continue
      }
      if (e.isDirectory()) {
        const why = commonsFolderProblem(r)
        if (why) problems.push(why)
        else walk(path.join(abs, e.name), r)
        continue
      }
      const why = commonsPathProblem(r)
      if (why) {
        problems.push(why)
        continue
      }
      const body = fs.readFileSync(path.join(abs, e.name))
      total += body.length
      files.push({ path: r, body })
    }
  }
  try {
    walk(dir, '')
  } catch (e) {
    return { problems: [`The folder can’t be read: ${plain(e)}`] }
  }
  if (files.length > MAX_COMMONS_FILES) problems.push(`A package holds up to ${MAX_COMMONS_FILES} files.`)
  if (total > MAX_COMMONS_ZIP_BYTES) problems.push(`A package can be up to ${MAX_COMMONS_ZIP_BYTES / 1024 / 1024} MB.`)
  return problems.length ? { problems } : { files }
}

// commons.json first, then the rest in name order: the same bytes every time for the same files.
export function packageZip(files: readonly ZipFile[]): Buffer {
  const first = files.filter((f) => f.path === PACKAGE_FILES.manifest)
  const rest = files.filter((f) => f.path !== PACKAGE_FILES.manifest).sort((a, b) => (a.path < b.path ? -1 : 1))
  return writeStoredZip([...first, ...rest])
}

interface PicturesWanted { reference: boolean; thumbs: number; versions: number }
const clampInt = (v: unknown, max: number, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : dflt)
// What item's `pictures` setting asks for (see withPictures).
export function picturesWanted(v: unknown): PicturesWanted {
  if (v === false) return { reference: false, thumbs: 0, versions: 0 }
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  return { reference: o.reference !== false, thumbs: clampInt(o.thumbs, 8, 8), versions: clampInt(o.versions, 4, 4) }
}

export function createCommonsDesk(d: CommonsDeskDeps) {
  const following = new Map<string, { projectId: string; tabId: string; name: string; asset: string; style: string; until: number; last: string; auto?: true }>()
  const later = d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.())

  // Every server READ goes through the burst-safe reader (commonsReads.ts): a small cap, a bounded retry when the server is
  // busy, identical reads shared. Uploads (commonsShare) never do.
  const reads = createReads({ now: () => d.now(), log: d.log, ...d.reads })
  const readPublic = (p: string, query?: Record<string, string | undefined>, o: { fresh?: boolean } = {}): Promise<any> =>
    reads.once(`public:${p}?${JSON.stringify(query ?? {})}`, () => reads.run(`read ${p || '/'}`, () => d.client().commonsPublic(p, query)), { ttlMs: READ_JSON_TTL_MS, fresh: o.fresh })

  const readsOk = (asset: unknown, style: unknown): asset is string => typeof asset === 'string' && ASSET_KEY_RE.test(asset) && typeof style === 'string' && STYLE_RE.test(style)

  async function signedIn(): Promise<string | null> {
    const s = await d.client().localStatus().catch(() => ({ signedIn: false } as { signedIn: boolean; handle?: string }))
    return s.signedIn && s.handle ? s.handle : null
  }

  function emitOf(projectId: string, tabId: string, s: Pick<CommonsSubmissionView, 'id' | 'asset' | 'style' | 'state' | 'reason' | 'server_score' | 'published_score'> & Partial<Pick<CommonsSubmissionView, 'version_id' | 'content_hash' | 'round'>> | { id: string; asset: string; style: string; state: CommonsEvent['state']; reason?: string }) {
    const which = s as Partial<Pick<CommonsSubmissionView, 'version_id' | 'content_hash' | 'round'>>
    const ev: CommonsEvent = {
      channel: COMMONS_EVENT_CHANNEL,
      eventId: `cm-${d.newId()}`,
      type: 'submission',
      id: s.id,
      asset: s.asset,
      style: s.style,
      state: s.state,
      ...(s.reason ? { reason: s.reason } : {}),
      ...('server_score' in s && s.server_score !== undefined ? { server_score: s.server_score, published_score: s.published_score ?? null } : {}),
      ...(typeof which.version_id === 'string' ? { version_id: which.version_id } : {}),
      ...(typeof which.content_hash === 'string' ? { content_hash: which.content_hash } : {}),
      ...(Number.isInteger(which.round) ? { round: which.round } : {})
    }
    try {
      d.emit(projectId, tabId, ev)
    } catch (e) {
      d.log?.(`[commons] couldn’t tell the tab: ${plain(e)}`)
    }
  }

  // Follows a submission until it is final (waiting for the owner, live or refused), telling the tab each change; a heads-up card at the end.
  function follow(id: string) {
    later(() => void tick(id), FOLLOW_MS)
  }
  async function tick(id: string): Promise<void> {
    const f = following.get(id)
    if (!f) return
    let s: CommonsSubmissionView | null = null
    try {
      s = await reads.run(`submission ${id}`, () => d.client().commonsSubmission(id))
    } catch (e) {
      d.log?.(`[commons] couldn’t read submission ${id}: ${plain(e)}`)
    }
    if (s && s.state !== f.last) {
      f.last = s.state
      emitOf(f.projectId, f.tabId, s)
      if (FINAL_STATES.includes(s.state)) {
        following.delete(id)
        // An automatic send tells the owner only when one waits for his approval; the tab hears every outcome.
        if (f.auto && s.state !== 'held') return
        d.raise({ source: 'commons', key: `commons-done:${id}`, projectId: f.projectId, agentId: 'evani-app', thread: 'Evani.commons', fyi: true, original: { question: s.state === 'refused' ? `“${f.name}” wasn’t taken.` : s.state === 'held' ? `“${f.name}” waits for the owner’s approval.` : `“${f.name}” is live on Evani.app.`, reason: submissionWords(s, f.name), impact: '' } })
        return
      }
    }
    if (d.now() < f.until) follow(id)
    else following.delete(id)
  }

  // visible: the tab's own page, shown; session: this load of that page (customTabsCore.ts). Only Load in Evani.dev reads them.
  async function call(ctx: { projectId: string; tabId: string; gesture: boolean; hidden: boolean; visible?: boolean; session?: string; agent?: { who: string; own: boolean } }, method: string, p: Record<string, unknown>): Promise<Answer> {
    // Load in Evani.dev checks the click itself (commonsLoadCore.ts): a real click, or once on that click's grant.
    if (COMMONS_CLICK_METHODS.includes(method) && !(method === COMMONS_METHODS.loadInDev && d.load) && (!ctx.gesture || ctx.hidden)) return err(COMMONS_RPC.needsClick, method === COMMONS_METHODS.share ? 'Sharing needs a click on Share in the visible tab.' : method === COMMONS_METHODS.mineAdd ? 'Adding your own item needs a click on Add to My items in the visible tab.' : method === COMMONS_METHODS.mineUse ? 'Using your own item here needs a click in the visible tab.' : method === COMMONS_METHODS.mineReplace ? 'Changing your own item’s picture needs a click in the visible tab.' : method === COMMONS_METHODS.mineRemove ? 'Deleting your own item needs a click on Delete in the visible tab.' : method === COMMONS_METHODS.mineDraft ? 'Making your own item an Evani.commons item needs a click on Create draft in the visible tab.' : method === COMMONS_METHODS.sceneAdd || method === COMMONS_METHODS.sceneExtend || method === COMMONS_METHODS.sceneBuildOn || method === COMMONS_METHODS.sceneChat || method === COMMONS_METHODS.sceneRename || method === COMMONS_METHODS.sceneShow ? 'Making or changing a scene of your own needs a click in the visible tab.' : method === COMMONS_METHODS.loadInDev || method === COMMONS_METHODS.loadInDevAfter ? 'Loading in Evani.dev needs a click on Load in Evani.dev in the visible tab.' : method === COMMONS_METHODS.updatePrompt ? 'Changing a certified reference prompt needs the owner’s own click in the visible tab.' : method === COMMONS_METHODS.rollback ? 'Rolling back a live version needs the owner’s own click on Roll back in the visible tab.' : 'Downloading needs a click in the visible tab.')
    // One of the owner's own items is never looked up on, or downloaded from, the server.
    if ((method === COMMONS_METHODS.item || method === COMMONS_METHODS.published || method === COMMONS_METHODS.download) && isMyItemKey(p.asset)) return err(COMMONS_RPC.unofficial, myItemShareWords().replace(', so nothing was sent.', ': Evani.app has nothing for it.'))
    try {
      switch (method) {
        case COMMONS_METHODS.status: {
          const handle = await signedIn()
          const server = d.server()
          // autoShare: always on (REPO-09, 2026-11-21); autoShare and askBeforeSending stay in the answer for older tab copies.
          // approvals_url: the owner's approvals page; send: may the tab send on its own right now (sendReady).
          return {
            result: {
              signedIn: !!handle,
              handle,
              server,
              autoShare: true,
              askBeforeSending: false,
              ...(server && /^https?:\/\//.test(server) ? { approvals_url: `${server.replace(/\/+$/, '')}/v1/account/commons` } : {}),
              send: await sendReady(handle),
              // The site owner's own account (the server's abilities say so): the tab shows his prompt update only then; the
              // server still refuses anyone else.
              ...(handle && (await abilities())?.owner === true ? { owner: true } : {}),
              ...(d.tabCopy ? { tab: d.tabCopy(ctx.tabId) } : {})
            }
          }
        }
        case COMMONS_METHODS.reportError:
          return reportError(p)
        case COMMONS_METHODS.catalogue: {
          if (!d.catalogue) return err(COMMONS_RPC.notAllowed, 'The live library isn’t available in this version of Evani.App.')
          return { result: await d.catalogue.answer({ projectId: ctx.projectId, tabId: ctx.tabId }, { refresh: p.refresh === true }) }
        }
        case COMMONS_METHODS.autoShare:
          return await autoShare(ctx.projectId, ctx.tabId, p)
        case COMMONS_METHODS.sendCheck:
          return await sendCheck(ctx.projectId, ctx.tabId, p)
        case COMMONS_METHODS.autoShareSetting:
          // No switch any more (see REPO-09, 2026-11-21). An older tab copy's switch still calls this: it changes nothing and
          // says so.
          if (p.on === false) d.log?.('[commons] an older tab asked to stop automatic sending; sending is always on, so nothing changed')
          return { result: { on: true, always: true } }
        case COMMONS_METHODS.list: {
          const area = p.area === 'official' || p.area === 'community' ? p.area : undefined
          const q = typeof p.q === 'string' ? p.q.slice(0, 100) : undefined
          const r = await readPublic('', { area, q })
          return { result: { items: Array.isArray(r?.items) ? r.items.map(withTriangleBudget) : [] } }
        }
        case COMMONS_METHODS.item:
        case COMMONS_METHODS.published: {
          if (!readsOk(p.asset, p.style)) return err(COMMONS_RPC.invalidParams, 'Give the asset key and art style, e.g. { asset: "rocks-pebbles", style: "photoreal" }.')
          const base = `/${encodeURIComponent(p.asset)}/${encodeURIComponent(p.style as string)}`
          if (method === COMMONS_METHODS.item) return { result: { item: withTriangleBudget(await withPictures((await readPublic(base))?.item, picturesWanted(p.pictures))) } }
          try {
            return { result: await readPublic(`${base}/published`) }
          } catch (e) {
            if ((e as { code?: string }).code === 'none-published') return { result: { none: true } }
            throw e
          }
        }
        case COMMONS_METHODS.download:
          return await download(ctx.projectId, p)
        case COMMONS_METHODS.share:
          return await share(ctx.projectId, ctx.tabId, p)
        case COMMONS_METHODS.updatePrompt:
          return await updatePrompt(p)
        case COMMONS_METHODS.rollback:
          return await rollbackLive(p)
        case COMMONS_METHODS.loadInDev: {
          if (!d.load) return err(COMMONS_RPC.notAllowed, 'Load in Evani.dev isn’t available in this version of Evani.App.')
          const r = await d.load.load(ctx, p)
          return 'result' in r ? { result: r.result } : err(r.error.code, r.error.message)
        }
        case COMMONS_METHODS.loadInDevAfter: {
          if (!d.load) return err(COMMONS_RPC.notAllowed, 'Load in Evani.dev isn’t available in this version of Evani.App.')
          const r = d.load.grant(ctx, p)
          return 'result' in r ? { result: r.result } : err(r.error.code, r.error.message)
        }
        case COMMONS_METHODS.submissions: {
          if (!(await signedIn())) return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
          return { result: { submissions: await reads.run('my submissions', () => d.client().commonsMine()) } }
        }
        // The project's Evani.commons register (TOOL-43): read only, and the owner's Not now (remembered on this PC).
        case COMMONS_METHODS.register: {
          if (!d.register) return err(COMMONS_RPC.notAllowed, 'The register isn’t available in this version of Evani.App.')
          return { result: d.register.view(ctx.projectId, p.told) }
        }
        case COMMONS_METHODS.registerNotNow: {
          if (!d.register) return err(COMMONS_RPC.notAllowed, 'The register isn’t available in this version of Evani.App.')
          const r = d.register.notNow(ctx.projectId, p.id, p.ref) as { problem?: string }
          return r && typeof r.problem === 'string' ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        // My items: on this PC only (no client, no server).
        case COMMONS_METHODS.mine: {
          if (!d.mine) return err(COMMONS_RPC.notAllowed, 'My items isn’t available in this version of Evani.App.')
          return { result: d.mine.list(d.projectDir(ctx.projectId)) }
        }
        case COMMONS_METHODS.mineAdd: {
          if (!d.mine) return err(COMMONS_RPC.notAllowed, 'My items isn’t available in this version of Evani.App.')
          const r = d.mine.add({ name: p.name, style: p.style, picture: p.picture, from: p.from, prompt: p.prompt, projectDir: d.projectDir(ctx.projectId) })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.minePicture: {
          if (!d.mine) return err(COMMONS_RPC.notAllowed, 'My items isn’t available in this version of Evani.App.')
          const r = d.mine.picture(p.id, p.style)
          return 'problem' in r ? err(COMMONS_RPC.notFound, r.problem) : { result: r }
        }
        case COMMONS_METHODS.mineUse: {
          if (!d.mine) return err(COMMONS_RPC.notAllowed, 'My items isn’t available in this version of Evani.App.')
          const r = d.mine.use(p.id, p.style, d.projectDir(ctx.projectId))
          // The project's register (TOOL-43): the maker's own item, at this reference's version.
          if (!('problem' in r) && typeof p.id === 'string') d.recordUse?.(ctx.projectId, { id: `mine:${p.id}@${r.style}`, ref: `mine:${p.id}@${r.style}#${r.sha256.slice(0, 12)}`, name: typeof p.name === 'string' ? p.name : undefined, kind: 'model', source: 'own', approved: null, via: 'download', used_in: [r.path] })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.mineReplace: {
          if (!d.mine) return err(COMMONS_RPC.notAllowed, 'My items isn’t available in this version of Evani.App.')
          const r = d.mine.replace({ id: p.id, style: p.style, picture: p.picture, from: p.from, prompt: p.prompt, projectDir: d.projectDir(ctx.projectId) })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.mineRemove: {
          if (!d.mine || typeof d.mine.remove !== 'function') return err(COMMONS_RPC.notAllowed, 'Deleting your own items isn’t available in this version of Evani.App.')
          const r = await d.mine.remove(p.id)
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.mineDraft: {
          // 5.77: the owner's Create draft locks the item's picture and prompt under its own block id. Nothing is sent or started.
          if (!d.mine || typeof d.mine.draft !== 'function') return err(COMMONS_RPC.notAllowed, 'Making your own items Evani.commons items isn’t available in this version of Evani.App.')
          const r = d.mine.draft({ id: p.id, style: p.style, prompt: p.prompt })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        // Scenes of your own: on this PC only (no client, no server), the same list in every project.
        case COMMONS_METHODS.scenes: {
          if (!d.scenes) return err(COMMONS_RPC.notAllowed, 'Scenes of your own aren’t available in this version of Evani.App.')
          return { result: d.scenes.list() }
        }
        case COMMONS_METHODS.sceneAdd: {
          if (!d.scenes) return err(COMMONS_RPC.notAllowed, 'Scenes of your own aren’t available in this version of Evani.App.')
          const r = d.scenes.add({ name: p.name, style: p.style, describe: p.describe, blocks: p.blocks })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.sceneExtend: {
          if (!d.scenes) return err(COMMONS_RPC.notAllowed, 'Scenes of your own aren’t available in this version of Evani.App.')
          const r = d.scenes.extend(p.id, { blocks: p.blocks, note: p.note, describe: p.describe })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        case COMMONS_METHODS.sceneBuildOn: {
          if (!d.scenes) return err(COMMONS_RPC.notAllowed, 'Scenes of your own aren’t available in this version of Evani.App.')
          const r = d.scenes.buildOn({ parent: p.parent, name: p.name, style: p.style })
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        // "Build your own scene": the window's read and the owner's clicks (the click check is above), and the helper's answer.
        case COMMONS_METHODS.sceneOpen:
        case COMMONS_METHODS.sceneChat:
        case COMMONS_METHODS.sceneRename:
        case COMMONS_METHODS.sceneShow:
        case COMMONS_METHODS.sceneEdit:
        case COMMONS_METHODS.sceneModel:
        case COMMONS_METHODS.styleAdd: {
          const s = d.sceneDesk?.() ?? null
          if (!s) return err(COMMONS_RPC.notAllowed, 'Building your own scene isn’t available in this version of Evani.App.')
          const r = method === COMMONS_METHODS.sceneOpen ? await s.open(ctx.projectId, p) : method === COMMONS_METHODS.sceneChat ? await s.chat(ctx.projectId, p) : method === COMMONS_METHODS.sceneRename ? await s.rename(ctx.projectId, p) : method === COMMONS_METHODS.sceneEdit ? await s.edit(ctx.projectId, p) : method === COMMONS_METHODS.styleAdd ? s.styleAdd(p) : method === COMMONS_METHODS.sceneModel ? await s.model(ctx.projectId, p) : await s.show(ctx.projectId, p)
          return 'problem' in r ? err(COMMONS_RPC.invalidParams, r.problem) : { result: r }
        }
        // Reads: one of the scenes' kept pictures, and the art styles a scene can take.
        case COMMONS_METHODS.scenePicture:
        case COMMONS_METHODS.sceneModels:
        case COMMONS_METHODS.sceneStyles: {
          const s = d.sceneDesk?.() ?? null
          if (!s) return err(COMMONS_RPC.notAllowed, 'Building your own scene isn’t available in this version of Evani.App.')
          if (method === COMMONS_METHODS.sceneStyles) return { result: await s.styles() }
          if (method === COMMONS_METHODS.sceneModels) return { result: await s.models(ctx.projectId, p) }
          const r = s.picture(p)
          return 'problem' in r ? err(COMMONS_RPC.notFound, r.problem) : { result: r }
        }
        case COMMONS_METHODS.sceneReply: {
          const desk = d.sceneDesk?.() ?? null
          if (!desk) return err(COMMONS_RPC.notAllowed, 'Building your own scene isn’t available in this version of Evani.App.')
          // Only from an agent's action (scene_reply); which helper it is comes from Evani.App's own record of the call.
          if (!ctx.agent) return { result: { ok: false, code: 'ignored', words: 'A scene’s answer is taken only from its helper’s own action call: nothing was recorded' } }
          const h = d.helperOf?.(ctx.agent.who) ?? null
          const agentId = h && h.tabId === ctx.tabId && h.projectId === ctx.projectId ? (h.agentId ?? null) : null
          return { result: await desk.reply(ctx.projectId, agentId, p) }
        }
        // The helper's scene commands (scene_cmd): the same caller check; the desk then holds it to its own scene.
        case COMMONS_METHODS.sceneWork: {
          const desk = d.sceneDesk?.() ?? null
          if (!desk) return err(COMMONS_RPC.notAllowed, 'Building your own scene isn’t available in this version of Evani.App.')
          if (!ctx.agent) return { result: { ok: false, code: 'ignored', words: 'Scene commands are taken only from a scene helper’s own action call: nothing was read or changed' } }
          const h = d.helperOf?.(ctx.agent.who) ?? null
          const agentId = h && h.tabId === ctx.tabId && h.projectId === ctx.projectId ? (h.agentId ?? null) : null
          return { result: await desk.work(ctx.projectId, agentId, p) }
        }
      }
      return err(COMMONS_RPC.invalidParams, `There is no "${method}" here.`)
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'not-signed-in') return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
      if (code === 'not-found') return err(COMMONS_RPC.notFound, plain(e))
      return err(-32603, plain(e))
    }
  }

  // The tab has no network: the reference and the small copies of the server's renders come as data: URLs
  // (reference_data; each version's thumbs_data, by the order of its renders). https links are left as they are.
  // Optional `pictures` on item (backward compatible; absent = everything, as before): false = no picture reads at all, or
  // { reference?: boolean, thumbs?: 0-8 (per version), versions?: 0-4 (how many versions get thumbs) } to read only what the
  // caller uses. A picture is read after the item, behind the item reads, shared with an identical read and remembered for
  // a few minutes; one that still can't be read stays null and is counted in pictures_missed (nothing is passed off as fine).
  async function withPictures(item: any, want: PicturesWanted): Promise<any> {
    if (!item || typeof item !== 'object') return item
    let missed = 0
    const pic = (p: unknown, max?: number): Promise<string | null> =>
      typeof p !== 'string'
        ? Promise.resolve(null)
        : reads
            .once(`picture:${p}:${max ?? 0}`, () => reads.run(`picture ${p}`, () => d.client().commonsPicture(p, max), 'later'), { ttlMs: READ_PICTURE_TTL_MS, missTtlMs: READ_MISS_TTL_MS })
            .catch(() => {
              missed++
              return null
            })
    const out = { ...item, reference_data: want.reference ? await pic(item.reference_path) : null }
    out.versions = await Promise.all(
      (Array.isArray(item.versions) ? item.versions : []).slice(0, 12).map(async (v: any, i: number) => ({
        ...v,
        thumbs_data: i < want.versions && Array.isArray(v?.thumbs) ? await Promise.all(v.thumbs.slice(0, want.thumbs).map((t: unknown) => pic(t, 400 * 1024))) : []
      }))
    )
    if (missed) out.pictures_missed = missed
    return out
  }

  async function download(projectId: string, p: Record<string, unknown>): Promise<Answer> {
    if (!readsOk(p.asset, p.style) || typeof p.version !== 'string' || !HASH12_RE.test(p.version)) return err(COMMONS_RPC.invalidParams, 'Give the asset, the art style and the version id (12 letters and digits).')
    if (!(await signedIn())) return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
    const asset = p.asset
    const style = p.style as string
    const { zip, contentHash } = await d.client().commonsPackage(asset, style, p.version)
    const files = readCommonsZip(zip)
    const checked = checkCommonsFiles(files, { asset, style })
    if (typeof checked === 'string') return err(-32603, `The package didn’t pass the checks, so nothing was put in the project: ${checked}`)
    if (checked.problems.length) return err(-32603, `The package didn’t pass the checks, so nothing was put in the project: ${checked.problems[0]}`)
    if (checked.contentHash !== contentHash || hash12Of(contentHash) !== p.version) return err(-32603, 'The package isn’t the version the server listed, so nothing was put in the project.')
    const rel = commonsDownloadFolder(asset, style, p.version)
    const root = d.projectDir(projectId)
    const dir = path.join(root, ...rel.split('/'))
    if (fs.existsSync(dir)) {
      const same = files.every((f) => {
        try {
          return fs.readFileSync(path.join(dir, ...f.path.split('/'))).equals(f.body)
        } catch {
          return false
        }
      })
      if (same) return { result: { folder: rel, files: files.map((f) => f.path), content_hash: contentHash, already: true } }
      return err(-32603, `${rel} is already in the project with other files, so nothing was written. Move it first.`)
    }
    // Written into a temporary folder next to it, then moved into place in one step.
    const tmp = `${dir}.part-${crypto.randomBytes(4).toString('hex')}`
    try {
      for (const f of files) {
        const out = path.join(tmp, ...f.path.split('/'))
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, f.body, { flag: 'wx' })
      }
      fs.mkdirSync(path.dirname(dir), { recursive: true })
      fs.renameSync(tmp, dir)
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw e
    }
    d.log?.(`[commons] downloaded ${asset}@${style} ${p.version} into ${rel}`)
    // The project's register (TOOL-43): this version is in use here from now on.
    d.recordUse?.(projectId, { id: `${asset}@${style}`, ref: `${asset}@${style}#${p.version}`, name: typeof p.name === 'string' ? p.name : undefined, kind: typeof p.kind === 'string' ? p.kind : undefined, source: p.area === 'community' ? 'community' : 'official', approved: true, via: 'download', used_in: [rel] })
    return { result: { folder: rel, files: files.map((f) => f.path), content_hash: contentHash } }
  }

  async function share(projectId: string, tabId: string, p: Record<string, unknown>): Promise<Answer> {
    // My items never go out: their own folder is refused before anything else.
    const mineFolder = typeof p.folder === 'string' ? d.mine?.shareBlock([], p.folder) : null
    if (mineFolder) return err(COMMONS_RPC.unofficial, mineFolder)
    const handle = await signedIn()
    if (!handle) return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
    const where = folderInProject(d.projectDir(projectId), p.folder)
    if (typeof where === 'string') return { result: { problems: [where] } }
    const read = readPackageFolder(where.abs)
    if ('problems' in read) return { result: { problems: read.problems.slice(0, 12) } }
    const mine = d.mine?.shareBlock(read.files, where.rel)
    if (mine) return err(COMMONS_RPC.unofficial, mine)
    const checked = checkCommonsFiles(read.files)
    if (typeof checked === 'string') return { result: { problems: [checked] } }
    if (checked.problems.length) return { result: { problems: checked.problems.slice(0, 12) } }
    const m = checked.manifest
    // Only a round made and scored by trusted models goes (the owner, 2026-11-17): its trust record, before anything else.
    const sent = trustFor(p.trust, m)
    if ('problem' in sent) return { result: { problems: [sent.problem] } }
    const zip = packageZip(read.files)
    // The item's certified reference prompt and locked reference; an item Evani.app holds nothing of: its first version, with
    // the package's own prompt (version 1) and picture (sendAgainst).
    let view: unknown = null
    try {
      view = await readPublic(`/${encodeURIComponent(m.asset.key)}/${encodeURIComponent(m.asset.style)}`, undefined, { fresh: true })
    } catch (e) {
      if ((e as { code?: string }).code !== 'not-found') throw e
    }
    const { held, locked, first: newItem } = sendAgainst(view, m)
    if (newItem && m.area !== 'community') return { result: { problems: [FIRST_AS_OFFICIAL] } }
    const promptWhy = trustPromptProblem(sent.trust, { held, locked })
    if (promptWhy || !locked) return { result: { problems: [promptWhy ?? `${NOT_CERTIFIED_LEAD}: Evani.app doesn’t say this item’s locked reference.`] } }
    const against = trustPackageProblem(sent.trust, { locked, manifest: m })
    if (against) return { result: { problems: [against] } }
    const seen = await confirmReviewer(projectId, tabId, sent.trust, m.version.round ?? sent.trust.round ?? null, `${m.asset.key}@${m.asset.style}`, typeof m.score?.value === 'number' ? m.score.value : null, m.version.column ?? null, newItem)
    if ('problem' in seen) return { result: { problems: [seen.problem] } }
    const card: CommonsShareCard = {
      asset: m.asset.key,
      style: m.asset.style,
      area: m.area,
      name: m.asset.name,
      newItem,
      folder: where.rel,
      files: read.files.length,
      bytes: zip.length,
      list: read.files.map((f) => f.path).slice(0, 20),
      fingerprint: sha256Hex(zip),
      contentHash: checked.contentHash,
      makerScore: m.score?.value ?? null,
      handle,
      tabId,
      madeBy: sent.trust.author_model,
      scoredBy: sent.trust.reviewer_model
    }
    const key = `commons:${projectId}:${d.newId()}`
    // A newer Share for the same folder takes over from one still waiting.
    d.settle((r) => r.state === 'pending' && r.source === 'commons' && r.projectId === projectId && r.commons?.folder === card.folder, 'Share was pressed again; the newer card is the one.')
    const w = commonsCardWords(card)
    const raised = d.raise({ source: 'commons', key, projectId, agentId: 'evani-app', thread: 'Evani.commons', original: { question: w.question, reason: w.reason, context: w.context, impact: w.impact, options: [...COMMONS_SHARE_OPTIONS] }, choicesOnly: true, commons: card })
    if (!raised) return err(-32603, 'Evani.App couldn’t show the Share card right now, so nothing was offered. Try again.')
    if (shareTrust.size >= 200) shareTrust.delete(shareTrust.keys().next().value as string)
    shareTrust.set(key, { trust: sent.trust, locked, seen: seen.seen })
    return { result: { shown: true, card: key, asset: card.asset, style: card.style, area: card.area, files: card.files, bytes: card.bytes } }
  }

  // The owner's new certified reference prompt (only from his real click: COMMONS_CLICK_METHODS; only his account).
  async function updatePrompt(p: Record<string, unknown>): Promise<Answer> {
    if (!readsOk(p.asset, p.style)) return err(COMMONS_RPC.invalidParams, 'Give the asset key and art style, e.g. { asset: "rocks-pebbles", style: "photoreal" }.')
    if (typeof p.prompt_id !== 'string' || !Number.isInteger(p.from_version) || typeof p.text !== 'string') return err(COMMONS_RPC.invalidParams, 'Give { asset, style, prompt_id, from_version, text }.')
    const handle = await signedIn()
    if (!handle) return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
    if ((await abilities())?.owner !== true) return { result: { ok: false, why: 'Only the site owner’s Evani.app account can change a certified reference prompt.' } }
    const client = d.client()
    if (!client.commonsUpdatePrompt) return { result: { ok: false, why: 'This Evani.App can’t change certified prompts.' } }
    try {
      const r = await client.commonsUpdatePrompt(p.asset as string, p.style as string, { promptId: p.prompt_id, fromVersion: p.from_version as number, text: p.text })
      d.log?.(`[commons] the owner certified ${r.prompt_id} version ${r.prompt_version}`)
      return { result: { ok: true, prompt_id: r.prompt_id, prompt_version: r.prompt_version, prompt_sha256: r.prompt_sha256 } }
    } catch (e) {
      return { result: { ok: false, why: plain(e) } }
    }
  }

  // The owner's rollback of a live version to the one it was built on (only from his real click: COMMONS_CLICK_METHODS; only
  // his account; the server checks both again).
  async function rollbackLive(p: Record<string, unknown>): Promise<Answer> {
    if (!readsOk(p.asset, p.style)) return err(COMMONS_RPC.invalidParams, 'Give the asset key and art style, e.g. { asset: "rocks-pebbles", style: "photoreal" }.')
    const handle = await signedIn()
    if (!handle) return err(COMMONS_RPC.notSignedIn, 'Sign in to the Evani library first (Settings, then Evani library).')
    if ((await abilities())?.owner !== true) return { result: { ok: false, why: 'Only the site owner’s Evani.app account can roll back a live version.' } }
    const client = d.client()
    if (!client.commonsRollback) return { result: { ok: false, why: 'This Evani.App can’t roll back versions.' } }
    const why = typeof p.why === 'string' && p.why.trim() ? p.why.trim().slice(0, 300) : 'rolled back by the owner from the Evani.commons tab'
    try {
      const r = await client.commonsRollback(p.asset as string, p.style as string, { why, toEngine: p.to_engine === true })
      if (r.ok) d.log?.(`[commons] the owner rolled back ${p.asset}@${p.style} to ${r.to ?? 'the engine’s own code'}`)
      return { result: r }
    } catch (e) {
      return { result: { ok: false, why: plain(e) } }
    }
  }

  // The Share card's trust record, from share() to the owner's click (in memory: after a restart the card is answered
  // with "press Share again", never sent without it).
  const shareTrust = new Map<string, { trust: TrustBlock; locked: string; seen: { reviewer?: string; author?: string } }>()

  // The reviewer's model, from Evani.App's own record of the reviewer helper it started for this tab in this project
  // (reviewerSeen), never from what the tab or the package says: it must be a trusted model, and the one the trust record
  // names. What it read goes with the send (trust_seen) and is shown to the owner.
  // `item`: the package's asset@style; `score`: the score the send carries (null: none to compare); `column`: the package's column.
  async function confirmReviewer(projectId: string, tabId: string, t: TrustBlock, round: number | null, item: string, score: number | null, column: number | null = null, first = false): Promise<{ seen: { reviewer?: string; author?: string } } | { problem: string }> {
    const no = (why: string) => ({ problem: `${NOT_CERTIFIED_LEAD}: ${why}. Only a round whose reviewer Evani.App itself saw run a trusted model goes to Evani.app; this one stays in your project as your own version.` })
    if (!t.reviewer_thread) return no('its trust record doesn’t name the reviewer helper, so Evani.App can’t confirm which model scored it')
    // The round's author never reviews its own round (the same helper session on both sides).
    if (t.author_thread && t.author_thread === t.reviewer_thread) return no('its trust record names the same helper as its author and its reviewer, so it wasn’t reviewed independently')
    // First: the review of this item's round Evani.App itself saw that helper post through the tab, with the model it recorded
    // from its own record of that session at that moment (commonsReviewSeenCore.ts), whoever started the helper.
    let seenRec: ReturnType<NonNullable<CommonsDeskDeps['reviewRecord']>> = null
    try {
      seenRec = d.reviewRecord?.(projectId, tabId, item, t.reviewer_thread, round, column) ?? null
    } catch {
      seenRec = null
    }
    if (seenRec) {
      // Independent: Evani.App's own record of the helper that posted the round must exist (never the tab's author_thread alone),
      // and neither it nor a run of its line may be the reviewer.
      if (!seenRec.author) return no(`Evani.App didn’t see which helper posted round ${round ?? '?'}, so it can’t show the review was independent`)
      if (seenRec.selfReview || seenRec.author === t.reviewer_thread) return no('the helper that reviewed it (or a run of its line) also posted rounds of that column, so it wasn’t reviewed independently')
      if (t.author_thread && seenRec.author !== t.author_thread) return no(`the trust record names another author helper for round ${round ?? '?'} than the one Evani.App saw post it`)
      // The score sent must be one the reviewer gave, exactly (scores are given in half stars).
      const given = seenRec.scores?.length ? seenRec.scores : seenRec.score !== null ? [seenRec.score] : []
      if (score !== null && !given.some((s) => Number.isFinite(s) && Math.abs(s - score) < 1e-6)) return no(`the review Evani.App saw scored round ${round ?? '?'} ${given.join(' or ')}, but this send says ${score}`)
    }
    if (!seenRec && !d.reviewerSeen) return no('this Evani.App can’t read its helpers’ own records, so it can’t confirm which model scored it')
    let r: { model: string } | { why: string }
    if (seenRec) r = { model: seenRec.model }
    else
      try {
        // Else (a round reviewed before this record was kept): the older reading of the reviewer helper's own session.
        r = await d.reviewerSeen!(projectId, tabId, t.reviewer_thread, round)
      } catch (e) {
        r = { why: plain(e) }
      }
    if ('why' in r) return no(`Evani.App couldn’t confirm the reviewer’s model from its own record of that helper (${r.why}; nor did it see that helper post a review of round ${round ?? '?'} through the tab)`)
    const m = trustedModelOf(r.model)
    if (!m.ok) return no(`Evani.App’s own record says the reviewer ran ${r.model.slice(0, 60)}, which isn’t on the trusted list`)
    if (modelsDisagree(r.model, t.reviewer_model)) return no(`Evani.App’s own record says the reviewer ran ${r.model.slice(0, 60)}, but the trust record says ${t.reviewer_model.slice(0, 60)}`)
    const id = modelIdentity(r.model)
    if (!first) return { seen: id ? { reviewer: id } : {} }
    // A first version (an item Evani.app holds nothing of): its MAKER may be any model since 2 Dec 2026 (the owner's card:
    // "Yes, a trusted reviewer is enough"), but it must be the one Evani.App's own record of the helper that posted the round
    // saw (never the tab's or the package's word), agreeing with the trust record. What it read goes with the send
    // (trust_seen.author); the server refuses a first version without it (firstMakerProblem).
    const maker = (why: string) => ({ problem: `${NOT_CERTIFIED_LEAD}: ${why}. A new item’s first version goes to Evani.app only when Evani.App itself confirmed which model made it and a trusted model reviewed it; this one stays in your project as your own version.` })
    const authorThread = seenRec?.author ?? (t.author_thread || null)
    if (!authorThread) return maker('its trust record doesn’t name the helper that made it, so Evani.App can’t confirm which model made it')
    if (!d.authorSeen) return maker('this Evani.App can’t read its helpers’ own records, so it can’t confirm which model made it')
    let a: { model: string } | { why: string }
    try {
      a = await d.authorSeen(projectId, tabId, authorThread, round)
    } catch (e) {
      a = { why: plain(e) }
    }
    if ('why' in a) return maker(`Evani.App couldn’t confirm the maker’s model from its own record of that helper (${a.why})`)
    if (modelsDisagree(a.model, t.author_model)) return maker(`Evani.App’s own record says the maker ran ${a.model.slice(0, 60)}, but the trust record says ${t.author_model.slice(0, 60)}`)
    const aid = modelIdentity(a.model)
    if (!aid) return maker(`Evani.App’s own record of the maker (${a.model.slice(0, 60)}) isn’t an exact model id`)
    // The server's own check of a first version's maker, here too (3 Dec 2026, the review of the every-capable-model change):
    // modelsDisagree takes a name it can't read ("DeepSeek V4") as agreeing, so a record naming another maker than the one
    // Evani.App saw would only be caught at the server. Nothing leaves this PC that the server would refuse for it.
    const honest = firstMakerProblem(t, aid)
    if (honest !== null) return { problem: honest }
    return { seen: { ...(id ? { reviewer: id } : {}), author: aid } }
  }

  // ---- autoShare ----
  let autoMem: AutoShareState | null = null
  function auto(): AutoShareState {
    if (!autoMem) {
      let raw: unknown = null
      try {
        raw = d.loadAuto?.() ?? null
      } catch (e) {
        d.log?.(`[commons] couldn’t read the auto-share state: ${plain(e)}`)
      }
      autoMem = readAutoShareState(raw)
    }
    return autoMem
  }
  function saveAuto(st: AutoShareState) {
    try {
      d.saveAuto?.(st)
    } catch (e) {
      d.log?.(`[commons] couldn’t save the auto-share state: ${plain(e)}`)
    }
  }
  const inFlight = new Set<string>()

  // Every condition, in order; the first that fails is the answer and nothing is sent. A refusal is { problems }, never
  // a card. Since 2026-11-12 (the owner's card, "Yes, send on its own"; Bible REPO-22) a send that only has to wait (the
  // pause between tries, one being sent now, the hour's cap, the server's engine gap or a busy server) answers
  // { waiting: true, retry_after_ms, why, wait, again?, submission? }, and the same package (by content hash) answers
  // { already: true, submission }. A waiting answer with no submission also carries the older words in `problems`, so an
  // older tab still reads it as "try again later".
  // The package half of a send's checks, shared by autoShare and its dry run (sendCheck), so the two can never disagree: the
  // round, its score and trusted reviewer, the package folder and files (the same checks as Share), and its trust record.
  type SendPackage = { asset: string; style: string; round: number; score: number; reviewer: string; key: string; files: ZipFile[]; manifest: CommonsManifest; contentHash: string; trust: TrustBlock }
  function checkSendPackage(projectId: string, p: Record<string, unknown>): { problems: string[] } | SendPackage {
    const no = (...problems: string[]) => ({ problems })
    if (!readsOk(p.asset, p.style)) return no('Give the catalogue item’s asset key and art style, e.g. { asset: "rocks-pebbles", style: "photoreal" }. Nothing was sent.')
    const asset = p.asset
    const style = p.style as string
    const round = p.round
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > 1_000_000) return no('Give the round number. Nothing was sent.')
    const score = p.score
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 5) return no('Give the round’s score, 0 to 5. Nothing was sent.')
    const reviewer = typeof p.reviewer_model === 'string' ? p.reviewer_model.trim().slice(0, 120) : ''
    if (!trustedReviewer(reviewer)) return no(`The round was scored by “${reviewer || 'an unnamed reviewer'}”, which isn’t on the trusted list (Opus 5.5+, Fable 5.1+, Sol 6.1+, Astra), so it wasn’t sent. Share it by hand if you want to.`)
    const key = `${asset}@${style}`
    // The package, read and checked here first (the same checks as Share): what it is decides everything after.
    const where = folderInProject(d.projectDir(projectId), p.folder)
    if (typeof where === 'string') return no(`${where} Nothing was sent.`)
    const read = readPackageFolder(where.abs)
    if ('problems' in read) return no(...read.problems.slice(0, 12))
    const checked = checkCommonsFiles(read.files, { asset, style })
    if (typeof checked === 'string') return no(checked)
    if (checked.problems.length) return no(...checked.problems.slice(0, 12))
    const m = checked.manifest
    // Official and Community packages alike (since 2026-11-22 a Community item, and the first version of an item Evani.app
    // holds nothing of, go automatically too: REPO-09); which one the server holds is checked in checkSendServer.
    const blocked = d.shareBlock?.(read.files) ?? d.mine?.shareBlock(read.files, where.rel) ?? null // My items never go out
    if (blocked) return no(blocked)
    if (m.version.round != null && m.version.round !== round) return no(`The package is round ${m.version.round}, not round ${round}. Nothing was sent.`)
    if (m.score && halfStars(m.score.value) !== halfStars(score)) return no(`The package’s own score (${m.score.value.toFixed(1)}) isn’t the round’s (${score.toFixed(1)}). Nothing was sent.`)
    if (m.score?.reviewer_model && !trustedReviewer(m.score.reviewer_model)) return no(`The package says it was scored by “${m.score.reviewer_model}”, which isn’t on the trusted list. Nothing was sent.`)
    const sent = trustFor(p.trust, m)
    if ('problem' in sent) return no(`${sent.problem} Nothing was sent.`)
    if (modelsDisagree(reviewer, sent.trust.reviewer_model)) return no(`The round says it was scored by “${reviewer}”, but its trust record says ${sent.trust.reviewer_model}. Nothing was sent.`)
    return { asset, style, round, score, reviewer, key, files: read.files, manifest: m, contentHash: checked.contentHash, trust: sent.trust }
  }
  // The server half, shared the same way: signed in, an Official item on Evani.app with its locked picture and certified prompt,
  // the package against them, and the reviewer and author helpers from Evani.App's own records (confirmReviewer). Read only.
  async function checkSendServer(projectId: string, tabId: string, a: SendPackage): Promise<{ problems: string[] } | { wait: string } | { item: any; base: string; seen: { seen: { reviewer?: string; author?: string } }; first: boolean }> {
    const no = (...problems: string[]) => ({ problems })
    const { asset, style, round, score, key, manifest: m, trust } = a
    const handle = await signedIn()
    if (!handle) return no('Sign in to the Evani library first (Settings, then Evani library). Nothing was sent.')
    // The server's own record: the item (Official or Community) and its prompt and picture; or nothing, and then this round is
    // the item's first version, against its own prompt and picture (sendAgainst; REPO-09, 2026-11-22).
    const base = `/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`
    let item: any = null
    try {
      item = (await readPublic(base, undefined, { fresh: true }))?.item ?? null
    } catch (e) {
      if ((e as { code?: string }).code !== 'not-found') {
        if (autoShareWaits(plain(e))) return { wait: plain(e) }
        throw e
      }
    }
    const { held, locked, first } = sendAgainst(item ? { item } : null, m)
    if (first && m.area !== 'community') return no(`${FIRST_AS_OFFICIAL} Nothing was sent.`)
    if (item && item.area !== m.area) return no(`${key} is in the ${item.area === 'official' ? 'Official' : 'Community'} area on Evani.app, but this package is for the ${m.area === 'official' ? 'Official' : 'Community'} area. Nothing was sent.`)
    const promptWhy = trustPromptProblem(trust, { held, locked })
    if (promptWhy || !locked) return no(`${promptWhy ?? `${NOT_CERTIFIED_LEAD}: Evani.app doesn’t say this item’s locked reference.`} Nothing was sent.`)
    const against = trustPackageProblem(trust, { locked, manifest: m })
    if (against) return no(`${against} Nothing was sent.`)
    const seen = await confirmReviewer(projectId, tabId, trust, round, key, score, m.version?.column ?? null, first)
    if ('problem' in seen) return no(`${seen.problem} Nothing was sent.`)
    return { item, base, seen, first }
  }
  /* The send's dry run (the owner, 2026-11-20: "make sure a block is submitable before we start"): every check autoShare makes
     before it uploads (checkSendPackage, then checkSendServer: the same code), and nothing else: no upload, no submission, no
     record of a try, no card. { ok, dry_run: true, stage, problems[], waiting?, auto_share } (stage: where it stopped). */
  async function sendCheck(projectId: string, tabId: string, p: Record<string, unknown>): Promise<Answer> {
    const out = (ok: boolean, stage: string, problems: string[], extra: Record<string, unknown> = {}): Answer => ({ result: { ok, dry_run: true, stage, problems: problems.slice(0, 12), auto_share: auto().on, ...extra } })
    const pk = checkSendPackage(projectId, p)
    if ('problems' in pk) return out(false, 'package', pk.problems)
    const sv = await checkSendServer(projectId, tabId, pk)
    if ('wait' in sv) return out(false, 'server', [], { waiting: sv.wait })
    if ('problems' in sv) return out(false, 'server', sv.problems)
    return out(true, 'done', [], { content_hash: pk.contentHash })
  }

  async function autoShare(projectId: string, tabId: string, p: Record<string, unknown>): Promise<Answer> {
    const st = auto()
    const pk = checkSendPackage(projectId, p)
    if ('problems' in pk) return { result: { problems: pk.problems } }
    const { asset, style, key, manifest: m, contentHash } = pk
    // The same package (its content hash) already went: the server's record of it, unless the owner withdrew it. A
    // re-packed round has a new hash and goes again. When the record can't be read (a busy or unreachable server), it is
    // a short wait, never "already" from memory: a stub "already" told the tab a withdrawn round was sent, so it was
    // never sent again. Nothing is sent blind either (the server's same-package mark may still point at the withdrawn
    // send, so it could take the package twice). Without an id to read, the server decides.
    const prev = st.sent[key]
    if (prev?.contentHash && prev.contentHash === contentHash) {
      const sub = prev.id ? await submissionNow(prev.id) : null
      if (prev.id && !sub) return waiting({ why: `The Evani server’s record of the earlier send of this exact package (${prev.id}) couldn’t be read just now, so nothing was sent; it is tried again shortly.`, ms: SERVER_WAIT_MS, wait: 'server' })
      if (sub && !(sub.state === 'withdrawn' || sub.withdrawn === true)) return alreadySent(projectId, tabId, m.asset.name, asset, style, sub)
    }
    const now = d.now()
    if (inFlight.has(key)) return waiting({ why: `A round of ${key} is being sent right now; nothing more was sent.`, ms: SENDING_WAIT_MS, wait: 'sending' })
    const last = st.tried[key]
    if (last !== undefined && now - last < AUTO_SHARE_GAP_MS) {
      const left = AUTO_SHARE_GAP_MS - (now - last)
      return waiting({ why: `${key} was tried a moment ago; the next automatic try can be in ${Math.ceil(left / 60000)} min. Nothing was sent.`, ms: left + 5000, wait: 'item-gap' })
    }
    st.recent = st.recent.filter((t) => now - t < HOUR_MS)
    if (st.recent.length >= AUTO_SHARE_PER_HOUR) return waiting({ why: `${AUTO_SHARE_PER_HOUR} rounds were sent automatically in the last hour; try again later. Nothing was sent.`, ms: Math.max(60_000, HOUR_MS - (now - Math.min(...st.recent)) + 5000), wait: 'hourly' })
    inFlight.add(key)
    try {
      return await autoShareChecked(projectId, tabId, p, { ...pk, st, now })
    } finally {
      inFlight.delete(key)
    }
  }

  // A send that has to wait: never a failure, never a click. Without a submission the older words go in `problems` too.
  function waiting(o: { why: string; ms: number; wait: 'engine' | 'item-gap' | 'sending' | 'hourly' | 'server'; submission?: unknown; again?: boolean; older?: string }): Answer {
    return { result: { waiting: true, retry_after_ms: Math.max(1000, Math.round(o.ms)), why: o.why, wait: o.wait, ...(o.again ? { again: true } : {}), ...(o.submission ? { submission: o.submission } : { problems: [o.older ?? o.why] }) } }
  }
  // The server's own record of an earlier send, read fresh (null when it can't be read).
  async function submissionNow(id: string): Promise<any | null> {
    if (!/^cs_[A-Za-z0-9_-]{8,40}$/.test(id)) return null
    try {
      return (await reads.run(`submission ${id}`, () => d.client().commonsSubmission(id))) ?? null
    } catch {
      return null
    }
  }
  // The server already has this exact package: its record, told to the tab, followed while it is still being checked.
  function alreadySent(projectId: string, tabId: string, name: string, asset: string, style: string, s: any): Answer {
    if (s?.id && typeof s.state === 'string') {
      emitOf(projectId, tabId, s)
      if (!FINAL_STATES.includes(s.state) && s.state !== 'error' && !following.has(s.id)) {
        following.set(s.id, { projectId, tabId, name, asset, style, until: d.now() + FOLLOW_FOR_MS, last: s.state, auto: true })
        follow(s.id)
      }
    }
    return { result: { already: true, submission: s } }
  }

  async function autoShareChecked(projectId: string, tabId: string, p: Record<string, unknown>, a: SendPackage & { st: AutoShareState; now: number }): Promise<Answer> {
    const no = (...problems: string[]): Answer => ({ result: { problems } })
    const { st, asset, style, round, score, reviewer, key, now, files, manifest: m, contentHash, trust } = a
    const sv = await checkSendServer(projectId, tabId, a)
    if ('wait' in sv) return waiting({ why: sv.wait, ms: SERVER_WAIT_MS, wait: 'server', older: autoShareLater(sv.wait) })
    if ('problems' in sv) return no(...sv.problems)
    const { base, seen, first } = sv
    let published: number | null = null
    // A first version has nothing published to beat (any score goes: owner, 2026-11-09).
    if (!first) try {
      const pub = await readPublic(`${base}/published`, undefined, { fresh: true })
      published = typeof pub?.server_score === 'number' ? pub.server_score : null
    } catch (e) {
      if ((e as { code?: string }).code !== 'none-published') {
        if (autoShareWaits(plain(e))) return waiting({ why: plain(e), ms: SERVER_WAIT_MS, wait: 'server', older: autoShareLater(plain(e)) })
        throw e
      }
    }
    const mine = halfStars(score)
    // The send rule (Bible REPO-22): nothing published (any score: owner, 2026-11-09), above the published version, or the
    // round reached its column's goal. The tab's goal, total and rule are read here; none of them narrows the rule.
    const goal = readAutoGoal(p.goal, p.goal_100 ?? p.goal100)
    const total = readTotal100(p.total)
    const reached = goalReached(goal, score, total)
    const why: AutoSendRule = published === null ? 'first' : mine > halfStars(published) ? 'beats' : reached ? 'goal' : 'beats'
    if (published !== null && !(mine > halfStars(published)) && !reached)
      return no(`Round ${round} scored ${mine.toFixed(1)}, not above the published version’s ${halfStars(published).toFixed(1)}${goal ? `, and it didn’t reach its goal (${goalWords(goal)})` : ''}, so it wasn’t sent.`)
    const zip = packageZip(files)
    st.tried[key] = now
    saveAuto(st)
    const record = (s: any) => {
      st.sent[key] = { round, at: d.now(), id: String(s?.id ?? ''), contentHash }
      saveAuto(st)
    }
    try {
      const s: CommonsSubmissionView = await d.client().commonsShare(zip, { asset, style, area: m.area, contentHash, trust, ...(seen.seen.reviewer || seen.seen.author ? { trustSeen: seen.seen } : {}), auto: { reviewerModel: reviewer, ...(goal ? { goal } : {}), ...(total !== null ? { total } : {}), rule: why } })
      if (s?.state === 'refused' && autoShareWaits(s.reason ?? '')) {
        const gap = engineGapOf(s.reason)
        if (s.id) emitOf(projectId, tabId, s)
        return waiting({ why: s.reason ?? 'The server can’t take it yet.', ms: gap ? ENGINE_WAIT_MS : SERVER_WAIT_MS, wait: gap ? 'engine' : 'server', submission: s.id ? s : undefined, again: !!gap || s.again === true, older: autoShareLater(s.reason ?? '') })
      }
      record(s)
      st.recent.push(d.now())
      saveAuto(st)
      d.log?.(`[commons] sent ${key} round ${round} automatically (${reviewer}, ${mine.toFixed(1)}, ${why}): ${s?.state}`)
      if (s?.id) {
        emitOf(projectId, tabId, s)
        // Held at once (a certified send): the owner hears that one waits for his approval, as after a follow.
        if (s.state === 'held') d.raise({ source: 'commons', key: `commons-done:${s.id}`, projectId, agentId: 'evani-app', thread: 'Evani.commons', fyi: true, original: { question: `“${m.asset.name}” waits for the owner’s approval.`, reason: submissionWords(s, m.asset.name), impact: '' } })
        if (!FINAL_STATES.includes(s.state) && s.state !== 'error') {
          following.set(s.id, { projectId, tabId, name: m.asset.name, asset, style, until: d.now() + FOLLOW_FOR_MS, last: s.state, auto: true })
          follow(s.id)
        }
      }
      return { result: { submitted: true, submission: s } }
    } catch (e) {
      const fail = e as { code?: string; submission?: any; already?: boolean; again?: boolean }
      const msg = plain(e)
      // The server already has this exact package (another PC, an older record): its record, and kept as sent.
      if (fail.already && fail.submission?.id) {
        record(fail.submission)
        return alreadySent(projectId, tabId, m.asset.name, asset, style, fail.submission)
      }
      const gap = engineGapOf(msg) ?? engineGapOf(fail.submission?.reason)
      if (gap || fail.again) {
        if (fail.submission?.id) emitOf(projectId, tabId, fail.submission)
        return waiting({ why: fail.submission?.reason ?? msg, ms: ENGINE_WAIT_MS, wait: 'engine', submission: fail.submission?.id ? fail.submission : undefined, again: true, older: autoShareLater(msg) })
      }
      if (autoShareWaits(msg)) return waiting({ why: msg, ms: SERVER_WAIT_MS, wait: 'server', older: autoShareLater(msg) })
      return no(`It couldn’t be sent: ${msg}`)
    }
  }

  // ---- reportError (2026-11-12, the owner: "if the server is down send an error report"; Bible REPO-22) ----
  // The tab's report of an outage or a failed send. No card: it goes to Evani.App's own error reports (crashReport.ts),
  // which go out only with the owner's consent (his "send crash reports" setting, or his Send on that report's card).
  // The same kind, item and round is kept once per REPORT_AGAIN_MS; at most REPORTS_PER_HOUR in all.
  const reported = new Map<string, { at: number; id: string | null }>()
  const reportTimes: number[] = []
  function reportError(p: Record<string, unknown>): Answer {
    const kind = p.kind === 'server-unreachable' || p.kind === 'send-failed' || p.kind === 'server-check-wait' ? p.kind : null
    if (!kind) return err(COMMONS_RPC.invalidParams, 'Give kind: "server-unreachable", "send-failed" or "server-check-wait".')
    const item = typeof p.item === 'string' && /^[a-z0-9@-]{1,130}$/.test(p.item) ? p.item : null
    const round = typeof p.round === 'number' && Number.isInteger(p.round) && p.round >= 0 ? p.round : null
    const message = typeof p.message === 'string' ? p.message.replace(/\s+/g, ' ').trim().slice(0, 600) : ''
    const tries = typeof p.tries === 'number' && Number.isInteger(p.tries) && p.tries >= 0 ? Math.min(p.tries, 1000) : null
    const at = typeof p.at === 'string' && Number.isFinite(Date.parse(p.at)) ? new Date(Date.parse(p.at)).toISOString() : new Date(d.now()).toISOString()
    const k = `${kind}|${item ?? ''}|${round ?? ''}`
    const now = d.now()
    const had = reported.get(k)
    if (had && now - had.at < REPORT_AGAIN_MS) return { result: { ok: true, ...(had.id ? { id: had.id } : {}), again: true } }
    while (reportTimes.length && now - reportTimes[0] > HOUR_MS) reportTimes.shift()
    if (reportTimes.length >= REPORTS_PER_HOUR) return { result: { ok: true, kept: false, why: `${REPORTS_PER_HOUR} reports were kept in the last hour; this one is only in the log.` } }
    reportTimes.push(now)
    const what = kind === 'server-unreachable' ? 'couldn’t reach the Evani server' : kind === 'server-check-wait' ? `is waiting for Evani’s server check since ${at}` : 'couldn’t send a design'
    const line = `Evani.commons ${what}${item ? ` (${item}${round !== null ? `, round ${round}` : ''})` : ''}${tries !== null ? ` after ${tries} tr${tries === 1 ? 'y' : 'ies'}` : ''}${kind === 'server-check-wait' ? '' : `, at ${at}`}: ${message || 'no message'}`
    d.log?.(`[commons] error report: ${line}`)
    let id: string | null = null
    try {
      id = d.reportError?.({ kind, item, round, message, tries, at, line }) ?? null
    } catch (e) {
      d.log?.(`[commons] the error report couldn’t be kept: ${plain(e)}`)
    }
    reported.set(k, { at: now, id })
    if (reported.size > 500) reported.delete(reported.keys().next().value as string)
    return { result: { ok: true, ...(id ? { id } : {}) } }
  }

  // ---- status().send (2026-11-12): may the tab send on its own right now? ----
  // Ready when signed in, the switch is on and the Evani server says it takes a round by its trust record and holds it for
  // the owner (GET /v1/harness/commons/abilities: model_trust; an older server has no such answer). Read at most every SEND_READY_MS.
  let sendState: { ready: boolean; why: string; since: number } | null = null
  let serverSend: { at: number; send: Record<string, unknown> | null } | null = null
  // The server's abilities (GET /v1/harness/commons/abilities: send), read at most every SEND_READY_MS; null: none.
  async function abilities(): Promise<Record<string, unknown> | null> {
    if (!serverSend || d.now() - serverSend.at > SEND_READY_MS) {
      let send: Record<string, unknown> | null = null
      try {
        const client = d.client()
        const r = client.commonsAbilities ? await reads.run('commons abilities', () => client.commonsAbilities!()) : null
        send = r?.send && typeof r.send === 'object' ? (r.send as Record<string, unknown>) : null
      } catch {
        send = null
      }
      serverSend = { at: d.now(), send }
    }
    return serverSend.send
  }
  async function sendReady(handle: string | null): Promise<{ ready: boolean; why: string; since: string; server?: Record<string, unknown> }> {
    let ready = false
    let why: string
    let server: Record<string, unknown> | undefined
    if (!handle) why = 'Sign in to the Evani library first (Settings, then Evani library).'
    else {
      const s = await abilities()
      if (s) server = s
      ready = !!s && s.model_trust === true && s.trust_v === 2
      why = ready
        ? 'Rounds scored by a trusted reviewer against the certified reference prompt go to Evani.app on their own and wait there for the owner’s approval.'
        : !s
          ? 'The Evani server doesn’t have the update that takes rounds scored by trusted reviewers yet; sends wait until it does.'
          : 'The Evani server doesn’t take rounds by their trust record yet; sends wait until it does.'
    }
    if (!sendState || sendState.ready !== ready || sendState.why !== why) sendState = { ready, why, since: d.now() }
    return { ready, why, since: new Date(sendState.since).toISOString(), ...(server ? { server } : {}) }
  }

  // The Share card answered. Only the owner's own click on Share uploads (never an answer decided while away), or CEO
  // mode's decision (OWN-13: he chose to let the orchestrator act for him; the version still waits in his approval queue
  // on evani.app, REPO-09).
  async function answer(r: AskRequest): Promise<void> {
    const c = r.commons
    if (!c || r.fyi || r.state !== 'answered') return
    const picked = (r.original.options ?? []).indexOf(r.answer ?? '')
    const fail = (reason: string) => emitOf(r.projectId, c.tabId, { id: '', asset: c.asset, style: c.style, state: 'failed', reason })
    const kept = r.key ? shareTrust.get(r.key) : undefined
    if (r.key) shareTrust.delete(r.key)
    if (picked !== 0 || (r.auto && !byOwnerOrCeo(r))) {
      emitOf(r.projectId, c.tabId, { id: '', asset: c.asset, style: c.style, state: 'declined', reason: 'You chose Not now: nothing was sent.' })
      return
    }
    try {
      const handle = await signedIn()
      if (handle !== c.handle) return fail(`Evani.App is signed in as @${handle ?? 'nobody'} now, not @${c.handle} as the card said, so nothing was sent.`)
      const where = folderInProject(d.projectDir(r.projectId), c.folder)
      if (typeof where === 'string') return fail(`${where} Nothing was sent.`)
      const read = readPackageFolder(where.abs)
      if ('problems' in read) return fail(`${read.problems[0]} Nothing was sent.`)
      const mine = d.mine?.shareBlock(read.files, where.rel)
      if (mine) return fail(mine)
      const zip = packageZip(read.files)
      if (sha256Hex(zip) !== c.fingerprint) return fail('The folder changed after the card was shown, so what you approved isn’t what would go out. Nothing was sent; press Share again.')
      // The trust record the card was shown with (kept in memory): without it nothing goes, the server would refuse it.
      if (!kept) return fail('Evani.App no longer has this round’s trust record (it restarted after the card was shown), so nothing was sent. Press Share again.')
      const checked = checkCommonsFiles(read.files)
      if (typeof checked === 'string') return fail(`${checked} Nothing was sent.`)
      const against = trustPackageProblem(kept.trust, { locked: kept.locked, manifest: checked.manifest })
      if (against) return fail(`${against} Nothing was sent.`)
      const s: CommonsSubmissionView = await d.client().commonsShare(zip, { asset: c.asset, style: c.style, area: c.area, contentHash: c.contentHash, trust: kept.trust, ...(kept.seen.reviewer || kept.seen.author ? { trustSeen: kept.seen } : {}) })
      emitOf(r.projectId, c.tabId, s)
      d.raise({ source: 'commons', key: `${r.key ?? r.id}:sent`, projectId: r.projectId, agentId: 'evani-app', thread: 'Evani.commons', fyi: true, original: { question: s.state === 'refused' ? `“${c.name}” wasn’t taken.` : `“${c.name}” went to Evani.app for the owner’s approval.`, reason: submissionWords(s, c.name), impact: '' } })
      if (!FINAL_STATES.includes(s.state) && s.state !== 'error') {
        following.set(s.id, { projectId: r.projectId, tabId: c.tabId, name: c.name, asset: c.asset, style: c.style, until: d.now() + FOLLOW_FOR_MS, last: s.state })
        follow(s.id)
      }
    } catch (e) {
      fail(`It couldn’t be sent: ${plain(e)}`)
    }
  }

  return { call, answer, tick, following: () => [...following.keys()], autoShareOn: () => true }
}

export type CommonsDesk = ReturnType<typeof createCommonsDesk>
