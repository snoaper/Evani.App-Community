// Settings > Voice > EVANI AI's voice: which voice she speaks with (Kokoro's local
// neural British voices, or the computer's own), its pace and pitch, a
// preview, and the one-time Kokoro download (with its size, only when you
// click). Changes apply to her next reply. See src/shared/tts.ts.

import { useEffect, useRef, useState } from 'react'
import type { AppState, Settings } from '../../../shared/types'
import {
  KOKORO_MODEL,
  KOKORO_VOICES,
  PITCH_RANGE,
  PREVIEW_LINE,
  RATE_RANGE,
  SPEED_RANGE,
  TESS_VOICE_DEFAULTS,
  systemVoiceAccent,
  systemVoiceGender,
  systemVoiceName,
  tessVoiceSettings,
  type TessVoiceSettings as TessVoiceSettingsType
} from '../../../shared/tts'
import { api, errorText } from '../util'
import { resolveVoice, speak, stopSpeaking, useTtsState } from '../voice/tts'
import { SettingGroup, SettingRow, controlId } from './SettingRow'
import '../tessVoice.css'

interface Props {
  settings: Settings
  onChange: (state: AppState) => void
}

const facts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(', ')

export default function TessVoiceSettings({ settings, onChange }: Props) {
  const saved = tessVoiceSettings(settings)
  // Slider moves show at once and are saved a moment after you stop.
  const [draft, setDraft] = useState<Partial<TessVoiceSettingsType>>({})
  const tv: TessVoiceSettingsType = { ...saved, ...draft }
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tts = useTtsState()
  const [error, setError] = useState('')
  const [previewing, setPreviewing] = useState(false)
  const kokoro = tts.kokoro
  const resolved = resolveVoice(tv)
  const usesKokoro = resolved.provider === 'kokoro'

  const save = async (changes: Partial<TessVoiceSettingsType>) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    try {
      onChange(await api.setSettings({ tessVoice: { ...tv, ...changes } }))
      setDraft({})
    } catch (e) {
      setError(errorText(e))
    }
  }
  const nudge = (changes: Partial<TessVoiceSettingsType>) => {
    const next = { ...draft, ...changes }
    setDraft(next)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void save(next), 400)
  }
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])

  const preview = async () => {
    if (previewing) return stopSpeaking()
    setPreviewing(true)
    try {
      await speak(PREVIEW_LINE, tv)
    } finally {
      setPreviewing(false)
    }
  }

  const download = async () => {
    setError('')
    try {
      const status = await api.ttsDownload()
      if (status.error) setError(status.error)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const chosenSystem = tv.voice.startsWith('system:') ? tv.voice.slice(7) : ''
  const missingSystem = chosenSystem && !tts.systemVoices.some((v) => v.name === chosenSystem)

  return (
    <SettingGroup title="Its voice" settingId="tessVoice" hint="Made on this computer; nothing it says is sent anywhere. Changes apply to its next reply.">
      {resolved.fallback && <div className="voice-notice">{resolved.fallback}</div>}
      {!resolved.fallback && tts.lastFallback && tts.speaking && <div className="voice-notice">{tts.lastFallback}</div>}

      <SettingRow id="tessVoiceChoice">
        <select id={controlId('tessVoiceChoice')} value={tv.voice} onChange={(e) => save({ voice: e.target.value })}>
          <optgroup label={`Local neural: Kokoro${kokoro?.ready ? '' : ' (download below)'}`}>
            {KOKORO_VOICES.map((v) => (
              <option key={v.id} value={`kokoro:${v.id}`}>
                {v.name} ({facts(v.gender, v.accent, v.note)})
              </option>
            ))}
          </optgroup>
          <optgroup label="This computer's voices (Windows, offline)">
            {tts.systemVoices.map((v) => (
              <option key={v.name} value={`system:${v.name}`}>
                {systemVoiceName(v.name)} ({facts(systemVoiceGender(v.name), systemVoiceAccent(v.lang) ?? v.lang)})
              </option>
            ))}
            {missingSystem && <option value={tv.voice}>{systemVoiceName(chosenSystem)} (not installed)</option>}
          </optgroup>
        </select>
        <button onClick={preview} title={`Says: “${PREVIEW_LINE}”`}>
          {previewing ? 'Stop' : 'Preview'}
        </button>
      </SettingRow>

      {usesKokoro ? (
        <SettingRow id="tessPace" description={`How fast it talks: ${tv.speed.toFixed(2)}×`}>
          <input
            id={controlId('tessPace')}
            type="range"
            min={SPEED_RANGE.min}
            max={SPEED_RANGE.max}
            step={0.05}
            value={tv.speed}
            onChange={(e) => nudge({ speed: Number(e.target.value) })}
          />
        </SettingRow>
      ) : (
        <>
          {/* One Speed row: Pace for the natural voices, Rate for this computer’s own (the same index entry). */}
          <SettingRow
            id="tessPace"
            description={`How fast it talks: ${tv.rate.toFixed(2)}×`}
            more="Windows voices change rate and pitch in small steps, so a nudge may not be audible."
          >
            <input
              id={controlId('tessPace')}
              type="range"
              min={RATE_RANGE.min}
              max={RATE_RANGE.max}
              step={0.05}
              value={tv.rate}
              onChange={(e) => nudge({ rate: Number(e.target.value) })}
            />
          </SettingRow>
          <SettingRow id="tessPitch" description={`Higher or lower (this computer’s voices only): ${tv.pitch.toFixed(2)}`}>
            <input
              id={controlId('tessPitch')}
              type="range"
              min={PITCH_RANGE.min}
              max={PITCH_RANGE.max}
              step={0.05}
              value={tv.pitch}
              onChange={(e) => nudge({ pitch: Number(e.target.value) })}
            />
          </SettingRow>
        </>
      )}

      <SettingRow
        id="tessVoiceReset"
        more="Emma, a natural British voice, at 0.95×. Until the natural voices are downloaded, the best British voice on this computer."
        labelFor={false}
      >
        <button
          disabled={tv.voice === TESS_VOICE_DEFAULTS.voice && tv.speed === TESS_VOICE_DEFAULTS.speed && tv.rate === TESS_VOICE_DEFAULTS.rate && tv.pitch === TESS_VOICE_DEFAULTS.pitch}
          onClick={() => save({ ...TESS_VOICE_DEFAULTS })}
        >
          Reset to recommended
        </button>
      </SettingRow>

      <SettingRow
        id="kokoro"
        more={`${KOKORO_MODEL.label} (${KOKORO_MODEL.license}), downloaded once from Hugging Face. It runs on this computer.`}
        stack
        labelFor={false}
      >
        {kokoro?.downloading ? (
          <div className="voice-progress">
            <div className="voice-progress-bar">
              <span style={{ width: `${kokoro.total ? Math.round(((kokoro.bytes ?? 0) / kokoro.total) * 100) : 0}%` }} />
            </div>
            <span className="muted small">
              Downloading… {Math.round((kokoro.bytes ?? 0) / 1e6)} of {Math.round((kokoro.total ?? 0) / 1e6) || '?'} MB
            </span>
          </div>
        ) : kokoro?.ready ? (
          <div className="row">
            <span className="muted small">
              {kokoro.engineError ? `Downloaded (${kokoro.sizeMB} MB), but it couldn't start: ${kokoro.engineError}` : `✓ Downloaded (${kokoro.sizeMB} MB, in Evani.App's app-data folder).`}
            </span>
            <span className="spacer" />
            {kokoro.engineError && (
              <button className="text-button" onClick={() => api.ttsRetry().catch((e) => setError(errorText(e)))}>
                Try again
              </button>
            )}
            <button
              className="text-button"
              title="Delete the downloaded Kokoro voices (you can download them again)"
              onClick={async () => {
                if (confirm('Delete the downloaded Kokoro voices? EVANI AI uses the computer’s own voice until you download them again.')) {
                  stopSpeaking()
                  await api.ttsRemove().catch((e) => setError(errorText(e)))
                }
              }}
            >
              Remove
            </button>
          </div>
        ) : (
          <div className="row wrap">
            <button className="primary" onClick={download} disabled={!kokoro}>
              Download Kokoro voices, ~{KOKORO_MODEL.approxMB} MB
            </button>
            <span className="muted small">Once, from Hugging Face ({KOKORO_MODEL.repo}). Nothing is downloaded until you click.</span>
          </div>
        )}
      </SettingRow>

      {error && <div className="error-line">{error}</div>}
    </SettingGroup>
  )
}
