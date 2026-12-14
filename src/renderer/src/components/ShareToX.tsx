// Share to X: pick or drop a video, GIF or images, check them against X's
// limits (and fix them with ffmpeg), write the post and optional thread
// replies, then post. Drafts Claude writes (x-share MCP tools) open here too.
//
// Nothing is posted until you click Post and then confirm the account in the
// second step. That confirmation is the only place that calls api.xPost.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import {
  checkMedia,
  checkMediaSet,
  countPostChars,
  formatBytes,
  formatSeconds,
  maxPostChars,
  suggestHashtags,
  type XDraft,
  type XEngine,
  type XFixOptions,
  type XIssue,
  type XMediaInfo,
  type XPostRecord,
  type XPostResult,
  type XProgress
} from '../../../shared/xshare'
import { api, errorText } from '../util'
import { closeShareToX, openShareToX, setShareDrafts, takePendingPaths, useShareDrafts, useShareRequest, type ShareRequest } from '../shareStore'
import XSettingsPanel, { useXStatus } from './XSettingsPanel'
import '../xshare.css'
import Dictate from './Dictate'

interface Slot {
  path: string
  info?: XMediaInfo
  error?: string
  fixing?: { fraction?: number; label: string }
}

const FIX_LABELS: Record<string, string> = {
  transcode: 'Convert to H.264/AAC MP4',
  trim: 'Trim',
  compress: 'Compress',
  scale: 'Scale to 1280x1024',
  gifToMp4: 'Convert GIF to MP4',
  compressImage: 'Shrink to JPG under 5 MB'
}

// Drafts are per project; ones from before that show everywhere.
const forProject = (d: XDraft, projectId?: string) => !d.projectId || !projectId || d.projectId === projectId

// Mounted once in App: keeps the list of Claude's drafts and shows the panel when
// asked. It never opens by itself: Claude's drafts go to the project's X tab ›
// Drafts list (src/main/xShare.ts), with a quiet "Draft saved" card in the chat.
export default function ShareToX({ project }: { project: Project | null }) {
  const request = useShareRequest()
  useEffect(() => {
    api.xDrafts().then(setShareDrafts).catch(() => {})
    return api.onXDrafts(setShareDrafts)
  }, [])
  if (!request) return null
  return <SharePanel key={request.opened} request={request} projectId={request.projectId ?? project?.id} />
}

