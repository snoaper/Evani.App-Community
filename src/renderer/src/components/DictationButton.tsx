// The microphone button in a message box (the orchestrator's composer, and
// each thread's): click (or Ctrl+Shift+Space), talk, and the words are typed
// where the caret is, over the selection if there is one. Nothing is sent.
//
// It stops by itself after a pause (1.5 s), at 60 s, or when you click again;
// Esc cancels. Speech is recognised on this computer with the same model as
// "Hey Evani" (Settings › Voice), whether or not EVANI AI is on, and shares her
// microphone and worker (see voice/controller.ts and shared/micArbiter.ts).
// The worker and models are warmed up in the background after the window appears
// and kept loaded (shared/speechModelLife.ts): the button looks greyed while
// that's under way, and says so if it didn't finish (then the first click loads
// them, as before). The microphone opens only on a click.

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { DIDNT_CATCH, type DictationPhase, dictationBubble, dictationPrompt, insertDictation, insertSecret } from '../../../shared/dictation'
import { createDictationSlot, whenReady } from '../../../shared/dictationSlot'
import { followLoad, loadingFraction, loadProgressKey, micPressOutcome, speechReadiness, VOICE_LOADING_NOTE, VOICE_RETRY } from '../../../shared/speechReadiness'
import { voiceSettings, type VoiceModelId, type VoiceModelStatus } from '../../../shared/voice'
import { api, errorText } from '../util'
import * as listen from '../voice/controller'
import '../dictation.css'

export const DICTATE_SHORTCUT = 'Ctrl+Shift+Space'

// One dictation at a time in the window: starting a mic finishes the one that
// is listening (its words go into its own box), then this one opens the mic.
const slot = createDictationSlot()
let owners = 0
const HANDOVER_MS = 20_000 // the other box's last words are still being turned into text

// What a press needs from the background program (the settings, whether the model is there, the
// project names and glossary terms for the prompt), read ahead and kept, so a press never waits on
// a round trip (the 0.2 second start: src/shared/micStart.ts). Read when the first button appears
// and again after each press; the first press with nothing read yet waits for it, as before.
interface PressContext {
  state: Awaited<ReturnType<typeof api.getState>>
  models: Awaited<ReturnType<typeof api.voiceModels>>
  glossaries: Record<string, { term: string }[]>
}
let pressContext: PressContext | null = null
let readingContext: Promise<PressContext> | null = null
function readPressContext(): Promise<PressContext> {
  readingContext ??= Promise.all([
    api.getState(),
    api.voiceModels(),
    api.getGlossaries().catch(() => ({}) as Record<string, { term: string }[]>)
  ])
    .then(([state, models, glossaries]) => {
      pressContext = { state, models, glossaries: glossaries as Record<string, { term: string }[]> }
      listen.setVoiceCache(voiceSettings(state.settings))
      return pressContext
    })
    .finally(() => {
      readingContext = null
    })
  return readingContext
}

// Ask the app to open Settings › Voice (App.tsx listens).
export function openVoiceSettings(notice?: string): void {
  window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'voice', notice } }))
}

export type DictationTarget = HTMLTextAreaElement | HTMLInputElement

interface Props {
  target: RefObject<DictationTarget | null> // the message box (or any text field)
  projectId?: string // for its name and glossary terms (default: the project on screen)
  onChange?(value: string): void // used if the browser can't type into the box itself (default: as if typed)
  global?: boolean // the shortcut works without the box focused (the main composer)
  className?: string
  style?: CSSProperties
  secret?: boolean // a password field: what's heard is never shown, and goes in as heard
  tabIndex?: number
  'data-tour'?: string // the tutorial/helper target id
  // A rich-text box (Evani.Mail's composer, a contenteditable): the words go in through
  // onInsertText instead, and the shortcut works while focus is anywhere inside editable.
  editable?: RefObject<HTMLElement | null>
  onInsertText?(text: string): void
}

