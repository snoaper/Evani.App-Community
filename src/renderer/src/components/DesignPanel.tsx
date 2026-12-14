// The Design tab: the project's design system on claude.ai/design and its
// local component library, which Claude Code's /design-sync keeps in sync.
//
//   Linked design system  a claude.ai/design project (paste its link); Open in claude.ai
//   Commands              Sync, Create, Connect design login, Grant agent access. Each
//                         puts the command in the chat's message box, or sends it to the
//                         orchestrator after you confirm (queued if Claude is working).
//                         Nothing here runs a sync by itself.
//   Components            the preview cards found in the folder (first line
//                         `<!-- @dsCard group="…" -->`), by group, as live read-only
//                         previews in sandboxed frames; changed since the last sync marked
//   Sync history          past /design-sync runs, read from the project's transcripts
//   Shared design system  a master design system other projects follow (link them, then
//                         Push); a subscriber shows "Controlled by <master>" instead of its
//                         own link, Sync and Create, with "Break Design link"
//                         (src/shared/designLink.ts)

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import type { AccountDesignAccess, DesignCard, DesignChange, DesignPushResult, DesignSummary, DesignSyncRun, DesignView, SuggestedCommand, YesNoUnknown } from '../../../shared/design'
import { CONSENT_COMMAND, LOGIN_COMMAND, createCommand, syncCommand } from '../../../shared/design'
import { encodeRelPath } from '../../../shared/viewer'
import type { FileChanges } from '../App'
import { useChat } from '../chatStore'
import { openTranscript } from '../transcriptStore'
import { api, errorText } from '../util'
import '../design.css'
import Dictate from './Dictate'

interface Props {
  project: Project
  changes: FileChanges
  visible: boolean
  onSummary: (summary: DesignSummary) => void
}

function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const shortId = (id: string) => `${id.slice(0, 8)}…`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

const REASONS: Record<DesignChange['reason'], string> = {
  preview: 'preview card rebuilt',
  source: 'source changed',
  uncommitted: 'uncommitted changes'
}

function changeTitle(changes: DesignChange[]): string {
  return ['Changed since the last sync:', ...changes.map((c) => `${REASONS[c.reason]}: ${c.path}${c.at ? ` (${new Date(c.at).toLocaleString()})` : ''}`)].join('\n')
}

// Put text into the chat's message box (ChatPanel listens for this).
function putInChat(projectId: string, text: string): void {
  window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text } }))
}

// ---- One command: shown, editable, then into the message box or sent ----

function CommandRow(props: {
  project: Project
  title: string
  command: SuggestedCommand
  unavailable?: string
  busy: boolean
  onError: (text: string) => void
}) {
  const { project, title, command, unavailable, busy, onError } = props
  const [text, setText] = useState(command.text)
  const [confirming, setConfirming] = useState(false)
  const [sent, setSent] = useState('')
  useEffect(() => setText(command.text), [command.text])

  const send = async () => {
    setConfirming(false)
    try {
      // Through the composer's path: the prompt engineer skips slash commands,
      // and "queue" holds it until Claude's current turn ends.
      await api.engineerPrompt(project.id, text.trim(), [], 'queue', 'composer')
      setSent(busy ? 'Queued: it goes to the orchestrator when the current turn ends.' : 'Sent to the orchestrator.')
    } catch (e) {
      onError(errorText(e))
    }
  }

  return (
    <div className="ds-command">
      <div className="ds-command-title">{title}</div>
      <div className="muted small">{command.note}</div>
      {command.warn && <div className="info-line ds-warn">{command.warn}</div>}
      {unavailable && <div className="info-line ds-warn">{unavailable}</div>}
      <div className="row">
        <Dictate>
          <input className="ds-command-text" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
        </Dictate>
        <button title="Put it in the chat's message box, to check or change before you send it" onClick={() => putInChat(project.id, text.trim())}>
          Put in message box
        </button>
        {!confirming && (
          <button className="primary" disabled={!text.trim().startsWith('/')} onClick={() => setConfirming(true)}>
            Send…
          </button>
        )}
      </div>
      {confirming && (
        <div className="ds-confirm">
          <span>
            Send <code>{text.trim()}</code> to the orchestrator{busy ? ' (queued until the agent finishes its current turn)' : ''}? A sync can take a long time and
            use a good share of your plan; you'll be asked before anything is uploaded.
          </span>
          <button className="primary" onClick={send}>
            Send
          </button>
          <button onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      )}
      {sent && <div className="muted small">{sent}</div>}
    </div>
  )
}

