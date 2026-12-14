// Every open action on a card (AskUser.tsx, CardFiles.tsx, CardLinks.tsx) comes back here with either
// nothing to say (it opened) or a CardNotice: the plain words for why it didn't, with at most one way on
// (and, for a stopped preview with another one running, that one too). No open button is ever a silent
// no-op. Words: src/shared/cardTarget.ts. Tabs: projectTabOpen.ts. Where files are: src/main/cardTargetCore.ts.

import { CARD_WORDS, MORE_WORDS, tabLabel, tabOutcomeWords, type CardTabPage } from '../../shared/cardTarget'
import { dropBrowserUrl, queueBrowserUrl } from './browserStore'
import { openProjectTab, openThreadFrom, type TabOpenOutcome } from './projectTabOpen'
import { api, errorText } from './util'

export interface CardAction {
  label: string
  title?: string
  busy?: string // shown while it runs ("Starting the preview again…")
  run: () => Promise<CardNotice | null>
}

export interface CardNotice {
  tone: 'note' | 'stuck' // note: it opened, with something worth knowing; stuck: it didn't
  message: string
  actions?: CardAction[]
}

const stuck = (message: string, actions?: CardAction[]): CardNotice => ({ tone: 'stuck', message, ...(actions?.length ? { actions } : {}) })

// A tab that didn't open, in words, with "Show it" when it is only switched off for the project.
export function tabNotice(projectId: string, tab: string, outcome: TabOpenOutcome | 'thread-missing', retry: () => Promise<CardNotice | null>): CardNotice | null {
  const words = tabOutcomeWords(outcome, tab)
  if (!words) return null
  if (outcome === 'hidden') {
    const label = tabLabel(tab)
    return stuck(words, [
      {
        label: 'Show it',
        title: `Turn the ${label} tab back on for this project and open it`,
        run: async () => {
          try {
            await api.setProjectTabShown(projectId, tab, true)
          } catch {
            return stuck(MORE_WORDS.showFailed(label))
          }
          // The panel reads the project's tabs from the new state on its next draw.
          await new Promise((r) => setTimeout(r, 120))
          return retry()
        }
      }
    ])
  }
  if (outcome === 'not-shown') return stuck(words, [{ label: 'Try again', run: retry }])
  return stuck(words)
}

// Open Git tab (or any of the project's tabs) from a card, in whichever project is on screen.
export async function openCardTab(projectId: string, tab: string): Promise<CardNotice | null> {
  const again = () => openCardTab(projectId, tab)
  return tabNotice(projectId, tab, await openProjectTab(projectId, tab), again)
}

// Open in App Studio (a ready card, a studio_review card, Compare before & after for an app): its tab must say it
// opened, then the review opens in it. A tab switched off, or a project that couldn't come on screen, says so.
export async function openCardStudioReview(projectId: string, appId?: string, reviewId?: string): Promise<CardNotice | null> {
  const again = () => openCardStudioReview(projectId, appId, reviewId)
  const { showStudioReview } = await import('./components/StudioReviewCard')
  return tabNotice(projectId, 'studio', await showStudioReview(projectId, appId, reviewId), again)
}

// Open thread from a card.
export async function openCardThread(projectId: string, agentId: string): Promise<CardNotice | null> {
  const again = () => openCardThread(projectId, agentId)
  return tabNotice(projectId, 'threads', await openThreadFrom(projectId, agentId), again)
}

// An address into the project's Browser tab (the tab is opened and must say it did).
export async function openUrlInProjectBrowser(projectId: string, url: string): Promise<CardNotice | null> {
  queueBrowserUrl(url, projectId)
  const outcome = await openProjectTab(projectId, 'browser')
  if (outcome !== 'opened') dropBrowserUrl(url)
  return tabNotice(projectId, 'browser', outcome, () => openUrlInProjectBrowser(projectId, url))
}

// A preview address on a card: open it if it answers, serve it again if it was Evani.App's own page and
// stopped, or say it stopped with Restart (and Open the running one, when another preview of the project runs).
export async function openCardAddress(projectId: string, url: string): Promise<CardNotice | null> {
  let r: Awaited<ReturnType<typeof api.cardUrlOpen>>
  try {
    r = await api.cardUrlOpen(projectId, url)
  } catch (e) {
    return stuck(errorText(e))
  }
  if (r.ok) {
    const shown = await openUrlInProjectBrowser(projectId, r.url)
    return shown ?? (r.restarted ? { tone: 'note', message: CARD_WORDS.restarted } : null)
  }
  const actions: CardAction[] = [
    {
      label: 'Restart',
      title: 'Check the preview again and start it if Evani.App can',
      busy: CARD_WORDS.restarting,
      run: async () => {
        const n = await openCardAddress(projectId, url)
        return n && n.tone === 'stuck' && n.message === r.message ? { ...n, message: MORE_WORDS.restartFailed } : n
      }
    }
  ]
  if (r.running) actions.push({ label: 'Open the running one', title: `Open ${r.running} in the Browser tab`, run: () => openUrlInProjectBrowser(projectId, r.running!) })
  return stuck(r.message, actions)
}

// A card's web page file: served from where it is now (the helper's copy, else the project) into the Browser
// tab; one of Evani.App's own tab pages opens its tab instead (`tabFor` finds it among the installed tabs).
export async function openCardPage(projectId: string, rel: string, tabFor: (page: CardTabPage) => string | null): Promise<CardNotice | null> {
  let r: Awaited<ReturnType<typeof api.cardPageOpen>>
  try {
    r = await api.cardPageOpen(projectId, rel)
  } catch (e) {
    return stuck(errorText(e))
  }
  if (r.ok) {
    if (!r.url) return stuck(CARD_WORDS.notShown)
    const shown = await openUrlInProjectBrowser(projectId, r.url)
    return shown ?? (r.note ? { tone: 'note', message: r.note } : null)
  }
  if (r.state === 'tab-page' && r.tab) {
    const key = tabFor(r.tab)
    if (!key) return stuck(CARD_WORDS.tabPageNoTab(r.tab.name))
    // Its tab opens straight away; the card says why it is the tab and not the Browser tab.
    return (await openCardTab(projectId, key)) ?? { tone: 'note', message: r.message }
  }
  return stuck(r.message)
}