// Set a field's value the way typing would, so React's onChange runs.
export function setFieldValue(el: DictationTarget, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const select = (el: DictationTarget, start: number, end: number) => {
  try {
    el.setSelectionRange(start, end)
  } catch {
    // email and number fields have no selection
  }
}

type Phase = DictationPhase

interface Hint {
  text: string
  tone: 'info' | 'error'
  // "Voice is still loading" (or repairing): shown while that model is still loading after a start,
  // with a progress bar; it goes when the model's status says it's done, or turns into the failure
  // (below) when loading fails or nothing moves for a minute (src/shared/speechReadiness.ts followLoad).
  loadingModel?: VoiceModelId
  // Loading failed or stalled: the red note with a Try again button for this model.
  retryModel?: VoiceModelId
}
const FAILED_NOTE_MS = 20_000 // the failure note stays this long (the next press shows it again)
const STALL_CHECK_MS = 2_000

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// The level meter and clock while recording. (Its own component: the level
// changes ~10 times a second, and only this needs to redraw.)
function LiveMeter({ speaking, startedAt }: { speaking: boolean; startedAt: number }) {
  const { level } = listen.useListenState()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [])
  return (
    <span className="dictate-live" aria-hidden="true">
      <span className={`dictate-level${speaking ? ' speaking' : ''}`}>
        <span style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, level))})` }} />
      </span>
      <span className="dictate-time">{clock(now - startedAt)}</span>
    </span>
  )
}

// While getting ready: loading the model (the first time) or opening the microphone.
function Preparing() {
  const { status, loadingText } = listen.useListenState()
  return <>{status === 'loading' ? loadingText || 'Loading the speech model…' : 'Opening the microphone…'}</>
}

export default function DictationButton({ target, projectId, onChange, global, className, style, secret, tabIndex, 'data-tour': tour, editable, onInsertText }: Props) {
  const [phase, setPhaseState] = useState<Phase>('idle')
  const [partial, setPartial] = useState('')
  const [hint, setHint] = useState<Hint | null>(null)
  const [loadShare, setLoadShare] = useState<number | null>(null) // the loading note's bar (0–1), null: not said yet
  const [startedAt, setStartedAt] = useState(0)
  const [speaking, setSpeaking] = useState(false)
  const mic = listen.useMicState()
  const warm = listen.useWarmState()
  const [me] = useState(() => ++owners)
  const stopRef = useRef<() => void>(() => {})

  const handle = useRef<{ stop(): void; cancel(): void } | null>(null)
  const phaseRef = useRef<Phase>('idle')
  const vocabulary = useRef<string[]>([])
  const session = useRef(0) // bumped per recording, so a stale one is ignored
  const setPhase = (p: Phase) => {
    phaseRef.current = p
    setPhaseState(p)
  }

  const show = (text: string, tone: Hint['tone'] = 'info') => setHint({ text, tone })

  // Type the words into the box: replace the selection, or insert at the caret.
  const insert = (text: string) => {
    if (onInsertText) {
      const words = text.trim()
      if (!words) return show(DIDNT_CATCH)
      return onInsertText(words)
    }
    const el = target.current
    if (!el) return
    const from = el.selectionStart ?? el.value.length
    const to = el.selectionEnd ?? el.value.length
    const ins = secret ? insertSecret(el.value, from, to, text) : insertDictation(el.value, from, to, text, vocabulary.current)
    if (!ins) return show(DIDNT_CATCH)
    el.focus()
    select(el, ins.start, ins.end)
    // As if typed: the box's own onChange runs, and Ctrl+Z undoes it.
    let typed = false
    try {
      typed = document.execCommand('insertText', false, ins.insert)
    } catch {
      typed = false
    }
    if (!typed || el.value !== ins.value) {
      if (onChange) onChange(ins.value)
      else setFieldValue(el, ins.value)
      requestAnimationFrame(() => target.current && select(target.current, ins.caret, ins.caret))
    }
  }

  const start = async (pressAt = performance.now()) => {
    if (phaseRef.current !== 'idle') return
    const mine = ++session.current
    setHint(null)
    setPartial('')
    setPhase('starting')
    // Another box listening: it finishes (into its own box), then the mic is ours.
    const before = slot.take(me, () => stopRef.current())
    if (before) {
      before()
      const free = await whenReady(() => !listen.isDictating(), listen.subscribeMic, HANDOVER_MS)
      if (mine !== session.current) return
      if (!free) {
        setPhase('idle')
        return show('The other box is still finishing. Try again in a moment.')
      }
    }
    try {
      // Read ahead (the usual case): at once; then read again for the next press.
      const known = pressContext
      const { state, models, glossaries } = known ?? (await readPressContext())
      if (known) setTimeout(() => void readPressContext().catch(() => {}), 1500)
      const contextAt = performance.now()
      if (mine !== session.current) return
      const voice = voiceSettings(state.settings)
      if (!models[voice.model]?.ready && known) {
        // Kept from before the download finished: look again.
        pressContext = null
        setPhase('idle')
        return start(pressAt)
      }
      // Not ready: still loading or repairing (a calm note with its bar, nothing else; click again
      // once it's gone), or it failed (the red note with Try again). src/shared/speechReadiness.ts
      const outcome = micPressOutcome(speechReadiness(models[voice.model]), models[voice.model])
      if (outcome.kind === 'loading-note') {
        setPhase('idle')
        setLoadShare(loadingFraction(models[voice.model]))
        return setHint({ text: outcome.text, tone: 'info', loadingModel: voice.model })
      }
      if (outcome.kind === 'failed-note') {
        setPhase('idle')
        return setHint({ text: outcome.text, tone: 'error', retryModel: voice.model })
      }
      const blocked = listen.dictationBlocked()
      if (blocked) {
        setPhase('idle')
        return show(blocked)
      }
      // A field outside a project's own panels (Settings…): the project on screen.
      const pid = projectId ?? state.selectedProjectId ?? ''
      const current = state.projects.find((p) => p.id === pid)?.name
      const names = state.projects.map((p) => p.name)
      const terms = ((glossaries as Record<string, { term: string }[]>)[pid] ?? []).map((g) => g.term)
      vocabulary.current = [...names, ...terms]
      handle.current = listen.dictate({
        model: voice.model,
        micId: voice.micId,
        voice,
        pressAt,
        contextAt,
        prompt: dictationPrompt(names, terms, current),
        onEvent: (e) => {
          if (mine !== session.current) return
          switch (e.type) {
            case 'notice':
              show(e.message)
              return
            case 'recording':
              setStartedAt(Date.now())
              setPhase('recording')
              return
            case 'speech':
              setSpeaking(e.speaking)
              return
            case 'partial':
              if (!secret) setPartial(e.text)
              return
            case 'finishing':
              setPhase('transcribing')
              return
            case 'result':
            case 'empty':
            case 'cancelled':
            case 'error':
              handle.current = null
              setPhase('idle')
              setSpeaking(false)
              setPartial('')
              if (e.type === 'result') {
                insert(e.text)
                if (e.ended === 'limit') show('Stopped at the 60 second limit.')
              } else if (e.type === 'empty') show(DIDNT_CATCH)
              else if (e.type === 'error')
                show(e.message, 'error')
              return
          }
        }
      })
    } catch (e) {
      if (mine !== session.current) return
      setPhase('idle')
      show(errorText(e), 'error')
    }
  }

  const stop = () => {
    if (phaseRef.current === 'recording') handle.current?.stop()
    else if (phaseRef.current === 'starting') cancel()
  }

  const cancel = () => {
    if (phaseRef.current === 'idle') return
    if (handle.current) handle.current.cancel()
    else {
      session.current++
      setPhase('idle')
    }
  }

  // pressAt: the click's or shortcut's own time (the same clock as performance.now()).
  const toggle = (pressAt?: number) => {
    if (phaseRef.current === 'idle') void start(pressAt)
    else if (phaseRef.current === 'recording') stop()
    else if (phaseRef.current === 'starting') cancel()
  }
  const toggleRef = useRef(toggle)
  toggleRef.current = toggle
  const cancelRef = useRef(cancel)
  cancelRef.current = cancel
  stopRef.current = stop

  // Read ahead what a press needs, once for the window.
  useEffect(() => {
    if (!pressContext) void readPressContext().catch(() => {})
  }, [])

  // "Listening" drawn: the start's last timing mark (after this frame's paint).
  useEffect(() => {
    if (phase !== 'recording') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => listen.markListeningShown(), 0)
    })
    return () => {
      cancelAnimationFrame(frame)
      if (timer) clearTimeout(timer)
    }
  }, [phase])

  // Done (or never started): free the slot for the next mic.
  useEffect(() => {
    if (phase === 'idle') slot.release(me)
  }, [phase, me])
  useEffect(() => () => slot.release(me), [me])

  // Ctrl+Shift+Space: the focused message box's button, or (with `global`)
  // the main composer's when no other message box has the focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'Space') || e.repeat) return
      const t = e.target as HTMLElement | null
      const mineFocused = t === target.current || (!!t && !!editable?.current?.contains(t))
      const otherBox = !!t?.closest?.('[data-dictation]') && !mineFocused
      if (!mineFocused && (!global || otherBox || document.querySelector('.modal-backdrop'))) return
      e.preventDefault()
      toggleRef.current(e.timeStamp)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [global])

  // Esc cancels, without inserting anything.
  useEffect(() => {
    if (phase === 'idle') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [phase])

  // Hints fade after a moment; the "still loading" note instead stays until loading is over, and the
  // failure note with Try again stays a little longer.
  useEffect(() => {
    if (!hint || hint.loadingModel) return
    const id = setTimeout(() => setHint(null), hint.retryModel ? FAILED_NOTE_MS : hint.tone === 'error' ? 7000 : 3500)
    return () => clearTimeout(id)
  }, [hint])

  // Try again: load (or repair) the voice files once more; the note follows it from the start.
  const retry = (model: VoiceModelId) => {
    pressContext = null
    setLoadShare(null)
    setHint({ text: VOICE_LOADING_NOTE, tone: 'info', loadingModel: model })
    void api.voiceDownload(model).catch((e) => setHint({ text: errorText(e), tone: 'error', retryModel: model }))
  }

  // The "still loading" note follows the model's real status: its words and bar move with it, and the
  // note goes once loading is over (nothing starts by itself: the owner clicks again; the press context
  // is read again then, so that click sees it ready). A failure, or a minute with nothing moving, turns
  // it into the red note with Try again (src/shared/speechReadiness.ts followLoad).
  const loadingModel = hint?.loadingModel
  useEffect(() => {
    if (!loadingModel) return
    let alive = true
    let latest: VoiceModelStatus | undefined
    let key = ''
    let changedAt = Date.now()
    const judge = () => {
      if (!alive || !latest) return
      const note = followLoad(latest, Date.now() - changedAt)
      if (note?.kind === 'loading') {
        setLoadShare(note.share)
        return setHint((h) => (h?.loadingModel === loadingModel && h.text !== note.text ? { ...h, text: note.text } : h))
      }
      alive = false // ready or failed: this note is done following
      setHint((h) => (h?.loadingModel !== loadingModel ? h : note ? { text: note.text, tone: 'error', retryModel: loadingModel } : null))
      pressContext = null
      void readPressContext().catch(() => {})
    }
    const follow = (s: VoiceModelStatus | undefined) => {
      if (!alive || !s || s.model !== loadingModel) return
      const next = loadProgressKey(s)
      if (next !== key) {
        key = next
        changedAt = Date.now()
      }
      latest = s
      judge()
    }
    const off = api.onVoiceModelStatus(follow)
    // No word for a while: the clock still runs, so a stall shows as a failure.
    const tick = setInterval(judge, STALL_CHECK_MS)
    // It may have finished between the press and now: look once.
    void api
      .voiceModels()
      .then((m) => follow(m[loadingModel]))
      .catch(() => {})
    return () => {
      alive = false
      clearInterval(tick)
      off()
    }
  }, [loadingModel])

  // Another project (same box) or the box going away: drop the recording.
  useEffect(
    () => () => {
      handle.current?.cancel()
      handle.current = null
      session.current++
      setPhase('idle')
      setSpeaking(false)
      setPartial('')
    },
    [projectId]
  )

  // EVANI AI mid-command waits; another box dictating doesn't: a click here finishes that one.
  const busyElsewhere = phase === 'idle' && mic.tessBusy
  // The background warm-up (idle only): greyed while it runs; a note if it didn't finish.
  const readiness = phase !== 'idle' || busyElsewhere || mic.dictating ? '' : warm.state === 'warming' ? 'warming' : warm.state === 'failed' ? 'not-warm' : ''
  const title =
    phase === 'recording'
      ? `Listening: click or ${DICTATE_SHORTCUT} to finish (it also stops when you pause). Esc cancels.`
      : phase === 'transcribing'
        ? 'Turning your words into text…'
        : phase === 'starting'
          ? 'Getting ready… (Esc cancels)'
          : mic.tessBusy
            ? 'EVANI AI is listening to a command. Dictation is available again when it’s done.'
            : mic.dictating
              ? `Dictating into another box: click (or ${DICTATE_SHORTCUT}) to finish that one and dictate here instead.`
              : readiness === 'warming'
                ? `Getting dictation ready… (the speech model loads once when Evani.App opens). You can click now: it starts as soon as it's ready.`
                : readiness === 'not-warm'
                  ? `Dictation couldn't get ready in the background${warm.error ? ` (${warm.error})` : ''}. Click (or ${DICTATE_SHORTCUT}) and it loads now, then starts.`
                  : `Dictate (${DICTATE_SHORTCUT}): talk, and your words are typed at the cursor. Nothing is sent. Speech is recognised on this computer; no audio leaves it.`

  const bubble = phase === 'starting' ? <Preparing /> : dictationBubble(phase, { partial, speaking, secret, hint: hint?.text })

  return (
    // The title is here too: a disabled button may not show its own.
    <span className={`dictate${className ? ` ${className}` : ''}`} style={style} data-tour={tour} title={busyElsewhere ? title : undefined}>
      <button
        type="button"
        tabIndex={tabIndex}
        className={`icon-button dictate-button ${phase}${speaking ? ' speaking' : ''}${readiness ? ` ${readiness}` : ''}`}
        data-ready={readiness || undefined}
        title={title}
        aria-label={phase === 'recording' ? 'Stop dictating' : 'Dictate'}
        aria-pressed={phase === 'recording'}
        disabled={busyElsewhere}
        // Keep the caret (and any selection) in the message box.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => toggle(e.timeStamp)}
      >
        {phase === 'transcribing' || phase === 'starting' ? (
          <span className="dictate-spinner" aria-hidden="true" />
        ) : (
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" fill="currentColor" />
            <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
          </svg>
        )}
      </button>
      {phase === 'recording' && <LiveMeter speaking={speaking} startedAt={startedAt} />}
      {bubble && (
        <span
          className={`dictate-bubble${hint && phase === 'idle' ? ` ${hint.tone}` : ''}${phase === 'idle' && hint?.retryModel ? ' actionable' : ''}`}
          role="status"
          aria-live="polite"
          data-voice-note={phase !== 'idle' ? undefined : hint?.loadingModel ? 'loading' : hint?.retryModel ? 'failed' : undefined}
        >
          {bubble}
          {phase === 'idle' && hint?.retryModel && (
            <button type="button" className="dictate-retry" onMouseDown={(e) => e.preventDefault()} onClick={() => retry(hint.retryModel!)}>
              {VOICE_RETRY}
            </button>
          )}
          {phase === 'idle' && hint?.loadingModel && (
            <span className={`dictate-load${loadShare === null ? ' unknown' : ''}`} aria-hidden="true">
              <span style={loadShare === null ? undefined : { width: `${Math.round(loadShare * 100)}%` }} />
            </span>
          )}
        </span>
      )}
    </span>
  )
}