// ---- Shared design system: the master's side ----

type Run = (action: () => Promise<DesignView | void>) => Promise<void>

function MasterSection(props: { project: Project; view: DesignView; run: Run; onError: (text: string) => void }) {
  const { project, view, run, onError } = props
  const share = view.share
  const [picking, setPicking] = useState<Set<string> | null>(null)
  const [confirmPush, setConfirmPush] = useState(false)
  const [breaking, setBreaking] = useState<string | null>(null)
  const [pushing, setPushing] = useState(false)
  const [pushed, setPushed] = useState<DesignPushResult['results'] | null>(null)
  useEffect(() => {
    setPicking(null)
    setConfirmPush(false)
    setBreaking(null)
    setPushed(null)
  }, [project.id])

  if (share.role === 'subscriber') return null
  if (share.role === 'standalone') {
    return (
      <div className="ds-section">
        <div className="section-title">Shared design system</div>
        <div className="ds-command">
          <div className="ds-command-title">Master design system</div>
          <div className="muted small">
            Make this project the master design system to share it with your other projects. Projects you link follow it, and it becomes the only place their design
            changes.
          </div>
          <div className="row">
            <button onClick={() => run(() => api.designMakeMaster(project.id))}>Make this the master design system</button>
          </div>
        </div>
      </div>
    )
  }

  const subscribers = share.subscribers ?? []
  const candidates = share.candidates ?? []
  const source = share.source
  const okNames = (pushed ?? []).filter((r) => r.ok).map((r) => r.name)
  const push = async () => {
    setConfirmPush(false)
    setPushing(true)
    setPushed(null)
    try {
      const result = await api.designPush(project.id)
      await run(async () => result.view)
      setPushed(result.results)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setPushing(false)
    }
  }
  const toggle = (id: string) =>
    setPicking((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="ds-section">
      <div className="section-title">Shared design system</div>
      <div className="ds-command">
        <div className="ds-command-title">This is the master design system</div>
        <div className="muted small">
          Linked projects follow this design system{source ? ` (${source.name ?? shortId(source.projectId)} on claude.ai/design)` : ''} and can&apos;t change their own.
          Push points each of them at it: it writes only their .design-sync/config.json and a link note beside it, nothing else.
        </div>
        {share.noSource && <div className="info-line ds-warn">{share.noSource}</div>}
        {subscribers.length === 0 ? (
          <div className="muted small">No projects linked yet.</div>
        ) : (
          subscribers.map((s) => (
            <div key={s.id} className="ds-run ds-linked">
              <div className="thread-main">
                <div className="thread-title">{s.name}</div>
                <div className="thread-sub">{s.pushedAt ? `Last push ${new Date(s.pushedAt).toLocaleString()} · ${ago(s.pushedAt)}` : 'Linked · not pushed yet'}</div>
              </div>
              {breaking === s.id ? (
                <>
                  <button
                    className="primary"
                    onClick={() =>
                      run(async () => {
                        setBreaking(null)
                        return api.designBreakLink(project.id, s.id)
                      })
                    }
                  >
                    Break Design link
                  </button>
                  <button onClick={() => setBreaking(null)}>Cancel</button>
                </>
              ) : (
                <button className="text-button" title={`Make ${s.name} standalone again; its design files stay where they are`} onClick={() => setBreaking(s.id)}>
                  Break Design link
                </button>
              )}
            </div>
          ))
        )}
        {picking && (
          <div className="ds-pick">
            <div className="muted small">Pick the projects that should follow this design system. Nothing is written into them until you press Push.</div>
            {candidates.length === 0 && <div className="muted small">There are no other projects in Evani.App to link.</div>}
            {candidates.map((c) => (
              <label key={c.id} className={c.blocked ? 'muted' : ''} title={c.blocked ?? ''}>
                <input type="checkbox" disabled={!!c.blocked} checked={picking.has(c.id)} onChange={() => toggle(c.id)} />
                <span>{c.name}</span>
                {c.blocked && <span className="small"> · {c.blocked}</span>}
              </label>
            ))}
            <div className="row end">
              <button onClick={() => setPicking(null)}>Cancel</button>
              <button
                className="primary"
                disabled={!picking.size}
                onClick={() =>
                  run(async () => {
                    const next = await api.designLinkProjects(project.id, [...picking])
                    setPicking(null)
                    return next
                  })
                }
              >
                Link {picking.size ? plural(picking.size, 'project') : 'projects'}
              </button>
            </div>
          </div>
        )}
        {confirmPush && (
          <div className="ds-confirm">
            <span>
              Push this design system to {plural(subscribers.length, 'linked project')}? Each one&apos;s .design-sync/config.json is pointed at it and a link note is written
              beside it. Nothing else in those folders changes.
            </span>
            <button className="primary" onClick={() => void push()}>
              Push
            </button>
            <button onClick={() => setConfirmPush(false)}>Cancel</button>
          </div>
        )}
        {pushed && <div className="muted small">{okNames.length ? `Pushed to ${okNames.join(', ')}.` : 'Nothing was pushed.'}</div>}
        {(pushed ?? [])
          .filter((r) => !r.ok)
          .map((r) => (
            <div key={r.id} className="error-line">
              {r.name}: {r.error}
            </div>
          ))}
        <div className="row">
          {!picking && <button onClick={() => setPicking(new Set())}>Link projects…</button>}
          {!confirmPush && (
            <button
              className="primary"
              disabled={pushing || !source || !subscribers.length}
              title={!subscribers.length ? 'Link a project first' : !source ? share.noSource : 'Point every linked project at this design system'}
              onClick={() => setConfirmPush(true)}
            >
              {pushing ? 'Pushing…' : 'Push to linked projects'}
            </button>
          )}
          <span className="spacer" />
          <button
            className="text-button"
            disabled={subscribers.length > 0}
            title={subscribers.length ? 'Break the linked projects’ Design links first' : 'This project stops being the master design system'}
            onClick={() => run(() => api.designUnsetMaster(project.id))}
          >
            Stop being the master
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- "Link a design system…": a dropdown of the other projects to follow ----

// Picking one links straight away (this project follows it; it becomes a master if it
// wasn't). Projects that can't be picked are shown greyed with the reason. The old way,
// pasting a claude.ai/design link, stays as the last line of the list.
function FollowPicker(props: { project: Project; view: DesignView; run: Run; label: string; className?: string; onPasteLink: () => void }) {
  const { project, view, run, label, className, onPasteLink } = props
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => setOpen(false), [project.id])
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  const follow = view.share.follow
  const options = follow?.options ?? []
  const stop = follow?.blocked
  return (
    <span className="ds-follow" ref={box}>
      <button className={className} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div className="ds-follow-menu" role="listbox" aria-label="Projects to follow">
          <div className="ds-follow-head muted small">Follow the design system of…</div>
          {stop && <div className="ds-follow-note">{stop}</div>}
          {!stop && options.length === 0 && <div className="ds-follow-note">There are no other projects in Evani.App to follow.</div>}
          {options.map((o) => {
            const off = !!stop || !!o.blocked
            return (
              <button
                key={o.id}
                role="option"
                aria-selected={false}
                aria-disabled={off}
                disabled={off}
                className="ds-follow-item"
                title={o.blocked ?? stop ?? `Follow ${o.name}'s design system`}
                onClick={() => {
                  setOpen(false)
                  void run(() => api.designFollow(project.id, o.id))
                }}
              >
                <span className="ds-follow-name">{o.name}</span>
                {(o.blocked || o.note) && <span className="small muted">{o.blocked ? o.blocked : o.note}</span>}
              </button>
            )
          })}
          <button
            className="ds-follow-item ds-follow-paste"
            onClick={() => {
              setOpen(false)
              onPasteLink()
            }}
          >
            <span className="small">Paste a claude.ai/design link instead…</span>
          </button>
        </div>
      )}
    </span>
  )
}

