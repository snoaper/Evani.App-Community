// Settings > Computer & browser > Disk space: the two file register settings (src/shared/fileRegister.ts, WORK-23):
// how long a job may be silent before it counts as finished, and the size of a project's job files that raises a
// warning. Each saves as soon as what is typed is a whole number in range; anything else is refused with a plain line
// under the row, and the box goes back to what is saved when you leave it. The main process keeps both in range again
// (index.ts), and the register reads them each time it looks, so a change needs no restart.

import { useEffect, useState } from 'react'
import { HEARTBEAT_HOURS_DEFAULT, HEARTBEAT_HOURS_RANGE, SIZE_LIMIT_GB_DEFAULT, SIZE_LIMIT_GB_RANGE, parseRegisterInput, registerSettingsOf, type RegisterField } from '../../../shared/fileRegister'
import type { AppState, Settings } from '../../../shared/types'
import { api } from '../util'
import { SettingRow, controlId } from './SettingRow'

export default function RegisterSettings({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const saved = registerSettingsOf(settings)
  const [text, setText] = useState({ heartbeatHours: String(saved.heartbeatHours), sizeLimitGb: String(saved.sizeLimitGb) })
  const [refused, setRefused] = useState<Partial<Record<RegisterField, string>>>({})
  useEffect(() => {
    setText({ heartbeatHours: String(saved.heartbeatHours), sizeLimitGb: String(saved.sizeLimitGb) })
  }, [saved.heartbeatHours, saved.sizeLimitGb])

  const type = (field: RegisterField) => (v: string) => {
    setText((t) => ({ ...t, [field]: v }))
    const r = parseRegisterInput(field, v)
    setRefused((x) => ({ ...x, [field]: r.ok || v.trim() === '' ? undefined : r.why }))
    if (r.ok && r.value !== saved[field]) void api.setSettings({ fileRegister: { heartbeatHours: saved.heartbeatHours, sizeLimitGb: saved.sizeLimitGb, [field]: r.value } }).then(onChange)
  }
  // Leaving a box with something refused (or nothing) in it: back to what is saved.
  const leave = (field: RegisterField) => () => {
    if (!parseRegisterInput(field, text[field]).ok) setText((t) => ({ ...t, [field]: String(saved[field]) }))
    setRefused((x) => ({ ...x, [field]: undefined }))
  }

  return (
    <>
      <SettingRow id="registerQuiet">
        <input
          id={controlId('registerQuiet')}
          type="number"
          min={HEARTBEAT_HOURS_RANGE.min}
          max={HEARTBEAT_HOURS_RANGE.max}
          step={1}
          value={text.heartbeatHours}
          aria-invalid={!!refused.heartbeatHours}
          data-testid="register-quiet-hours"
          onChange={(e) => type('heartbeatHours')(e.target.value)}
          onBlur={leave('heartbeatHours')}
        />
        <span className="set-unit">{saved.heartbeatHours === 1 ? 'hour' : 'hours'}</span>
      </SettingRow>
      {refused.heartbeatHours && (
        <p className="set-more-text" role="alert" data-testid="register-quiet-refused">
          {refused.heartbeatHours} Still {saved.heartbeatHours} {saved.heartbeatHours === 1 ? 'hour' : 'hours'} (normally {HEARTBEAT_HOURS_DEFAULT}).
        </p>
      )}
      <SettingRow id="registerSize">
        <input
          id={controlId('registerSize')}
          type="number"
          min={SIZE_LIMIT_GB_RANGE.min}
          max={SIZE_LIMIT_GB_RANGE.max}
          step={1}
          value={text.sizeLimitGb}
          aria-invalid={!!refused.sizeLimitGb}
          data-testid="register-size-gb"
          onChange={(e) => type('sizeLimitGb')(e.target.value)}
          onBlur={leave('sizeLimitGb')}
        />
        <span className="set-unit">GB</span>
      </SettingRow>
      {refused.sizeLimitGb && (
        <p className="set-more-text" role="alert" data-testid="register-size-refused">
          {refused.sizeLimitGb} Still {saved.sizeLimitGb} GB (normally {SIZE_LIMIT_GB_DEFAULT}).
        </p>
      )}
    </>
  )
}
