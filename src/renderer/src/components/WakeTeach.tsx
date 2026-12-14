// Settings > Voice > Teach EVANI AI your voice: say "Hey Evani" three times.
// Each take is transcribed by the same local model and prompt as the wake
// check. If one already wakes it, nothing is stored; if the name came out
// some other way ("Hey Ivory"), you're asked "That sounded different — add
// it?" and it becomes a personal alias (settings, this computer only), which
// only ever counts right after "Hey" (see enrolTake in src/shared/voice.ts).

import { useEffect, useRef, useState } from 'react'
import { addWakeAlias, enrolTake, whisperPrompt, type EnrolTake, type VoiceSettings } from '../../../shared/voice'
import { dictate, setWakeAliases, type DictateHandle } from '../voice/controller'
import { SettingRow } from './SettingRow'
import '../wakeTeach.css'

const TAKES = 3
// A stored spelling as it reads in a sentence: 'ivory' -> 'Ivory'.
const cap = (a: string) => a.charAt(0).toUpperCase() + a.slice(1)
// What was heard, without its closing full stop (it sits inside a sentence).
const bare = (t: string) => t.trim().replace(/[.!?…]+$/, '')
const MAX_TRIES = 6 // takes that heard nothing usable don't count, up to this many

type Phase =
  | { step: 'idle' }
  | { step: 'listening'; take: number; heard: string }
  | { step: 'ask'; take: number; result: Extract<EnrolTake, { kind: 'new' }> }
  | { step: 'done' }

interface Line {
  text: string
  tone: 'ok' | 'new' | 'muted'
}

interface Props {
  voice: VoiceSettings
  ready: boolean // the speech model is downloaded
  save: (changes: Partial<VoiceSettings>) => Promise<void>
  off?: boolean // "Listen for Hey Evani" is off: shown greyed out
}

