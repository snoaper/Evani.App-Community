// Finished cards and pins (src/shared/finishedCards.ts; Evani.Dev's plan §2.6 and §2.6.1; TOOL-29): the store per project
// and everything the owner's own clicks do to them. A tab with abilities.chat posts cards (evani.chat.finished, no click
// needed), pins and unpins its own columns (a real click in the visible tab) and reads its pins and the column to open.
// The owner, from Evani.App's window or paired phone only (finishedCards.ts wires it), pins, unpins, comments, re-opens
// and opens a card in its tab; the tab's own reads and owner-only actions run through customTabActionsCore.ownerRun.
// Cards are information only: nothing here makes a card for Waiting on you or a phone push.
// No Electron: tests/finishedCards.test.mjs runs it with a temp folder and a stand-in tab.

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomicWriteCore'
import { RPC } from '../shared/customTabs'
import { ABILITY_RPC } from '../shared/tabAbilities'
import type { ActionOutcome } from '../shared/customTabActions'
import {
  CHAT_EVENT_CHANNEL,
  CHAT_METHODS,
  FINISHED_LIMITS,
  TAB_COLUMN_COMMENT,
  TAB_FINISHED_GET,
  TAB_FINISHED_LIST,
  TAB_REOPEN,
  cleanColumnId,
  cleanComment,
  columnOf,
  commentRoutes,
  extrasOf,
  orchestratorComment,
  picturePathWhy,
  pinsForTab,
  readFinished,
  readPinExtras,
  refusalOf,
  reopenChoices,
  type ChatPin,
  type CommentRoute,
  type FinishedCard,
  type FinishedOp,
  type FinishedOpResult,
  type FinishedView,
  type PinExtras
} from '../shared/finishedCards'
import type { RecipePins } from './recipePinsCore'

type Answer = { result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }

export interface FinishedDeps {
  dataDir: string
  now(): number
  // The project's folder (for its pictures); null when it isn't in Evani.App.
  projectRoot(projectId: string): string | null
  // The tabs in this project that declare abilities.chat, shown there.
  chatTabs(projectId: string): { id: string; name: string }[]
  // Runs one of a tab's reads or actions for the owner's own click (customTabActionsCore.ownerRun).
  ownerRun(o: { projectId: string; tabId: string; type: 'read' | 'action'; name: string; args: Record<string, unknown> }): Promise<ActionOutcome>
  // The window and phone should read the view again.
  changed(projectId: string): void
  // An event for the tab's page (evani.on("chat", fn)).
  tabEvent(projectId: string, tabId: string, event: Record<string, unknown>): void
  // Game recipes: the Evani.commons blocks pinned to the chat (evani.chat.pin({ block }); recipePinsCore.ts). Absent: none.
  recipe?: RecipePins
}

interface StoredPin extends ChatPin {
  live?: FinishedCard | null // the column's current data (finished_get { column })
  liveAt?: number
}
type StoredCard = FinishedCard
interface ProjectStore {
  cards: StoredCard[]
  pins: StoredPin[]
  since: Record<string, number> // per tab: the newest card time seen (catch-up asks from here)
}

const DAY = 86_400_000
const LIVE_EVERY_MS = 60_000
const CATCH_UP_EVERY_MS = 10 * 60_000

