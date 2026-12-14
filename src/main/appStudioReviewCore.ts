// App Studio reviews of existing apps (src/shared/appStudioApps.ts), the parts
// without Electron, git or Claude, so the tests run them as they are
// (tests/appStudioReview.test.mjs):
//
//   the store       attached apps per project, reviews, decisions per app and
//                   after-version (an approval is for one fingerprint: new
//                   changes reset it to pending), suggestions you dismissed
//   studio_review   the orchestrator's tool on each project's in-process
//                   `vibedeck` MCP server: when UI changes to an app are ready
//                   for the user to see, it opens a review in App Studio (the
//                   app is found by name or folder; a project with one app
//                   gets it attached by itself) and posts a "Ready to review
//                   in App Studio" card with an Open in App Studio button; for
//                   a page, scene or game to try out (reviewTarget.ts) the card
//                   says "ready to try in the Browser" and Open in Browser comes
//                   first. It never ships or changes anything else.
//   ship tickets    the second, explicit confirmation before a publish or a
//                   build: only with a ticket made for that app, target and
//                   after-version, within two minutes
//
// appStudioReview.ts wires it to the real stores, git, chats and the window.

import { z } from 'zod'
import {
  afterLabel,
  appFromCandidate,
  beforeLabel,
  isNotALiveSite,
  matchApp,
  reviewCall,
  normalizeRel,
  parseAfter,
  parseBefore,
  reviewStateFor,
  shipGate,
  type AfterSpec,
  type AppCandidate,
  type AppReview,
  type BeforeRequest,
  type BeforeResolution,
  type BeforeSpec,
  type ReleaseTarget,
  type ReviewCardHandled,
  type ReviewDecision,
  type ReviewState,
  type StudioApp,
  type StudioReviewCard
} from '../shared/appStudioApps'
import { chooseReviewTarget, type ReviewPrimary } from '../shared/reviewTarget'

// ---- The store ----

const LAST_COMMIT: BeforeSpec = { kind: 'ref', ref: 'HEAD', label: 'the last commit' }

export interface StoreData {
  version: 1
  apps: Record<string, StudioApp[]> // by project id
  reviews: AppReview[]
  decisions: Record<string, ReviewDecision[]> // by `${projectId}:${appId}`
  dismissed: Record<string, string[]> // by project id: suggested folders you said no to
}

export const emptyStore = (): StoreData => ({ version: 1, apps: {}, reviews: [], decisions: {}, dismissed: {} })

const MAX_DECISIONS = 100
const MAX_REVIEWS = 300
const KEEP_CLOSED_MS = 30 * 24 * 3600_000

export interface StoreDeps {
  load(): StoreData | null
  save(data: StoreData): void
  now(): number
  newId(): string
}

