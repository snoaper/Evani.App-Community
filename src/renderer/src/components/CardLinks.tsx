// Web addresses in "needs you" cards (AskUser.tsx, StudioReviewCard.tsx): the
// card's words with each address clickable, and an "Open … in Browser" button.
// Both open the page in the project's own Browser tab (BrowserPanel.tsx), not
// your normal browser. What counts as an address: src/shared/cardLinks.ts.

import { browserButtonLabel, linkParts } from '../../../shared/cardLinks'
import { openInBrowserTab } from '../browserStore'
import { openCardAddress, openUrlInProjectBrowser, type CardNotice } from '../cardOpen'
import { onPhone } from '../onPhone'
import { api } from '../util'

// A web page file (.html / .htm).
export const isHtmlFile = (path: string): boolean => /.html?$/i.test(path.split(/[?#]/)[0])

// The one way a web page file opens for you: served from this computer over http and shown in
// the project's Browser tab, never as file:// in the system browser (which comes up blank:
// modules, fetch and /absolute paths fail there). Throws plain words if it can't.
// `worker`: a helper's page, so its copy kept with the conversation opens once the page itself is gone.
export async function openHtmlInBrowserTab(projectId: string | undefined, path: string, worker?: string): Promise<void> {
  const r = await api.htmlServe({ ...(projectId ? { projectId } : {}), path, ...(worker ? { worker } : {}) })
  if (!r.ok) throw new Error(r.message)
  if (!projectId) return openInBrowserTab(r.url)
  const stuck = await openInProjectBrowser(projectId, r.url)
  if (stuck?.tone === 'stuck') throw new Error(stuck.message)
}

// Go to the project, then open the page in its Browser tab. The tab says whether it opened (projectTabOpen.ts):
// null when it did, else the plain words why not (switched off, the project couldn't come on screen).
export function openInProjectBrowser(projectId: string, url: string): Promise<CardNotice | null> {
  return openUrlInProjectBrowser(projectId, url)
}

// `onNotice`: where a card shows why an address didn't open (CardNoticeLine.tsx); without it, it opens as before.
export function LinkedText({ text, projectId, onNotice }: { text: string; projectId: string; onNotice?: (n: CardNotice | null) => void }) {
  // On the phone (Evani Remote) there is no Browser tab: an address opens in the phone's own browser, in a new tab.
  const phone = onPhone()
  return (
    <>
      {linkParts(text).map((p, i) =>
        'url' in p && phone ? (
          <a key={i} href={p.url} target="_blank" rel="noopener noreferrer">
            {p.text}
          </a>
        ) : 'url' in p ? (
          <a
            key={i}
            href={p.url}
            title="Open in the Browser tab"
            onClick={(e) => {
              e.preventDefault()
              if (onNotice) void openCardAddress(projectId, p.url).then(onNotice)
              else void openInProjectBrowser(projectId, p.url)
            }}
          >
            {p.text}
          </a>
        ) : (
          <span key={i}>{p.text}</span>
        )
      )}
    </>
  )
}

// A stopped preview restarts on click when it was Evani.App's own page, else `onNotice` gets the plain words and
// a Restart button (cardOpen.ts openCardAddress).
export function OpenInBrowserButton({ urls, projectId, primary = true, onNotice }: { urls: string[]; projectId: string; primary?: boolean; onNotice?: (n: CardNotice | null) => void }) {
  // The phone has no Browser tab to open it in; the address itself is a link there (LinkedText).
  if (!urls.length || onPhone()) return null
  return (
    <button
      type="button"
      className={primary ? 'primary' : undefined}
      title={urls.length === 1 ? `Open ${urls[0]} in the Browser tab` : `Open ${urls[0]} in the Browser tab (the card's other addresses are links)`}
      onClick={() => {
        if (onNotice) void openCardAddress(projectId, urls[0]).then(onNotice)
        else void openInProjectBrowser(projectId, urls[0])
      }}
    >
      {browserButtonLabel(urls)}
    </button>
  )
}