// ---- Shared design system: a subscriber's banner ----

function ControlledBanner(props: { project: Project; view: DesignView; run: Run }) {
  const { project, view, run } = props
  const share = view.share
  const [confirming, setConfirming] = useState(false)
  useEffect(() => setConfirming(false), [project.id])
  if (share.role !== 'subscriber' || !share.master) return null
  const master = share.master
  return (
    <div className="ds-section">
      <div className="ds-command ds-controlled">
        <div className="ds-command-title">Controlled by {master.name}</div>
        <div className="muted small">
          This project&apos;s design system comes from {master.name}, the master design system
          {share.designProjectId ? ` (${share.designName ?? shortId(share.designProjectId)} on claude.ai/design)` : ''}. It&apos;s changed there and pushed here, so this
          project can&apos;t sync or create its own.
        </div>
        <div>
          {share.pushedAt ? (
            <>
              Last push <strong>{new Date(share.pushedAt).toLocaleString()}</strong> <span className="muted small">{ago(share.pushedAt)}</span>
            </>
          ) : (
            <span className="muted">Linked, not pushed yet: this changes when {master.name} presses Push.</span>
          )}
        </div>
        {!master.exists && (
          <div className="info-line ds-warn">{master.name} is no longer in Evani.App. Break the Design link to manage this project&apos;s design system yourself.</div>
        )}
        <div className="row">
          {view.link && (
            <button onClick={() => run(() => api.designOpen(project.id))} title="Open the master's design system on claude.ai">
              Open in claude.ai
            </button>
          )}
          <span className="spacer" />
          {!confirming && <button onClick={() => setConfirming(true)}>Break Design link</button>}
        </div>
        {confirming && (
          <div className="ds-confirm">
            <span>
              Make this project standalone? It stops following {master.name}, its own Sync and Create commands come back, and the design files it has stay where they are.
            </span>
            <button
              className="primary"
              onClick={() =>
                run(async () => {
                  setConfirming(false)
                  return api.designBreakLink(project.id)
                })
              }
            >
              Break Design link
            </button>
            <button onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        )}
      </div>
    </div>
  )
}