export function createAppStore(d: StoreDeps) {
  let data: StoreData | null = null
  const all = (): StoreData => {
    if (data) return data
    const loaded = d.load()
    data = {
      ...emptyStore(),
      ...(loaded && typeof loaded === 'object' ? loaded : {}),
      version: 1
    }
    data.apps ??= {}
    data.reviews = Array.isArray(data.reviews) ? data.reviews : []
    // A review saved while an AI chat or code host could pass for an app's live site (Evani.App's own card said "Before:
    // The live site (claude.ai)"): it compares with the last commit instead, which every git app has.
    for (const r of data.reviews) if (r?.before?.kind === 'url' && isNotALiveSite(r.before.url)) r.before = LAST_COMMIT
    data.decisions ??= {}
    data.dismissed ??= {}
    return data
  }
  const commit = () => {
    const s = all()
    const now = d.now()
    s.reviews = s.reviews.filter((r) => r.open || now - r.updatedAt < KEEP_CLOSED_MS).slice(-MAX_REVIEWS)
    for (const k of Object.keys(s.decisions)) s.decisions[k] = s.decisions[k].slice(-MAX_DECISIONS)
    d.save(s)
  }
  const key = (projectId: string, appId: string) => `${projectId}:${appId}`

  return {
    apps: (projectId: string): StudioApp[] => [...(all().apps[projectId] ?? [])],
    app(projectId: string, appId: string): StudioApp | null {
      return all().apps[projectId]?.find((a) => a.id === appId) ?? null
    },
    // Attach what the detector found (or an app made by hand). One app per folder.
    attach(projectId: string, made: StudioApp | AppCandidate, addedBy: StudioApp['addedBy'] = 'user'): StudioApp {
      const s = all()
      const list = (s.apps[projectId] ??= [])
      const same = list.find((a) => a.rel === made.rel)
      if (same) return same
      const app = 'id' in made && 'live' in made ? made : appFromCandidate(made as AppCandidate, list.map((a) => a.id), d.now(), addedBy)
      list.push(app)
      s.dismissed[projectId] = (s.dismissed[projectId] ?? []).filter((r) => r !== app.rel)
      commit()
      return app
    },
    update(projectId: string, app: StudioApp): StudioApp {
      const list = all().apps[projectId] ?? []
      const i = list.findIndex((a) => a.id === app.id)
      if (i < 0) throw new Error('That app isn’t in App Studio any more.')
      list[i] = app
      commit()
      return app
    },
    // Takes it out of App Studio (Evani.App's note only; the app's files aren't touched).
    remove(projectId: string, appId: string): void {
      const s = all()
      s.apps[projectId] = (s.apps[projectId] ?? []).filter((a) => a.id !== appId)
      for (const r of s.reviews) if (r.projectId === projectId && r.appId === appId) r.open = false
      delete s.decisions[key(projectId, appId)]
      commit()
    },
    dismissed: (projectId: string): string[] => [...(all().dismissed[projectId] ?? [])],
    dismiss(projectId: string, rel: string): void {
      const s = all()
      const list = (s.dismissed[projectId] ??= [])
      if (!list.includes(rel)) list.push(rel)
      commit()
    },

    // ---- Reviews: one open review per app; asking again updates it ----
    reviews: (projectId: string): AppReview[] => all().reviews.filter((r) => r.projectId === projectId),
    review: (reviewId: string): AppReview | null => all().reviews.find((r) => r.id === reviewId) ?? null,
    openReviewOf: (projectId: string, appId: string): AppReview | null =>
      [...all().reviews].reverse().find((r) => r.projectId === projectId && r.appId === appId && r.open) ?? null,
    openReview(o: { projectId: string; appId: string; before: BeforeSpec; after: AfterSpec; note?: string; requestedBy: AppReview['requestedBy']; toolUseId?: string }): { review: AppReview; created: boolean } {
      const s = all()
      const now = d.now()
      const open = [...s.reviews].reverse().find((r) => r.projectId === o.projectId && r.appId === o.appId && r.open)
      if (open) {
        Object.assign(open, {
          before: o.before,
          after: o.after,
          updatedAt: now,
          requestedBy: o.requestedBy,
          ...(o.note !== undefined ? { note: o.note || undefined } : {}),
          ...(o.toolUseId ? { toolUseId: o.toolUseId } : {})
        })
        if (!open.note) delete open.note
        commit()
        return { review: open, created: false }
      }
      const review: AppReview = {
        id: d.newId(),
        projectId: o.projectId,
        appId: o.appId,
        before: o.before,
        after: o.after,
        ...(o.note ? { note: o.note } : {}),
        createdAt: now,
        updatedAt: now,
        requestedBy: o.requestedBy,
        ...(o.toolUseId ? { toolUseId: o.toolUseId } : {}),
        open: true
      }
      s.reviews.push(review)
      commit()
      return { review, created: true }
    },
    setReview(reviewId: string, change: Partial<Pick<AppReview, 'before' | 'after' | 'note'>>): AppReview {
      const r = all().reviews.find((x) => x.id === reviewId)
      if (!r) throw new Error('That review is gone.')
      Object.assign(r, change, { updatedAt: d.now() })
      commit()
      return r
    },
    // The owner acted on the review's latest card (Open in Browser, Open in App Studio, Dismiss): it is handled.
    markHandled(reviewId: string, how: ReviewCardHandled['how'], fingerprint?: string | null): AppReview | null {
      const r = all().reviews.find((x) => x.id === reviewId)
      if (!r) return null
      r.handled = { how, at: d.now(), call: reviewCall(r), ...(fingerprint !== undefined ? { fingerprint } : {}) }
      commit()
      return r
    },
    closeReview(reviewId: string): AppReview | null {
      const r = all().reviews.find((x) => x.id === reviewId)
      if (!r) return null
      r.open = false
      r.updatedAt = d.now()
      commit()
      return r
    },

    // ---- Decisions ----
    decisions: (projectId: string, appId: string): ReviewDecision[] => [...(all().decisions[key(projectId, appId)] ?? [])],
    decide(projectId: string, appId: string, decision: Omit<ReviewDecision, 'at'>): ReviewDecision {
      if (!decision.fingerprint) throw new Error('The version to decide on isn’t known yet; reload the review.')
      const s = all()
      const full: ReviewDecision = { ...decision, at: d.now() }
      ;(s.decisions[key(projectId, appId)] ??= []).push(full)
      commit()
      return full
    },
    state(projectId: string, appId: string, fingerprint: string | null): ReviewState {
      return reviewStateFor(all().decisions[key(projectId, appId)], fingerprint)
    }
  }
}

