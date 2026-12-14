// request_tab: an agent asks to use a tab the user hid in its project
// (Customize tabs, src/shared/projectTabs.ts; its tools are refused while it's
// hidden, src/shared/tabTools.ts). The user gets a plain card: "The agent wants
// to use the Mail tab for: … Show it?" with Show / Keep hidden.
//
//   Show         only the user's own click: the tab is visible again in that
//                project (saved), and its tools work on the agent's next step.
//   Keep hidden  nothing changes.
//   no answer    (in time, while away, the work paused) the agent is told to
//                carry on without it; the card stays open, so a later Show
//                still opens the tab.
// Showing the tab yourself (Customize tabs) settles its open cards too.
//
// An optional tab nobody installed (src/shared/tabCatalog.ts, e.g. X account) gets an Install
// card instead: "The orchestrator wants to add the X account tab for: … Install it?" with
// Install / Not now. Only the user's own Install click installs it (d.install: Settings › Tabs'
// same install, then shown in that project); Not now installs nothing and tells the agent to
// carry on without it; no answer is the same as for Show. Installing it in Settings settles it too.
// No Electron imports: tests/tabVisibility.test.mjs and tests/tabCatalog.test.mjs run it in Node.

import type { RaiseInput } from './askUserCore'
import { findTab, isTabShown, canHideTab, tabRegistry, type TabEntry } from '../shared/projectTabs'
import { TAB_INSTALL_OPTIONS, catalogTab, isOptionalTab, tabInstallKey, tabOfInstallKey } from '../shared/tabCatalog'
import { isLabsTab } from '../shared/collab'
import { tabLabsOffReason } from '../shared/tabTools'

export const TAB_ACCESS_OPTIONS = ['Show', 'Keep hidden'] as const

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface TabAccessDeps {
  hidden(projectId: string): readonly string[] | undefined | null // null: no such project
  show(projectId: string, tab: string): void // make it visible (saved)
  away(): boolean // "I'm away" is on: don't wait for an answer
  raise(item: RaiseInput): boolean // false when the card can't be shown
  close(key: string, why: string): void
  waitMs(): number
  later(ms: number, fn: () => void): () => void
  newId(): string
  customTabs?(): readonly TabEntry[]
  // Optional tabs (tabCatalog.ts): is it installed, and install it (the user's own Install click
  // only; then it's shown in that project). Left out: every tab counts as installed.
  installed?(tab: string): boolean
  install?(projectId: string, tab: string): Promise<{ ok: true } | { ok: false; why: string }>
  // Labs tabs (src/shared/collab.ts): switched on in Settings › Tabs › Labs? Only the owner switches
  // one on there; request_tab never offers it. Left out: no Labs check.
  labsOn?(tab: string): boolean
}

type Outcome = 'shown' | 'kept' | 'waiting' | 'installed' | 'declined' | { failed: string }

interface Card {
  key: string
  projectId: string
  tab: string
  install?: boolean // an Install card for an optional tab
  waiters: { agentId: string; finish(o: Outcome): void }[]
}

// The Install card for an optional tab, in plain words.
export function tabInstallItem(p: { key: string; projectId: string; agentId: string; label: string; reason: string }): RaiseInput {
  const who = p.agentId === 'orchestrator' ? 'The orchestrator' : 'An agent'
  return {
    source: 'tabaccess',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    thread: 'Optional tab',
    original: {
      question: `${who} wants to add the ${p.label} tab for: ${stripEnd(clip(p.reason, 240))}. Install it?`,
      reason: `The ${p.label} tab is an optional tab made by Evani, and it isn't installed. Install puts it on the tab bar in every project; you can uninstall it any time in Settings › Tabs.`,
      impact: `Nothing is installed and the agent carries on without it.`,
      options: [...TAB_INSTALL_OPTIONS]
    },
    choicesOnly: true
  }
}

const KEY_PREFIX = 'tabaccess:'
// The card's key: unique per ask, and it carries the tab (so an answer after a restart still knows it).
export const tabAccessKey = (id: string, tab: string) => `${KEY_PREFIX}${id}:${tab}`
export function tabOfKey(key: string | undefined): string | null {
  if (!key?.startsWith(KEY_PREFIX)) return null
  const rest = key.slice(KEY_PREFIX.length)
  const at = rest.indexOf(':')
  return at > 0 && at < rest.length - 1 ? rest.slice(at + 1) : null
}

