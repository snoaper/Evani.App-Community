// Finished cards and pins in the orchestrator chat: the window's (and paired phone's) side of finishedCardsCore.ts.
// Every call here comes from the owner's click, in the window or on the paired phone (see TOOL-29): no tool, agent or tab
// frame reaches it. A tab's own calls (evani.chat.*) come through customTabsCore.ts to finishedCards().call instead.
// The tab's owner-only actions (column_comment, reopen) and its reads (finished_list, finished_get) run in a hidden copy
// through customTabActionsCore.ownerRun, which tells the tab { by: "owner" }.

import { app, nativeImage } from 'electron'
import { getState } from './store'
import { hiddenTabsFor, isTabShown } from '../shared/projectTabs'
import { CHAT_ABILITY, readFinishedOp, picturePathWhy, type FinishedOpResult, type FinishedView } from '../shared/finishedCards'
import { createFinishedCards, type FinishedCards } from './finishedCardsCore'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { approvedIndexOf, createRecipePins, lookupId, type ApprovedIndex, type RecipePins } from './recipePinsCore'
import { isBlockId, isRecipeOpKind, readRecipeOp, type RecipeOp } from '../shared/recipe'
import type { CustomTabs } from './customTabsCore'
import type { TabActions } from './customTabActionsCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

let core: FinishedCards | null = null
let wiring: { tabs: () => CustomTabs; actions: () => TabActions; broadcast: (channel: string, ...args: unknown[]) => void } | null = null

// The tabs of a project that declare abilities.chat, ready and shown there.
function chatTabs(projectId: string): { id: string; name: string }[] {
  const w = wiring
  const p = getState().projects.find((x) => x.id === projectId)
  if (!w || !p) return []
  const hidden = hiddenTabsFor(p, getState().settings)
  // Every tab read again once (scan), then each one's abilities from that read: agentInfo on its own reads every tab
  // again, so a list of N tabs read and hashed them all N times on the window's call (a 10.4 s stall, 15 Nov 2026).
  const tabs = w.tabs()
  return tabs
    .scan()
    .filter((v) => v.state === 'ready' && isTabShown(hidden, v.key) && !!tabs.agentInfo(v.id, false)?.manifest?.abilities?.[CHAT_ABILITY])
    .map((v) => ({ id: v.id, name: v.name }))
}

import { dismissals } from './cardDismiss'
import { finishedCardId } from '../shared/cardDismiss'

// The library copy on this PC (commonsLiveCore.ts keeps it): read again only when the file changed.
let approved: { at: number; index: ApprovedIndex } | null = null
function approvedNow(): ApprovedIndex {
  const file = path.join(app.getPath('userData'), 'commons-global', 'live', 'catalogue.json')
  let at = 0
  try {
    at = fs.statSync(file).mtimeMs
  } catch {
    return new Map()
  }
  if (approved?.at === at) return approved.index
  let index: ApprovedIndex = new Map()
  try {
    index = approvedIndexOf(JSON.parse(fs.readFileSync(file, 'utf8'))?.body)
  } catch {
    /* unreadable: nothing approved is known */
  }
  approved = { at, index }
  return index
}
let recipe: RecipePins | null = null
export function recipePins(): RecipePins {
  return (recipe ??= createRecipePins({
    dataDir: app.getPath('userData'),
    now: () => Date.now(),
    newId: () => randomUUID().slice(0, 12),
    approvedOf: (block) => approvedNow().get(lookupId(block)) ?? null,
    projectRoot: (projectId) => getState().projects.find((x) => x.id === projectId)?.path ?? null,
    changed: (projectId) => wiring?.broadcast('finished:changed', projectId)
  }))
}

// A pinned block's small picture for the tray: its reference picture from the library copy on this PC, made 52 px wide
// (a few KB); null when the copy has none. Kept while Evani.App runs; the tray asks for one row at a time.
const recipePics = new Map<string, string | null>()
export function recipePicture(block: string): string | null {
  if (recipePics.has(block)) return recipePics.get(block) ?? null
  const sha = approvedNow().get(lookupId(block))?.sha
  let out: string | null = null
  if (sha) {
    const dir = path.join(app.getPath('userData'), 'commons-global', 'live', 'pictures')
    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
      const f = path.join(dir, `${sha}.${ext}`)
      if (!fs.existsSync(f)) continue
      try {
        const img = nativeImage.createFromPath(f)
        if (!img.isEmpty()) out = `data:image/jpeg;base64,${img.resize({ width: 52, quality: 'good' }).toJPEG(72).toString('base64')}`
      } catch {
        out = null
      }
      break
    }
  }
  recipePics.set(block, out)
  if (recipePics.size > 2000) recipePics.delete(recipePics.keys().next().value as string)
  return out
}