function SharePanel({ request, projectId }: { request: ShareRequest; projectId?: string }) {
  const [status] = useXStatus(projectId)
  const drafts = useShareDrafts().filter((d) => forProject(d, projectId))
  const [view, setView] = useState<'compose' | 'history'>('compose')
  const [slots, setSlots] = useState<Slot[]>([])
  const [text, setText] = useState(request.text)
  const [replies, setReplies] = useState<string[]>([])
  const [draft, setDraft] = useState<XDraft | null>(null)
  const [engines, setEngines] = useState<XEngine[]>([])
  const [phase, setPhase] = useState<'edit' | 'confirm' | 'posting' | 'posted'>('edit')
  const [progress, setProgress] = useState<XProgress | null>(null)
  const [result, setResult] = useState<XPostResult | null>(null)
  const [error, setError] = useState('')
  const [trim, setTrim] = useState<{ path: string; start: string; end: string } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [history, setHistory] = useState<XPostRecord[] | null>(null)
  const slotsRef = useRef(slots)
  slotsRef.current = slots
  const busyRef = useRef(false)
  busyRef.current = phase === 'posting'

  const account = status?.account
  const limit = maxPostChars(account)

  // ---- Media ----

  const addPaths = async (paths: string[]) => {
    const fresh = [...new Set(paths)].filter((p) => !slotsRef.current.some((s) => s.path.toLowerCase() === p.toLowerCase()))
    if (!fresh.length) return
    setSlots((prev) => [...prev, ...fresh.map((path) => ({ path }))])
    const infos = await api.xInspect(fresh).catch((e) => fresh.map((path) => ({ path, error: errorText(e) })))
    setSlots((prev) =>
      prev.map((s) => {
        const i = fresh.indexOf(s.path)
        if (i < 0) return s
        const got = infos[i]
        return 'error' in got ? { path: s.path, error: got.error } : { path: s.path, info: got }
      })
    )
  }

  const loadDraft = (d: XDraft) => {
    setDraft(d)
    setText(d.text)
    setReplies(d.replies)
    setSlots([])
    setPhase('edit')
    setResult(null)
    setError('')
    slotsRef.current = []
    addPaths(d.media)
  }

  useEffect(() => {
    if (request.draft) loadDraft(request.draft)
    else addPaths(request.paths)
    api.xEngines(projectId).then(setEngines).catch(() => {})
    const offProgress = api.onXProgress((p) => {
      if (p.job === 'post') setProgress(p)
      else setSlots((prev) => prev.map((s) => (s.path === p.job ? { ...s, fixing: p.phase === 'convert' ? { fraction: p.fraction, label: p.label } : s.fixing } : s)))
    })
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busyRef.current && closeShareToX()
    window.addEventListener('keydown', onKey)
    return () => {
      offProgress()
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  // Files sent here while the panel was open (Files tab, Viewer).
  useEffect(() => {
    const more = takePendingPaths()
    if (more.length) addPaths(more)
  }, [request.paths.length])

  const pick = async () => addPaths(await api.xPickMedia())

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean)
    addPaths(paths)
  }

  const remove = (path: string) => setSlots((prev) => prev.filter((s) => s.path !== path))

  const fix = async (slot: Slot, options: XFixOptions) => {
    setSlots((prev) => prev.map((s) => (s.path === slot.path ? { ...s, fixing: { label: 'Starting ffmpeg…' } } : s)))
    setError('')
    try {
      const info = await api.xFix(slot.path, options)
      // The converted copy takes the original's place.
      setSlots((prev) => prev.map((s) => (s.path === slot.path ? { path: info.path, info } : s)))
      setTrim(null)
    } catch (e) {
      setSlots((prev) => prev.map((s) => (s.path === slot.path ? { ...s, fixing: undefined } : s)))
      setError(errorText(e))
    }
  }

  // ---- Checks ----

  const infos = slots.map((s) => s.info).filter((i): i is XMediaInfo => !!i)
  const setIssues = checkMediaSet(infos)
  const issuesFor = (info: XMediaInfo): XIssue[] => checkMedia(info, account?.longVideo)
  const allIssues = [...setIssues, ...infos.flatMap(issuesFor)]
  const loading = slots.some((s) => !s.info && !s.error)
  const fixing = slots.some((s) => s.fixing)
  const count = countPostChars(text)
  const replyCounts = replies.map(countPostChars)
  const problems: string[] = []
  if (!account) problems.push('Connect your X account first.')
  if (!text.trim() && !slots.length) problems.push('Write something or add media.')
  if (count > limit) problems.push(`The post is over ${limit} characters.`)
  if (replyCounts.some((c) => c > limit)) problems.push(`A reply is over ${limit} characters.`)
  if (slots.some((s) => s.error)) problems.push('Remove the files that couldn’t be read.')
  if (allIssues.some((i) => i.level === 'error')) problems.push('Fix the media problems in red first.')
  if (loading || fixing) problems.push('Wait for the media to finish loading.')
  const canPost = !problems.length

  const kinds = infos.map((i) => i.kind)
  const hashtags = useMemo(() => suggestHashtags({ text, engines, kinds }), [text, engines, kinds.join()])
  const addTag = (tag: string) => setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')} ${tag}` : tag))

  // ---- Posting ----

  const post = async () => {
    if (!account || !canPost) return
    setPhase('posting')
    setError('')
    setProgress({ job: 'post', phase: 'upload', label: 'Starting', fraction: 0 })
    try {
      const res = await api.xPost(
        { text, media: slots.map((s) => s.info!.path), replies: replies.filter((r) => r.trim()).map((r) => ({ text: r })), draftId: draft?.id, projectId },
        account.username
      )
      setResult(res)
      setPhase('posted')
    } catch (e) {
      setError(errorText(e))
      setPhase('edit')
    } finally {
      setProgress(null)
    }
  }

  const startOver = () => {
    setSlots([])
    setText('')
    setReplies([])
    setDraft(null)
    setResult(null)
    setError('')
    setPhase('edit')
  }

  const showHistory = async () => {
    setView('history')
    setHistory(await api.xHistory().catch(() => []))
  }

  const otherDrafts = drafts.filter((d) => d.id !== draft?.id)
  const summary = [
    infos.length ? `${infos.length} ${kinds[0] === 'image' ? `image${infos.length > 1 ? 's' : ''}` : kinds[0] === 'gif' ? 'GIF' : 'video'}` : '',
    replies.filter((r) => r.trim()).length ? `${replies.filter((r) => r.trim()).length} thread repl${replies.filter((r) => r.trim()).length > 1 ? 'ies' : 'y'}` : ''
  ]
    .filter(Boolean)
    .join(' and ')

  return (
    // Clicking outside only closes an empty panel, so a stray click doesn't lose your post.
    <div className="modal-backdrop" onMouseDown={() => !busyRef.current && !text.trim() && !slots.length && closeShareToX()}>
      <div
        className={`modal modal-wide xs-panel${dragging ? ' xs-dragging' : ''}`}
        onMouseDown={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
        onDrop={onDrop}
      >
        <div className="row">
          <h2>Share to X</h2>
          {account && (
            <span className="badge" title={account.name}>
              @{account.username}
            </span>
          )}
          <span className="spacer" />
          <div className="tabs settings-tabs">
            <button className={`tab${view === 'compose' ? ' active' : ''}`} onClick={() => setView('compose')}>
              Compose
            </button>
            <button className={`tab${view === 'history' ? ' active' : ''}`} onClick={showHistory}>
              Posted
            </button>
          </div>
          <button className="icon-button" title="Close (Esc)" disabled={phase === 'posting'} onClick={closeShareToX}>
            ×
          </button>
        </div>

        {view === 'history' ? (
          <History history={history} />
        ) : phase === 'posted' && result ? (
          <div className="xs-posted">
            <div className="info-line">
              Posted as @{account?.username}:{' '}
              <a href={result.url} target="_blank" rel="noreferrer">
                {result.url}
              </a>
              {result.replyIds.length > 0 && ` (+${result.replyIds.length} repl${result.replyIds.length > 1 ? 'ies' : 'y'})`}
            </div>
            {result.partialError && <div className="error-line">{result.partialError}</div>}
            <div className="row end">
              <button onClick={() => navigator.clipboard.writeText(result.url)}>Copy link</button>
              <button onClick={startOver}>New post</button>
              <button className="primary" onClick={closeShareToX}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            {!account && status && (
              <div className="xs-connect">
                <XSettingsPanel compact projectId={projectId} />
              </div>
            )}

            {otherDrafts.length > 0 && phase === 'edit' && (
              <div className="xs-drafts">
                <div className="muted small">Drafts from the agent</div>
                {otherDrafts.map((d) => (
                  <div key={d.id} className="xs-draft row">
                    <span className="ellipsis" title={d.text}>
                      {d.text.trim() || '(no text)'}
                    </span>
                    <span className="muted small">{d.media.length ? `${d.media.length} media` : ''}</span>
                    <button
                      onClick={() => (!text.trim() && !slots.length) || confirm('Replace what you’ve written with this draft?') ? loadDraft(d) : undefined}
                    >
                      Open
                    </button>
                    <button className="icon-button small" title="Discard draft" onClick={() => api.xDiscardDraft(d.id)}>
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            {draft && (
              <div className="banner xs-draft-banner">
                <span>
                  Draft from the agent{draft.note ? `: ${draft.note}` : '.'} Review it; nothing is posted until you click Post.
                </span>
                <span className="spacer" />
                <button
                  onClick={() => {
                    api.xDiscardDraft(draft.id)
                    startOver()
                  }}
                >
                  Discard draft
                </button>
              </div>
            )}

            {/* Media */}
            <div className={`xs-media${slots.length ? '' : ' empty'}`}>
              {slots.map((slot) => (
                <MediaCard
                  key={slot.path}
                  slot={slot}
                  issues={slot.info ? issuesFor(slot.info) : []}
                  ffmpeg={!!status?.ffmpeg}
                  disabled={phase !== 'edit'}
                  onRemove={() => remove(slot.path)}
                  onFix={(options) => fix(slot, options)}
                  onTrim={() =>
                    setTrim({ path: slot.path, start: '0', end: String(Math.min(slot.info?.duration ?? 140, 140).toFixed(1)) })
                  }
                  trim={trim?.path === slot.path ? trim : null}
                  onTrimChange={setTrim}
                />
              ))}
              {slots.length < 4 && phase === 'edit' && (
                <button className="xs-add" onClick={pick}>
                  <span className="xs-add-plus">+</span>
                  <span>Add a video, GIF or images</span>
                  <span className="muted small">or drop files here</span>
                </button>
              )}
            </div>
            {setIssues.map((i) => (
              <div key={i.code} className="error-line">
                {i.message}
              </div>
            ))}
            {!status?.ffmpeg && infos.some((i) => issuesFor(i).some((x) => x.fix)) && (
              <div className="muted small">Install ffmpeg (winget install Gyan.FFmpeg) and restart Evani.App to fix these here.</div>
            )}

            {/* Text */}
            <div className="xs-compose">
              <Dictate>
                <textarea
                  rows={4}
                  value={text}
                  disabled={phase !== 'edit'}
                  placeholder="What's happening in your game?"
                  onChange={(e) => setText(e.target.value)}
                />
              </Dictate>
              <div className="row xs-under">
                <div className="xs-tags">
                  {hashtags.map((t) => (
                    <button key={t} className="xs-tag" disabled={phase !== 'edit'} onClick={() => addTag(t)} title="Add to the post">
                      {t}
                    </button>
                  ))}
                </div>
                <span className="spacer" />
                <Counter count={count} limit={limit} />
              </div>
            </div>

            {replies.map((r, i) => (
              <div key={i} className="xs-compose xs-reply">
                <div className="row">
                  <span className="muted small">Reply {i + 1}</span>
                  <span className="spacer" />
                  <Counter count={replyCounts[i]} limit={limit} />
                  <button
                    className="icon-button small"
                    title="Remove reply"
                    disabled={phase !== 'edit'}
                    onClick={() => setReplies((prev) => prev.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </div>
                <Dictate>
                  <textarea
                    rows={2}
                    value={r}
                    disabled={phase !== 'edit'}
                    placeholder="Add to the thread: a link to Steam or itch.io, what's next…"
                    onChange={(e) => setReplies((prev) => prev.map((x, j) => (j === i ? e.target.value : x)))}
                  />
                </Dictate>
              </div>
            ))}

            {error && <div className="error-line">{error}</div>}
            {error && /Reconnect/.test(error) && status?.clientId && projectId && (
              <div className="row">
                <button onClick={() => api.xConnect(projectId).then(() => setError('')).catch((e) => setError(errorText(e)))}>Reconnect X</button>
              </div>
            )}

            {phase === 'posting' && progress && (
              <div className="xs-progress">
                <div className="row">
                  <span>{progress.label}…</span>
                  <span className="spacer" />
                  {progress.fraction !== undefined && <span className="muted small">{Math.round(progress.fraction * 100)}%</span>}
                </div>
                <div className="xs-bar">
                  <div style={{ width: `${Math.round((progress.fraction ?? 0) * 100)}%` }} className={progress.fraction === undefined ? 'indeterminate' : ''} />
                </div>
              </div>
            )}

            {phase === 'confirm' && account ? (
              <div className="xs-confirm">
                <div>
                  Post this publicly to X as <strong>@{account.username}</strong> ({account.name})
                  {summary ? `, with ${summary}` : ''}? Everyone can see it.
                </div>
                <div className="row end">
                  <button onClick={() => setPhase('edit')}>Back</button>
                  <button className="primary" onClick={post}>
                    Post as @{account.username}
                  </button>
                </div>
              </div>
            ) : (
              <div className="row">
                <button disabled={phase !== 'edit' || replies.length >= 25} onClick={() => setReplies((prev) => [...prev, ''])}>
                  + Thread reply
                </button>
                <span className="spacer" />
                {!canPost && phase === 'edit' && <span className="muted small ellipsis">{problems[0]}</span>}
                <button onClick={closeShareToX} disabled={phase === 'posting'}>
                  Cancel
                </button>
                <button className="primary" disabled={!canPost || phase !== 'edit'} onClick={() => setPhase('confirm')}>
                  {phase === 'posting' ? 'Posting…' : 'Post…'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function Counter({ count, limit }: { count: number; limit: number }) {
  const left = limit - count
  return (
    <span className={`xs-count${left < 0 ? ' over' : left < 20 ? ' near' : ''}`} title="X counts each link as 23 and emoji as 2">
      {limit > 280 ? `${count} / ${limit}` : left}
    </span>
  )
}

function MediaCard(props: {
  slot: Slot
  issues: XIssue[]
  ffmpeg: boolean
  disabled: boolean
  onRemove: () => void
  onFix: (options: XFixOptions) => void
  onTrim: () => void
  trim: { path: string; start: string; end: string } | null
  onTrimChange: (t: { path: string; start: string; end: string } | null) => void
}) {
  const { slot, issues, ffmpeg, disabled } = props
  const info = slot.info
  const fixes = [...new Set(issues.map((i) => i.fix).filter((f): f is NonNullable<XIssue['fix']> => !!f))]
  const details = info
    ? [
        info.kind === 'video' ? 'Video' : info.kind === 'gif' ? 'GIF' : 'Image',
        info.width && info.height ? `${info.width}x${info.height}` : '',
        info.duration ? formatSeconds(info.duration) : '',
        info.fps ? `${Math.round(info.fps)} fps` : '',
        info.videoCodec ? `${info.videoCodec}${info.audioCodec ? '/' + info.audioCodec : info.audioCodec === '' ? ', no audio' : ''}` : '',
        info.frames ? `${info.frames} frames` : '',
        formatBytes(info.size)
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  return (
    <div className="xs-card">
      <div className="xs-thumb">
        {info?.thumb ? <img src={info.thumb} alt="" /> : <span className="muted small">{slot.error ? '!' : info ? info.kind : 'Loading…'}</span>}
        {info?.kind === 'video' && <span className="xs-play">▶</span>}
        <button className="icon-button small xs-remove" title="Remove" disabled={disabled} onClick={props.onRemove}>
          ×
        </button>
      </div>
      <div className="xs-card-body">
        <div className="ellipsis" title={slot.path}>
          {info?.name ?? slot.path.split(/[\\/]/).pop()}
          {info?.converted && <span className="badge xs-badge">fixed for X</span>}
        </div>
        {slot.error ? <div className="xs-issue error">{slot.error}</div> : <div className="muted small">{details}</div>}
        {issues.map((i) => (
          <div key={i.code} className={`xs-issue ${i.level}`}>
            {i.message}
          </div>
        ))}
        {issues.length === 0 && info && <div className="xs-issue ok">Ready for X</div>}

        {slot.fixing ? (
          <div className="xs-progress">
            <div className="muted small">
              {slot.fixing.label}
              {slot.fixing.fraction !== undefined ? ` ${Math.round(slot.fixing.fraction * 100)}%` : '…'}
            </div>
            <div className="xs-bar">
              <div style={{ width: `${Math.round((slot.fixing.fraction ?? 0) * 100)}%` }} />
            </div>
          </div>
        ) : (
          info &&
          ffmpeg &&
          !disabled && (
            <div className="row wrap xs-fixes">
              {fixes
                .filter((f) => f !== 'trim')
                .map((f) => (
                  <button key={f} onClick={() => props.onFix({ op: f, ...(f === 'compress' ? { targetMB: 400 } : {}) })}>
                    {FIX_LABELS[f]}
                  </button>
                ))}
              {info.kind === 'video' && <button onClick={props.onTrim}>Trim…</button>}
              {info.kind === 'video' && !fixes.includes('compress') && info.size > 50 * 1024 * 1024 && (
                <button onClick={() => props.onFix({ op: 'compress', targetMB: 50 })} title="Smaller uploads post faster">
                  Compress to ~50 MB
                </button>
              )}
              {info.kind === 'gif' && !fixes.includes('gifToMp4') && <button onClick={() => props.onFix({ op: 'gifToMp4' })}>Convert to MP4</button>}
            </div>
          )
        )}

        {props.trim && (
          <div className="row xs-trim">
            <label>
              Start (s)
              <Dictate>
                <input value={props.trim.start} onChange={(e) => props.onTrimChange({ ...props.trim!, start: e.target.value })} />
              </Dictate>
            </label>
            <label>
              End (s)
              <Dictate>
                <input value={props.trim.end} onChange={(e) => props.onTrimChange({ ...props.trim!, end: e.target.value })} />
              </Dictate>
            </label>
            <button onClick={() => props.onTrimChange(null)}>Cancel</button>
            <button
              className="primary"
              disabled={!(Number(props.trim.end) > Number(props.trim.start))}
              onClick={() => props.onFix({ op: 'trim', start: Number(props.trim!.start), end: Number(props.trim!.end) })}
            >
              Trim
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function History({ history }: { history: XPostRecord[] | null }) {
  if (!history) return <p className="muted">Loading…</p>
  if (!history.length) return <p className="muted">Nothing posted from Evani.App yet.</p>
  return (
    <div className="xs-history">
      {history.map((h) => (
        <div key={h.id} className="xs-history-item">
          <div className="row">
            <span className="muted small">
              {new Date(h.postedAt).toLocaleString()} · @{h.handle}
              {h.media.length ? ` · ${h.media.map((m) => m.kind).join(', ')}` : ''}
              {h.replies.length ? ` · +${h.replies.length} repl${h.replies.length > 1 ? 'ies' : 'y'}` : ''}
              {h.fromDraft ? ' · drafted by the agent' : ''}
            </span>
            <span className="spacer" />
            <a href={h.url} target="_blank" rel="noreferrer">
              Open
            </a>
            <button className="text-button" onClick={() => navigator.clipboard.writeText(h.url)}>
              Copy link
            </button>
          </div>
          <div className="xs-history-text">{h.text || '(no text)'}</div>
        </div>
      ))}
    </div>
  )
}
