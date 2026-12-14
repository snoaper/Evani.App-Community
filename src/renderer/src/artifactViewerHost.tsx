// One artifact viewer for the whole window, in a root of its own on <body>, so
// it stays open while the chat scrolls or its row is redrawn. Opening another
// replaces it.

import { createRoot, type Root } from 'react-dom/client'
import ArtifactFrameViewer, { type ArtifactViewerSpec } from './components/ArtifactFrameViewer'

let root: Root | null = null
let opened = 0

function close(): void {
  root?.render(null)
}

export function openArtifactViewer(spec: ArtifactViewerSpec): void {
  if (!root) {
    const host = document.createElement('div')
    host.className = 'artifact-viewer-host'
    document.body.appendChild(host)
    root = createRoot(host)
  }
  root.render(<ArtifactFrameViewer key={++opened} spec={spec} onClose={close} />)
}
