// "Open" beside an agent's line while it's driving something you can watch
// (src/main/watch.ts): Chrome, Blender or a desktop app. Like the "Open"
// beside things agents made (ArtifactBar.tsx); it's there only while the
// agent is using it, and goes when its turn or thread ends. Open shows a
// live, watch-only view (WatchPanel.tsx).

import { memo } from 'react'
import type { WatchTarget } from '../../../shared/watch'
import type { ToolLike } from '../../../shared/artifacts'
import { openWatchTarget } from '../watchHost'
import { useWatchForAgent, useWatchForSteps } from '../watchStore'
import '../artifacts.css'
import '../watch.css'

const chipName = (t: WatchTarget) => (t.kind === 'chrome' ? 'Chrome' : t.kind === 'blender' ? 'Blender' : 'Desktop app')

function Chip({ t }: { t: WatchTarget }) {
  const what = chipName(t)
  return (
    <span className="artifact watch-chip" data-test="watch-chip" data-kind={t.kind} data-target={t.id}>
      <span className="watch-dot live" aria-hidden />
      <span className="artifact-name ellipsis">{what}, in use now</span>
      <button
        className="artifact-open"
        data-test="watch-open"
        title={`Watch ${t.kind === 'desktop' ? 'the app' : what} live as the agent uses it. Watching only: you can't click into it.`}
        onClick={(e) => {
          e.stopPropagation()
          openWatchTarget(t)
        }}
      >
        Open
      </button>
    </span>
  )
}

// Under a row of steps in the chat.
export const WatchBar = memo(function WatchBar({ projectId, tools }: { projectId: string; tools: (ToolLike & { id: string })[] }) {
  const targets = useWatchForSteps(projectId, tools)
  if (!targets.length) return null
  return (
    <div className="artifact-bar watch-bar" aria-label="In use now">
      {targets.map((t) => (
        <Chip key={t.id} t={t} />
      ))}
    </div>
  )
})

// On a thread's row in Threads.
export const WatchChips = memo(function WatchChips({ projectId, agentId }: { projectId: string; agentId: string }) {
  const targets = useWatchForAgent(projectId, agentId)
  if (!targets.length) return null
  return (
    <div className="watch-chips" onClick={(e) => e.stopPropagation()}>
      {targets.map((t) => (
        <Chip key={t.id} t={t} />
      ))}
    </div>
  )
})
