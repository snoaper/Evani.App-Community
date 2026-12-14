// A link in the chat. It opens in your normal browser as before; a link to a
// page on this computer (a dev server, e.g. http://localhost:5173) also gets
// "Browser tab", to look at it and mark it up there (BrowserPanel.tsx).

import type { ReactNode } from 'react'
import { isLocalArtifactMarker } from '../../../shared/localArtifactUrl'
import { LocalArtifactLink } from './LocalArtifact'
import { isLocalPageUrl } from '../../../shared/browser'
import { openInBrowserTab } from '../browserStore'
import '../browser.css'

export default function BrowserLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (isLocalArtifactMarker(href)) return <LocalArtifactLink href={href}>{children}</LocalArtifactLink>
  if (!href) return <span>{children}</span>
  return (
    <>
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
      {isLocalPageUrl(href) && (
        <button className="text-button browser-open-link" title="Open it in the Browser tab, where you can mark it up" onClick={() => openInBrowserTab(href!)}>
          ⧉ Browser tab
        </button>
      )}
    </>
  )
}
