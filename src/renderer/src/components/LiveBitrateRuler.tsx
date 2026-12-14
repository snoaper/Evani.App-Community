// Evani Live's bitrate ruler (Computer Setup; Edit details' "this stream only" override uses the same
// control). A slider in kbps, YouTube's unit, from the floor up to exactly 3× the recommended bitrate
// for the size and frame rate in use; the recommended mark moves with them; Reset puts it back; above
// about 1.5× a gentle amber note (never a block). The rules: src/shared/liveBitrate.ts.

import { useEffect, useState } from 'react'
import { bitrateNote, kbpsWords, onRuler, rulerOf, tickAt } from '../../../shared/liveBitrate'
import { maxKbpsFor } from '../../../shared/liveQuality'

export function LiveBitrateRuler({
  height,
  fps,
  value,
  onChange,
  test = 'live-bitrate',
  label = 'Bitrate',
  disabled = false
}: {
  height: number
  fps: number
  value: number | null // null: recommended
  onChange: (kbps: number | null) => void
  test?: string
  label?: string
  disabled?: boolean
}) {
  const r = rulerOf(height, fps)
  const shown = onRuler(value ?? r.recommended, r)
  // the number follows the thumb while it is dragged; the choice is handed on as it moves
  const [drag, setDrag] = useState<number | null>(null)
  useEffect(() => setDrag(null), [value, height, fps])
  const now = drag ?? shown
  const note = bitrateNote(now, r.recommended, maxKbpsFor(height, fps))
  const at = tickAt(r)
  const pick = (n: number) => {
    const v = onRuler(n, r)
    setDrag(v)
    onChange(v === r.recommended ? null : v)
  }
  return (
    <div className="live-ruler" data-test={test} data-min={r.min} data-max={r.max} data-recommended={r.recommended} data-value={now}>
      <div className="live-ruler-head">
        <span className="live-ruler-label">{label}</span>
        <b className="live-ruler-value" data-test={`${test}-value`} aria-live="polite">
          {kbpsWords(now)}
        </b>
        <span className="live-ruler-src small muted">{now === r.recommended ? 'Recommended' : now > r.recommended ? `${(now / r.recommended).toFixed(1)}× recommended` : 'Below recommended'}</span>
        <span className="spacer" />
        <button type="button" className="text-button small" disabled={disabled || now === r.recommended} onClick={() => pick(r.recommended)} data-test={`${test}-reset`}>
          Reset to recommended
        </button>
      </div>
      <div className="live-ruler-track">
        <input
          type="range"
          min={r.min}
          max={r.max}
          step={r.step}
          value={now}
          disabled={disabled}
          onChange={(e) => pick(Number(e.target.value))}
          aria-label={`${label} in kilobits per second`}
          aria-valuetext={kbpsWords(now)}
          data-test={`${test}-slider`}
        />
        <span className="live-ruler-tick" style={{ left: `calc(${(at * 100).toFixed(3)}% + ${(8 - at * 16).toFixed(2)}px)` }} title={`YouTube recommends ${kbpsWords(r.recommended)} for ${height}p at ${fps} fps`} data-test={`${test}-tick`} aria-hidden="true">
          <span className="live-ruler-tick-mark" />
          <span className="live-ruler-tick-word small">Recommended</span>
        </span>
      </div>
      <div className="live-ruler-ends small muted">
        <span>{kbpsWords(r.min)}</span>
        <span>{kbpsWords(r.max)}</span>
      </div>
      {note && (
        <p className="live-ruler-note small" role="status" data-test={`${test}-note`}>
          {note}
        </p>
      )}
    </div>
  )
}