export type AppStore = ReturnType<typeof createAppStore>

// ---- Ship tickets (the second confirmation) ----

export interface ShipTicket {
  ticket: string
  projectId: string
  appId: string
  target: ReleaseTarget
  fingerprint: string | null
  override: boolean
  at: number
}

export const TICKET_MS = 120_000

export function createTickets(d: { now(): number; newId(): string }) {
  const tickets = new Map<string, ShipTicket>()
  return {
    // Made when you confirm the plan the first time (checked against the gate then).
    make(o: Omit<ShipTicket, 'ticket' | 'at'>, state: ReviewState): ShipTicket {
      const gate = shipGate(state, o.override)
      if (!gate.allowed) throw new Error(gate.reason)
      const t: ShipTicket = { ...o, ticket: d.newId(), at: d.now() }
      tickets.set(t.ticket, t)
      return t
    },
    // Which app and target a ticket is for (without using it up).
    peek(ticket: string): ShipTicket | null {
      const t = tickets.get(String(ticket))
      return t && d.now() - t.at <= TICKET_MS ? { ...t } : null
    },
    // Used once, on the second confirmation, if it's still the same version and not too late.
    take(ticket: string, current: { fingerprint: string | null; state: ReviewState }): ShipTicket {
      const t = tickets.get(String(ticket))
      tickets.delete(String(ticket))
      if (!t || d.now() - t.at > TICKET_MS) throw new Error('That confirmation has expired; confirm it again.')
      if (t.fingerprint !== current.fingerprint) throw new Error('The app changed since you confirmed, so it needs reviewing again.')
      const gate = shipGate(current.state, t.override)
      if (!gate.allowed) throw new Error(gate.reason)
      return t
    }
  }
}

// ---- The studio_review tool ----

export const STUDIO_REVIEW_TOOL_NAME = 'studio_review'
export const STUDIO_REVIEW_TOOL_FULL_NAME = `mcp__vibedeck__${STUDIO_REVIEW_TOOL_NAME}`