export function createFinishedCards(deps: FinishedDeps) {
  const dir = path.join(deps.dataDir, 'finished-cards')
  const stores = new Map<string, ProjectStore>()
  const targets = new Map<string, { column: string; round: number | null }>() // project\0tab → the column to open
  const posts = new Map<string, number[]>() // project\0tab → times of finished calls in the last minute
  const caughtUp = new Map<string, number>()
  const fileOf = (projectId: string) => path.join(dir, `${projectId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'project'}.json`)

  function cleanStoredPin(p: StoredPin): StoredPin {
    const { item: _i, style: _s, category: _c, threadKey: _t, author: _a, reviewer: _r, ...rest } = p
    void [_i, _s, _c, _t, _a, _r]
    return { ...rest, ...extrasOf(p) }
  }

  function load(projectId: string): ProjectStore {
    let s = stores.get(projectId)
    if (s) return s
    s = { cards: [], pins: [], since: {} }
    try {
      const raw = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
      if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.cards)) s.cards = raw.cards.filter((c: unknown) => c && typeof c === 'object' && typeof (c as FinishedCard).ref === 'string')
        // Older pins have none of the extra fields; whatever is stored is checked again (a bad one is dropped, the pin stays).
        if (Array.isArray(raw.pins)) s.pins = raw.pins.filter((p: unknown) => p && typeof p === 'object' && typeof (p as ChatPin).column === 'string' && typeof (p as ChatPin).tab === 'string').map((p: StoredPin) => cleanStoredPin(p))
        if (raw.since && typeof raw.since === 'object') s.since = raw.since
      }
    } catch {
      /* none yet, or unreadable: start empty */
    }
    stores.set(projectId, s)
    return s
  }
  function save(projectId: string): void {
    const s = load(projectId)
    // Keep 200 cards a project for 30 days; a pinned card stays while it is pinned.
    const cutoff = deps.now() - FINISHED_LIMITS.keepDays * DAY
    const pinned = new Set(s.pins.map((p) => p.ref).filter(Boolean))
    s.cards = s.cards.filter((c) => c.at >= cutoff || pinned.has(c.ref)).sort((a, b) => a.at - b.at)
    if (s.cards.length > FINISHED_LIMITS.keep) {
      const extra = s.cards.length - FINISHED_LIMITS.keep
      let dropped = 0
      s.cards = s.cards.filter((c) => (dropped < extra && !pinned.has(c.ref) ? (dropped++, false) : true))
    }
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomicSync(fileOf(projectId), JSON.stringify(s))
  }
  const keyOf = (projectId: string, tabId: string) => `${projectId}\0${tabId}`

  // A cleaned card in: a new one, or the same tab's same ref updated in place (it keeps its place in the chat).
  function absorb(projectId: string, card: FinishedCard): { updated: boolean } {
    const s = load(projectId)
    const i = s.cards.findIndex((c) => c.ref === card.ref && c.tab === card.tab)
    const updated = i >= 0
    if (updated) {
      const old = s.cards[i]
      s.cards[i] = { ...card, at: old.at, updatedAt: deps.now(), ...(old.reopenedAt ? { reopenedAt: old.reopenedAt } : {}), ...(old.savedComment ? { savedComment: old.savedComment } : {}) }
    } else s.cards.push(card)
    s.since[card.tab] = Math.max(s.since[card.tab] ?? 0, card.at)
    // A pin of the same column follows the newest finished card.
    for (const p of s.pins) if (p.tab === card.tab && p.column === columnOf(card) && card.type !== 'column_live') p.ref = card.ref
    return { updated }
  }

  function overRate(projectId: string, tabId: string): boolean {
    const k = keyOf(projectId, tabId)
    const now = deps.now()
    const list = (posts.get(k) ?? []).filter((t) => now - t < 60_000)
    if (list.length >= FINISHED_LIMITS.perMinute) {
      posts.set(k, list)
      return true
    }
    list.push(now)
    posts.set(k, list)
    return false
  }

  function pinsChanged(projectId: string, tabId: string): void {
    deps.tabEvent(projectId, tabId, { channel: CHAT_EVENT_CHANNEL, kind: 'pins' })
    deps.changed(projectId)
  }

  function pin(projectId: string, tabId: string, column: string, o: { ref?: string | null; title?: string; extras?: PinExtras } = {}): { ok: true; changed: boolean } {
    const s = load(projectId)
    const had = s.pins.find((p) => p.tab === tabId && p.column === column)
    if (had) {
      // Pinned again: the tab may know more now (a reviewer was chosen); its newer words replace the older ones.
      const before = extrasOf(had)
      const next = { ...before, ...(o.extras ?? {}) }
      if (JSON.stringify(next) === JSON.stringify(before)) return { ok: true, changed: false }
      Object.assign(had, next)
      save(projectId)
      pinsChanged(projectId, tabId)
      return { ok: true, changed: true }
    }
    const latest = [...s.cards].reverse().find((c) => c.tab === tabId && columnOf(c) === column && c.type !== 'column_live')
    const ref = o.ref && s.cards.some((c) => c.ref === o.ref && c.tab === tabId) ? o.ref : (latest?.ref ?? null)
    const card = ref ? s.cards.find((c) => c.ref === ref && c.tab === tabId) : null
    s.pins.push({ tab: tabId, column, ref, at: deps.now(), title: (card?.title ?? o.title ?? '').slice(0, FINISHED_LIMITS.title) || `Column ${column}`, ...(o.extras ?? {}) })
    save(projectId)
    pinsChanged(projectId, tabId)
    return { ok: true, changed: true }
  }
  function unpin(projectId: string, tabId: string, column: string): { ok: true; changed: boolean } {
    const s = load(projectId)
    const before = s.pins.length
    s.pins = s.pins.filter((p) => !(p.tab === tabId && p.column === column))
    if (s.pins.length === before) return { ok: true, changed: false }
    save(projectId)
    pinsChanged(projectId, tabId)
    return { ok: true, changed: true }
  }

  // ---- Calls from a tab's page (customTabsCore.ts routes evani/chat/* here once abilities.chat is declared) ----

  async function call(ctx: { projectId: string; tabId: string; tabName: string; gesture: boolean }, method: string, params: Record<string, unknown>): Promise<Answer> {
    const err = (code: number, message: string): Answer => ({ error: { code, message } })
    switch (method) {
      case CHAT_METHODS.finished: {
        if (overRate(ctx.projectId, ctx.tabId)) return err(RPC.rateLimited, `At most ${FINISHED_LIMITS.perMinute} finished cards a minute; try again in a minute.`)
        const r = readFinished(params, ctx.tabId, deps.now())
        if (!r.ok) return err(RPC.invalidParams, r.reason)
        const { updated } = absorb(ctx.projectId, r.card)
        save(ctx.projectId)
        deps.changed(ctx.projectId)
        return { result: { ok: true, ref: r.card.ref, updated } }
      }
      case CHAT_METHODS.pin:
      case CHAT_METHODS.unpin: {
        if (!ctx.gesture) return err(ABILITY_RPC.needsClick, method === CHAT_METHODS.pin ? 'Pinning needs a click in the visible tab.' : 'Unpinning needs a click in the visible tab.')
        // A block for the game recipe (block: "asset@style"), not a column: kept with this project's recipe.
        if (params.block !== undefined && params.column === undefined) {
          if (!deps.recipe) return err(RPC.methodNotFound, 'Evani.App can’t pin blocks here.')
          const r = method === CHAT_METHODS.pin ? deps.recipe.pin(ctx.projectId, params) : deps.recipe.unpin(ctx.projectId, params.block)
          if (!r.ok) return err(RPC.invalidParams, r.reason)
          pinsChanged(ctx.projectId, ctx.tabId)
          return { result: r }
        }
        const column = cleanColumnId(params.column)
        if (!column) return err(RPC.invalidParams, 'column must be the column’s id (a number or a short word).')
        if (method === CHAT_METHODS.unpin) return { result: unpin(ctx.projectId, ctx.tabId, column) }
        if (params.title !== undefined && (typeof params.title !== 'string' || params.title.length > FINISHED_LIMITS.title)) return err(RPC.invalidParams, `title must be text of at most ${FINISHED_LIMITS.title} characters.`)
        const title = typeof params.title === 'string' ? params.title.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : undefined
        const extras = readPinExtras(params)
        if (!extras.ok) return err(RPC.invalidParams, extras.reason)
        return { result: pin(ctx.projectId, ctx.tabId, column, { title, extras: extras.extras }) }
      }
      case CHAT_METHODS.pins:
        return { result: { pins: pinsForTab(load(ctx.projectId).pins, ctx.tabId), ...(deps.recipe ? { blocks: deps.recipe.pinsForTab(ctx.projectId) } : {}) } }
      case CHAT_METHODS.target: {
        const k = keyOf(ctx.projectId, ctx.tabId)
        const t = targets.get(k) ?? null
        targets.delete(k)
        return { result: t }
      }
      default:
        return err(RPC.methodNotFound, `There is no "${method}" here.`)
    }
  }

  // ---- What the window and phone show ----

  function cardFor(s: ProjectStore, p: StoredPin): FinishedCard | null {
    const byRef = p.ref ? s.cards.find((c) => c.ref === p.ref && c.tab === p.tab) : undefined
    const latest = byRef ?? [...s.cards].reverse().find((c) => c.tab === p.tab && columnOf(c) === p.column && c.type !== 'column_live')
    if (p.live && (!latest || (p.liveAt ?? 0) >= (latest.updatedAt ?? latest.at))) return p.live
    return latest ?? null
  }
  function view(projectId: string): FinishedView {
    const s = load(projectId)
    const tabs = Object.fromEntries(deps.chatTabs(projectId).map((t) => [t.id, t.name]))
    return {
      cards: s.cards.filter((c) => c.type !== 'column_live'),
      pins: s.pins.map((p) => ({ tab: p.tab, column: p.column, ref: p.ref, at: p.at, title: p.title, ...extrasOf(p), card: cardFor(s, p), tabName: tabs[p.tab] ?? '' })),
      tabs,
      ...(deps.recipe ? { recipe: deps.recipe.view(projectId) } : {})
    }
  }

  // ---- The owner's own clicks (window or paired phone only) ----

  const findCard = (projectId: string, tabId: string, ref: string | null, column: string | null): StoredCard | null => {
    const s = load(projectId)
    if (ref) return s.cards.find((c) => c.ref === ref && c.tab === tabId) ?? null
    const p = column ? s.pins.find((x) => x.tab === tabId && x.column === column) : null
    return p ? (cardFor(s, p) as StoredCard | null) : null
  }
  const outcomeRefusal = (o: ActionOutcome): string | null => (o.ok ? refusalOf(o.value) : String(o.error || 'The tab said no.').slice(0, FINISHED_LIMITS.reason))

  async function comment(o: { projectId: string; tabId: string; ref: string | null; column: string; text: unknown; route: CommentRoute }): Promise<{ ok: true; message: string | null; saved: boolean } | { ok: false; reason: string }> {
    const t = cleanComment(o.text)
    if (!t.ok) return t
    const card = findCard(o.projectId, o.tabId, o.ref, o.column)
    const routes = commentRoutes(card)
    if (!routes.includes(o.route)) return { ok: false, reason: 'The tab doesn’t take comments for its next round on this column right now.' }
    const column = cleanColumnId(o.column)
    if (!column) return { ok: false, reason: 'That column isn’t known.' }
    let saved = false
    if (o.route !== 'orchestrator') {
      // "both" never reaches the tab: Evani.App posts to the orchestrator itself and sends the tab "next_round" (§2.6.1).
      const r = await deps.ownerRun({ projectId: o.projectId, tabId: o.tabId, type: 'action', name: TAB_COLUMN_COMMENT, args: { column: /^\d+$/.test(column) ? Number(column) : column, text: t.text, route: 'next_round' } })
      const no = outcomeRefusal(r)
      if (no) return { ok: false, reason: no }
      if (card && card.type !== 'column_live') {
        const s = load(o.projectId)
        const c = s.cards.find((x) => x.ref === card.ref && x.tab === o.tabId)
        if (c) {
          c.savedComment = deps.now()
          save(o.projectId)
        }
        saved = true
      }
    }
    // The orchestrator's copy: the window sends it through the message box's own send, as the owner's message.
    const message = o.route === 'next_round' ? null : orchestratorComment(card ?? { title: load(o.projectId).pins.find((p) => p.tab === o.tabId && p.column === column)?.title || `Column ${column}`, best: null, end: null, type: 'column_finished' }, t.text)
    if (saved) deps.changed(o.projectId)
    return { ok: true, message, saved }
  }

  async function reopen(o: { projectId: string; tabId: string; ref: string | null; column: string; rounds: number }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const card = findCard(o.projectId, o.tabId, o.ref, o.column)
    if (!reopenChoices(card).includes(o.rounds)) return { ok: false, reason: 'The tab doesn’t offer re-opening this column right now.' }
    const column = cleanColumnId(o.column)
    if (!column) return { ok: false, reason: 'That column isn’t known.' }
    const r = await deps.ownerRun({ projectId: o.projectId, tabId: o.tabId, type: 'action', name: TAB_REOPEN, args: { column: /^\d+$/.test(column) ? Number(column) : column, rounds: o.rounds } })
    const no = outcomeRefusal(r)
    if (no) return { ok: false, reason: no }
    const s = load(o.projectId)
    const c = card ? s.cards.find((x) => x.ref === card.ref && x.tab === o.tabId) : null
    if (c) {
      c.reopenedAt = deps.now()
      c.actions = c.actions.filter((a) => a !== 'reopen')
      save(o.projectId)
    }
    deps.changed(o.projectId)
    return { ok: true }
  }

  // "Open in tab": the tab reads it with evani.chat.target() (once) or gets { kind: "open" } if it is already listening.
  function openInTab(projectId: string, tabId: string, column: string, round: number | null): void {
    const c = cleanColumnId(column)
    if (!c) return
    const r = typeof round === 'number' && Number.isInteger(round) && round >= 0 ? round : null
    targets.set(keyOf(projectId, tabId), { column: c, round: r })
    deps.tabEvent(projectId, tabId, { channel: CHAT_EVENT_CHANNEL, kind: 'open', column: c, round: r })
  }

  // A picture the tab kept, for the card: inside the project, a picture file, at most 4 MB. Null: not shown.
  function picture(projectId: string, rel: string): string | null {
    if (picturePathWhy(rel)) return null
    const root = deps.projectRoot(projectId)
    if (!root) return null
    try {
      const realRoot = fs.realpathSync(root)
      const file = fs.realpathSync(path.resolve(realRoot, rel.replace(/^\.\//, '')))
      const inside = path.relative(realRoot, file)
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null
      const st = fs.statSync(file)
      if (!st.isFile() || st.size > FINISHED_LIMITS.pictureBytes) return null
      const ext = path.extname(file).toLowerCase()
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
      return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`
    } catch {
      return null
    }
  }

  // On start, and when the chat opens after a while: each chat tab's finished_list { since } (missed events, a restart).
  async function catchUp(projectId: string, force = false): Promise<number> {
    const last = caughtUp.get(projectId) ?? 0
    if (!force && deps.now() - last < CATCH_UP_EVERY_MS) return 0
    caughtUp.set(projectId, deps.now())
    let added = 0
    for (const t of deps.chatTabs(projectId)) {
      const s = load(projectId)
      const since = new Date(Math.max(s.since[t.id] ?? 0, deps.now() - FINISHED_LIMITS.keepDays * DAY)).toISOString()
      const r = await deps.ownerRun({ projectId, tabId: t.id, type: 'read', name: TAB_FINISHED_LIST, args: { since } }).catch(() => null)
      if (!r?.ok) continue
      const v = r.value as { items?: unknown } | null
      const items = v && Array.isArray(v.items) ? v.items.slice(0, FINISHED_LIMITS.keep) : []
      for (const it of items) {
        const c = readFinished(it, t.id, deps.now())
        if (c.ok && c.card.type !== 'column_live') {
          if (!absorb(projectId, c.card).updated) added++
        }
      }
    }
    save(projectId)
    if (added) deps.changed(projectId)
    return added
  }

  // A pinned column's current data (finished_get { column }): running columns' chips follow their rounds.
  async function refreshLive(projectId: string, force = false): Promise<void> {
    const s = load(projectId)
    // Nothing pinned is due: the tabs aren't read at all (every look at the chat came here; PC freezes, 2026-11-18).
    if (!s.pins.some((p) => force || deps.now() - (p.liveAt ?? 0) >= LIVE_EVERY_MS)) return
    const tabs = new Set(deps.chatTabs(projectId).map((t) => t.id))
    let changed = false
    for (const p of s.pins) {
      if (!tabs.has(p.tab) || (!force && deps.now() - (p.liveAt ?? 0) < LIVE_EVERY_MS)) continue
      const r = await deps.ownerRun({ projectId, tabId: p.tab, type: 'read', name: TAB_FINISHED_GET, args: { column: /^\d+$/.test(p.column) ? Number(p.column) : p.column } }).catch(() => null)
      p.liveAt = deps.now()
      if (!r?.ok || !r.value) continue
      const c = readFinished(r.value, p.tab, deps.now())
      if (!c.ok) continue
      p.live = c.card
      if (c.card.type !== 'column_live') absorb(projectId, c.card)
      changed = true
    }
    if (changed) {
      save(projectId)
      deps.changed(projectId)
    }
  }

  // One owner click from the window or paired phone (finishedCards.ts checks the op with readFinishedOp first).
  async function act(projectId: string, op: FinishedOp): Promise<FinishedOpResult> {
    if (!deps.chatTabs(projectId).some((t) => t.id === op.tab)) return { ok: false, reason: 'That tab isn’t in this project any more, or it is hidden here.' }
    switch (op.kind) {
      case 'pin':
        pin(projectId, op.tab, op.column, { ref: op.ref })
        return { ok: true }
      case 'unpin':
        unpin(projectId, op.tab, op.column)
        return { ok: true }
      case 'comment':
        return comment({ projectId, tabId: op.tab, ref: op.ref, column: op.column, text: op.text, route: op.route })
      case 'reopen':
        return reopen({ projectId, tabId: op.tab, ref: op.ref, column: op.column, rounds: op.rounds })
      case 'open':
        openInTab(projectId, op.tab, op.column, op.round)
        return { ok: true }
    }
  }

  // A recipe change from the window: every chat tab of the project reads its pins again (its pin buttons follow).
  function recipeChanged(projectId: string): void {
    for (const t of deps.chatTabs(projectId)) deps.tabEvent(projectId, t.id, { channel: CHAT_EVENT_CHANNEL, kind: 'pins' })
  }

  return { recipeChanged, call, view, act, pin, unpin, comment, reopen, openInTab, picture, catchUp, refreshLive, absorb }
}

export type FinishedCards = ReturnType<typeof createFinishedCards>