const oneLine = (text: string) => String(text ?? '').replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const t = oneLine(text)
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}
const stripEnd = (text: string) => text.replace(/[.!?…]+$/, '')

// The card, in plain words.
export function tabAccessItem(p: { key: string; projectId: string; agentId: string; label: string; reason: string }): RaiseInput {
  const who = p.agentId === 'orchestrator' ? 'The orchestrator' : 'An agent'
  return {
    source: 'tabaccess',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    thread: 'Hidden tab',
    original: {
      question: `${who} wants to use the ${p.label} tab for: ${stripEnd(clip(p.reason, 240))}. Show it?`,
      reason: `You hid the ${p.label} tab in this project, so agents can't use it. Show puts it back on the tab bar with everything in it as it was.`,
      impact: `It stays hidden and the agent carries on without it.`,
      options: [...TAB_ACCESS_OPTIONS]
    },
    choicesOnly: true
  }
}

function text(t: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) }
}

export function createTabAccess(d: TabAccessDeps) {
  const cards = new Map<string, Card>()
  const custom = () => d.customTabs?.() ?? []

  const installed = (tab: string) => !d.installed || !isOptionalTab(tab) || d.installed(tab)
  const words = (label: string, o: Outcome, install = false) =>
    typeof o === 'object'
      ? `The user chose Install, but the ${label} tab couldn't be installed: ${stripEnd(oneLine(o.failed))}. It is not installed; carry on without it.`
      : o === 'installed'
        ? `The user chose Install: the ${label} tab is installed and on the tab bar in this project, and its tools work now.`
        : o === 'declined'
          ? `The user chose Not now: the ${label} tab is not installed. Carry on without it; don't use its tools or work around it.`
          : o === 'shown'
            ? `The user chose Show: the ${label} tab is visible again in this project, and its tools work now.`
            : o === 'kept'
              ? `The user chose to keep the ${label} tab hidden. Don't use its tools or work around it; carry on without it.`
              : install
                ? `No answer yet: the ${label} tab is not installed. The card stays open for the user; if they choose Install later, its tools work. Carry on without it for now.`
                : `No answer yet. The card stays open for the user; if they choose Show later, the ${label} tab's tools work again. Carry on without it for now.`

  function finishCard(card: Card, o: Outcome): void {
    cards.delete(card.key)
    for (const w of card.waiters.splice(0)) w.finish(o)
  }

  // The tool call: waits for the answer (or until it can't), then says what happened.
  async function request(projectId: string, agentId: string, tabName: unknown, reasonIn: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const entry = findTab(String(tabName ?? ''), custom())
    if (!entry || entry.id === 'every') {
      const names = tabRegistry(custom())
        .filter((t) => canHideTab(t.id))
        .map((t) => `"${t.id}" (${t.label})`)
        .join(', ')
      return text(`There is no tab called "${String(tabName ?? '')}". Tabs that can be hidden: ${names}.`, true)
    }
    const hidden = d.hidden(projectId)
    if (hidden === null) return text('This project is no longer in Evani.App.', true)
    if (isLabsTab(entry.id) && d.labsOn && !d.labsOn(entry.id)) return text(tabLabsOffReason(entry.id), true)
    // An optional tab nobody installed: the Install card (its catalog name, e.g. "X account").
    const install = !installed(entry.id)
    const label = install ? (catalogTab(entry.id)?.name ?? entry.label) : entry.label
    if (!install && isTabShown(hidden, entry.id)) return text(`The ${entry.label} tab is already shown in this project; its tools work. No need to ask.`)
    const reason = oneLine(String(reasonIn ?? ''))
    if (!reason) return text('Give a short plain reason: what you need the tab for, in a few everyday words. The user sees it on the card.', true)

    let card = [...cards.values()].find((c) => c.projectId === projectId && c.tab === entry.id && !!c.install === install)
    if (!card) {
      const key = install ? tabInstallKey(d.newId(), entry.id) : tabAccessKey(d.newId(), entry.id)
      const item = install ? tabInstallItem({ key, projectId, agentId, label, reason }) : tabAccessItem({ key, projectId, agentId, label, reason })
      if (!d.raise(item)) return text("Evani.App couldn't show the card right now. Carry on without the tab.", true)
      card = { key, projectId, tab: entry.id, waiters: [], ...(install ? { install: true } : {}) }
      cards.set(key, card)
    }
    if (d.away())
      return text(
        install
          ? `The user is away. The card waits for them: the ${label} tab is not installed, and once they choose Install its tools work. Carry on without it for now.`
          : `The user is away. The card waits for them: once they choose Show, the ${entry.label} tab's tools work again. Carry on without it for now.`
      )

    const c = card
    const outcome = await new Promise<Outcome>((resolve) => {
      let done = false
      let cancelTimer = () => {}
      let removeAbort = () => {}
      const waiter = {
        agentId,
        finish: (o: Outcome) => {
          if (done) return
          done = true
          cancelTimer()
          removeAbort()
          const i = c.waiters.indexOf(waiter)
          if (i >= 0) c.waiters.splice(i, 1)
          resolve(o)
        }
      }
      c.waiters.push(waiter)
      cancelTimer = d.later(d.waitMs(), () => waiter.finish('waiting'))
      if (signal) {
        const onAbort = () => waiter.finish('waiting')
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
    return text(words(label, outcome, install))
  }

  // The Install card's answer: Install (the user's own click) installs it, anything else installs nothing.
  const installing = new Set<Promise<void>>()
  function answeredInstall(key: string, tab: string, projectId: string, ok: boolean): void {
    const card = cards.get(key)
    if (!ok || !d.install) {
      if (card) finishCard(card, 'declined')
      return
    }
    // Answered: no longer an open card (the install's own change notice mustn't settle it again).
    if (card) cards.delete(key)
    const run = (async () => {
      let o: Outcome
      try {
        const r = await d.install!(projectId, tab)
        o = r.ok ? 'installed' : { failed: r.why }
      } catch (e) {
        o = { failed: String((e as Error)?.message ?? e) }
      }
      if (card) finishCard(card, o)
    })()
    installing.add(run)
    void run.finally(() => installing.delete(run))
  }

  // The user's answer on the card (or a dismiss). `byUser`: only the user's own click shows the tab.
  // Works for a card from before a restart too (the tab is in its key). False: not one of these cards.
  function answered(key: string | undefined, projectId: string, show: boolean, byUser: boolean): boolean {
    const installTab = tabOfInstallKey(key)
    if (installTab) {
      answeredInstall(key!, installTab, projectId, show && byUser)
      return true
    }
    const tab = tabOfKey(key)
    if (!tab) return false
    const ok = show && byUser
    if (ok && d.hidden(projectId) !== null) d.show(projectId, tab)
    const card = cards.get(key!)
    if (card) finishCard(card, ok ? 'shown' : 'kept')
    return true
  }

  // The project's tabs changed some other way (Customize tabs): cards for tabs now shown are done.
  function visibilityChanged(projectId: string): void {
    const hidden = d.hidden(projectId)
    for (const card of [...cards.values()]) {
      if (card.projectId !== projectId) continue
      if (hidden !== null && !isTabShown(hidden, card.tab)) continue
      if (card.install) {
        d.close(card.key, hidden === null ? 'The project was removed.' : 'You installed the tab yourself.')
        finishCard(card, hidden === null ? 'declined' : 'installed')
        continue
      }
      d.close(card.key, hidden === null ? 'The project was removed.' : 'You showed the tab yourself.')
      finishCard(card, hidden === null ? 'kept' : 'shown')
    }
  }

  // Installs started from a card's Install, finished (tests, and the app before it reads the state again).
  const installsDone = async (): Promise<void> => {
    await Promise.all([...installing])
  }

  // Work paused or stopped: the waiting calls return now ("no answer yet"); the cards stay open.
  function release(projectIds?: string[], agentId?: string): number {
    let n = 0
    for (const card of cards.values()) {
      if (projectIds && !projectIds.includes(card.projectId)) continue
      for (const w of [...card.waiters]) {
        if (agentId && w.agentId !== agentId) continue
        w.finish('waiting')
        n++
      }
    }
    return n
  }

  return { request, answered, visibilityChanged, release, installsDone, open: () => cards.size, waiting: () => [...cards.values()].reduce((n, c) => n + c.waiters.length, 0) }
}

export type TabAccess = ReturnType<typeof createTabAccess>