export const STUDIO_REVIEW_TOOL_DESCRIPTION =
  'Open a before-and-after review of an app in Evani.App\'s App Studio, when UI changes to an app (a web app, an HTML site, a mobile app\'s web part) are ready for the user to compare, before and after, in phone or tablet frames. ' +
  'App Studio shows the live version and the changed version side by side, lists what changed, and lets the user approve, request changes or reject; ' +
  'only after approval does it offer to publish the web version or build the Android app (each with the user\'s explicit confirmation). ' +
  'The user gets a "Ready to review in App Studio" card with an Open in App Studio button (and Open in Browser). ' +
  'NOT for a 3D scene, a game, a single page or any desktop-sized experience the user just wants to look at and play with: for those, give them a link to open in the Browser tab (put the http://localhost:PORT/ address of the running page in your reply, which gets a Browser tab button). ' +
  'If you do call it for one, the card says "ready to try in the Browser" and puts Open in Browser first. For an app\'s UI review, call this instead of describing a preview or starting a dev server. ' +
  'app: the app\'s name or its folder in the project (leave out when the project has one app). ' +
  'before: what to compare against: "live" (the production site), a URL, "thread" (the last commit before the recent threads\' changes to this app), "release" (the last release tag), "main", "head" (the last commit, i.e. before uncommitted changes) or any git ref; leave out for the app\'s default. ' +
  'after: "working" (the uncommitted working copy, the default) or a git ref. note: one line for the user about what to look at. ' +
  'An app behind a login: its frames open already signed in, on the right screen, with demo data (never a real account) when the app has a .vibedeck/preview.json in its folder. ' +
  'To add one: make the app itself honour a demo flag (a ?demo=1 address flag, or localStorage demo=1, that skips the login and loads sample data), then write {"setup":{"query":{"demo":"1"}},"screens":[{"name":"Home","path":"/","waitFor":"text=Welcome"}],"devices":["pixel-8","ipad-mini"]}. ' +
  'waitFor is words that only show once signed in (text=...) or a CSS selector. Without the file the frames open the start page, as before. ' +
  'It never ships, deploys, commits or changes files.'

export const studioReviewInputShape = {
  app: z.string().trim().max(300).optional().describe("The app's name or folder in the project; leave out if the project has one app."),
  before: z.string().trim().max(500).optional().describe('"live", a URL, "thread", "release", "main", "head" or a git ref; leave out for the app\'s default.'),
  after: z.string().trim().max(200).optional().describe('"working" (default) or a git ref.'),
  note: z.string().trim().max(600).optional().describe('One line for the user: what to look at.')
}

export const studioReviewInputSchema = z.object(studioReviewInputShape)

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface ToolDeps {
  store: AppStore
  detect(projectId: string): AppCandidate[]
  // Which "before" (git facts looked up for this app); asked: the request, if any.
  resolveBefore(projectId: string, app: StudioApp, asked: BeforeRequest | null): Promise<BeforeResolution>
  // An error in plain words when that "after" can't be shown (an unknown ref), else null.
  checkAfter(projectId: string, app: StudioApp, after: AfterSpec): Promise<string | null>
  // The card in the project's chat, right after the tool call if it's there.
  post(projectId: string, card: StudioReviewCard, toolUseId?: string): void
  // Tell the window (App Studio refreshes, and shows it if it's open on that project).
  changed(projectId: string, reviewId: string): void
  // The app's dependency names (from its package.json), a hint for where to look at it.
  libs?(projectId: string, app: StudioApp): string[]
  // The after-version's changes as one fingerprint (null when it can't be worked out): a review card the owner already
  // opened or dismissed is not posted again for the same changes.
  fingerprint?(projectId: string, app: StudioApp, after: AfterSpec): Promise<string | null>
}

// A chat opened (after a restart): does this review's latest card go back in? Only where it was (its call is still in
// the chat), or, when its call is gone, only while it still waits: an open review whose card you haven't opened or
// dismissed yet. A handled card never lands at the bottom of the chat again (see ASK-24).
export function cardBackOnOpen(r: Pick<AppReview, 'toolUseId' | 'open' | 'handled' | 'updatedAt'>, callInChat: boolean): boolean {
  if (!r.toolUseId) return false
  if (callInChat) return true
  return r.open && r.handled?.call !== reviewCall(r)
}

// What the orchestrator hears when it asks again about changes the owner already opened or dismissed (2026-11-18).
export function alreadyHandledText(appName: string, how: ReviewCardHandled['how']): string {
  const did = how === 'dismissed' ? 'dismissed its card' : how === 'browser' ? 'opened it in the Browser' : 'opened it in App Studio'
  return (
    `The user already ${did}, and nothing in ${appName} has changed since, so no new card was posted. ` +
    'Don’t post it again or ask whether it opened: they decide in App Studio, and Approve or Request changes comes back to you as a message. ' +
    'Call studio_review again only when there are new changes to show.'
  )
}

