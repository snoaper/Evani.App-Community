// Settings › Evani Plus: the Premium features in one place, in this order: the
// benefits animation, the promo code box (PromoCodeSettings), Evani Remote (your phone), file sharing (through Evani
// Remote), Evani.Link and screen share, and the mail helper. Each panel works exactly as it did under the old
// "Phone, mail & sharing" section; only where it sits changed.

import { PHONE_MAX_FILE } from '../../../shared/remoteComposer'
import LinkAgentSettings from './LinkAgentSettings'
import MailAssistSettings from './MailAssistSettings'
import PlusBenefits from './PlusBenefits'
import PromoCodeSettings from './PromoCodeSettings'
import RemoteSettings from './RemoteSettings'
import { SettingGroup, SettingRow } from './SettingRow'

export default function EvaniPlusSettings({ projectId, projectName }: { projectId?: string; projectName?: string }) {
  return (
    <>
      <PlusBenefits />
      <PromoCodeSettings />
      <RemoteSettings />
      <SettingGroup title="File sharing" settingId="remoteFiles">
        <SettingRow
          id="remoteFiles"
          labelFor={false}
          more={`It needs a phone paired with Full access above. Text, code, CSV, JSON and PDF files up to ${Math.round(PHONE_MAX_FILE / 1048576)} MB, and photos, go into the chat; nothing on this computer is opened to the phone.`}
        />
      </SettingGroup>
      {/* The Evani.Link built into Evani.App and screen share: set up and switched on here (LinkAgentSettings.tsx); the sidebar's quick switch is the same switch */}
      <LinkAgentSettings projectId={projectId} />
      <MailAssistSettings projectId={projectId} projectName={projectName} parts={['helper']} />
    </>
  )
}
