// Opening one of a project's tabs from a card, a link or a voice command, wherever it is shown (its own
// project's chat, another project's, the cards desk, Tess). Only the project on screen has its tab panel
// (App.tsx mounts one ProjectPanel), so a bare "vibedeck:open-tab" event for another project used to reach
// nobody: Open Git tab and Open thread did nothing. Here the event carries a reply: the panel says whether the
// tab opened, is switched off for the project, or doesn't exist. No panel answers: the project is brought on
// screen and asked again once its panel says it is ready (PANEL_READY_EVENT), within a few seconds of the
// click (no polling). What comes back is shown on the card (src/shared/cardTarget.ts words).

// askStore is loaded when first needed, so tests can run this with their own go() and event target.
const goToProject = async (projectId: string): Promise<void> => (await import('./askStore')).goToProject(projectId)

export const OPEN_TAB_EVENT = 'vibedeck:open-tab'
export const PANEL_READY_EVENT = 'vibedeck:project-panel-ready'
export const SHOW_THREAD_EVENT = 'vibedeck:show-thread'

// The panel's answer: opened, switched off for this project (Settings › Tabs), no such tab.
export type TabReply = 'opened' | 'hidden' | 'unknown'
export type TabOpenOutcome = TabReply | 'not-shown'

export interface OpenTabDetail {
  projectId?: string
  tab: string
  reply?: (r: TabReply) => void
}

// Ask the panels on screen now (listeners run during dispatchEvent, so the answer is there when it returns).
export function askPanels(projectId: string, tab: string, target: EventTarget = window): TabReply | null {
  let answer: TabReply | null = null
  target.dispatchEvent(new CustomEvent<OpenTabDetail>(OPEN_TAB_EVENT, { detail: { projectId, tab, reply: (r) => (answer = r) } }))
  return answer
}

// Wait for `projectId`'s panel to say it is ready, then ask it (null: it never came within `ms`).
function whenReady(projectId: string, tab: string, ms: number, target: EventTarget): Promise<TabReply | null> {
  return new Promise((resolve) => {
    const done = (v: TabReply | null) => {
      clearTimeout(timer)
      target.removeEventListener(PANEL_READY_EVENT, onReady)
      resolve(v)
    }
    const onReady = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) done(askPanels(projectId, tab, target))
    }
    target.addEventListener(PANEL_READY_EVENT, onReady)
    const timer = setTimeout(() => done(askPanels(projectId, tab, target)), ms)
  })
}

export async function openProjectTab(
  projectId: string,
  tab: string,
  o: { go?: (projectId: string) => Promise<void>; waitMs?: number; target?: EventTarget } = {}
): Promise<TabOpenOutcome> {
  const target = o.target ?? window
  const now = askPanels(projectId, tab, target)
  if (now) return now
  await (o.go ?? goToProject)(projectId)
  const after = askPanels(projectId, tab, target) ?? (await whenReady(projectId, tab, o.waitMs ?? 3000, target))
  return after ?? 'not-shown'
}

// The panel says it is ready to take requests (ProjectPanel.tsx, once its listeners are set).
export function announcePanelReady(projectId: string): void {
  window.dispatchEvent(new CustomEvent(PANEL_READY_EVENT, { detail: { projectId } }))
}

// Open a thread in Threads from a card: its project's Threads tab, then the thread itself. Resolves with
// false when the Threads list says the thread isn't there (archived or tidied away), else the tab's outcome.
export async function openThreadFrom(projectId: string, agentId: string, o: { go?: (projectId: string) => Promise<void>; waitMs?: number } = {}): Promise<TabOpenOutcome | 'thread-missing'> {
  const tab = await openProjectTab(projectId, 'threads', o)
  if (tab !== 'opened') return tab
  const found = await new Promise<boolean | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 1500)
    window.dispatchEvent(
      new CustomEvent(SHOW_THREAD_EVENT, {
        detail: {
          projectId,
          agentId,
          reply: (ok: boolean) => {
            clearTimeout(timer)
            resolve(ok)
          }
        }
      })
    )
  })
  return found === false ? 'thread-missing' : 'opened'
}
