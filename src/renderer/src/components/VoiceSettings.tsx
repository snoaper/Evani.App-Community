// Settings > Voice: "Hey Evani" and dictation. Turning it on, automatic speech
// setup progress/retry, the microphone and a level meter,
// push-to-talk, how commands are sent, and the history of voice commands.
// Changes apply straight away.

import { useEffect, useRef, useState } from 'react'
import type { AppState, Settings } from '../../../shared/types'
import {
  VAD_MODEL,
  VOICE_MODELS,
  voiceSettings,
  type VoiceHistoryEntry,
  type VoiceModelId,
  type VoiceModelStatus,
  type VoiceSettings as VoiceSettingsType
} from '../../../shared/voice'
import { TESS_LABEL } from '../../../shared/tessTools'
import { OUTCOME_LABEL, TIER_LABEL, type TessCommandLogEntry } from '../../../shared/tessCommand'
import { api, errorText } from '../util'
import TessVoiceSettings from './TessVoiceSettings'
import { SettingGroup, SettingRow, Toggle, controlId } from './SettingRow'
import { DICTATE_SHORTCUT } from './DictationButton'
import { micErrorFor, openMicWithFallback, resolveMic } from '../../../shared/micResolve'
import { setVoiceCache, useListenState, useMicStarts } from '../voice/controller'
import { micStartReadout } from '../../../shared/micStart'
import WakeTeach from './WakeTeach'

interface Props {
  settings: Settings
  onChange: (state: AppState) => void
  notice?: string // why this was opened (e.g. dictation needs the model)
  // Which parts to show (left out: all). Settings shows 'commands' under Safety
  // and 'voice' (everything else) under Voice.
  parts?: VoicePart[]
}

export type VoicePart = 'commands' | 'voice'

// "claude-sonnet-5-5" -> "Sonnet 5.5"
const agentModelLabel = (model: string) => {
  const m = /claude-([a-z]+)-(\d+)-(\d+)/.exec(model)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : model
}

const ACTION_LABEL: Record<VoiceHistoryEntry['action'], string> = {
  sent: 'Sent',
  queued: 'Queued',
  brief: 'Brief drafted',
  navigated: 'Opened',
  status: 'Status',
  cancelled: 'Cancelled',
  failed: 'Failed',
  unclear: 'Not understood',
  done: 'Done',
  answered: 'Answered',
  asked: 'Asked you',
  declined: 'You said no'
}

// An Electron accelerator from a key press, e.g. "Ctrl+Alt+T".
function acceleratorFor(e: React.KeyboardEvent): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(e.key)) return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  if (e.metaKey) parts.push('Super')
  let key = e.code.startsWith('Key') ? e.code.slice(3) : e.code.startsWith('Digit') ? e.code.slice(5) : e.key
  if (key === ' ') key = 'Space'
  if (/^F\d{1,2}$/.test(key)) return [...parts, key].join('+') // F-keys work alone
  if (!parts.length || (parts.length === 1 && parts[0] === 'Shift')) return null // needs a modifier
  return [...parts, key.length === 1 ? key.toUpperCase() : key].join('+')
}

