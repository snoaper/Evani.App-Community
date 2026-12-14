// The Motion tab (every project, after Evani.dev): a short motion graphic built live as code by
// Motion AI (or a thread you pick), shown here as it changes, with its sound, its history of
// checkpoints, its code (read-only) and its exports. Main side: src/main/motion*.ts; shapes:
// src/shared/motion.ts; the shared design: .evani/tmp/motion/DESIGN.md.
//
// Preview: the stage page (its own 127.0.0.1 origin, sandboxed) at the motion's own size, scaled to
// fit and letterboxed on its background. A new version loads behind the one on screen and takes its
// place once it's ready and showing the same moment, so the playhead survives code edits; a version
// that fails keeps the last good picture, with the problem over it in plain words.
//
// Sound: nothing plays until you press Play. Play starts the picture at once on wall-clock time
// (shared/motionPlayClock.ts), one whole frame at a time; the sound (motion/audioMix.ts) is mixed
// meanwhile and joins at the picture's moment, and the picture then follows the sound's clock. Sound
// that can't start never holds the picture back (the note by the time says why it is silent).
// Pause, leaving the tab or closing it stops the sound.

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { AgentRun, Project } from '../../../shared/types'
import {
  MOTION_FORMATS,
  MOTION_JOB_WORD,
  MOTION_LIMIT_TEXT,
  MOTION_MAX_WORKING,
  bytesLabel,
  formatLabel,
  jobLabel,
  motionJobs,
  motionMixKey,
  motionTitleFromBrief,
  stageSrc,
  type MotionAgentMark,
  type MotionCurrent,
  type MotionFileResult,
  type MotionFormat,
  type MotionHistoryEntry,
  type MotionJobState,
  type MotionManifest,
  type MotionOpening,
  type MotionStageReport,
  type MotionSummary,
  type MotionView
} from '../../../shared/motion'
import { motionBriefMessage, parseDuration } from '../../../shared/motionDuration'
import { parseAudioClips } from '../../../shared/motionAudio'
import { frameCount, snapToFrame } from '../../../shared/motionTime'
import { createPlayClock, framesOnTime, playStuck, type PlayClock } from '../../../shared/motionPlayClock'
import { clipBlocks, createSeekQueue, lastFrameTime, promptTicks, rulerTicks, spokenTime, stepFrame, timeReadout, timeToFrac, xToFrameTime, type SeekQueue } from '../motion/timeline'
import { connectStage, sharePreview, type StageClient } from '../motion/stageClient'
import { buildBed, buildMix, createMixPlayer, type MixSlot, type MotionMix } from '../motion/audioMix'
import { createSongLive, STOPPED, type SongLive } from '../motion/songLive'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import MotionMusic from './MotionMusic'
import MotionDucking from './MotionDucking'
import MotionSongEditor, { type DeckLink } from './MotionSong'
import { useImageAttach } from '../useImageAttach'
import { AttachError, DropHint, ImagePickButton, ImageThumbs } from './ImageAttach'
import '../browser.css'
import '../evaniDev.css'
import '../motion.css'

type SideTab = 'jobs' | 'history' | 'code' | 'exports' | 'chat'
const SIDE_TABS: { id: SideTab; label: string }[] = [
  { id: 'jobs', label: 'Jobs' },
  { id: 'history', label: 'History' },
  { id: 'code', label: 'Code' },
  { id: 'exports', label: 'Exports' },
  { id: 'chat', label: 'Chat' }
]

// Each other motion's own Motion AI, by its name: working (amber, pulsing), finished with something
// new (green), asking you something (blue), stopped with a problem (red). Next to New a dot per
// motion, its words on hover, a click opens it; the Jobs list says the same in words.
const AGENT_WORD: Record<MotionAgentMark['status'], string> = { working: 'Working', done: 'Finished', ask: 'Asked you something', error: 'Stopped' }

function AgentDots({ motions, agents, current, onOpen }: { motions: { slug: string; title: string }[]; agents: Record<string, MotionAgentMark>; current: string; onOpen: (slug: string) => void }) {
  const list = motions.filter((m) => m.slug !== current && agents[m.slug])
  if (!list.length) return null
  return (
    <span className="motion-agents" role="list" aria-label="Other motions’ Motion AI" data-test="motion-agents">
      {list.map((m) => {
        const a = agents[m.slug]
        const tip = `${m.title}: ${a.text}`
        return (
          <button key={m.slug} role="listitem" className={`motion-agent ${a.status}`} title={tip} aria-label={`${AGENT_WORD[a.status]}: ${tip}. Open it.`} onClick={() => onOpen(m.slug)} data-test="motion-agent" data-slug={m.slug} data-status={a.status}>
            <span className="motion-agent-dot" aria-hidden="true" />
            <span className="ellipsis">{m.title}</span>
          </button>
        )
      })}
    </span>
  )
}

// The Jobs list (the owner: "add past jobs on the right hand side and ability to archive also";
// it replaced the motion drop-down by New): every motion made here, newest change first, with how
// it stands. Click one to open it; Archive takes it out of the list (nothing is deleted) and
// "Show archived" lists those, each with Restore.
const JOB_BADGE: Record<MotionJobState, string> = { new: 'pending', worked: 'good', failed: 'broken', exported: 'exported' }

