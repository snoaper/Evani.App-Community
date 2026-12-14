// The MCP & plugins tab's per-project switch and its marks: "On in this project" /
// "Off in this project", "Only for this project", and "Used here today".

import { OFF_HERE, ONLY_HERE, ON_HERE, usedLabel } from '../../../shared/mcpShared'
import '../settings.css'

export function HereSwitch({ on, disabled, onChange, name }: { on: boolean; disabled?: boolean; onChange: (on: boolean) => void; name: string }) {
  return (
    <label className={`here-switch${on ? ' on' : ''}`} title={on ? `Switch ${name} off in this project only` : `Switch ${name} on in this project`}>
      <input type="checkbox" role="switch" className="set-toggle" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={`${name}: ${on ? ON_HERE : OFF_HERE}`} />
      <span>{on ? ON_HERE : OFF_HERE}</span>
    </label>
  )
}

export function HereMarks({ usedAt, onlyHere, onlyReason }: { usedAt: number | null; onlyHere: boolean; onlyReason?: string }) {
  return (
    <>
      {onlyHere && (
        <span className="badge here-only" title={onlyReason}>
          {ONLY_HERE}
        </span>
      )}
      <span className={`badge here-used${usedAt ? ' yes' : ''}`} title={usedAt ? new Date(usedAt).toLocaleString() : 'No tool from it has been used in this project yet'}>
        {usedLabel(usedAt)}
      </span>
    </>
  )
}
