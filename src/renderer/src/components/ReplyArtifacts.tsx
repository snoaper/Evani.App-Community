// "Open" under a reply for each HTML page or React component written in it
// (```html / ```jsx blocks, or Claude.ai-style <antArtifact> tags; found in
// src/shared/artifactViewer.ts). They open in the locked-down viewer
// (ArtifactFrameViewer.tsx), never in the Browser tab.

import { memo, useMemo } from 'react'
import { artifactsInReply } from '../../../shared/artifactViewer'
import { openArtifactViewer } from '../artifactViewerHost'
import '../artifacts.css'
import '../artifactViewer.css'

export default memo(function ReplyArtifacts({ text }: { text: string }) {
  const found = useMemo(() => artifactsInReply(text), [text])
  if (!found.length) return null
  return (
    <div className="artifact-bar reply-artifacts" aria-label="Pages and components in this reply">
      {found.map((a) => (
        <span key={a.key} className="artifact page">
          <span className="artifact-icon" aria-hidden>
            {a.kind === 'react' ? '⚛' : '◎'}
          </span>
          <span className="artifact-name ellipsis" title={a.kind === 'react' ? `React component: ${a.title}` : `Web page: ${a.title}`}>
            {a.title}
          </span>
          <button
            className="artifact-open"
            title="Show it here in a locked-down viewer: no internet, no logins"
            onClick={() => openArtifactViewer({ request: { source: a.source, kind: a.kind, title: a.title }, title: a.title })}
          >
            Open
          </button>
        </span>
      ))}
    </div>
  )
})
