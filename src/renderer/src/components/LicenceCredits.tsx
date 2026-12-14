// Settings › General › Licence and credits: the plain-English licence passage and the NOTICE text,
// so the licence and the credit are readable in the app.

import { LICENCE_LIBRARY, LICENCE_PAGE_URL, LICENCE_PASSAGE, NOTICE_CREDIT, NOTICE_LICENCE, NOTICE_NAMES, NOTICE_THIRD_PARTY } from '../../../shared/notice'
import { SettingRow } from './SettingRow'

export default function LicenceCredits() {
  return (
    <SettingRow id="licence" stack labelFor={false}>
      <div data-notice>
        <p>{NOTICE_CREDIT}</p>
        <p data-licence-passage>{LICENCE_PASSAGE}</p>
        <p className="muted">{LICENCE_LIBRARY}</p>
        <p className="muted">{NOTICE_LICENCE}</p>
        <p className="muted">{NOTICE_NAMES}</p>
        <p className="muted">{NOTICE_THIRD_PARTY}</p>
        <p className="muted">
          Read the full licence{' '}
          <a href={LICENCE_PAGE_URL} target="_blank" rel="noopener noreferrer">
            MIT License
          </a>
        </p>
      </div>
    </SettingRow>
  )
}
