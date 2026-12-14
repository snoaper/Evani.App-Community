// Settings › Computer & browser › Speed › RTX acceleration (src/main/rtxRenderNow.ts; choices and the
// status line in src/shared/rtxRender.ts; the owner's rule: the Evani Bible, SAFE-27). Automatic or Off,
// Off until the owner turns it on. Saved at once: helpers that start from now get it, in every project.

import { useEffect, useState } from 'react'
import type { Settings } from '../../../shared/types'
import { rtxSettingOf } from '../../../shared/rtxRender'
import { api, errorText } from '../util'
import { SettingRow, controlId } from './SettingRow'

type Status = Awaited<ReturnType<typeof api.rtxStatus>>

const OPTIONS: { value: 'auto' | 'off'; label: string }[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'off', label: 'Off' }
]

export default function RtxSetting({ settings, save }: { settings: Settings; save: (changes: Partial<Settings>) => Promise<unknown> | void }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState('')
  const [choice, setChoice] = useState(rtxSettingOf(settings))
  useEffect(() => {
    let live = true
    api.rtxStatus().then(
      (s) => {
        if (!live) return
        setStatus(s)
        if (!s.looked) void api.rtxStatus(true).then((f) => live && setStatus(f), () => {})
      },
      (e) => live && setError(errorText(e))
    )
    return () => void (live = false)
  }, [])
  const choose = async (value: string) => {
    const v = value === 'auto' ? 'auto' : 'off'
    setError('')
    setChoice(v)
    try {
      await save({ rtxAcceleration: v })
      setStatus(await api.rtxStatus())
    } catch (e) {
      setError(errorText(e))
    }
  }
  const picked = OPTIONS.find((o) => o.value === choice)?.label ?? ''
  return (
    <SettingRow
      id="rtxAcceleration"
      description={status?.text}
      more={
        <>
          <p>
            NVIDIA RTX graphics cards have cores made for lighting a 3D scene. With this on, Blender renders that use the Cycles engine use
            them, so helpers&apos; pictures and turntables of 3D models come back sooner. It needs a recent NVIDIA driver and Blender 4.4 or newer.
          </p>
          <p>
            If the faster way fails on a render, that render is tried again the normal way by itself, so nothing is lost. Each render&apos;s time
            is noted in Evani.App&apos;s logs, so you can see the difference.
          </p>
          <p>
            <b>Off</b>, or on a PC without an RTX card, renders work exactly as they always have. Other kinds of render (Blender&apos;s EEVEE and
            Workbench, game screenshots) are never changed. It follows the Graphics card setting above: with one card chosen, only that card is
            used, and with Never, this isn&apos;t used either.
          </p>
          {status?.card && status.driver && (
            <p className="muted small">
              Found: {status.card}, driver {status.driver}.
            </p>
          )}
        </>
      }
    >
      <select id={controlId('rtxAcceleration')} className="set-select-fit" value={choice} title={picked} onChange={(e) => void choose(e.target.value)}>
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value} title={o.label}>
            {o.label}
          </option>
        ))}
      </select>
      {error && <span className="error-line">{error}</span>}
    </SettingRow>
  )
}
