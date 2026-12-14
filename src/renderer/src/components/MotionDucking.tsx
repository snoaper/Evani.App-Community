// The Motion tab's Ducking box, under the Music box on the Exports side: pick the sound to lower
// (the target), "Duck under voice" (the owner's Medium dip preset), and "More controls": the key,
// the other targets and the sidechain compressor's settings (shared/motionDucking.ts), with a small
// gain-reduction meter from the mix itself, so what it shows is what the preview and exports play.
// Changes are saved into motion.json (one Undo checkpoint each) a moment after the last edit.

import { useEffect, useMemo, useRef, useState } from 'react'
import { DUCK_LIMITS, duckPreset, fadeTimes, sensitivityOf, thresholdOf, legacyDuck, parseDucking, type DuckSettings } from '../../../shared/motionDucking'
import type { DuckMeter } from '../../../shared/motionAudio'
import { api, errorText } from '../util'

interface RawClip {
  id: string
  kind: string
  label: string
  ducking: unknown
  duck?: number
}

const KIND_LABEL: Record<string, string> = { voice: 'Voice', music: 'Music', sfx: 'Sound effect' }
const KEY_KINDS: { value: string; label: string }[] = [
  { value: 'voice', label: 'Any voice' },
  { value: 'music', label: 'Any music' },
  { value: 'sfx', label: 'Any sound effect' }
]
const SAVE_AFTER_MS = 500

// The audio list as the box needs it: ids, kinds and each clip's raw ducking (motion.json as written).
function rawClips(audio: unknown[]): RawClip[] {
  const out: RawClip[] = []
  const seen = new Set<string>()
  for (const a of audio) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) continue
    const o = a as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const kind = o.kind === 'music' || o.kind === 'voice' || o.kind === 'sfx' ? o.kind : 'sfx'
    const what = typeof o.src === 'string' ? o.src.split('/').pop() : typeof o.preset === 'string' ? o.preset : typeof o.sound === 'string' ? o.sound : ''
    out.push({ id, kind, label: `${id}${what && what !== id ? ` (${what})` : ''}`, ducking: o.ducking, duck: typeof o.duck === 'number' ? o.duck : undefined })
  }
  return out
}

// What a clip does now: its settings, whether they are on, and whether they are the old "duck".
function stateOf(c: RawClip | undefined): { on: boolean; settings: DuckSettings; legacy: boolean } {
  if (!c) return { on: false, settings: duckPreset(), legacy: false }
  const quiet: string[] = []
  if (c.ducking !== undefined && c.ducking !== null && c.ducking !== false) {
    const off = typeof c.ducking === 'object' && (c.ducking as Record<string, unknown>).on === false
    const s = parseDucking(off ? { ...(c.ducking as object), on: true } : c.ducking, '', quiet)
    if (s) return { on: !off, settings: s, legacy: false }
  }
  if (c.kind === 'music' && c.duck !== undefined && c.duck < 1) {
    const l = legacyDuck(c.duck).settings
    return { on: true, settings: { ...l, depth: Math.round(l.depth * 10) / 10 }, legacy: true }
  }
  return { on: false, settings: duckPreset(), legacy: false }
}

const same = (a: DuckSettings, b: DuckSettings): boolean => JSON.stringify(a) === JSON.stringify(b)