// ---- A live preview: mounted once it scrolls into view, scaled to fit ----

// ---- Each Claude account's design permission (status only: src/main/designAccessCore.ts) ----
// An account without it (or unknown) gets a button that opens the usual one-time
// /design-login window as that account. Only the user's click opens it.

const ACCESS_WORD: Record<YesNoUnknown, string> = { yes: 'Yes', no: 'No', unknown: 'Unknown' }

function AccountAccess(props: { project: Project; canOpen: boolean; onError: (text: string) => void }) {
  const { project, canOpen, onError } = props
  const [list, setList] = useState<AccountDesignAccess[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [opened, setOpened] = useState<string | null>(null)
  const check = async () => {
    setChecking(true)
    try {
      setList(await api.designAccess(project.id))
    } catch (e) {
      onError(errorText(e))
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    setList(null)
    setOpened(null)
    void check()
  }, [project.id])
  const open = async (a: AccountDesignAccess) => {
    try {
      await api.designLoginTerminal(project.id, a.id)
      setOpened(a.id)
    } catch (e) {
      onError(errorText(e))
    }
  }
  return (
    <div className="ds-access">
      <div className="row ds-access-head">
        <span className="small">Design permission per Claude account</span>
        <button className="link" disabled={checking} onClick={() => void check()}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>
      {!list ? (
        <div className="muted small">Checking your accounts…</div>
      ) : (
        list.map((a) => (
          <div key={a.id} className="row wrap ds-access-row" title={a.reason}>
            <span className="ds-access-name">
              {a.account}
              {a.isProjectAccount ? <span className="muted small"> · this project</span> : null}
            </span>
            <span className={`pill ds-access-${a.signedIn}`}>Signed in: {ACCESS_WORD[a.signedIn]}</span>
            <span className={`pill ds-access-${a.designGrant}`}>Design permission: {ACCESS_WORD[a.designGrant]}</span>
            {a.designGrant !== 'yes' &&
              (canOpen ? (
                <button onClick={() => void open(a)}>{a.designGrant === 'unknown' ? 'Check by giving permission' : 'Give design permission'}</button>
              ) : (
                <span className="muted small">
                  Run <code>claude {LOGIN_COMMAND}</code> signed in as this account.
                </span>
              ))}
            {opened === a.id && <span className="muted small">A Claude Code window opened as {a.account}. Finish in your browser, then press Check again.</span>}
          </div>
        ))
      )}
    </div>
  )
}

function Preview({ src, card, expanded }: { src: string; card: DesignCard; expanded: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState(false)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setShown(true), { rootMargin: '200px' })
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    io.observe(el)
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => {
      io.disconnect()
      ro.disconnect()
    }
  }, [])
  // A card that declares a viewport is drawn at that size; others at a readable width.
  const vw = card.viewport?.width ?? Math.max(width, expanded ? 900 : 560)
  const vh = card.viewport?.height ?? (expanded ? 900 : 700)
  const scale = width ? Math.min(1, width / vw) : 0.5
  const height = Math.round(Math.min(vh * scale, expanded ? 720 : 220))
  return (
    <div ref={box} className="ds-frame" style={{ height }}>
      {shown && (
        <iframe
          src={src}
          title={card.name}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          loading="lazy"
          style={{ width: vw, height: vh, transform: `scale(${scale})` }}
        />
      )}
    </div>
  )
}