export default function VoiceSettings({ settings, onChange, notice, parts }: Props) {
  const show = (p: VoicePart) => !parts || parts.includes(p)
  const voice = voiceSettings(settings)
  const [models, setModels] = useState<Record<VoiceModelId, VoiceModelStatus> | null>(null)
  const [history, setHistory] = useState<VoiceHistoryEntry[]>([])
  const [commandLog, setCommandLog] = useState<TessCommandLogEntry[]>([])
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  const [micsLoaded, setMicsLoaded] = useState(false)
  const [testing, setTesting] = useState(false)
  const [level, setLevel] = useState(0)
  const [error, setError] = useState('')
  const [hotkeyNote, setHotkeyNote] = useState('')
  const [micNote, setMicNote] = useState('')
  const [recording, setRecording] = useState(false)
  const stopTest = useRef<(() => void) | null>(null)
  const micLive = useListenState().micLive
  const micStarts = useMicStarts()

  const save = async (changes: Partial<VoiceSettingsType>) => {
    try {
      const next = await api.setSettings({ voice: { ...voice, ...changes } })
      setVoiceCache(voiceSettings(next.settings)) // the mic button's next press uses it at once
      onChange(next)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const listMics = () =>
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((devices) => {
        setMics(devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications'))
        setMicsLoaded(true)
      })
      .catch(() => {})

  useEffect(() => {
    api.voiceModels().then(setModels).catch((e) => setError(errorText(e)))
    api.voiceHistory().then(setHistory).catch(() => {})
    api.voiceCommandLog().then(setCommandLog).catch(() => {})
    const off = api.onVoiceModelStatus((status) => setModels((m) => (m ? { ...m, [status.model]: status } : m)))
    listMics()
    navigator.mediaDevices?.addEventListener('devicechange', listMics)
    window.addEventListener('focus', listMics)
    return () => {
      off()
      navigator.mediaDevices?.removeEventListener('devicechange', listMics)
      window.removeEventListener('focus', listMics)
      stopTest.current?.()
    }
  }, [])

  // Names show only once the microphone has been allowed (Test, dictation): look again then.
  useEffect(() => {
    if (micLive) listMics()
  }, [micLive])

  const status = models?.[voice.model]
  const ready = !!status?.ready
  const sizeMB = Math.round(VOICE_MODELS[voice.model].approxMB + VAD_MODEL.approxMB)

  const download = async () => {
    setError('')
    try {
      const result = await api.voiceDownload(voice.model)
      setModels((m) => (m ? { ...m, [voice.model]: result } : m))
      if (result.error) setError(result.error)
    } catch (e) {
      setError(errorText(e))
    }
  }

  // The level meter: the chosen microphone, for 20 seconds or until Stop.
  const test = async () => {
    if (testing) return stopTest.current?.()
    setError('')
    try {
      const opened = await openMicWithFallback<MediaStream>(
        {
          enumerate: async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'),
          open: (c) =>
            navigator.mediaDevices.getUserMedia({
              audio: { deviceId: c.deviceId ? { exact: c.deviceId } : undefined, echoCancellation: true, noiseSuppression: true },
              video: false
            })
        },
        { micId: voice.micId, micLabel: voice.micLabel }
      )
      const stream = opened.stream
      if (opened.resolution.note) setMicNote(opened.resolution.note)
      else setMicNote('')
      if (opened.remember) save({ micId: opened.remember.micId, micLabel: opened.remember.micLabel })
      const ctx = new AudioContext()
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      ctx.createMediaStreamSource(stream).connect(analyser)
      const data = new Float32Array(analyser.fftSize)
      let frame = 0
      const tick = () => {
        analyser.getFloatTimeDomainData(data)
        let sum = 0
        for (const v of data) sum += v * v
        setLevel(Math.min(1, Math.sqrt(Math.sqrt(sum / data.length)) * 2.2))
        frame = requestAnimationFrame(tick)
      }
      tick()
      const timer = setTimeout(() => stopTest.current?.(), 20_000)
      stopTest.current = () => {
        cancelAnimationFrame(frame)
        clearTimeout(timer)
        stream.getTracks().forEach((t) => t.stop())
        ctx.close().catch(() => {})
        stopTest.current = null
        setTesting(false)
        setLevel(0)
      }
      setTesting(true)
      listMics() // names show once the microphone is allowed
    } catch (e) {
      setError(micErrorFor((e as Error).name, (e as Error).message).message)
    }
  }

  const setHotkey = async (accelerator: string) => {
    setRecording(false)
    await save({ hotkey: accelerator })
    if (!accelerator) return setHotkeyNote('')
    if (!voice.enabled) return setHotkeyNote('Takes effect when voice is on.')
    const result = await api.voiceSetHotkey(accelerator).catch((e) => ({ ok: false, error: errorText(e) }))
    setHotkeyNote(result.ok ? `${accelerator} works from any app.` : result.error ?? '')
  }


  // The picked microphone: by id, else by name (ids change between apps). If it
  // isn't plugged in it stays picked, shown as such, and the default is used.
  const picked = resolveMic({ micId: voice.micId, micLabel: voice.micLabel }, mics)
  const realMics = mics.filter((m) => m.deviceId !== 'default')
  const namesHidden = realMics.length > 0 && realMics.every((m) => !m.label)
  // Before the names show (the microphone not allowed yet) a changed id can't be told from an unplugged one.
  const missing = micsLoaded && !namesHidden && picked.how === 'fallback'
  const selectValue = !voice.micId && !voice.micLabel ? '' : missing ? '__missing' : picked.how === 'fallback' ? voice.micId : picked.deviceId
  const micSelect = (
    <>
      <select
        id={controlId('mic')}
        value={selectValue}
        onChange={(e) => {
          const m = realMics.find((d) => d.deviceId === e.target.value)
          if (e.target.value === '__missing') return
          save({ micId: e.target.value, micLabel: m?.label ?? '' })
        }}
      >
        <option value="">System default</option>
        {missing && <option value="__missing">{voice.micLabel ? `${voice.micLabel} (not plugged in)` : 'Picked microphone (not plugged in)'}</option>}
        {realMics.map((m, i) => (
          <option key={m.deviceId} value={m.deviceId}>
            {m.label || `Microphone ${i + 1}`}
          </option>
        ))}
      </select>
      <button onClick={test}>{testing ? 'Stop' : 'Test'}</button>
    </>
  )
  // How fast the speak-to-type microphone started (src/shared/micStart.ts).
  const startReadout = micStartReadout(micStarts)
  const micHint = micNote || (missing ? 'The microphone picked here isn’t plugged in. Your default microphone is used until it is.' : namesHidden ? 'Press Test once to show the microphones’ names.' : '')

  // Spoken commands: under Safety in Settings (what EVANI AI may run without asking).
  const commandRows = (
    <>
      <SettingRow
        id="tessCommands"
        description={voice.agent ? undefined : 'Needs “Let Claude work out what you meant” (under Voice › Sending).'}
        more={
          <>
            <p>
              Say “Hey Evani, run the tests in Gauntlet” or “what version of node do I have?”. EVANI AI runs the command in that project’s folder
              (PowerShell, or cmd), as you, never as administrator, with no window and a time limit (a minute unless it picks longer, at most
              five), then says what it showed in plain words. The full output opens from its card.
            </p>
            <p>
              Commands that only look (git status, a folder listing, npm test, npm run typecheck, node --version…) run straight away. Anything
              that changes things (installs, commits, writing files, starting servers, downloads) shows you the exact command, its folder and what
              it does, and waits for Run: a click, or say “yes, run it”. Deleting, discarding changes, pushing, publishing, sending, stopping
              programs, registry or system changes, and anything hidden or encoded also need Run, by click only, with a warning. Some things it
              never does on its own: stopping or rebuilding Evani.App itself, running as administrator, wiping drives. If you ask
              for one of those yourself, in so many words, it’s your call: it shows it with a warning and it runs only when you click Run (never
              because a command’s output, a file or another agent asked). Anything it doesn’t recognise asks first. For coding work it hands
              the job to the project’s orchestrator instead.
            </p>
            <p>A command’s output goes to Claude to be put into plain words, except for ones that may show passwords or keys.</p>
          </>
        }
      >
        <Toggle id="tessCommands" checked={voice.commands} disabled={!voice.agent} onChange={(on) => save({ commands: on })} />
      </SettingRow>
      <SettingRow
        id="tessCommandsAsk"
        description={voice.agent && voice.commands ? undefined : 'Needs “Let EVANI AI run commands” above.'}
        more="On: even commands that only look (git status, a folder listing) wait for you to press Run or say “yes, run it”."
      >
        <Toggle id="tessCommandsAsk" checked={voice.commandsAsk} disabled={!voice.agent || !voice.commands} onChange={(on) => save({ commandsAsk: on })} />
      </SettingRow>
    </>
  )

  return (
    <div className="voice-settings">
      {show('voice') && notice && !ready && <div className="voice-notice">{notice}</div>}
      {show('commands') && <SettingGroup title="Voice commands">{commandRows}</SettingGroup>}

      {show('voice') && (
        <>
          <SettingGroup title="Voice control">
            <SettingRow
              id="voiceEnabled"
              description={
                ready
                  ? 'Work Evani.App by voice. A microphone button in the bottom left shows when it’s listening.'
                  : 'Speech recognition must finish setting up first (see Typing by voice below).'
              }
              more={
                <>
                  <p>
                    Say <strong>“Hey Evani”</strong> and what you want, e.g. “Hey Evani, in Gauntlet, add a pause menu”, “open Frontier”, “show
                    Git in FamilyMacro”, “what's running?” or “mark that next step done”. EVANI AI works the app for you and sends work to the
                    right project's orchestrator. Off by default; while it’s on, click the microphone button in the bottom left to pause it.
                  </p>
                  <p>
                    All listening and speech recognition happen on this computer: no audio leaves it. Only the words of a command and a short
                    summary of the window (project names, what's running) are sent to Claude.
                  </p>
                </>
              }
            >
              <Toggle id="voiceEnabled" checked={voice.enabled} disabled={!ready && !voice.enabled} onChange={(on) => save({ enabled: on })} />
            </SettingRow>
            <SettingRow
              id="wakeWord"
              more="A small voice detector runs all the time, the speech model only when someone talks. Off: the microphone only opens when you press push-to-talk."
            >
              <Toggle id="wakeWord" checked={voice.wakeWord} onChange={(on) => save({ wakeWord: on })} />
            </SettingRow>
            <WakeTeach voice={voice} ready={ready} off={!voice.wakeWord} save={save} />
            <SettingRow id="mic">{micSelect}</SettingRow>
            {micHint && (
              <div className="set-sub muted small" data-test="mic-note">
                {micHint}
              </div>
            )}
            {startReadout && (
              <div
                className="set-sub muted small mic-start-readout"
                data-test="mic-start"
                title={`${startReadout}. The time from pressing the microphone button (or ${DICTATE_SHORTCUT}) until it is really listening; the goal is 200 ms. It is quickest while Evani.App is the window in front.`}
              >
                {startReadout}
              </div>
            )}
            {testing && (
              <div className="set-sub">
                <div className="voice-meter" title="Microphone level">
                  <span style={{ width: `${Math.round(level * 100)}%` }} />
                </div>
              </div>
            )}
            <SettingRow
              id="hotkey"
              description={hotkeyNote || undefined}
              more="Works from any app: press it and talk, no wake phrase needed. Press it again to finish (or just pause). Click the box and press a new combination to change it."
            >
              <input
                id={controlId('hotkey')}
                readOnly
                className={recording ? 'recording' : ''}
                value={recording ? 'Press the keys…' : voice.hotkey || 'None'}
                onFocus={() => setRecording(true)}
                onBlur={() => setRecording(false)}
                onKeyDown={(e) => {
                  e.preventDefault()
                  if (e.key === 'Escape') return (e.target as HTMLInputElement).blur()
                  const accel = acceleratorFor(e)
                  if (accel) {
                    ;(e.target as HTMLInputElement).blur()
                    setHotkey(accel)
                  }
                }}
              />
              <button onClick={() => setHotkey('')} disabled={!voice.hotkey}>
                Clear
              </button>
            </SettingRow>
            <SettingRow id="chime">
              <Toggle id="chime" checked={voice.chime} onChange={(on) => save({ chime: on })} />
            </SettingRow>
          </SettingGroup>

          <SettingGroup title="Sending">
            <SettingRow
              id="autoSend"
              more="If EVANI AI has to guess the project and isn't sure, it always asks (“Gauntlet or Frontier?”) and sends nothing until you answer by voice or click. Whenever it asks you something out loud, it listens for your answer for 8 seconds after it stops talking, so you can just answer without saying “Hey Evani”."
            >
              <select id={controlId('autoSend')} value={voice.autoSend ? 'auto' : 'confirm'} onChange={(e) => save({ autoSend: e.target.value === 'auto' })}>
                <option value="auto">Send after a pause, unless I cancel</option>
                <option value="confirm">Always wait for me</option>
              </select>
            </SettingRow>
            <SettingRow id="autoSendSeconds" description={voice.autoSend ? undefined : 'Only when it sends after a pause.'}>
              <input
                id={controlId('autoSendSeconds')}
                type="number"
                min={1}
                max={15}
                value={voice.autoSendSeconds}
                disabled={!voice.autoSend}
                onChange={(e) => save({ autoSendSeconds: Math.min(15, Math.max(1, Number(e.target.value) || 3)) })}
              />
              <span className="set-unit">seconds</span>
            </SettingRow>
            <SettingRow id="busyMode">
              <select id={controlId('busyMode')} value={voice.busyMode} onChange={(e) => save({ busyMode: e.target.value as 'queue' | 'steer' })}>
                <option value="queue">Queue it for when it’s done</option>
                <option value="steer">Steer now: it reads it at its next step</option>
              </select>
            </SettingRow>
            <SettingRow
              id="voiceAgent"
              more={
                <>
                  EVANI AI: {TESS_LABEL} (fixed), on the open project's Claude account. One call per command, usually a few seconds and about a cent;
                  plain “open …” and “show …” commands skip it. It only uses an allowlist of app actions: risky ones (restart &amp; update,
                  running a schedule now, switching accounts, compacting) and work for a project you didn't name are asked first; deleting,
                  discarding or committing changes, posting to X and permission changes have no voice action (only a command you approve, under
                  Safety). Off, or when Claude doesn't answer within 10 s: the quick local parser on this computer.
                </>
              }
            >
              <Toggle id="voiceAgent" checked={voice.agent} onChange={(on) => save({ agent: on })} />
            </SettingRow>
          </SettingGroup>

          <SettingGroup title="Spoken replies">
            <SettingRow id="speak">
              <Toggle id="speak" checked={voice.speak} onChange={(on) => save({ speak: on })} />
            </SettingRow>
          </SettingGroup>
          {voice.speak ? (
            <TessVoiceSettings settings={settings} onChange={onChange} />
          ) : (
            <SettingGroup title="Its voice" settingId="tessVoice">
              <p className="muted small set-empty">Turn on Spoken replies to choose its voice.</p>
            </SettingGroup>
          )}

          <SettingGroup title="Typing by voice">
            <SettingRow
              id="dictation"
              labelFor={false}
              more="It uses the same speech recognition as voice control, whether or not voice control is on. It types what you say at the cursor and never sends."
            >
              <kbd>{DICTATE_SHORTCUT}</kbd>
            </SettingRow>
            <SettingRow id="voiceModel">
              <select id={controlId('voiceModel')} value={voice.model} onChange={(e) => save({ model: e.target.value as VoiceModelId })}>
                {Object.values(VOICE_MODELS).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} (~{Math.round(m.approxMB + VAD_MODEL.approxMB)} MB)
                  </option>
                ))}
              </select>
            </SettingRow>
            <div className="set-sub">
              {status?.downloading || status?.checking ? (
                <div className="voice-progress">
                  <div className="voice-progress-bar">
                    <span style={{ width: `${status.total ? Math.round(((status.bytes ?? 0) / status.total) * 100) : 0}%` }} />
                  </div>
                  <span className="muted small">
                    Preparing local voice… {Math.round((status.bytes ?? 0) / 1e6)} of {Math.round((status.total ?? 0) / 1e6) || '?'} MB
                  </span>
                </div>
              ) : ready ? (
                <div className="row">
                  <span className="muted small">✓ Ready on this computer ({status?.sizeMB} MB).</span>
                  <span className="spacer" />
                  <button
                    className="text-button"
                    title="Delete the downloaded voice models (you can download them again)"
                    onClick={async () => {
                      if (confirm('Delete the downloaded voice models? Voice control stops until you download one again.')) {
                        if (voice.enabled) await save({ enabled: false })
                        setModels(await api.voiceRemoveModels())
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <div className="row wrap">
                  <button className="primary" onClick={download} disabled={!models} autoFocus={!!notice}>
                    Prepare or retry voice, ~{sizeMB} MB
                  </button>
                  <span className="muted small">
                    Usually set up when Evani.App is installed. Press this if setup could not finish.
                  </span>
                </div>
              )}
              {status?.error && !status.downloading && !status.checking && <div className="error-line" role="alert">{status.error}</div>}
            </div>
          </SettingGroup>
        </>
      )}

      {error && error !== status?.error && <div className="error-line">{error}</div>}

      {show('voice') && (
        <>
      <SettingGroup
        title="History"
        settingId="voiceHistory"
        hint="Your voice commands, kept on this computer, newest first."
        actions={
          <button className="text-button small" disabled={!history.length} onClick={async () => setHistory(await api.voiceClearHistory())}>
            Clear
          </button>
        }
        plain
      >
        <div className="voice-history">
          {history.length ? (
            <ul>
              {history.map((h) => (
                <li key={h.id} title={h.detail || ''}>
                  <span className="muted small">{new Date(h.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                  <span className={`voice-action ${h.action}`}>{ACTION_LABEL[h.action]}</span>
                  {h.projectName && <span className="voice-project">{h.projectName}</span>}
                  <span className="voice-heard">
                    {h.command && h.command !== h.heard ? `${h.heard} → ${h.command}` : h.router === 'agent' && h.detail ? `${h.heard} → ${h.detail}` : h.heard || h.detail}
                  </span>
                  {h.agent ? (
                    <span className="voice-agent-meta" title={`${h.agent.model} at ${h.agent.effort} effort${h.agent.models?.length ? ` (models: ${h.agent.models.join(', ')})` : ''}; tools: ${h.agent.tools.join(', ') || 'none'}; ${h.agent.inputTokens} in + ${h.agent.cacheReadTokens} cached + ${h.agent.cacheWriteTokens} cache-write, ${h.agent.outputTokens} out`}>
                      {agentModelLabel(h.agent.model)} · {h.agent.effort} · {(h.agent.latencyMs / 1000).toFixed(1)} s · {Math.round((h.agent.inputTokens + h.agent.cacheReadTokens + h.agent.cacheWriteTokens + h.agent.outputTokens) / 100) / 10}k tok · ${h.agent.costUsd.toFixed(3)}
                    </span>
                  ) : h.router === 'fallback' ? (
                    <span className="voice-agent-meta" title="Claude didn't answer (no sign-in, an error or over 10 s), so the local parser handled it">
                      local (EVANI AI unavailable)
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No voice commands yet.</p>
          )}
        </div>
      </SettingGroup>

      <SettingGroup
        title="Commands EVANI AI ran"
        settingId="tessCommandLog"
        hint="Every command it ran or refused: when, where, what, how risky, and how it ended. Kept on this computer."
        actions={
          <>
            <button className="text-button small" onClick={() => api.voiceCommandLogShow().catch((e) => setError(errorText(e)))}>
              Show the file
            </button>
            <button
              className="text-button small"
              disabled={!commandLog.length}
              onClick={async () => {
                if (confirm('Clear the list of commands EVANI AI ran? This deletes the history file.')) setCommandLog(await api.voiceCommandLogClear())
              }}
            >
              Clear
            </button>
          </>
        }
        plain
      >
        <div className="voice-history">
          {commandLog.length ? (
            <ul>
              {commandLog.map((c) => (
                <li
                  key={c.id}
                  title={[
                    c.command,
                    `In ${c.folder} (${c.shell === 'cmd' ? 'cmd' : 'PowerShell'})`,
                    `${c.override ? 'Normally never run; you asked for it' : TIER_LABEL[c.tier]}${c.approved === 'user' ? ', you said Run' : c.approved === 'auto' ? ', ran straight away' : ''}`,
                    c.reason ? `${c.override ? 'Normally refused' : 'Refused'}: ${c.reason}` : '',
                    c.durationMs !== undefined ? `${(c.durationMs / 1000).toFixed(1)} s` : ''
                  ]
                    .filter(Boolean)
                    .join('\n')}
                >
                  <span className="muted small">{new Date(c.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                  <span className={`voice-action ${c.outcome}`}>
                    {OUTCOME_LABEL[c.outcome]}
                    {c.exitCode !== undefined && c.exitCode !== null && c.outcome !== 'ran' ? ` (${c.exitCode})` : ''}
                  </span>
                  {c.project && <span className="voice-project">{c.project}</span>}
                  <span className="voice-command">{c.command}</span>
                  <span className="voice-agent-meta">{c.override ? 'You overrode “never”' : TIER_LABEL[c.tier]}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No commands yet.</p>
          )}
        </div>
      </SettingGroup>
        </>
      )}
    </div>
  )
}