type NumKey = keyof typeof DUCK_LIMITS
const FIELDS: { key: NumKey; label: string; step: number; title: string }[] = [
  { key: 'threshold', label: 'Threshold', step: 1, title: 'How loud the key has to be before this sound is lowered' },
  { key: 'ratio', label: 'Ratio', step: 0.5, title: 'How strongly it is lowered once the key is over the threshold' },
  { key: 'depth', label: 'Max reduction', step: 1, title: 'The most it is ever lowered (the depth of the dip)' },
  { key: 'attack', label: 'Attack', step: 5, title: 'How quickly it goes down to the full dip' },
  { key: 'hold', label: 'Hold', step: 10, title: 'How long it stays down after the key goes quiet (bridges gaps between words)' },
  { key: 'release', label: 'Release', step: 10, title: 'How long it takes to come back up' },
  { key: 'lookahead', label: 'Look-ahead', step: 5, title: 'Starts lowering this much before the key, so the dip is ready when it begins' },
  { key: 'knee', label: 'Knee', step: 1, title: 'How gently lowering starts around the threshold (0 is a hard start)' },
  { key: 'makeup', label: 'Makeup', step: 1, title: 'Raises this sound again by a fixed amount, all the time' },
  { key: 'mix', label: 'Mix', step: 5, title: 'How much of the ducked sound you hear: 100% fully ducked, 0% untouched' }
]
const unitOf = (k: NumKey): string => (k === 'mix' ? '%' : DUCK_LIMITS[k].unit)