const sameSpec = (a: BeforeSpec | AfterSpec, b: BeforeSpec | AfterSpec): boolean =>
  a.kind === b.kind && ('url' in a ? a.url : 'ref' in a ? a.ref : '') === ('url' in b ? b.url : 'ref' in b ? b.ref : '')

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

// Where to look at this review first: the Browser tab for a page, scene or game,
// App Studio for an app's screens (src/shared/reviewTarget.ts).
export function primaryFor(app: StudioApp, review: AppReview, libs: readonly string[] = []): ReviewPrimary {
  return chooseReviewTarget({
    appName: app.name,
    ...(review.note ? { note: review.note } : {}),
    framework: app.framework,
    targets: app.targets,
    hasAndroidShell: !!(app.android || app.androidScript),
    pwa: !!app.pwa,
    libs
  }).primary
}

export function cardOf(app: StudioApp, review: AppReview, libs: readonly string[] = []): StudioReviewCard {
  return {
    reviewId: review.id,
    projectId: review.projectId,
    appId: app.id,
    appName: app.name,
    before: beforeLabel(review.before),
    after: afterLabel(review.after),
    ...(review.note ? { note: review.note } : {}),
    createdAt: review.createdAt,
    primary: primaryFor(app, review, libs),
    call: reviewCall(review)
  }
}

// The app a studio_review call is about: attached ones by name or folder;
// otherwise what the detector finds (attached then, by the orchestrator).
export function findReviewApp(
  projectId: string,
  query: string | undefined,
  d: Pick<ToolDeps, 'store' | 'detect'>
): { ok: true; app: StudioApp; attachedNow: boolean } | { ok: false; error: string } {
  const apps = d.store.apps(projectId)
  const q = query?.trim()
  if (q) {
    const found = matchApp(apps, q)
    if (found) return { ok: true, app: found, attachedNow: false }
  } else if (apps.length === 1) return { ok: true, app: apps[0], attachedNow: false }
  else if (apps.length > 1) return { ok: false, error: `Which app? App Studio has ${apps.map((a) => `"${a.name}"${a.rel ? ` (${a.rel}/)` : ''}`).join(', ')}. Call studio_review again with app set to one of them.` }
  const candidates = d.detect(projectId)
  let pick: AppCandidate | undefined
  if (q) {
    const rel = normalizeRel(q)
    pick = candidates.find((c) => (rel !== null && c.rel === rel) || c.name.toLowerCase() === q.toLowerCase()) ?? matchApp(candidates.map((c) => ({ ...c, id: c.rel || c.name })), q) ?? undefined
  } else if (candidates.length === 1 || (candidates.length > 1 && candidates[0].score - candidates[1].score >= 8)) pick = candidates[0]
  if (!pick) {
    const listed = [...apps.map((a) => `"${a.name}"${a.rel ? ` (${a.rel}/)` : ''}`), ...candidates.filter((c) => !apps.some((a) => a.rel === c.rel)).map((c) => `"${c.name}" (${c.rel || 'the project folder'})`)]
    if (!listed.length) return { ok: false, error: 'No app was found in this project (no web app, HTML site or mobile app project). Nothing to review in App Studio.' }
    return {
      ok: false,
      error: `${q ? `No app called "${q}". ` : 'Which app? '}The apps here: ${listed.join(', ')}. Call studio_review again with app set to one of them (its name or folder).`
    }
  }
  if (!pick.preview) {
    return { ok: false, error: `"${pick.name}" has no way to start a preview (no dev script or index.html was found). The user can set it up in App Studio.` }
  }
  return { ok: true, app: d.store.attach(projectId, pick, 'orchestrator'), attachedNow: true }
}