export default function WakeTeach({ voice, ready: modelReady, save, off }: Props) {
  const ready = modelReady && !off
  const [phase, setPhase] = useState<Phase>({ step: 'idle' })
  const [lines, setLines] = useState<Line[]>([])
  const [error, setError] = useState('')
  const handle = useRef<DictateHandle | null>(null)
  const tries = useRef(0)
  const aliases = useRef(voice.wakeAliases)
  aliases.current = voice.wakeAliases
  const added = useRef(0)

  useEffect(() => () => handle.current?.cancel(), [])

  const note = (line: Line) => setLines((l) => [...l, line])

  const finish = () => {
    handle.current = null
    setPhase({ step: 'done' })
  }

  const listen = (take: number) => {
    if (take > TAKES || tries.current >= MAX_TRIES) return finish()
    tries.current++
    setError('')
    setPhase({ step: 'listening', take, heard: '' })
    handle.current = dictate({
      model: voice.model,
      micId: voice.micId,
      prompt: whisperPrompt([]),
      // One short phrase: stop soon after it.
      options: { stopSilenceMs: 900, noSpeechMs: 7000, maxMs: 6000 },
      onEvent: (e) => {
        if (e.type === 'partial') setPhase({ step: 'listening', take, heard: e.text })
        else if (e.type === 'result') onHeard(take, e.text)
        else if (e.type === 'empty') {
          note({ text: 'Didn’t hear anything. Say it once more.', tone: 'muted' })
          listen(take)
        } else if (e.type === 'error') {
          handle.current = null
          setError(e.message)
          setPhase({ step: 'idle' })
        } else if (e.type === 'cancelled') {
          handle.current = null
          setPhase({ step: 'idle' })
        }
      }
    })
  }

  const onHeard = (take: number, text: string) => {
    handle.current = null
    const r = enrolTake(text, aliases.current)
    if (r.kind === 'known') {
      note({ text: `“${r.heard}” — that already wakes it.`, tone: 'ok' })
      return listen(take + 1)
    }
    if (r.kind === 'new') return setPhase({ step: 'ask', take, result: r })
    note({ text: r.heard ? `“${r.heard}” — didn’t catch “Hey” and the name. Say it once more.` : 'Didn’t catch that. Say it once more.', tone: 'muted' })
    listen(take)
  }

  const answer = async (take: number, r: Extract<EnrolTake, { kind: 'new' }>, add: boolean) => {
    if (add) {
      const next = addWakeAlias(aliases.current, r.alias)
      aliases.current = next
      added.current++
      await save({ wakeAliases: next })
      setWakeAliases(next)
      note({ text: `“${r.heard}” — added. “Hey ${cap(r.alias)}” now wakes it too.`, tone: 'new' })
    } else note({ text: `“${r.heard}” — skipped.`, tone: 'muted' })
    listen(take + 1)
  }

  const start = () => {
    tries.current = 0
    added.current = 0
    setLines([])
    listen(1)
  }

  const stop = () => {
    handle.current?.cancel()
    handle.current = null
    setPhase({ step: 'idle' })
  }

  const remove = async (alias: string) => {
    const next = voice.wakeAliases.filter((a) => a !== alias)
    await save({ wakeAliases: next })
    setWakeAliases(next)
  }

  const busy = phase.step === 'listening' || phase.step === 'ask'
  return (
    <>
      <SettingRow
        id="wakeTeach"
        description={off ? 'Needs Listen for “Hey Evani” on (above).' : ready ? undefined : 'Wait for local speech setup to finish.'}
        more={
          <>
            <p>
              Say “Hey Evani” three times, the way you normally would. EVANI AI listens with the same speech model it uses for the wake
              phrase. When it already understands you, nothing changes. When it writes the name some other way, it asks before adding
              that spelling.
            </p>
            <p>
              What you add is kept in your settings on this computer, and only counts right after “Hey”, so ordinary talk doesn’t
              wake it. No recording is kept.
            </p>
          </>
        }
      >
        {busy ? (
          <button onClick={stop}>Stop</button>
        ) : (
          <button className={phase.step === 'idle' && !voice.wakeAliases.length ? 'primary' : ''} disabled={!ready} onClick={start}>
            {phase.step === 'done' || lines.length ? 'Teach again' : 'Start'}
          </button>
        )}
      </SettingRow>
      {(busy || lines.length > 0 || phase.step === 'done' || voice.wakeAliases.length > 0 || error) && (
        <div className="set-sub wake-teach" data-phase={phase.step}>
          {phase.step === 'listening' && (
            <div className="wake-teach-now" role="status">
              <span className="wake-teach-dot" aria-hidden />
              <span>
                Say <strong>“Hey Evani”</strong> now <span className="muted">({phase.take} of {TAKES})</span>
              </span>
              {phase.heard && <span className="muted small wake-teach-heard">“{phase.heard}”</span>}
            </div>
          )}
          {lines.length > 0 && (
            <ul className="wake-teach-lines">
              {lines.map((l, i) => (
                <li key={i} className={`wake-teach-line ${l.tone}`}>
                  <span aria-hidden>{l.tone === 'ok' ? '✓' : l.tone === 'new' ? '+' : '·'}</span> {l.text}
                </li>
              ))}
            </ul>
          )}
          {phase.step === 'ask' && (
            <div className="wake-teach-ask" role="group" aria-label="That sounded different">
              <div>
                <strong>That sounded different — add it?</strong>
                <div className="muted small">
                  Heard “{bare(phase.result.heard)}”. After adding, “Hey {cap(phase.result.alias)}” wakes EVANI AI too.
                </div>
              </div>
              <div className="wake-teach-ask-buttons">
                <button className="primary" onClick={() => answer(phase.take, phase.result, true)}>
                  Add it
                </button>
                <button onClick={() => answer(phase.take, phase.result, false)}>Skip</button>
              </div>
            </div>
          )}
          {phase.step === 'done' && (
            <div className="wake-teach-done" role="status">
              {added.current ? 'Done. EVANI AI knows your way of saying it now.' : 'Done. EVANI AI already understands you; nothing needed adding.'}
            </div>
          )}
          {error && <div className="wake-teach-error">{error}</div>}
          {voice.wakeAliases.length > 0 && (
            <div className="wake-teach-aliases">
              <span className="muted small">Also wakes to:</span>
              {voice.wakeAliases.map((a) => (
                <span key={a} className="wake-teach-chip">
                  Hey {cap(a)}
                  <button className="wake-teach-chip-x" title={`Forget “Hey ${cap(a)}”`} aria-label={`Forget Hey ${cap(a)}`} onClick={() => remove(a)} disabled={busy}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  )
}