// ---- The tab ----

export default function DesignPanel({ project, changes, visible, onSummary }: Props) {
  const [view, setView] = useState<DesignView | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [linking, setLinking] = useState<{ input: string; name: string } | null>(null)
  const [previews, setPreviews] = useState(() => localStorage.getItem('designPreviews') !== 'off')
  const [onlyChanged, setOnlyChanged] = useState(false)
  const [search, setSearch] = useState('')
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<string | null>(null)
  const [showAllRuns, setShowAllRuns] = useState(false)
  const chat = useChat(project.id)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const apply = (next: DesignView) => {
    setView(next)
    onSummary({ cards: next.local.cards.length, changed: next.changed, ...(next.lastSync ? { lastSync: next.lastSync } : {}), linked: !!next.link })
  }

  const load = async () => {
    setLoading(true)
    try {
      apply(await api.designView(project.id))
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setView(null)
    setLinking(null)
    void load()
  }, [project.id])

  // Files changed on disk: look again (only while the tab is showing).
  useEffect(() => {
    if (!visible || !changes.version) return
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void load(), 3000)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [changes.version, visible])

  const run = async (action: () => Promise<DesignView | void>) => {
    setError('')
    try {
      const next = await action()
      if (next) apply(next)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const cards = view?.local.cards ?? []
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase()
    const map = new Map<string, DesignCard[]>()
    for (const card of cards) {
      if (onlyChanged && !card.changes) continue
      if (q && !card.name.toLowerCase().includes(q) && !card.group.toLowerCase().includes(q)) continue
      if (!map.has(card.group)) map.set(card.group, [])
      map.get(card.group)!.push(card)
    }
    return [...map.entries()]
  }, [cards, onlyChanged, search])

  if (!view) {
    return <div className="design">{error ? <div className="error-line">{error}</div> : <p className="muted">Looking for the design system…</p>}</div>
  }

  const { link, local, history, commands, share } = view
  const controlled = share.role === 'subscriber'
  const pinned = local.config?.projectId
  const busy = !!chat?.busy
  const sync = syncCommand(link, pinned)
  const create = createCommand(project.name, pinned)
  const notOffered =
    commands.known && !commands.sync
      ? "This project's Claude Code doesn't offer /design-sync. It needs a claude.ai login (not an API key or a cloud provider), and your organisation has to allow Claude Design."
      : undefined
  const changedCount = view.changed ?? 0
  const runs = showAllRuns ? history.runs : history.runs.slice(0, 8)
  const suggested = !link ? history.runs.find((r) => r.projectId) : undefined

  const togglePreviews = () => {
    localStorage.setItem('designPreviews', previews ? 'off' : 'on')
    setPreviews(!previews)
  }
  const toggleGroup = (group: string) =>
    setClosed((prev) => {
      const next = new Set(prev)
      if (next.has(group)) next.delete(group)
      else next.add(group)
      return next
    })

  const runRow = (r: DesignSyncRun) => (
    <div key={r.id} className="ds-run">
      <div className="thread-main">
        <div className="thread-title">
          <span className={`pill ds-status ${r.status}`}>{r.status === 'no-upload' ? 'nothing uploaded' : r.status}</span>
          <span title={new Date(r.startedAt).toLocaleString()}>{new Date(r.endedAt || r.startedAt).toLocaleString()}</span>
          <span className="muted small">{ago(r.endedAt || r.startedAt)}</span>
        </div>
        <div className="thread-sub" title={r.lastError ?? ''}>
          {r.projectId ? `${r.projectName ?? 'Project'} (${shortId(r.projectId)})` : 'No project yet'}
          {r.createdProject ? ' · created' : ''}
          {` · ${plural(r.written, 'file')} written · ${r.deleted} deleted`}
          {r.planned ? ` · plan: ${plural(r.planned.writes, 'write pattern')}, ${r.planned.deletes} delete` : ''}
          {r.errors ? ` · ${plural(r.errors, 'error')}` : ''}
          {r.agentId ? ' · by a worker' : ''}
          {r.hint ? ` · /design-sync ${r.hint}` : ''}
        </div>
      </div>
      {r.projectId && (
        <button className="text-button" title="Open this project on claude.ai" onClick={() => run(() => api.designOpen(project.id, r.projectId))}>
          Open
        </button>
      )}
      {r.projectId && !controlled && link?.projectId !== r.projectId && (
        <button className="text-button" title="Link this project to the claude.ai/design project this run used" onClick={() => run(() => api.designLink(project.id, r.projectId!, r.projectName))}>
          Link
        </button>
      )}
      {r.sessionId && (
        <button className="text-button" title="Open the conversation this run was in" onClick={() => openTranscript(project, { sessionId: r.sessionId, ...(r.agentId ? { agentId: r.agentId } : {}) })}>
          Transcript
        </button>
      )}
    </div>
  )

  return (
    <div className="design">
      <div className="next-steps-header">
        <div className="thread-main">
          <h2>Design system</h2>
          <div className="muted small">
            {view.lastSync
              ? `Last sync ${ago(view.lastSync)}${view.lastSyncFrom === 'anchor' ? ' (from the local sync anchor, _ds_sync.json)' : ''} · ${plural(changedCount, 'component')} changed since`
              : cards.length
                ? 'Not synced from this computer yet.'
                : 'Claude Code’s /design-sync keeps a React component library in sync with claude.ai/design.'}
          </div>
        </div>
        <button disabled={loading} onClick={() => void load()} title="Look at the folder and the transcripts again">
          {loading ? 'Looking…' : 'Refresh'}
        </button>
      </div>

      {error && <div className="error-line">{error}</div>}
      {history.error && <div className="error-line">{history.error}</div>}

      {/* A subscriber: controlled by the master project */}
      <ControlledBanner project={project} view={view} run={run} />

      {/* The linked design system (a subscriber's comes from its master) */}
      <div className="ds-section" hidden={controlled}>
        {link && !linking ? (
          <div className="row wrap">
            <span>
              Linked to <strong>{link.name || 'a claude.ai/design project'}</strong>
              {link.projectId && <span className="muted"> ({shortId(link.projectId)})</span>}
            </span>
            <span className="spacer" />
            <button className="primary" onClick={() => run(() => api.designOpen(project.id))}>
              Open in claude.ai
            </button>
            <button onClick={() => setLinking({ input: link.url, name: link.name ?? '' })}>Change</button>
            <FollowPicker project={project} view={view} run={run} label="Follow a project…" className="text-button" onPasteLink={() => setLinking({ input: link.url, name: link.name ?? '' })} />
            <button className="text-button" onClick={() => run(() => api.designUnlink(project.id))}>
              Unlink
            </button>
          </div>
        ) : !linking ? (
          <div className="row wrap">
            <span className="muted">No claude.ai/design design system linked.</span>
            <span className="spacer" />
            {pinned && (
              <button title="The project .design-sync/config.json is pinned to" onClick={() => run(() => api.designLink(project.id, pinned))}>
                Link the pinned project ({shortId(pinned)})
              </button>
            )}
            {!pinned && suggested?.projectId && (
              <button onClick={() => run(() => api.designLink(project.id, suggested.projectId!, suggested.projectName))}>
                Link {suggested.projectName ?? shortId(suggested.projectId)} (last synced to)
              </button>
            )}
            <FollowPicker project={project} view={view} run={run} label="Link a design system…" onPasteLink={() => setLinking({ input: '', name: '' })} />
          </div>
        ) : null}
        {linking && (
          <div className="step-form">
            <Dictate>
              <input
                autoFocus
                placeholder="https://claude.ai/design/p/… or the project id"
                value={linking.input}
                onChange={(e) => setLinking({ ...linking, input: e.target.value })}
              />
            </Dictate>
            <Dictate>
              <input placeholder="Name (optional), e.g. Acme DS" value={linking.name} onChange={(e) => setLinking({ ...linking, name: e.target.value })} />
            </Dictate>
            <div className="row end">
              <button onClick={() => setLinking(null)}>Cancel</button>
              <button
                className="primary"
                disabled={!linking.input.trim()}
                onClick={() =>
                  run(async () => {
                    const next = await api.designLink(project.id, linking.input, linking.name)
                    setLinking(null)
                    return next
                  })
                }
              >
                Save
              </button>
            </div>
          </div>
        )}
        {pinned && link?.projectId && link.projectId !== pinned && (
          <div className="info-line ds-warn">
            This repo&apos;s .design-sync/config.json is pinned to {shortId(pinned)}, not the linked project. /design-sync uses the pinned one.
          </div>
        )}
      </div>

      {/* Master design system: share it with other projects */}
      <MasterSection project={project} view={view} run={run} onError={setError} />

      {/* Commands: you start them */}
      <div className="ds-section">
        <div className="section-title">Commands</div>
        {!commands.known && <div className="muted small">The orchestrator hasn&apos;t started yet, so which commands it offers isn&apos;t known.</div>}
        {share.pinnedToMaster && (
          <div className="info-line ds-warn">
            This project&apos;s .design-sync/config.json still points at {share.pinnedToMaster}&apos;s design system, so a sync from here would upload into it. Remove projectId
            from that file to start a design system of its own.
          </div>
        )}
        {controlled ? (
          <div className="info-line">
            Sync and Create are off here: {share.master?.name} is the only source of this project&apos;s design system. Break the Design link above to use them again.
          </div>
        ) : (
          <>
            <CommandRow project={project} title="Sync with design system" command={sync} unavailable={notOffered} busy={busy} onError={setError} />
            <CommandRow project={project} title="Create design system from this project" command={create} unavailable={notOffered} busy={busy} onError={setError} />
          </>
        )}
        <div className="ds-command">
          <div className="ds-command-title">Connect design login</div>
          <div className="muted small">
            Only needed if a sync reports that DesignSync needs design-system authorization. <code>{LOGIN_COMMAND}</code> runs in an interactive Claude Code
            terminal (it isn&apos;t offered in this chat): it opens your browser to authorise access, and this project&apos;s chats reuse it afterwards.
          </div>
          <div className="row">
            {view.loginTerminal ? (
              <button onClick={() => run(() => api.designLoginTerminal(project.id))}>Open a Claude Code terminal for {LOGIN_COMMAND}</button>
            ) : (
              <span className="muted small">
                Run <code>claude {LOGIN_COMMAND}</code> in a terminal in the project folder.
              </span>
            )}
          </div>
          <AccountAccess project={project} canOpen={view.loginTerminal} onError={setError} />
        </div>
        {(commands.consent || !commands.known) && (
          <CommandRow
            project={project}
            title="Grant agent access"
            command={{ text: CONSENT_COMMAND, note: 'If a sync says you haven’t granted Claude agent access to your Design projects.' }}
            busy={busy}
            onError={setError}
          />
        )}
      </div>

      {/* What's in the folder */}
      <div className="ds-section">
        <div className="section-title">In this project</div>
        <div className="row wrap ds-facts">
          <span className="pill">{plural(cards.length, 'component')}</span>
          {controlled && share.master && (
            <span className="pill ds-from" title={share.pushedAt ? `Pushed ${new Date(share.pushedAt).toLocaleString()}` : 'Not pushed yet'}>
              design system from {share.master.name}
              {share.designProjectId ? ` · ${share.designName ?? shortId(share.designProjectId)}` : ''}
            </span>
          )}
          {local.libraries.map((l) => (
            <span key={l.root} className="pill" title={[l.manifest, l.anchor && `${l.anchor.path} (${new Date(l.anchor.mtimeMs).toLocaleString()})`].filter(Boolean).join('\n')}>
              {l.root}/ · {l.cards}
              {l.bundle ? ' · bundle' : ''}
              {l.manifest ? ' · manifest' : ''}
            </span>
          ))}
          {local.config ? (
            <span className="pill" title={local.config.error ?? local.config.path}>
              {pinned ? `pinned to ${shortId(pinned)}` : 'config, not pinned'}
              {local.config.shape ? ` · ${local.config.shape}` : ''}
            </span>
          ) : (
            <span className="pill">no .design-sync/config.json</span>
          )}
          {local.tokens.length > 0 && (
            <span className="pill" title={local.tokens.map((t) => `${t.path}${t.cssVariables ? ` (${t.cssVariables} variables)` : ''}`).join('\n')}>
              {plural(local.tokens.length, 'token file')}
            </span>
          )}
          {local.cssVariables > 0 && <span className="pill">{plural(local.cssVariables, 'CSS variable')}</span>}
          {local.componentDirs.slice(0, 3).map((d) => (
            <span key={d.path} className="pill" title="A components folder">
              {d.path}/ · {d.entries}
            </span>
          ))}
          {local.storybook.length > 0 && <span className="pill" title={local.storybook.join('\n')}>Storybook</span>}
          {!local.react && <span className="pill" title="/design-sync converts React design systems">no React in package.json</span>}
          {local.docs.map((d) => (
            <span key={d} className="pill">
              {d.slice(d.lastIndexOf('/') + 1)}
            </span>
          ))}
        </div>
        {local.truncated && <div className="muted small">The folder is large; not everything was looked at.</div>}

        {cards.length === 0 ? (
          <div className="muted small ds-empty">
            No preview cards yet. /design-sync builds them in <code>ds-bundle/components/&lt;group&gt;/&lt;Name&gt;/&lt;Name&gt;.html</code>, each starting with{' '}
            <code>{'<!-- @dsCard group="…" -->'}</code>. Hand-made cards with that first line are found anywhere in the project.
          </div>
        ) : (
          <>
            <div className="row ds-toolbar">
              <Dictate>
                <input placeholder="Filter components" value={search} onChange={(e) => setSearch(e.target.value)} />
              </Dictate>
              <button className={onlyChanged ? 'primary' : ''} disabled={!view.changed} onClick={() => setOnlyChanged(!onlyChanged)}>
                Changed only{view.changed ? ` (${view.changed})` : ''}
              </button>
              <span className="spacer" />
              <button onClick={togglePreviews} title="Live previews run each card's own scripts in a sandboxed frame with no network">
                {previews ? 'Hide previews' : 'Show previews'}
              </button>
            </div>
            {groups.map(([group, list]) => {
              const isOpen = !closed.has(group)
              const changedHere = list.filter((c) => c.changes).length
              return (
                <div key={group} className="thread-section">
                  <button className="thread-section-header" onClick={() => toggleGroup(group)}>
                    <span className="chevron">{isOpen ? '▾' : '▸'}</span>
                    {group} <span className="muted">{list.length}</span>
                    {changedHere > 0 && <span className="pill ds-changed">{changedHere} changed</span>}
                  </button>
                  {isOpen && (
                    <div className="ds-grid">
                      {list.map((card) => {
                        const big = expanded === card.path
                        return (
                          <div key={card.path} className={`ds-card${big ? ' expanded' : ''}${card.changes ? ' changed' : ''}`}>
                            <div className="ds-card-head">
                              <span className="ds-card-name ellipsis" title={card.path}>
                                {card.name}
                              </span>
                              {card.changes && (
                                <span className="pill ds-changed" title={changeTitle(card.changes)}>
                                  changed
                                </span>
                              )}
                              <span className="spacer" />
                              <button className="icon-button small" title={big ? 'Smaller' : 'Larger'} onClick={() => setExpanded(big ? null : card.path)}>
                                {big ? '−' : '+'}
                              </button>
                            </div>
                            {previews && (
                              <Preview key={`${card.path}:${card.mtimeMs}`} src={`${view.previewBase}/${encodeRelPath(card.path)}?v=${Math.round(card.mtimeMs)}`} card={card} expanded={big} />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
            {groups.length === 0 && <div className="muted small">No components match.</div>}
          </>
        )}
      </div>

      {/* Sync history */}
      <div className="ds-section">
        <div className="section-title">Sync history</div>
        {history.runs.length === 0 ? (
          <div className="muted small">
            No /design-sync runs found in this project&apos;s conversations ({plural(history.files, 'transcript')} read).
          </div>
        ) : (
          <>
            {runs.map(runRow)}
            {history.runs.length > runs.length && (
              <button className="text-button" onClick={() => setShowAllRuns(true)}>
                Show all {history.runs.length}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