export default function MotionDucking({
  pid,
  slug,
  audio,
  meters,
  playhead,
  duration,
  onError
}: {
  pid: string
  slug: string
  audio: unknown[]
  meters: DuckMeter[] | null
  playhead: number
  duration: number
  onError: (e: string) => void
}) {
  const clips = useMemo(() => rawClips(audio), [audio])
  const [target, setTarget] = useState('')
  const [draft, setDraft] = useState<{ on: boolean; settings: DuckSettings; also: string[] } | null>(null)
  const [note, setNote] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<null | (() => void)>(null)

  // The sound the box shows: kept while it exists, else a ducked one, else the first music.
  useEffect(() => {
    if (clips.some((c) => c.id === target)) return
    const pick = clips.find((c) => stateOf(c).on) ?? clips.find((c) => c.kind === 'music') ?? clips[0]
    setTarget(pick ? pick.id : '')
  }, [clips, target])

  const clip = clips.find((c) => c.id === target)
  const saved = stateOf(clip)
  // Other sounds already lowered the same way are this one's fellow targets.
  const savedAlso = useMemo(
    () => (saved.on ? clips.filter((c) => c.id !== target && (() => { const s = stateOf(c); return s.on && same(s.settings, saved.settings) })()).map((c) => c.id) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clips, target, saved.on, JSON.stringify(saved.settings)]
  )
  // A new version from disk (or another sound picked) replaces the draft, unless an edit waits.
  useEffect(() => {
    if (!pending.current) setDraft(null)
  }, [audio, target])
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
    pending.current?.()
  }, [])
  useEffect(() => setNote(''), [slug])

  const view = draft ?? { on: saved.on, settings: saved.settings, also: savedAlso }

  const save = (next: { on: boolean; settings: DuckSettings; also: string[] }, at = SAVE_AFTER_MS) => {
    setDraft(next)
    if (timer.current) clearTimeout(timer.current)
    const run = () => {
      pending.current = null
      timer.current = null
      const others = clips.filter((c) => c.id !== target).map((c) => c.id)
      const change = next.on
        ? { targets: [target, ...next.also], ducking: next.settings, clear: others.filter((id) => !next.also.includes(id) && savedAlso.includes(id)) }
        : { targets: [target, ...savedAlso], ducking: null, keepOff: true }
      void api
        .motionDucking(pid, slug, change)
        .then((r) => {
          if (!r.ok) onError(r.error)
          else setNote(r.message)
        })
        .catch((e) => onError(errorText(e)))
    }
    pending.current = run
    timer.current = setTimeout(run, at)
  }

  // Another sound picked: a waiting edit is saved first (for the sound it was made on).
  const pickTarget = (id: string) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    pending.current?.()
    setDraft(null)
    setTarget(id)
  }

  if (!clips.length) return null
  const meter = meters?.find((m) => m.id === target) ?? null
  const s = view.settings
  const setNum = (k: NumKey, raw: string) => {
    const v = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(v)) return
    const value = k === 'mix' ? v / 100 : v
    const L = DUCK_LIMITS[k]
    save({ ...view, settings: { ...s, [k]: Math.min(L.hi, Math.max(L.lo, value)) } })
  }
  const keyIsVoice = s.key.length === 1 && s.key[0] === 'voice'
  const keyOptions = [...KEY_KINDS, ...clips.filter((c) => c.id !== target).map((c) => ({ value: c.id, label: c.label }))]
  const keyValue = s.key.length === 1 ? s.key[0] : s.key.join(',')

  return (
    <div className="motion-ducking" data-test="motion-ducking">
      <div className="motion-ducking-top">
        <b>Ducking</b>
        <select className="motion-ducking-target" aria-label="Sound to lower" title="The sound that is lowered" value={target} onChange={(e) => pickTarget(e.target.value)} data-test="motion-ducking-target">
          {clips.map((c) => (
            <option key={c.id} value={c.id}>
              {KIND_LABEL[c.kind] ?? c.kind}: {c.label}
            </option>
          ))}
        </select>
        <label className="motion-ducking-switch" title={keyIsVoice ? 'Lower this sound while a voice plays' : 'Lower this sound while its key plays'}>
          <input
            type="checkbox"
            checked={view.on}
            onChange={(e) => save({ ...view, on: e.target.checked }, 0)}
            data-test="motion-ducking-on"
          />
          <span>{keyIsVoice ? 'Duck under voice' : 'Ducking on'}</span>
        </label>
      </div>
      {view.on && (
        <div className="motion-ducking-simple" data-test="motion-ducking-simple">
          <label title="The most the sound is lowered while the key plays">
            <span className="small">Depth</span>
            <span className="motion-ducking-num">
              <input type="number" min={-60} max={0} step={1} value={s.depth} onChange={(e) => setNum('depth', e.target.value)} data-test="motion-ducking-depth-simple" />
              <span className="muted">dB</span>
            </span>
          </label>
          <label title="How quiet a key still lowers the sound: higher reacts to softer speech (sets the threshold)">
            <span className="small">Sensitivity</span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={sensitivityOf(s.threshold)}
              disabled={s.detection === 'span'}
              onChange={(e) => save({ ...view, settings: { ...s, threshold: thresholdOf(Number(e.target.value)) } })}
              data-test="motion-ducking-sensitivity"
            />
          </label>
          <label title="How long it takes to come back up after the key (sets the release; the attack follows)">
            <span className="small">Fade</span>
            <span className="motion-ducking-num">
              <input type="number" min={10} max={9000} step={50} value={s.release} onChange={(e) => {
                const v = Number(e.target.value)
                if (e.target.value.trim() !== '' && Number.isFinite(v)) save({ ...view, settings: { ...s, ...fadeTimes(v) } })
              }} data-test="motion-ducking-fade" />
              <span className="muted">ms</span>
            </span>
          </label>
        </div>
      )}
      {view.on && <DuckMeterView meter={meter} playhead={playhead} duration={duration} />}
      {saved.legacy && !draft && <div className="muted small">Set by the older “duck” level: down whenever a voice plays. Changing a setting here replaces it.</div>}
      <details className="motion-ducking-more" data-test="motion-ducking-more">
        <summary className="small">More controls</summary>
        <div className="motion-ducking-grid">
          <label className="motion-ducking-field wide">
            <span>Key (what lowers it)</span>
            <select
              value={keyOptions.some((o) => o.value === keyValue) ? keyValue : 'voice'}
              onChange={(e) => save({ ...view, settings: { ...s, key: [e.target.value] } })}
              data-test="motion-ducking-key"
            >
              {keyOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="motion-ducking-field">
            <span>Detection</span>
            <select value={s.detection} onChange={(e) => save({ ...view, settings: { ...s, detection: e.target.value as DuckSettings['detection'] } })} title="RMS follows the key's average loudness; Peak reacts to every peak; Whole clip lowers it whenever a key clip plays, however loud" data-test="motion-ducking-detection">
              <option value="rms">RMS (average)</option>
              <option value="peak">Peak</option>
              <option value="span">Whole clip</option>
            </select>
          </label>
          {FIELDS.map((f) => {
            const L = DUCK_LIMITS[f.key]
            const value = f.key === 'mix' ? Math.round(s.mix * 100) : s[f.key]
            return (
              <label key={f.key} className="motion-ducking-field" title={f.title}>
                <span>{f.label}</span>
                <span className="motion-ducking-num">
                  <input
                    type="number"
                    min={f.key === 'mix' ? 0 : L.lo}
                    max={f.key === 'mix' ? 100 : L.hi}
                    step={f.step}
                    value={value}
                    disabled={s.detection === 'span' && (f.key === 'threshold' || f.key === 'ratio' || f.key === 'knee')}
                    onChange={(e) => setNum(f.key, e.target.value)}
                    data-test={`motion-ducking-${f.key}`}
                  />
                  <span className="muted">{unitOf(f.key)}</span>
                </span>
              </label>
            )
          })}
        </div>
        {clips.length > 1 && (
          <fieldset className="motion-ducking-also" data-test="motion-ducking-also">
            <legend className="small">Also lower the same way</legend>
            {clips
              .filter((c) => c.id !== target)
              .map((c) => (
                <label key={c.id} className="small">
                  <input
                    type="checkbox"
                    checked={view.also.includes(c.id)}
                    disabled={!view.on}
                    onChange={(e) => save({ ...view, also: e.target.checked ? [...view.also, c.id] : view.also.filter((x) => x !== c.id) }, 0)}
                  />
                  <span className="ellipsis" title={c.label}>
                    {KIND_LABEL[c.kind] ?? c.kind}: {c.label}
                  </span>
                </label>
              ))}
          </fieldset>
        )}
        <button className="text-button small" disabled={same(s, duckPreset()) && view.on} onClick={() => save({ ...view, on: true, settings: duckPreset() }, 0)} data-test="motion-ducking-reset">
          Back to “Duck under voice”
        </button>
      </details>
      {note && (
        <div className="small" role="status" data-test="motion-ducking-note">
          {note}
        </div>
      )}
    </div>
  )
}

