// What a tab (or the chat) shows in the main window while it is open in a window of its own (a tab's
// right-click "Open in new window", src/shared/popoutWindows.ts): an empty, dotted space that says where it
// went, with "Bring to front" to show that window. The tab comes back here by itself when that window closes.

import type { PopoutInfo } from '../../../shared/popoutWindows'
import { bringToFront } from '../popoutStore'
import '../popout.css'

export default function PopoutPlaceholder({ info, label, projectName }: { info: PopoutInfo; label: string; projectName: string }) {
  return (
    <div className="popout-placeholder" data-test="popout-placeholder" data-popout-id={info.id}>
      <div className="popout-placeholder-box">
        <p className="popout-placeholder-title" title={`${label} (${projectName})`}>
          {label} is open in its own window
        </p>
        <p className="muted popout-placeholder-note">It comes back here when you close that window.</p>
        <button type="button" className="primary" data-test="popout-bring-front" onClick={() => bringToFront(info.id)}>
          Bring to front
        </button>
      </div>
    </div>
  )
}