export function finishedCards(): FinishedCards {
  return (core ??= createFinishedCards({
    recipe: recipePins(),
    dataDir: app.getPath('userData'),
    now: () => Date.now(),
    projectRoot: (projectId) => getState().projects.find((x) => x.id === projectId)?.path ?? null,
    chatTabs,
    ownerRun: async (o) => {
      if (!wiring) return { ok: false, error: 'Evani.App is still starting.' }
      return wiring.actions().ownerRun(o)
    },
    changed: (projectId) => wiring?.broadcast('finished:changed', projectId),
    tabEvent: (projectId, tabId, event) => wiring?.broadcast('customTabs:agentEvent', { projectId, tabId, event })
  }))
}

// The chat's view; the first look (and one after a while) also catches up with each tab's finished_list and refreshes
// the pinned columns, in the background (the view comes back at once; a change is broadcast).
export function finishedView(projectId: string): FinishedView {
  const fc = finishedCards()
  // After the answer has gone back to the window, not before it (they read the project's tabs).
  setImmediate(() => {
    void fc.catchUp(projectId).catch(() => {})
    void fc.refreshLive(projectId).catch(() => {})
  })
  const v = fc.view(projectId)
  // A finished card the owner dismissed stays out (src/shared/cardDismiss.ts finishedCardId).
  return { ...v, cards: v.cards.filter((c) => !dismissals.isDismissed(projectId, finishedCardId(c.tab, c.ref))) }
}
// A card was dismissed: every window and phone looks at the finished view again.
export function announceFinishedChanged(projectId: string): void {
  wiring?.broadcast('finished:changed', projectId)
}
export function finishedPicture(projectId: string, rel: string): string | null {
  return picturePathWhy(rel) ? null : finishedCards().picture(projectId, rel)
}
// The owner's click on the game recipe in the window (src/shared/recipe.ts RecipeOp).
function recipeAct(projectId: string, op: RecipeOp): FinishedOpResult {
  const r = recipePins()
  const done = (): FinishedOpResult => {
    finishedCards().recipeChanged(projectId)
    return { ok: true }
  }
  switch (op.kind) {
    case 'recipe-unpin': {
      const x = r.unpin(projectId, op.block)
      return x.ok ? done() : x
    }
    case 'recipe-clear':
      r.clear(projectId)
      return done()
    case 'recipe-restore':
      r.restore(projectId, op.blocks, op.name)
      return done()
    case 'recipe-save': {
      const x = r.saveRecipe(projectId, op.name)
      return x.ok ? { ok: true, message: x.recipe.name } : x
    }
    case 'recipe-pin-saved': {
      const x = r.pinSaved(projectId, op.id)
      return x.ok ? done() : x
    }
    case 'recipe-delete-saved':
      r.deleteSaved(op.id)
      return { ok: true }
    case 'recipe-sent':
      r.markSent(projectId, op.sent)
      return { ok: true }
  }
}

export async function finishedAct(projectId: string, raw: unknown): Promise<FinishedOpResult> {
  if (raw && typeof raw === 'object' && isRecipeOpKind((raw as { kind?: unknown }).kind)) {
    const op = readRecipeOp(raw)
    if (!op) return { ok: false, reason: 'That didn’t look right; try again.' }
    if (!getState().projects.some((p) => p.id === projectId)) return { ok: false, reason: 'This project is no longer in Evani.App.' }
    return recipeAct(projectId, op)
  }
  const op = readFinishedOp(raw)
  if (!op) return { ok: false, reason: 'That didn’t look right; try again.' }
  if (!getState().projects.some((p) => p.id === projectId)) return { ok: false, reason: 'This project is no longer in Evani.App.' }
  return finishedCards().act(projectId, op)
}

// Called from registerCustomTabs: the window's own IPC (never a tab frame's).
export function registerFinishedCards(handle: Handle, w: NonNullable<typeof wiring>): void {
  wiring = w
  handle('finished:view', (projectId: string) => finishedView(String(projectId)))
  handle('finished:picture', (projectId: string, rel: string) => finishedPicture(String(projectId), String(rel ?? '')))
  handle('finished:act', (projectId: string, op: unknown) => finishedAct(String(projectId), op))
  handle('finished:recipePicture', (block: string) => (isBlockId(block) ? recipePicture(block) : null))
}