function JobsList({
  motions,
  current,
  agents,
  currentBusy,
  busy,
  onOpen,
  onArchive
}: {
  motions: MotionSummary[]
  current: string | null
  agents: Record<string, MotionAgentMark>
  currentBusy: boolean
  busy: boolean
  onOpen: (slug: string) => void
  onArchive: (slug: string, archived: boolean) => void
}) {
  const [showArchived, setShowArchived] = useState(false)
  const list = motionJobs(motions, showArchived)
  const archivedCount = motions.filter((m) => m.archivedAt).length
  return (
    <div className="motion-jobs-wrap" data-test="motion-jobs-panel">
      <div className="motion-jobs-bar">
        <span className="muted small">{showArchived ? 'Archived jobs' : 'Your motions, newest first'}</span>
        <span className="spacer" />
        {(archivedCount > 0 || showArchived) && (
          <label className="muted small motion-jobs-toggle">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} data-test="motion-jobs-archived" />
            Show archived{archivedCount ? ` (${archivedCount})` : ''}
          </label>
        )}
      </div>
      {list.length === 0 ? (
        <p className="muted small" data-test="motion-jobs-empty">
          {showArchived ? 'Nothing is archived.' : motions.length ? 'Every job is archived. Tick Show archived to bring one back.' : 'No jobs yet: start one with New.'}
        </p>
      ) : (
        <ul className="motion-history motion-jobs" data-test="motion-jobs">
          {list.map((m) => {
            const here = m.slug === current
            const a = here ? (currentBusy ? { status: 'working' as const, text: 'Motion AI is working on it' } : undefined) : agents[m.slug]
            const state = m.state ?? 'new'
            return (
              <li
                key={m.slug}
                className={here ? 'motion-entry motion-job head' : 'motion-entry motion-job'}
                data-test="motion-job"
                data-slug={m.slug}
                data-state={state}
                data-current={here ? '1' : undefined}
                data-agent={a?.status}
                data-archived={m.archivedAt ? '1' : undefined}
              >
                <div className="motion-entry-top">
                  {!here && !m.archivedAt ? (
                    <button className="text-button motion-job-title ellipsis" disabled={busy} onClick={() => onOpen(m.slug)} title={`Open ${m.title}`} data-test="motion-job-open-title">
                      {m.title}
                    </button>
                  ) : (
                    <b className="ellipsis" title={m.title}>
                      {m.title}
                    </b>
                  )}
                  <span className={`motion-badge ${JOB_BADGE[state]}`}>{MOTION_JOB_WORD[state]}</span>
                  <span className="spacer" />
                  <span className="muted small" title={`Last changed ${new Date(m.updatedAt).toLocaleString()}`}>
                    {dayClock(m.updatedAt)}
                  </span>
                </div>
                <div className="muted small">
                  {seconds(m.duration)} long
                  {m.archivedAt ? ` · archived ${dayClock(m.archivedAt)}` : ''}
                </div>
                {a && (
                  <div className={`motion-job-agent small ${a.status}`} title={a.text}>
                    <span className="motion-agent-dot" aria-hidden="true" /> {AGENT_WORD[a.status]}
                  </div>
                )}
                <div className="motion-entry-actions">
                  {m.archivedAt ? (
                    <button className="text-button small" disabled={busy} onClick={() => onArchive(m.slug, false)} aria-label={`Restore ${m.title}`} data-test="motion-job-restore">
                      Restore
                    </button>
                  ) : (
                    <>
                      {here ? (
                        <span className="motion-head-mark small">Showing now</span>
                      ) : (
                        <button className="text-button small" disabled={busy} onClick={() => onOpen(m.slug)} aria-label={`Open ${m.title}`} data-test="motion-open">
                          Open
                        </button>
                      )}
                      <button
                        className="text-button small"
                        disabled={busy}
                        onClick={() => onArchive(m.slug, true)}
                        aria-label={`Archive ${m.title}`}
                        title="Take it out of this list. Nothing is deleted: Show archived brings it back."
                        data-test="motion-job-archive"
                      >
                        Archive
                      </button>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// One stage page in the preview: the version it shows and the client that talks to it.
interface Frame {
  key: string // `${slug}@${version}`
  slug: string
  version: number
  manifest: MotionManifest
  iframe: HTMLIFrameElement
  client: StageClient
  unshare?: () => void
}

interface StageStatus {
  key: string
  state: 'loading' | 'ready' | 'error'
  message?: string
  where?: string
}

const WHERE: Record<string, string> = {
  load: 'while loading',
  seek: 'while drawing a moment',
  capture: 'while taking a picture',
  sound: 'while making a sound'
}

const STATE_WORD: Record<MotionHistoryEntry['state'], string> = { good: 'Worked', broken: 'Broken', pending: 'Checking' }

const WAVE_H = 34
const ROW_H = 18
const MAX_ROWS = 4
const MAX_CODE_LINES = 5000
// A mix is made for the waveform lane on its own only for short motions (a long one waits for Play).
const AUTO_MIX_SECONDS = 60

const keyOf = (c: Pick<MotionCurrent, 'stageUrl' | 'version'>): string => motionMixKey(c.stageUrl, c.version)
const inTextBox = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dayClock = (ms: number): string => {
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString() ? clock(ms) : d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}
const seconds = (s: number): string => `${Number.isInteger(s) ? s : s.toFixed(1)}s`
const fileName = (rel: string): string => rel.split('/').pop() || rel
// "Opening the motion… 42% (12 of 37 files)" while main takes its first look at a large motion.
const openingText = (o: MotionOpening): string => {
  const pct = o.total > 0 ? Math.min(99, Math.floor((o.done / o.total) * 100)) : 0
  return o.files > 0 ? `Opening the motion… ${pct}% (${o.filesDone} of ${o.files} files)` : 'Opening the motion…'
}

// The live decks get this long to start (their worker and the audio output) before Play gives up.
const DECKS_START_MS = 10_000

export default function MotionPanel({ project, visible }: { project: Project; visible: boolean }) {
  const pid = project.id
  const [view, setView] = useState<MotionView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState('')
  const [newModel, setNewModel] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [creating, setCreating] = useState(false)
  const [newDuration, setNewDuration] = useState('') // the Duration box, as typed (m:ss)
  const [durationTouched, setDurationTouched] = useState(false)
  const newLength = parseDuration(newDuration)
  const [text, setText] = useState('')
  const [chip, setChip] = useState(false)
  const [side, setSide] = useState<SideTab>('jobs')
  const [runs, setRuns] = useState<{ id: string; task: string }[]>([])
  const [codeFrom, setCodeFrom] = useState<{ entryId: number; files: string[]; label: string } | null>(null)
  const [codePick, setCodePick] = useState<{ rel: string; entryId: number | null } | null>(null)
  const [code, setCode] = useState<MotionFileResult | null>(null)

  const current = view?.current ?? null
  // Pictures for the composer (paste, drop, the + picker): the same box behaviour and limits as the
  // main chat. Each motion keeps its own pictures, so they go to that motion's AI only.
  const attach = useImageAttach({ scope: `${pid}:${current?.slug ?? ''}` })
  const manifest = current?.manifest ?? null
  const duration = manifest?.duration ?? 1
  const fps = manifest?.fps ?? 30

  // ---- Data: the view, and the project's running threads (for "Talking to") ----

  useEffect(() => {
    let on = true
    api.motionView(pid).then(
      (v) => on && setView(v),
      (e) => on && setLoadError(errorText(e))
    )
    const off = api.onMotionUpdate((v) => {
      if (v.projectId === pid) setView(v)
    })
    return () => {
      on = false
      off()
    }
  }, [pid])

  useEffect(() => {
    let on = true
    let last = ''
    const take = (list: AgentRun[]) => {
      const live = list.filter((r) => !r.endedAt && !r.resolved).slice(0, 20).map((r) => ({ id: r.id, task: r.task }))
      const sig = JSON.stringify(live)
      if (sig === last) return // the activity updates often; only a changed list redraws
      last = sig
      setRuns(live)
    }
    api.getActivity(pid).then((a) => on && take(a?.runs ?? []), () => {})
    const off = api.onActivity((id, a) => {
      if (id === pid) take(a?.runs ?? [])
    })
    return () => {
      on = false
      off()
    }
  }, [pid])

  // ---- The playhead ----

  const [playhead, setPlayheadState] = useState(0)
  const playheadRef = useRef(0)
  const setPlayhead = (t: number) => {
    playheadRef.current = t
    setPlayheadState(t)
  }

  // ---- The preview's stage pages ----

  const boxRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const boxSize = useRef({ w: 0, h: 0 })
  const frontRef = useRef<Frame | null>(null)
  const backRef = useRef<Frame | null>(null)
  const [frontKey, setFrontKey] = useState('')
  const [status, setStatus] = useState<StageStatus>({ key: '', state: 'loading' })
  const queueRef = useRef<SeekQueue | null>(null)
  // When the page was last asked to show a moment (the pill's "on time" measure while playing).
  const seekAt = useRef(0)
  if (!queueRef.current)
    queueRef.current = createSeekQueue((t) => {
      seekAt.current = performance.now()
      return frontRef.current?.client.seek(t)
    })
  const queue = queueRef.current
  const pidRef = useRef(pid)
  pidRef.current = pid

  const place = (f: Frame) => {
    const { w, h } = boxSize.current
    const mw = f.manifest.width
    const mh = f.manifest.height
    const s = w > 0 && h > 0 ? Math.min(w / mw, h / mh) : 0.0001
    const st = f.iframe.style
    st.width = `${mw}px`
    st.height = `${mh}px`
    st.transform = `scale(${s})`
    st.left = `${Math.round((w - mw * s) / 2)}px`
    st.top = `${Math.round((h - mh * s) / 2)}px`
  }

  const dispose = (f: Frame | null) => {
    if (!f) return
    f.unshare?.()
    f.client.dispose()
    f.iframe.remove()
  }

  const disposeAll = () => {
    dispose(backRef.current)
    dispose(frontRef.current)
    backRef.current = null
    frontRef.current = null
    queue.clear()
    setFrontKey('')
  }

  const promote = (f: Frame) => {
    const old = frontRef.current
    frontRef.current = f
    if (backRef.current === f) backRef.current = null
    f.iframe.classList.remove('back')
    f.iframe.dataset.front = '1'
    if (old && old !== f) dispose(old)
    queue.clear()
    setFrontKey(f.key)
  }

  const report = (f: Frame, r: MotionStageReport) => {
    // With its slug: a page of the motion just left never marks the next one's checkpoints.
    void api.motionStage(pidRef.current, r, f.slug).catch(() => {})
    if (r.type === 'error') setStatus({ key: f.key, state: 'error', message: r.message || 'The scene stopped with an error.', where: r.where })
  }

  const loadFrame = (c: MotionCurrent) => {
    const host = hostRef.current
    if (!host) return
    const key = keyOf(c)
    const iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin')
    // The panel plays the sound itself (on Play); the page never does.
    iframe.setAttribute('allow', "autoplay 'none'")
    iframe.title = `${c.title}, preview`
    iframe.tabIndex = -1
    iframe.className = 'motion-frame back'
    iframe.dataset.test = 'motion-frame'
    iframe.dataset.version = String(c.version)
    const f: Frame = { key, slug: c.slug, version: c.version, manifest: c.manifest, iframe, client: null as unknown as StageClient }
    // Listen before the page can say it's ready.
    f.client = connectStage(iframe, { version: c.version, onReport: (r) => report(f, r) })
    iframe.src = stageSrc(c)
    // Main's hidden check of this version waits for this page instead of loading it again.
    f.unshare = sharePreview(iframe.src, f.client)
    host.appendChild(iframe)
    place(f)
    backRef.current = f
    setStatus({ key, state: 'loading' })
    f.client.ready.then(
      async () => {
        if (backRef.current !== f) return
        // Show the same moment as before the change, then swap it in.
        try {
          await f.client.seek(playheadRef.current)
        } catch {
          // a seek error is reported by the page itself
        }
        if (backRef.current !== f) return
        promote(f)
        setStatus((s) => (s.key === key && s.state === 'error' ? s : { key, state: 'ready' }))
        warmMix(f)
      },
      (e: Error) => {
        if (backRef.current !== f) return
        setStatus((s) => (s.key === key && s.state === 'error' ? s : { key, state: 'error', message: e.message, where: 'load' }))
        // Keep the last good picture; with none, show this page (the problem sits over it).
        if (frontRef.current) {
          backRef.current = null
          dispose(f)
        } else promote(f)
      }
    )
  }

  // A new version (or another motion): load it behind the picture on screen.
  const curKey = current ? keyOf(current) : ''
  useEffect(() => {
    if (!current) {
      pause()
      disposeAll()
      return
    }
    const key = keyOf(current)
    if (frontRef.current?.key === key || backRef.current?.key === key) return
    if ((frontRef.current && frontRef.current.slug !== current.slug) || (backRef.current && backRef.current.slug !== current.slug)) {
      // Another motion: nothing of the last one carries over.
      pause()
      disposeAll()
      setPlayhead(0)
      setMix(null)
      setChip(false)
      setCodeFrom(null)
      setCodePick(null)
      setCode(null)
    }
    // Main still takes its first look at the files (a large motion): the page loads once that's done,
    // so the version it shows is the one that stays (and nothing heavy starts meanwhile).
    if (current.opening) return
    dispose(backRef.current)
    backRef.current = null
    loadFrame(current)
    // loadFrame reads the current view; it runs once per version
  }, [curKey, current?.stageUrl, !!current?.opening])

  // The preview box's size: every page is scaled to fit it.
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const ro = new ResizeObserver(() => {
      boxSize.current = { w: box.clientWidth, h: box.clientHeight }
      if (frontRef.current) place(frontRef.current)
      if (backRef.current) place(backRef.current)
    })
    ro.observe(box)
    return () => ro.disconnect()
  }, [!!current])

  // ---- Sound and playing ----

  const [mix, setMix] = useState<MotionMix | null>(null)
  const [soundNote, setSoundNote] = useState('')
  const playerRef = useRef<ReturnType<typeof createMixPlayer> | null>(null)
  const playToken = useRef(0)
  const raf = useRef(0)
  const [playing, setPlaying] = useState(false)
  // The live decks getting ready before play (the button says "Starting…", not Pause).
  const [starting, setStarting] = useState(false)
  // While playing: when the playhead last moved (the button's honesty check) and whether the page
  // shows its moments on time (the pill).
  const moved = useRef(0)
  const [health, setHealth] = useState<'fine' | 'slow'>('fine')
  // Evani.motion Audio's live decks: while set, Play plays this song live (the Music editor's
  // "Play live" or "Record take") and the timeline follows the live engine's clock.
  const liveRef = useRef<SongLive | null>(null)
  const deckRef = useRef<{ songId: string; record: boolean; slug: string } | null>(null)
  const [deckOn, setDeckOn] = useState<{ songId: string; record: boolean; ready?: boolean } | null>(null)

  // The waveform lane, for a short motion with sound, without waiting for Play (no sound plays).
  // The sound waits for a place in the computer queue (a long motion's takes seconds of a core),
  // and the note by the time says so meanwhile.
  const soundSlot = (title: string, on: () => boolean): MixSlot => async () => {
    if (on()) setSoundNote('Preparing the sound…')
    const slow = setTimeout(() => on() && setSoundNote('Waiting for a free place in the computer queue to make the sound…'), 600)
    let r: Awaited<ReturnType<typeof api.motionSoundBegin>>
    try {
      r = await api.motionSoundBegin(pidRef.current, title)
    } finally {
      clearTimeout(slow)
    }
    if (!r.ok) throw new Error(r.error)
    if (on()) setSoundNote('Making the sound…')
    return () => void api.motionSoundEnd(r.jobId).catch(() => {})
  }

  function warmMix(f: Frame) {
    const clips = parseAudioClips(f.manifest.audio).clips
    if (!clips.length) {
      setMix(null)
      setSoundNote('')
      return
    }
    if (f.manifest.duration > AUTO_MIX_SECONDS) return
    buildMix(f.key, f.manifest, f.client, false, soundSlot(f.manifest.title, () => frontRef.current === f)).then(
      (m) => {
        if (frontRef.current !== f) return
        setMix(m)
        setSoundNote(m.problems.join(' '))
      },
      (e) => frontRef.current === f && setSoundNote(`The sound couldn’t be made: ${errorText(e)}`)
    )
  }

  function pause() {
    playToken.current++
    cancelAnimationFrame(raf.current)
    playerRef.current?.stop()
    setPlaying(false)
    setStarting(false)
    const d = deckRef.current
    deckRef.current = null
    setDeckOn(null)
    const live = liveRef.current
    if (!d || !live) return
    // Leaving live play: a recorded take is saved on the song's clip (the next version plays it).
    void live.stop().then(
      async (take) => {
        if (!d.record || !take) return
        if (!take.length) return setSoundNote('No moves were made, so no take was saved.')
        const r = await api.motionSong(pidRef.current, d.slug, { action: 'take', id: d.songId, take })
        if (r.ok) setSoundNote(r.message)
        else setError(r.error)
      },
      (e) => setError(errorText(e))
    )
  }

  // Play (see shared/motionPlayClock.ts): the picture plays at once on wall-clock time from the
  // playhead, and the sound joins it when it is ready (joinSound), never holding the picture back.
  // Only the live decks start first: their song must begin exactly at the playhead (a take is
  // recorded from there), so the button says "Starting…" until they run, never Pause.
  async function play() {
    const f = frontRef.current
    if (!f) return
    const token = ++playToken.current
    const on = () => token === playToken.current && frontRef.current === f
    const m = f.manifest
    const end = lastFrameTime(m.duration, m.fps)
    const from = playheadRef.current >= end ? 0 : playheadRef.current
    setPlaying(true)
    const d = deckRef.current
    if (d) {
      setStarting(true)
      const live = await startDecks(f, d, from, on)
      if (!on()) return
      setStarting(false)
      if (!live) return
      if (live === 'plain') {
        // That song isn't in this version: plain Play.
        deckRef.current = null
        setDeckOn(null)
        const clock = createPlayClock(from, performance.now())
        runPicture(f, token, clock, from)
        void joinSound(f, clock, on)
        return
      }
      const clock = createPlayClock(from, performance.now())
      clock.follow(() => live.now(), performance.now(), () => {
        if (!on()) return
        setSoundNote('The decks stopped: this computer’s sound output stopped running.')
        pause()
      })
      runPicture(f, token, clock, from)
      return
    }
    const clock = createPlayClock(from, performance.now())
    runPicture(f, token, clock, from)
    void joinSound(f, clock, on)
  }

  // The playhead's loop: one whole frame at a time, from the play clock.
  function runPicture(f: Frame, token: number, clock: PlayClock, from: number) {
    const m = f.manifest
    const end = lastFrameTime(m.duration, m.fps)
    const frames = frameCount(m.duration, m.fps)
    const t0 = performance.now()
    let lastT = from
    moved.current = t0
    setHealth('fine')
    setPlayhead(from)
    queue.want(from)
    const tick = () => {
      if (token !== playToken.current) return
      const w = performance.now()
      const now = clock.time(w)
      if (now > lastT) {
        lastT = now
        moved.current = w
      }
      if (now >= end + 1 / m.fps) {
        pause()
        setPlayhead(end)
        queue.want(end)
        return
      }
      const t = snapToFrame(Math.min(now, end), m.fps, frames)
      if (t !== playheadRef.current) {
        setPlayhead(t)
        // Skipped while a seek is still going: the picture catches up on the next frame.
        if (!queue.busy()) queue.want(t)
      }
      raf.current = requestAnimationFrame(tick)
    }
    raf.current = requestAnimationFrame(tick)
  }

  // The sound, made (or taken from the cache) while the picture already plays, then started at the
  // picture's moment; from then the picture follows the sound's clock.
  async function joinSound(f: Frame, clock: PlayClock, on: () => boolean) {
    const m = f.manifest
    // No sound in this motion: nothing to make or wait for (Play used to wait for a place in the
    // computer queue to mix two minutes of silence, with the button already on Pause).
    if (!parseAudioClips(m.audio).clips.length) {
      setSoundNote('')
      return
    }
    let sound: MotionMix
    try {
      sound = await buildMix(f.key, m, f.client, false, soundSlot(m.title, on))
    } catch (e) {
      if (on()) setSoundNote(`Playing without sound: ${errorText(e)}`)
      return
    }
    if (frontRef.current === f) setMix(sound)
    if (!on()) return
    setSoundNote(sound.problems.join(' '))
    if (sound.silent) return
    const mp = (playerRef.current ??= createMixPlayer())
    try {
      await mp.prepare(sound)
    } catch {
      // play() copies it in one go instead
    }
    if (!on()) return
    if (!(await mp.wake())) {
      if (on()) setSoundNote('Playing without sound: this computer’s sound output didn’t start.')
      return
    }
    if (!on()) return
    const w = performance.now()
    mp.play(sound, clock.time(w))
    clock.follow(() => mp.now(), w, () => {
      mp.stop()
      if (on()) setSoundNote('Playing without sound: this computer’s sound output stopped running.')
    })
  }

  // The live decks: this song played by the live engine, the rest of the sound under it. Resolves
  // with the running decks, 'plain' when that song isn't in this version (plain Play then), or null
  // (the reason is on the sound note and Play is shown again).
  async function startDecks(f: Frame, d: { songId: string; record: boolean }, from: number, on: () => boolean): Promise<SongLive | 'plain' | null> {
    const m = f.manifest
    const fail = (why: string): null => {
      if (on()) {
        setSoundNote(why)
        pause()
      }
      return null
    }
    let sound: MotionMix
    try {
      sound = await buildMix(f.key, m, f.client, false, soundSlot(m.title, on))
    } catch (e) {
      return fail(`The decks couldn’t start: ${errorText(e)}`)
    }
    if (frontRef.current === f) setMix(sound)
    if (!on()) return null
    const liveSong = sound.songs.find((x) => x.id === d.songId)
    if (!liveSong) return 'plain'
    let bed: MotionMix | null = null
    try {
      bed = sound.clips.length > 1 ? await buildBed(f.key, m, f.client, liveSong.id, sound.gain, soundSlot(m.title, on)) : null
    } catch {
      // the song alone
    }
    if (!on()) return null
    const live = (liveRef.current ??= createSongLive((why) => {
      setSoundNote(why)
      pause()
    }))
    setSoundNote('Getting the decks ready…')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        live.start({ mix: sound, bed, song: liveSong, from, record: d.record }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`they weren’t ready after ${DECKS_START_MS / 1000} seconds`)), DECKS_START_MS)
        })
      ])
    } catch (e) {
      if (errorText(e) === STOPPED) return null
      return fail(`The decks couldn’t start: ${errorText(e)}`)
    } finally {
      clearTimeout(timer)
    }
    if (!on()) return null
    setSoundNote(sound.problems.join(' '))
    setDeckOn({ songId: d.songId, record: d.record, ready: true })
    return live
  }

  const togglePlay = () => (playing ? pause() : void play())

  // Leaving the tab stops the sound.
  useEffect(() => {
    if (!visible) pause()
  }, [visible])

  // The button's honesty check, while playing: a playhead that stands still on a page that is on
  // screen for over a second stops play and says why (it never sits on Pause doing nothing). The
  // pill says "Playing fine" only while the page keeps showing the playhead's moments on time.
  useEffect(() => {
    if (!playing || starting) return
    const id = setInterval(() => {
      const w = performance.now()
      if (playStuck(moved.current, w, document.visibilityState === 'visible')) {
        pause()
        setSoundNote('Playing stopped: the preview stopped moving. Press Play to try again.')
        return
      }
      setHealth(framesOnTime(queue.busy(), seekAt.current, w) ? 'fine' : 'slow')
    }, 250)
    // A page that was hidden (the window minimised) starts counting again when it is back.
    const back = () => {
      if (document.visibilityState === 'visible') moved.current = performance.now()
    }
    document.addEventListener('visibilitychange', back)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', back)
    }
  }, [playing, starting])

  // Closing the tab: stop everything and let the pages go.
  useEffect(
    () => () => {
      playToken.current++
      cancelAnimationFrame(raf.current)
      playerRef.current?.close()
      playerRef.current = null
      liveRef.current?.close()
      liveRef.current = null
      deckRef.current = null
      dispose(backRef.current)
      dispose(frontRef.current)
      backRef.current = null
      frontRef.current = null
    },
    []
  )

  // Moving the playhead by hand: the picture follows, and the "At" chip turns on.
  const moveTo = (t: number, byHand: boolean) => {
    if (playing) pause()
    setPlayhead(t)
    queue.want(t)
    if (byHand) setChip(true)
  }

  // The Music editor's link to the live decks.
  const songWritten = !!current && parseAudioClips(current.manifest.audio).clips.some((c) => !!c.song || !!c.songSrc)
  const deckLink: DeckLink = {
    songId: deckOn?.songId ?? null,
    recording: !!deckOn?.record,
    ready: !!deckOn?.ready,
    start: (songId, record) => {
      if (!current) return
      if (playing) pause()
      deckRef.current = { songId, record, slug: current.slug }
      setDeckOn({ songId, record })
      void play()
    },
    stop: () => pause(),
    control: (k, v) => liveRef.current?.control(k, v),
    view: () => liveRef.current?.view() ?? null
  }

  // ---- The timeline ----

  const trackRef = useRef<HTMLDivElement>(null)
  const waveRef = useRef<HTMLCanvasElement>(null)
  const scrubbing = useRef(false)
  const [trackW, setTrackW] = useState(0)

  useEffect(() => {
    const el = trackRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setTrackW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [!!current])

  const seekFromPointer = (clientX: number) => {
    const el = trackRef.current
    if (!el || !manifest) return
    const r = el.getBoundingClientRect()
    moveTo(xToFrameTime(clientX - r.left, r.width, duration, fps), true)
  }

  const onTrackDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !manifest) return
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // a pointer the browser no longer knows: the drag still works inside the bar
    }
    scrubbing.current = true
    e.currentTarget.focus({ preventScroll: true })
    seekFromPointer(e.clientX)
  }
  const onTrackMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubbing.current) seekFromPointer(e.clientX)
  }
  const onTrackUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    scrubbing.current = false
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // already let go
    }
  }
  const onTrackKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!manifest) return
    let t: number | null = null
    if (e.key === 'ArrowLeft') t = stepFrame(playheadRef.current, -1, duration, fps)
    else if (e.key === 'ArrowRight') t = stepFrame(playheadRef.current, 1, duration, fps)
    else if (e.key === 'Home') t = 0
    else if (e.key === 'End') t = lastFrameTime(duration, fps)
    if (t === null) return
    e.preventDefault()
    e.stopPropagation()
    moveTo(t, true)
  }

  const parsedClips = useMemo(() => (manifest ? parseAudioClips(manifest.audio).clips : []), [manifest])
  const blocks = useMemo(() => clipBlocks(mix?.clips.length ? mix.clips : parsedClips, duration), [mix, parsedClips, duration])
  const rows = Math.min(MAX_ROWS, blocks.reduce((n, b) => Math.max(n, b.row + 1), 0))
  const ticks = useMemo(() => rulerTicks(duration, trackW), [duration, trackW])
  const prompts = useMemo(() => promptTicks(current?.history.entries ?? [], duration), [current?.history.entries, duration])
  const markers = manifest?.markers ?? []
  const pct = (t: number) => `${timeToFrac(t, duration) * 100}%`

  // The waveform: the mix's peaks, one bar per pixel, mirrored around the middle.
  useEffect(() => {
    const cv = waveRef.current
    if (!cv || trackW <= 0) return
    const dpr = window.devicePixelRatio || 1
    cv.width = Math.round(trackW * dpr)
    cv.height = Math.round(WAVE_H * dpr)
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, trackW, WAVE_H)
    ctx.fillStyle = getComputedStyle(cv).color
    const mid = WAVE_H / 2
    const p = mix && !mix.silent ? mix.peaks : null
    if (!p || !p.length) {
      ctx.globalAlpha = 0.35
      ctx.fillRect(0, mid - 0.5, trackW, 1)
      return
    }
    ctx.globalAlpha = 0.75
    const cols = Math.max(1, Math.floor(trackW))
    for (let x = 0; x < cols; x++) {
      const a = Math.floor((x / cols) * p.length)
      const b = Math.max(a + 1, Math.floor(((x + 1) / cols) * p.length))
      let v = 0
      for (let i = a; i < b && i < p.length; i++) if (p[i] > v) v = p[i]
      const h = Math.max(1, v * (WAVE_H - 4))
      ctx.fillRect(x, mid - h / 2, 1, h)
    }
  }, [mix, trackW, !!current])

  // ---- Actions ----

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const openMotion = (slug: string | null) =>
    run('open', async () => {
      setView(await api.motionOpen(pid, slug))
    })

  // Archive (out of the Jobs list, nothing deleted) or Restore.
  const archiveMotion = (slug: string, archived: boolean) =>
    run('archive', async () => {
      const r = await api.motionArchive(pid, slug, archived)
      if (r.view) setView(r.view)
      if (!r.ok) setError(r.error)
    })

  // What you type here is the brief, not a title: the folder gets a short working title from it and
  // the words go to Motion AI (the producer), which asks its questions or writes the storyboard.
  // The Duration box is required: Enter in the topic box goes through here too, so an empty, zero or
  // malformed length shows its message and nothing is created. The length goes on as whole seconds.
  const create = (e?: FormEvent) => {
    e?.preventDefault()
    const brief = newTitle.trim()
    if (!brief) return
    setDurationTouched(true)
    if (!newLength.ok || busy === 'create') return
    const target = newLength.seconds
    void run('create', async () => {
      const r = await api.motionCreate(pid, motionTitleFromBrief(brief) || brief, target, brief, newModel || undefined)
      if (!r.ok) return setError(r.error)
      setView(r.view)
      const s = await api.motionSend(pid, motionBriefMessage(brief, target), null, null, undefined, r.view.current?.slug)
      if (!s.ok) return setError(s.error)
      setNewTitle('')
      setNewDuration('')
      setDurationTouched(false)
      setCreating(false)
      setSide('chat')
      setNote(s.to === 'thread' ? 'Sent to the orchestrator: a helper builds it here.' : 'Sent to Motion AI. It plans the film first and may ask you a few questions.')
    })
  }

  const driverValue = current?.driver.kind === 'thread' ? current.driver.agentId : 'ai'
  const driverName = current?.driver.kind === 'thread' ? current.driver.title : 'Motion AI'
  const pickDriver = (value: string) =>
    run('driver', async () => {
      setView(await api.motionDriver(pid, value))
    })

  const send = () => {
    const body = text.trim()
    const pictures = attach.snapshot()
    if ((!body && !pictures.length) || attach.adding || busy === 'send') return
    const at = chip ? playheadRef.current : null
    void run('send', async () => {
      setNote('')
      // A refused send keeps the words and the pictures where they are.
      const r = await api.motionSend(pid, body, at, null, attach.payload(), current?.slug)
      if (!r.ok) return setError(r.error)
      setText('')
      attach.clear(pictures)
      setChip(false)
      setNote(r.to === 'thread' ? `Sent to ${driverName}.` : r.steered ? 'Sent. Motion AI takes it on board while it works.' : 'Sent to Motion AI.')
    })
  }

  const stop = () =>
    run('stop', async () => {
      setNote('')
      const r = await api.motionStop(pid)
      if (!r.ok) setError(r.error)
    })

  const step = (which: 'undo' | 'redo' | number) =>
    run(typeof which === 'number' ? 'restore' : which, async () => {
      // the "Sent" note is about an earlier message; it no longer describes what's on screen
      setNote('')
      const r = which === 'undo' ? await api.motionUndo(pid) : which === 'redo' ? await api.motionRedo(pid) : await api.motionRestore(pid, which)
      if (r.view) setView(r.view)
      if (!r.ok) setError(r.error)
    })

  const exportAs = (format: MotionFormat) =>
    run('export', async () => {
      const r = await api.motionExport(pid, format)
      if (!r.ok) setError(r.error)
    })

  const pickCode = (rel: string, entryId: number | null) => {
    setCodePick({ rel, entryId })
    setCode(null)
    api.motionFile(pid, rel, entryId).then(
      (r) => setCode(r),
      (e) => setCode({ ok: false, error: errorText(e) })
    )
  }

  // Space plays and pauses while the panel has the keyboard (not in a text box or on a button).
  const onPanelKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== ' ' || inTextBox(e.target) || (e.target instanceof HTMLElement && e.target.tagName === 'BUTTON')) return
    if (!frontRef.current) return
    e.preventDefault()
    togglePlay()
  }

  // ---- Drawing ----

  if (!view) return <p className={loadError ? 'error-line padded' : 'muted padded'}>{loadError ? `Evani.Motion couldn’t load: ${loadError}` : 'Loading Evani.Motion…'}</p>

  const ai = view.ai
  // Each motion has its own Motion AI; at most MOTION_MAX_WORKING work at once (main refuses more too).
  const full = (view.working ?? 0) >= MOTION_MAX_WORKING
  const agents = view.agents ?? {}
  // The reason for a refused length shows once there is something to explain: the box was typed in,
  // left, or the topic is filled in and the length is still missing.
  const showDurationError = durationTouched || newDuration.trim() !== '' || newTitle.trim() !== ''
  const modelPicker = (fresh: boolean) => {
    const models = view.models ?? []
    const selected = (fresh ? newModel || view.defaultModel : view.selectedModel) || ''
    if (models.length < 2 && (selected === 'claude' || selected === 'orchestrator' || !models.length)) return null
    const label = fresh ? 'Model for new motion' : 'Motion model'
    return (
      <select className="evanidev-model motion-model" aria-label={label} data-test={fresh ? 'motion-new-model' : 'motion-model'}
        value={selected} title={models.find(m => m.key === selected)?.label || label}
        disabled={fresh ? busy === 'create' : ai.busy || !!busy}
        onChange={e => fresh ? setNewModel(e.target.value) : void pickDriver('model:' + e.target.value)}>
        {!models.some(m => m.key === selected) && <option value={selected} disabled>{selected === 'orchestrator' ? 'Project orchestrator' : 'Choose an available model'}</option>}
        {models.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
      </select>
    )
  }
  const newRow = (
    <form className="motion-newrow" onSubmit={create} noValidate data-test="motion-new-form">
      <Dictate projectId={pid}>
        <input
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          placeholder="What’s it about? For example: our new sign-in screen, for first-time users"
          aria-label="What the new motion is about"
          maxLength={2000}
          autoFocus={creating}
          data-test="motion-new-title"
        />
      </Dictate>
      <input
        className="motion-duration"
        value={newDuration}
        onChange={(e) => setNewDuration(e.target.value)}
        onBlur={() => setDurationTouched(true)}
        placeholder="m:ss"
        aria-label="Duration (minutes:seconds)"
        title="Duration (minutes:seconds)"
        inputMode="numeric"
        maxLength={14}
        aria-required="true"
        aria-invalid={!newLength.ok && showDurationError}
        aria-describedby={!newLength.ok && showDurationError ? 'motion-duration-msg' : undefined}
        data-test="motion-new-duration"
      />
      {modelPicker(true)}
      <button className="primary" type="submit" disabled={!newTitle.trim() || !newLength.ok || busy === 'create' || full} title={full ? MOTION_LIMIT_TEXT : undefined} data-test="motion-create">
        New motion
      </button>
      {creating && (
        <button type="button" className="text-button" onClick={() => setCreating(false)}>
          Cancel
        </button>
      )}
      {!newLength.ok && showDurationError && (
        <p className="motion-duration-msg error-line" id="motion-duration-msg" role="alert" data-test="motion-duration-error">
          {newLength.error}
        </p>
      )}
      {full && (
        <p className="motion-limit-msg muted small" role="status" data-test="motion-limit">
          {MOTION_LIMIT_TEXT}
        </p>
      )}
    </form>
  )

  if (!current || !manifest) {
    return (
      <div className="browser-panel motion-panel" data-test="motion-panel">
        <div className="motion-empty" data-test="motion-empty">
          <h2>Evani.Motion</h2>
          <p className="muted">
            Say what the video is about and Motion AI produces it like an animation studio: it asks a few questions when it needs to, plans the scenes, then builds them as code while you
            watch, with pictures and sound. Scrub to any moment to ask for a change there, go back to any earlier version, and save it as MP4, WebM or GIF.
          </p>
          {newRow}
          {error && <p className="error-line">{error}</p>}
          {view.motions.length > 0 && (
            <>
              <h3>Your jobs</h3>
              <div className="motion-jobs-box" data-test="motion-list">
                <JobsList motions={view.motions} current={null} agents={agents} currentBusy={false} busy={busy === 'open' || busy === 'archive'} onOpen={(slug) => void openMotion(slug)} onArchive={(slug, on) => void archiveMotion(slug, on)} />
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  // The stage's state, as the pill says it: this panel's own load first, then main's check.
  const local = status.key === curKey ? status : null
  const mainStage = current.stage.version === current.version ? current.stage : null
  const problem = local?.state === 'error' ? local : !local && mainStage?.state === 'error' ? { message: mainStage.error, where: mainStage.where } : null
  const pill = problem
    ? { tone: 'bad', text: `Problem: ${problem.message || 'the scene stopped'}`, title: `Problem ${WHERE[problem.where ?? ''] ?? ''}: ${problem.message ?? ''}` }
    : local?.state === 'ready'
      ? // "Playing fine" only while frames really come on time; loaded and still: "Ready to play".
        playing && !starting
        ? health === 'fine'
          ? { tone: 'ok', text: 'Playing fine', title: 'This version is playing and the preview keeps up.' }
          : { tone: 'wait', text: 'Playing slowly', title: 'The preview can’t keep up, so some frames are skipped here. The export isn’t affected.' }
        : { tone: 'ok', text: 'Ready to play', title: 'This version loaded without errors.' }
      : { tone: 'wait', text: 'Loading…', title: 'Loading this version of the motion.' }
  const olderShown = !!frontKey && frontKey !== curKey
  // Still the starter film and Motion AI isn't working: say why nothing was made yet, on the
  // preview itself (it used to sit on "Planning the scenes…" with no word that Motion AI was
  // waiting for answers to its questions, or that the request had failed).
  const lastLine = ai.lines[ai.lines.length - 1]
  const starter = ai.mode === 'direct' && current.driver.kind === 'ai' && !ai.busy && current.history.entries.length <= 1
  const waitingOn: { kind: 'asked' | 'failed' | 'empty'; text: string } | null = !starter
    ? null
    : !lastLine
      ? { kind: 'empty', text: 'Nothing made yet: tell Motion AI what the film should show, in the box below.' }
      : lastLine.who === 'ai' && !lastLine.bad
        ? { kind: 'asked', text: 'Motion AI asked you something before it builds: answer in the box below.' }
        : lastLine.bad
          ? { kind: 'failed', text: `Nothing was made: ${lastLine.text}` }
          : null
  const aiText = ai.busy
    ? `Motion AI is ${ai.doing ? ai.doing : 'working'}…`
    : waitingOn?.kind === 'asked'
      ? 'Motion AI is waiting for your answer'
      : ai.running
        ? 'Motion AI is ready'
        : 'Motion AI starts when you send something'
  // "Talking to" offers Motion AI and only the running helpers that worked on motions here (main
  // tracks them); other threads in the project have nothing to do with this motion.
  const helperIds = new Set((current.helpers ?? []).map((x) => x.id))
  const motionHelpers = runs.filter((r) => helperIds.has(r.id))
  const threadListed = motionHelpers.some((r) => r.id === driverValue)
  const hist = current.history
  const entries = [...hist.entries].reverse()
  const job = current.job
  const jobRunning = job?.state === 'running'
  const jobPct = job && job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0
  const exportsList = [...current.exports].sort((a, b) => b.at - a.at)
  const notes = [...current.notes].slice(-4).reverse()
  const codeFiles = codeFrom ? codeFrom.files.map((rel) => ({ rel, bytes: -1 })) : current.files
  const codeLines = code?.ok && !code.binary ? code.text.split(/\r?\n/) : []
  const canStop = ai.busy || current.driver.kind === 'thread'
  // Motion AI's answer to your last message (its questions or its storyboard) stays in sight over the
  // message box, where you answer it; the Chat tab keeps the whole conversation.
  const lastYou = ai.lines.map((l) => l.who).lastIndexOf('you')
  const lastReply = !ai.busy && current.driver.kind === 'ai' ? ([...ai.lines.slice(lastYou + 1)].reverse().find((l) => l.who === 'ai' && !l.bad)?.text ?? '') : ''

  return (
    <div className="browser-panel motion-panel" onKeyDown={onPanelKey} data-test="motion-panel">
      <div className="browser-toolbar evanidev-strip motion-bar" data-test="motion-bar" data-slug={current.slug}>
        <div className="evanidev-group" role="group" aria-label="Motion">
          <button
            className={creating ? 'evanidev-tool on' : 'evanidev-tool'}
            onClick={() => setCreating((c) => !c)}
            aria-expanded={creating}
            title={full ? MOTION_LIMIT_TEXT : 'Start a new motion'}
            data-test="motion-new"
          >
            New
          </button>
          <AgentDots motions={motionJobs(view.motions)} agents={agents} current={current.slug} onOpen={(slug) => void openMotion(slug)} />
        </div>
        <div className="evanidev-group motion-about" role="group" aria-label="This motion">
          <b className="ellipsis motion-title" title={current.title}>
            {current.title}
          </b>
          <span className="muted small motion-size">
            {manifest.width}×{manifest.height} · {manifest.fps} fps · {seconds(manifest.duration)}
          </span>
          <span className={`motion-pill ${pill.tone}`} title={pill.title} role="status" data-test="motion-pill">
            <span className="ellipsis">{pill.text}</span>
          </span>
        </div>
        <div className="evanidev-group motion-who" role="group" aria-label="AI">
          <span className={ai.busy ? 'motion-ai busy small' : 'motion-ai muted small'} title={ai.note ?? aiText} data-test="motion-ai">
            <span className="ellipsis">{aiText}</span>
          </span>
          {current.driver.kind === 'ai' && modelPicker(false)}
          <label className="muted small motion-talk">
            Talking to
            <select className="evanidev-model" value={driverValue} onChange={(e) => void pickDriver(e.target.value)} aria-label="Who your messages go to" data-test="motion-driver">
              <option value="ai">Motion AI</option>
              {(motionHelpers.length > 0 || (current.driver.kind === 'thread' && !threadListed)) && (
                <optgroup label="Helpers working on this motion">
                  {motionHelpers.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.task}
                    </option>
                  ))}
                  {current.driver.kind === 'thread' && !threadListed && <option value={current.driver.agentId}>{current.driver.title}</option>}
                </optgroup>
              )}
            </select>
          </label>
        </div>
      </div>
      {creating && <div className="motion-newbar">{newRow}</div>}
      {error && (
        <div className="error-line row" role="alert" data-test="motion-error">
          <span>{error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" aria-label="Dismiss" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      <div className="motion-body">
        <div className="motion-main">
          <div className="motion-box" ref={boxRef} style={{ background: manifest.background }} data-test="motion-box" data-front={frontKey}>
            <div className="motion-host" ref={hostRef} />
            {problem && (
              <div className="motion-problem" role="alert" data-test="motion-problem">
                <b>Couldn’t show this version{problem.where && WHERE[problem.where] ? ` (${WHERE[problem.where]})` : ''}:</b> {problem.message || 'the scene stopped with an error.'}
                {olderShown && <div className="small">Still showing the last version that worked.</div>}
              </div>
            )}
            {!frontKey && !problem && (
              <div className="motion-loading muted small" role="status" data-test="motion-loading">
                {current.opening ? openingText(current.opening) : 'Loading the preview…'}
              </div>
            )}
            {waitingOn && !problem && (
              <div className={`motion-await ${waitingOn.kind}`} role="status" data-test="motion-await" data-kind={waitingOn.kind}>
                {waitingOn.text}
              </div>
            )}
          </div>
          <div className="motion-transport" data-test="motion-transport">
            <button
              className="primary motion-play"
              disabled={!frontKey}
              onClick={togglePlay}
              aria-label={starting ? 'Starting, press to stop' : playing ? 'Pause' : 'Play'}
              title={starting ? 'Getting the decks ready (press to stop)' : playing ? 'Pause (Space)' : 'Play from here, with sound (Space)'}
              data-test="motion-play"
              data-state={starting ? 'starting' : playing ? 'playing' : 'stopped'}
            >
              {starting ? '… Starting' : playing ? '❚❚ Pause' : '▶ Play'}
            </button>
            <button className="icon-button" disabled={!frontKey} onClick={() => moveTo(stepFrame(playheadRef.current, -1, duration, fps), true)} aria-label="One frame back" title="One frame back (Left)">
              ◀︎
            </button>
            <button className="icon-button" disabled={!frontKey} onClick={() => moveTo(stepFrame(playheadRef.current, 1, duration, fps), true)} aria-label="One frame forward" title="One frame forward (Right)">
              ▶︎
            </button>
            <span className="motion-readout" data-test="motion-readout">
              {timeReadout(playhead, duration, fps)}
            </span>
            <span className="spacer" />
            {soundNote && (
              <span className="muted small ellipsis motion-soundnote" title={soundNote} data-test="motion-sound-note">
                {soundNote}
              </span>
            )}
          </div>
          <div className="motion-timeline">
            <div
              className="motion-track"
              ref={trackRef}
              role="slider"
              tabIndex={0}
              aria-label="Timeline: drag to pick a moment"
              aria-valuemin={0}
              aria-valuemax={Number(lastFrameTime(duration, fps).toFixed(3))}
              aria-valuenow={Number(playhead.toFixed(3))}
              aria-valuetext={spokenTime(playhead)}
              onPointerDown={onTrackDown}
              onPointerMove={onTrackMove}
              onPointerUp={onTrackUp}
              onPointerCancel={onTrackUp}
              onKeyDown={onTrackKey}
              data-test="motion-track"
            >
              <div className="motion-ruler">
                {ticks.map((t) => (
                  <span key={`${t.t}-${t.major}`} className={t.major ? 'motion-tick major' : 'motion-tick'} style={{ left: pct(t.t) }}>
                    {t.label && <span className="motion-tick-label">{t.label}</span>}
                  </span>
                ))}
                {prompts.map((p) => (
                  <span key={p.id} className="motion-prompt-tick" style={{ left: pct(p.t) }} title={`You asked here: ${p.text}`} />
                ))}
              </div>
              {markers.length > 0 && (
                <div className="motion-markers">
                  {markers.map((m, i) => (
                    <span key={i} className="motion-marker" style={{ left: pct(m.t) }} title={`${m.label} at ${m.t.toFixed(2)}s`}>
                      <span className="ellipsis">{m.label}</span>
                    </span>
                  ))}
                </div>
              )}
              <div className="motion-lane" style={{ height: WAVE_H + rows * ROW_H }}>
                <canvas ref={waveRef} className="motion-wave" aria-hidden="true" style={{ height: WAVE_H }} />
                {!parsedClips.length && <span className="motion-nosound muted small">No sound yet</span>}
                {blocks
                  .filter((b) => b.row < MAX_ROWS)
                  .map((b) => (
                    <span
                      key={b.id}
                      className={`motion-clip ${b.kind}`}
                      style={{ left: `${b.left * 100}%`, width: `${b.width * 100}%`, top: WAVE_H + b.row * ROW_H }}
                      title={b.title}
                    >
                      <span className="ellipsis">{b.label}</span>
                    </span>
                  ))}
              </div>
              <div className="motion-playhead" style={{ left: pct(playhead) }} aria-hidden="true" />
            </div>
          </div>
          {(notes.length > 0 || current.manifestProblems.length > 0) && (
            <ul className="motion-notes" aria-label="Notes" data-test="motion-notes">
              {current.manifestProblems.map((p, i) => (
                <li key={`p${i}`} className="error">
                  {p}
                </li>
              ))}
              {notes.map((n) => (
                <li key={n.id} className={n.kind}>
                  <span className="muted">{clock(n.at)}</span> {n.who && <b>{n.who}:</b>} {n.text}
                </li>
              ))}
            </ul>
          )}
          <div className={`motion-composer img-drop${attach.drop.over ? ' drop-over' : ''}`} data-test="motion-composer" {...attach.drop.props}>
            <DropHint attach={attach} />
            {full && !ai.busy && current.driver.kind === 'ai' && ai.mode === 'direct' && (
              <p className="motion-limit-msg muted small" role="status" data-test="motion-limit-send">
                {MOTION_LIMIT_TEXT}
              </p>
            )}
            {lastReply && (
              <div className="motion-reply" role="status" aria-label="Motion AI’s latest reply" data-test="motion-reply">
                <b>Motion AI:</b> <span>{lastReply}</span>
              </div>
            )}
            {note && <p className="muted small motion-sendnote">{note}</p>}
            <ImageThumbs attach={attach} />
            <AttachError attach={attach} />
            <div className="motion-input">
              <Dictate projectId={pid}>
                <textarea
                  data-slash={pid}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onPaste={attach.onPaste}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      send()
                    }
                  }}
                  rows={2}
                  placeholder={current.driver.kind === 'thread' ? `Tell “${driverName}” what to change…` : 'Tell Motion AI what to make or change…'}
                  aria-label="Message"
                  data-test="motion-text"
                />
              </Dictate>
              <div className="motion-actions">
                <button
                  className={chip ? 'motion-chip on' : 'motion-chip'}
                  aria-pressed={chip}
                  onClick={() => setChip((c) => !c)}
                  title={chip ? 'Your message is about this moment. Click to send it without one.' : 'Send your message about the moment the playhead is on'}
                  data-test="motion-chip"
                >
                  At {playhead.toFixed(2)}s
                </button>
                <ImagePickButton attach={attach} />
                <button className="primary" disabled={(!text.trim() && !attach.images.length) || attach.adding || busy === 'send'} onClick={send} title="Send (Enter). Shift+Enter starts a new line." data-test="motion-send">
                  Send
                </button>
                <button className="evanidev-tool" disabled={!canStop || busy === 'stop'} onClick={() => void stop()} title={`Ask ${driverName} to stop`} data-test="motion-stop">
                  Stop
                </button>
                <button className="evanidev-tool" disabled={!hist.canUndo || !!busy} onClick={() => void step('undo')} title="Go back to the last version that worked" data-test="motion-undo">
                  Undo
                </button>
                <button className="evanidev-tool" disabled={!hist.canRedo || !!busy} onClick={() => void step('redo')} title="Go forward again" data-test="motion-redo">
                  Redo
                </button>
              </div>
            </div>
          </div>
        </div>
        <div className="motion-side">
          <div className="motion-tabs" role="tablist" aria-label="Motion details">
            {SIDE_TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                id={`motion-tab-${t.id}`}
                aria-selected={side === t.id}
                aria-controls="motion-sidepanel"
                className={side === t.id ? 'motion-tab on' : 'motion-tab'}
                onClick={() => setSide(t.id)}
                data-test={`motion-tab-${t.id}`}
              >
                {t.label}
                {t.id === 'exports' && jobRunning && <span className="motion-dot" aria-label="(an export is running)" />}
                {t.id === 'chat' && ai.busy && <span className="motion-dot" aria-label="(working)" />}
                {t.id === 'jobs' && Object.entries(agents).some(([slug, a]) => slug !== current.slug && a.status === 'working') && <span className="motion-dot" aria-label="(another job is working)" />}
              </button>
            ))}
          </div>
          <div className="motion-sidepanel" id="motion-sidepanel" role="tabpanel" aria-labelledby={`motion-tab-${side}`} data-test={`motion-side-${side}`}>
            {side === 'jobs' && (
              <JobsList
                motions={view.motions}
                current={current.slug}
                agents={agents}
                currentBusy={ai.busy}
                busy={busy === 'open' || busy === 'archive'}
                onOpen={(slug) => void openMotion(slug)}
                onArchive={(slug, on) => void archiveMotion(slug, on)}
              />
            )}
            {side === 'history' &&
              (entries.length === 0 ? (
                <p className="muted small">Every change Motion AI or a thread makes is kept here, so you can go back to any of them.</p>
              ) : (
                <ul className="motion-history" data-test="motion-history">
                  {entries.map((e) => {
                    const head = e.id === hist.head
                    return (
                      <li key={e.id} className={head ? 'motion-entry head' : 'motion-entry'} data-test="motion-entry" data-head={head ? '1' : undefined}>
                        <div className="motion-entry-top">
                          <b className="ellipsis">{e.who}</b>
                          <span className={`motion-badge ${e.state}`}>{STATE_WORD[e.state]}</span>
                          <span className="spacer" />
                          <span className="muted small">{clock(e.at)}</span>
                        </div>
                        {e.why && <div className="motion-why">{e.why}</div>}
                        <div className="muted small">{e.summary}</div>
                        {e.error && <div className="motion-entry-error small">{e.error}</div>}
                        <div className="motion-entry-actions">
                          {head ? (
                            <span className="motion-head-mark small">Showing now</span>
                          ) : (
                            <button className="text-button small" disabled={!!busy} onClick={() => void step(e.id)} data-test="motion-restore">
                              Go back to this
                            </button>
                          )}
                          {e.files.length > 0 && (
                            <button
                              className="text-button small"
                              onClick={() => {
                                setCodeFrom({ entryId: e.id, files: e.files, label: `${e.who}, ${clock(e.at)}` })
                                setCodePick(null)
                                setCode(null)
                                setSide('code')
                              }}
                            >
                              See its code
                            </button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ))}
            {side === 'code' && (
              <div className="motion-codeview" data-test="motion-codeview">
                {codeFrom && (
                  <div className="motion-codefrom small">
                    <span className="ellipsis">Files changed by {codeFrom.label}</span>
                    <span className="spacer" />
                    <button
                      className="text-button small"
                      onClick={() => {
                        setCodeFrom(null)
                        setCodePick(null)
                        setCode(null)
                      }}
                    >
                      Back to the current files
                    </button>
                  </div>
                )}
                <ul className="motion-files" aria-label="Files">
                  {codeFiles.map((f) => (
                    <li key={f.rel}>
                      <button
                        className={codePick?.rel === f.rel ? 'motion-file on' : 'motion-file'}
                        onClick={() => pickCode(f.rel, codeFrom ? codeFrom.entryId : null)}
                        aria-current={codePick?.rel === f.rel ? 'true' : undefined}
                        data-test="motion-file"
                      >
                        <span className="ellipsis">{f.rel}</span>
                        {f.bytes >= 0 && <span className="muted small">{bytesLabel(f.bytes)}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
                {codePick && !code && <p className="muted small">Opening {fileName(codePick.rel)}…</p>}
                {code && !code.ok && <p className="error-line small">{code.error}</p>}
                {code?.ok && code.binary && <p className="muted small">{codePick ? fileName(codePick.rel) : 'This file'} isn’t text ({bytesLabel(code.bytes)}), so there’s nothing to show here.</p>}
                {code?.ok && !code.binary && (
                  <>
                    <p className="muted small motion-readonly">Read-only. Ask Motion AI for changes.</p>
                    <pre className="motion-code" tabIndex={0} aria-label={`${codePick?.rel ?? 'File'}, read-only`} data-test="motion-code">
                      {codeLines.slice(0, MAX_CODE_LINES).map((l, i) => (
                        <span key={i} className="motion-code-line">
                          <span className="motion-ln" aria-hidden="true">
                            {i + 1}
                          </span>
                          {l || ' '}
                        </span>
                      ))}
                    </pre>
                    {codeLines.length > MAX_CODE_LINES && <p className="muted small">Showing the first {MAX_CODE_LINES} of {codeLines.length} lines.</p>}
                  </>
                )}
              </div>
            )}
            {side === 'exports' && (
              <div className="motion-exportview" data-test="motion-exportview">
                <MotionMusic pid={pid} slug={current.slug} version={current.version} onError={setError} />
                <MotionSongEditor pid={pid} slug={current.slug} songs={mix ? mix.songs : []} songWritten={songWritten} ready={!!mix} deck={deckLink} onError={setError} />
                <MotionDucking pid={pid} slug={current.slug} audio={current.manifest.audio} meters={mix ? mix.ducking : null} playhead={playhead} duration={duration} onError={setError} />
                <div className="motion-export-buttons">
                  {MOTION_FORMATS.map((f) => (
                    <button key={f} className="evanidev-tool" disabled={jobRunning || busy === 'export'} onClick={() => void exportAs(f)} data-test={`motion-export-${f}`}>
                      Save as {formatLabel(f)}
                    </button>
                  ))}
                </div>
                <p className="muted small">MP4 plays almost everywhere. WebM is smaller and fine for the web. GIFs loop with no sound.</p>
                {job && (
                  <div className={`motion-job ${job.state}`} role="status" data-test="motion-job">
                    <div className="motion-job-top">
                      <span>{jobLabel(job)}</span>
                      <span className="spacer" />
                      {jobRunning && (
                        <button className="text-button small" onClick={() => void api.motionCancelExport(pid).catch((e) => setError(errorText(e)))} data-test="motion-export-stop">
                          Stop export
                        </button>
                      )}
                    </div>
                    {jobRunning && (
                      <div className="motion-progress" role="progressbar" aria-label="Export progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={jobPct}>
                        <div style={{ width: `${job.phase === 'frames' ? jobPct : job.phase === 'starting' || job.phase === 'audio' ? 3 : 100}%` }} />
                      </div>
                    )}
                    {job.note && <div className="muted small">{job.note}</div>}
                  </div>
                )}
                {exportsList.length === 0 ? (
                  <p className="muted small">Nothing saved yet.</p>
                ) : (
                  <ul className="motion-exports" data-test="motion-exports">
                    {exportsList.map((x) => (
                      <li key={x.file}>
                        <div className="motion-export-top">
                          <b>{formatLabel(x.format)}</b>
                          <span className="muted small ellipsis" title={x.file}>
                            {fileName(x.file)}
                          </span>
                          <span className="spacer" />
                          <button className="text-button small" onClick={() => void api.motionReveal(pid, x.file).catch((e) => setError(errorText(e)))} data-test="motion-reveal">
                            Show in folder
                          </button>
                        </div>
                        <div className="muted small">
                          {x.codec} · {bytesLabel(x.bytes)} · {seconds(Math.round(x.duration * 10) / 10)} · {x.width}×{x.height} · {dayClock(x.at)}
                        </div>
                        {x.note && <div className="small motion-export-note">{x.note}</div>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {side === 'chat' && <ChatLines ai={ai} driverName={driverName} />}
          </div>
        </div>
      </div>
    </div>
  )
}

// What Motion AI and you said, like the Evani.dev chat strip; it keeps to the newest line.
function ChatLines({ ai, driverName }: { ai: MotionView['ai']; driverName: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [ai.lines.length, ai.busy])
  return (
    <div className="evanidev-lines motion-chat" ref={box} data-test="motion-chat">
      {ai.note && <p className="muted small">{ai.note}</p>}
      {driverName !== 'Motion AI' && <p className="muted small">Your messages go to “{driverName}” now. This shows Motion AI’s own chat.</p>}
      {ai.lines.length === 0 && <p className="muted small">Tell Motion AI what to make: a title, a logo reveal, a product teaser. It writes the code and the preview updates as it goes.</p>}
      {ai.lines.map((l) => (
        <div key={l.id} className={`evanidev-line ${l.who}${l.bad ? ' bad' : ''}`}>
          <b>{l.who === 'you' ? 'You' : l.who === 'ai' ? 'Motion AI' : 'Note'}</b> <span>{l.text}</span>
          {l.tag && <span className="evanidev-tag muted small"> · {l.tag}</span>}
        </div>
      ))}
      {ai.busy && <p className="muted small evanidev-waiting">{ai.doing ? `Motion AI is ${ai.doing}…` : 'Motion AI is working on it…'}</p>}
    </div>
  )
}