// How much the sound is lowered now (at the playhead) and across the video, from the mix itself.
function DuckMeterView({ meter, playhead, duration }: { meter: DuckMeter | null; playhead: number; duration: number }) {
  const depth = meter ? Math.max(1, -meter.depth) : 14
  const now = meter ? meter.reduction[Math.min(meter.reduction.length - 1, Math.max(0, Math.floor(playhead / meter.step)))] ?? 0 : 0
  const points = useMemo(() => {
    if (!meter || !meter.reduction.length) return ''
    const n = 160
    const per = meter.reduction.length / n
    const out: string[] = []
    for (let i = 0; i < n; i++) {
      let m = 0
      for (let j = Math.floor(i * per), e = Math.max(j + 1, Math.floor((i + 1) * per)); j < e && j < meter.reduction.length; j++) m = Math.max(m, meter.reduction[j])
      out.push(`${((i + 0.5) / n) * 100},${(Math.min(1, m / depth) * 100).toFixed(1)}`)
    }
    return `0,0 ${out.join(' ')} 100,0`
  }, [meter, depth])
  const at = duration > 0 ? Math.min(100, Math.max(0, (playhead / duration) * 100)) : 0
  return (
    <div className="motion-ducking-meter" data-test="motion-ducking-meter" title="How much this sound is lowered: now (the bar) and across the video (the strip)">
      <span className="small muted">Reduction</span>
      <span className="motion-ducking-bar" role="meter" aria-label="Gain reduction now" aria-valuemin={0} aria-valuemax={depth} aria-valuenow={Number(now.toFixed(1))}>
        <span style={{ width: `${Math.min(100, (now / depth) * 100)}%` }} />
      </span>
      <span className="small motion-ducking-db" data-test="motion-ducking-now">
        {meter ? (now >= 0.05 ? `−${now.toFixed(1)} dB` : '0 dB') : '…'}
      </span>
      <svg className="motion-ducking-strip" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {points && <polygon points={points} />}
        <line x1={at} x2={at} y1={0} y2={100} />
      </svg>
    </div>
  )
}
