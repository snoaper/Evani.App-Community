// Evani.Live's "Save power while I'm live" (src/shared/savePower.ts): while a stream is on air, Evani.App's own window
// switches Save power on by itself (moving decorations hold still, a reply being typed is drawn a few times a second),
// and back off when the stream ends. Off by default.

import { useEffect, useState } from 'react'
import { api } from '../util'
import { useSavePower } from '../savePower'

export default function LiveSavePower() {
  const [on, setOn] = useState<boolean | null>(null)
  const active = useSavePower()
  useEffect(() => {
    let live = true
    void api.getState().then((s) => live && setOn(s.settings.liveSavePower === true)).catch(() => {})
    return () => {
      live = false
    }
  }, [])
  if (on === null) return null
  return (
    <div className="live-sound row wrap small" data-test="live-save-power">
      <label className="row" title="While you’re live, Evani.App’s own moving pictures hold still and replies are drawn a few times a second, so the stream gets more of the PC.">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const next = e.target.checked
            setOn(next)
            void api.setSettings({ liveSavePower: next }).catch(() => setOn(!next))
          }}
          data-test="live-save-power-on"
        />
        Save power while I’m live
      </label>
      {active && <span className="muted">Save power is on now.</span>}
    </div>
  )
}
