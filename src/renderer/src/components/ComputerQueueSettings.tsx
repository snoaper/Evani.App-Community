// Settings › Computer & browser › Heavy jobs: the computer queue's on/off switch ("Hold heavy jobs in the queue"), its
// limit (with Reset), Pause and "Who goes first"
// (src/main/computerQueue.ts). The same store as the Threads list's panel (computerQueueStore.ts), so the two agree.

import { defaultNote } from '../../../shared/computerQueue'
import { queueActions, setQueuePanelOpen, useComputerQueue } from '../computerQueueStore'
import { LimitStepper } from './ComputerQueuePanel'
import { SettingGroup, SettingRow, Toggle } from './SettingRow'

export default function ComputerQueueSettings({ onOpenQueue }: { onOpenQueue?: () => void }) {
  const view = useComputerQueue()
  return (
    <SettingGroup title="Heavy jobs">
      <SettingRow id="heavyJobsHold">
        <Toggle id="heavyJobsHold" checked={view.holding !== false} onChange={(on) => queueActions.setHolding(on)} />
      </SettingRow>
      <SettingRow id="heavyJobsLimit" labelFor={false} description={`Test runs, builds, type checks and dev servers. Others wait in line. ${defaultNote(view)}`}>
        <LimitStepper view={view} id="set-heavyJobsLimit" />
        <button type="button" className="text-button" title="Back to the default for this computer" disabled={!view.ownLimit && view.limit === view.defaultLimit} onClick={() => queueActions.resetLimit()}>
          Reset
        </button>
      </SettingRow>
      <SettingRow id="heavyJobsPause">
        <Toggle id="heavyJobsPause" checked={view.paused} onChange={(on) => queueActions.setPaused(on)} />
      </SettingRow>
      <SettingRow id="heavyJobsOrder" labelFor={false}>
        <button
          type="button"
          onClick={() => {
            setQueuePanelOpen(true)
            onOpenQueue?.()
          }}
        >
          Open the queue
        </button>
      </SettingRow>
    </SettingGroup>
  )
}