export function createStudioReviewTool(d: ToolDeps) {
  return async function call(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult> {
    const parsed = studioReviewInputSchema.safeParse(args ?? {})
    if (!parsed.success) return text(`studio_review: ${parsed.error.issues.map((i) => i.message).join('; ')}`, true)
    const { app: query, before, after, note } = parsed.data
    const found = findReviewApp(projectId, query, d)
    if (!found.ok) return text(found.error, true)
    const app = found.app

    const asked = before ? parseBefore(before) : null
    if (before && !asked) return text(`"${before}" isn't something to compare against. Use "live", a URL, "thread", "release", "main", "head" or a git ref.`, true)
    const resolved = await d.resolveBefore(projectId, app, asked)
    if (!resolved.ok) return text(resolved.error, true)

    const afterSpec = parseAfter(after)
    if (!afterSpec) return text(`"${after}" isn't a version to show. Use "working" (the uncommitted working copy) or a git ref.`, true)
    const afterError = await d.checkAfter(projectId, app, afterSpec)
    if (afterError) return text(afterError, true)

    // Its card was already opened or dismissed and the changes are the same: no new card (see ASK-24).
    const prior = d.store.openReviewOf(projectId, app.id)
    if (prior?.handled?.fingerprint && d.fingerprint && sameSpec(prior.before, resolved.before) && sameSpec(prior.after, afterSpec)) {
      const now = await d.fingerprint(projectId, app, afterSpec).catch(() => null)
      if (now && now === prior.handled.fingerprint) return text(alreadyHandledText(app.name, prior.handled.how))
    }

    const { review, created } = d.store.openReview({
      projectId,
      appId: app.id,
      before: resolved.before,
      after: afterSpec,
      ...(note !== undefined ? { note } : {}),
      requestedBy: 'orchestrator',
      ...(toolUseId ? { toolUseId } : {})
    })
    const card = cardOf(app, review, d.libs?.(projectId, app) ?? [])
    d.post(projectId, card, toolUseId)
    d.changed(projectId, review.id)
    const lines = [
      `${created ? 'Opened' : 'Updated'} the review of ${app.name} in App Studio. Before: ${beforeLabel(review.before)}. After: ${afterLabel(review.after)}.`,
      ...(found.attachedNow ? [`(${app.name}, in ${app.rel ? `${app.rel}/` : 'the project folder'}, was added to App Studio for this.)`] : []),
      ...(resolved.note ? [resolved.note] : []),
      card.primary === 'browser'
        ? 'This looks like a page, scene or game to try out, so the user now sees a "Ready to try in the Browser" card: Open in Browser (the working copy, in Evani.App\'s Browser tab) first, and Open in App Studio for the side-by-side comparison. ' +
          'Don\'t start a dev server for them; tell them in one short line that it\'s ready to try in the Browser. Next time, for a scene, game or page, just give a localhost link instead. Never publish or build it yourself.'
        : 'The user now sees a "Ready to review in App Studio" card with an Open in App Studio button (and Open in Browser): both versions side by side, what changed, and Approve / Request changes / Reject. ' +
          'Requested changes come back to you as a message. Don\'t describe a preview or start a dev server for them; tell them in one short line that it\'s ready to review in App Studio. Never publish or build it yourself.'
    ]
    return text(lines.join('\n'))
  }
}

// The message to the orchestrator when you request changes (or reject) in a review.
export function requestChangesText(o: { app: StudioApp; status: 'changes' | 'rejected'; comment: string; before: string; after: string; page?: string; screenshot: boolean; files?: number }): string {
  return [
    `${o.status === 'rejected' ? 'Rejected' : 'Changes requested'} in App Studio's review of ${o.app.name}${o.app.rel ? ` (${o.app.rel}/)` : ''}.`,
    `Compared: ${o.before} (before) with ${o.after} (after)${o.page ? `, on ${o.page}` : ''}.`,
    '',
    o.status === 'rejected' ? 'Why it was rejected:' : 'What to change:',
    o.comment.trim() || '(no comment)',
    '',
    ...(o.screenshot ? ['The attached screenshot shows what I was looking at (marked up).'] : []),
    `When it's ready again, call studio_review so I can look at the new version.`
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
