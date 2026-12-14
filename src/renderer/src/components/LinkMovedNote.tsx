// Settings › Computer & browser › Evani.Link: only a pointer now. Evani.Link and its screen-share option moved to
// Settings › Evani Plus (LinkAgentSettings.tsx), the one place they are set up and switched on; no second copy of the
// controls stays here.

import { SettingGroup, SettingRow } from './SettingRow'

export default function LinkMovedNote({ onGo }: { onGo: () => void }) {
  return (
    <SettingGroup title="Evani.Link">
      <SettingRow id="evaniLinkMoved" label="Moved to Evani Plus" description="Evani.Link, pairing and screen share are set up and switched on in Evani Plus now." labelFor={false}>
        <button type="button" onClick={onGo} data-testid="link-moved-go">
          Open Evani Plus
        </button>
      </SettingRow>
    </SettingGroup>
  )
}
