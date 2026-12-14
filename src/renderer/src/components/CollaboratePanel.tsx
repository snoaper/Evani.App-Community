// Evani.Collaborate (Labs): work on one project with other Evani users, PC to PC, no cloud copy.
// The approved look is docs/collaboration/evani-collaborate-concept.html; the work is done in
// src/main/collab/ (pairing, consent, the goal and key decisions, leases, quarantine, chats, repo).
// Screens: start or join → the consent gate (one per person) → agree the goal → the workspace
// (folders | file with its lease and history | group chat and my private chat), plus Incoming files,
// People & roles and Repo. Sized by its own width (collaborate.css @container), never the window.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { attachTooLarge, COLLAB_ATTACH, type CollabAction, type CollabActResult, type CollabAttachmentView, type CollabRevisionView, type CollabView, type CollabWorkspaceView, type CollabRoleName } from '../../../shared/collab'
import { formatBytes } from '../../../shared/attachRule'
import { connectionLines, presenceText } from '../../../shared/collabStatus'
import { api } from '../util'
import { useImageAttach } from '../useImageAttach'
import Dictate from './Dictate'
import { AttachError, DropHint, ImagePickButton, ImageThumbs } from './ImageAttach'
import PremiumGate, { usePremium } from './PremiumGate' // Evani.Collaborate is part of Evani Plus
import '../collaborate.css'

type Nav = 'ws' | 'incoming' | 'people' | 'repo'
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('') || '?'
const ROLE: Record<CollabRoleName, string> = { owner: 'Owner', decider: 'Decider', contributor: 'Contributor', viewer: 'Viewer' }
const ago = (at: number) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(at).toLocaleDateString()
}
const size = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : n >= 1000 ? `${Math.round(n / 1000)} KB` : `${n} B`)

function Ic({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none', verticalAlign: -3 }}>
      <path d={d} />
    </svg>
  )
}
const I = {
  shared: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 20c0-3.3 2.7-6 6-6s6 2.7 6 6M14.5 14.2A6 6 0 0 1 22 20',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  warn: 'M12 3l10 18H2zM12 10v5M12 18v.5',
  bot: 'M4 8h16v12H4zM12 4v4M9 13v1M15 13v1',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
  box: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10'
}

export default function CollaboratePanel({ project, visible }: { project: Project; visible: boolean }) {
  const [view, setView] = useState<CollabView | null>(null)
  const [nav, setNav] = useState<Nav>('ws')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(() => {
    void api
      .collabView(project.id)
      .then(setView)
      .catch((e: unknown) => setNote({ ok: false, text: e instanceof Error ? e.message : String(e) }))
  }, [project.id])
  useEffect(() => {
    if (visible) load()
  }, [visible, load])
  useEffect(
    () =>
      api.onCollabChanged((id: string) => {
        if (id !== project.id) return
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(load, 120)
      }),
    [project.id, load]
  )
  // Lease timers and "just now" stay current while the tab is open.
  const [, tick] = useState(0)
  useEffect(() => {
    if (!visible) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [visible])

  const act = useCallback(
    async (a: CollabAction, okText?: string, opts?: { quiet?: boolean }): Promise<CollabActResult> => {
      // quiet: it says for itself how it went and may take a while (files going to the host), so the rest of the tab stays usable.
      if (!opts?.quiet) setBusy(true)
      try {
        const r = await api.collabAct(project.id, a)
        if (r.view) setView(r.view)
        if (!opts?.quiet) setNote(r.ok ? (okText || r.message ? { ok: true, text: r.message ?? okText ?? '' } : null) : { ok: false, text: r.why })
        return r
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e)
        if (!opts?.quiet) setNote({ ok: false, text: why })
        return { ok: false, why }
      } finally {
        if (!opts?.quiet) setBusy(false)
      }
    },
    [project.id]
  )

  if (!view) return <div className="collab-panel"><p className="muted" style={{ padding: 16 }}>Loading Evani.Collaborate…</p></div>
  // Evani Plus (checked on this PC by the main process): without it, only the locked screen.
  if (view.labs && !view.premium) return <PlusLocked />
  const w = view.workspace
  const waiting = w ? w.quarantine.filter((q) => q.state === 'waiting' || q.state === 'consent').length : 0
  return (
    <div className="collab-panel" data-test="collab-panel">
      {w && w.status === 'active' && (
        <nav className="collab-nav" aria-label="Evani.Collaborate">
          {(
            [
              ['ws', 'Workspace'],
              ['incoming', waiting ? `Incoming files (${waiting})` : 'Incoming files'],
              ['people', 'People & roles'],
              ['repo', 'Repo']
            ] as [Nav, string][]
          ).map(([id, label]) => (
            <button key={id} className={nav === id ? 'step on' : 'step'} onClick={() => setNav(id)} data-test={`collab-nav-${id}`}>
              {label}
            </button>
          ))}
          <span className="spacer" />
          <span
            className={`status ell ${w.online ? 'collab-ok' : 'collab-error'}`}
            data-test="collab-link-status"
            title={w.online ? (w.amHost ? 'This PC hosts the workspace.' : `Connected to ${w.hostName}’s PC${w.hostPath === 'relay' ? ' through Evani’s relay (sealed end to end; a little slower)' : w.hostPath === 'direct' ? ' directly' : ''}.`) : `${w.hostName}’s PC isn’t reachable: read only until it’s back.`}
          >
            {w.online ? (w.amHost ? '● Hosting' : `● ${w.hostName}${w.hostPath === 'relay' ? ' · via relay' : w.hostPath === 'direct' ? ' · direct' : ''}`) : `○ ${w.hostName} offline`}
          </span>
          {w.link.canPause && (
            <button className="collab-pausebtn" disabled={busy} onClick={() => void act({ kind: 'pause-link' })} title="Step out for a while: nothing is sent or received until you resume, and you keep working on your own copy. No new code is needed to come back." data-test="collab-pause-link">
              Pause link
            </button>
          )}
        </nav>
      )}
      {w && w.status === 'active' && <LinkBar w={w} busy={busy} act={act} />}
      <ConnectionBanner view={view} />
      {note && (
        <div className={note.ok ? 'collab-ok' : 'collab-error'} role="status" style={{ padding: '6px 14px', borderBottom: '1px solid var(--border)' }}>
          {note.text}{' '}
          <button className="text-button" onClick={() => setNote(null)} aria-label="Close">
            ×
          </button>
        </div>
      )}
      <div className="collab-body">
        {!view.labs ? (
          <div className="collab-locked">
            <h2>Evani.Collaborate is switched off</h2>
            <p className="muted">It is an early Labs feature. Switch it on in Settings › Tabs › Labs.</p>
          </div>
        ) : !w ? (
          <Start view={view} busy={busy} act={act} />
        ) : w.status !== 'active' ? (
          <Away w={w} busy={busy} act={act} />
        ) : nav === 'incoming' ? (
          <Incoming w={w} busy={busy} act={act} />
        ) : nav === 'people' ? (
          <People w={w} view={view} busy={busy} act={act} />
        ) : nav === 'repo' ? (
          <Repo w={w} busy={busy} act={act} />
        ) : w.consents.length ? (
          <Consent w={w} busy={busy} act={act} />
        ) : !w.goal ? (
          <Goal w={w} busy={busy} act={act} />
        ) : (
          <Workspace view={view} w={w} project={project} busy={busy} act={act} onIncoming={() => setNav('incoming')} />
        )}
      </div>
    </div>
  )
}

type Act = (a: CollabAction, okText?: string, opts?: { quiet?: boolean }) => Promise<CollabActResult>

// ---- The link: paused or not, the file check after a pause, and files changed on both sides ----

const joinNames = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function pausedLine(w: CollabWorkspaceView): string {
  const { link } = w
  const others = link.by.filter((p) => !p.me).map((p) => p.name)
  const since = link.by.length ? ` at ${clock(Math.min(...link.by.map((p) => p.at)))}` : ''
  if (link.waitingFor.length) {
    if (!link.paused) return `${joinNames(others)} paused their link${since}. They get nothing until they resume; everyone else carries on.`
    return `${joinNames(others)} paused the link${since}. Nothing is sent or received until ${others.length > 1 ? 'they resume' : `${others[0]} resumes`}. You can keep working on your own copy; your changes are shared then.`
  }
  if (others.length) return `You and ${joinNames(others)} paused the link${since}. It reconnects once you have all resumed. Keep working on your own copy; your changes are shared then.`
  return `You paused the link${since}. Nothing is sent or received until you resume. Keep working on your own copy; your changes are shared then.`
}

function relinkLine(r: NonNullable<CollabWorkspaceView['relink']>): string {
  const parts = [`${r.checked} file${r.checked === 1 ? '' : 's'} checked`, ...(r.sent ? [`${r.sent} sent`] : []), ...(r.received ? [`${r.received} received`] : [])]
  const end = r.differs.length ? ` ${r.differs.length} still ${r.differs.length === 1 ? 'differs' : 'differ'}: ${r.differs.slice(0, 3).join(', ')}.` : r.identical === null ? ' The other person is on an older version, so the two sides couldn’t be compared file by file.' : ' Every file matches.'
  return `Back in step${r.with ? ` with ${r.with}` : ''}: ${parts.join(', ')}.${end}`
}

function LinkBar({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const { link, relink, conflicts } = w
  const [showConflicts, setShowConflicts] = useState(false)
  const held = link.by.length > 0
  const waitingOnReview = relink ? [...relink.waiting, ...relink.waitingThere] : []
  const relinkFull = relink
    ? [
        relinkLine(relink),
        ...(relink.kept.length ? [`Stays on this PC only: ${relink.kept.slice(0, 5).map((k) => `${k.path} (${k.why})`).join('; ')}.`] : []),
        ...(waitingOnReview.length ? [`Waiting for a review: ${waitingOnReview.slice(0, 5).join(', ')}.`] : [])
      ].join(' ')
    : ''
  if (!held && !link.checking && !relink && !conflicts.length) return null
  return (
    <div className="collab-linkstack">
      {held && (
        <div className="collab-linkbar paused" role="status" data-test="collab-link-paused">
          <Ic d={I.warn} />
          <span className="text" data-test="collab-paused-text">
            {pausedLine(w)}
          </span>
          {link.canResume && (
            <button className="primary pill" disabled={busy} onClick={() => void act({ kind: 'resume-link' })} data-test="collab-resume-link">
              Resume link
            </button>
          )}
        </div>
      )}
      {link.checking && !link.paused && (
        <div className="collab-linkbar" role="status" data-test="collab-link-checking">
          <span className="text">Checking every shared file with the other side, so both are the same…</span>
        </div>
      )}
      {relink && !link.checking && (
        <div className="collab-linkbar done" role="status" data-test="collab-relink-summary">
          <span className="text ell" title={relinkFull}>
            {relinkFull}
          </span>
          <button className="text-button" disabled={busy} onClick={() => void act({ kind: 'relink-seen' })} aria-label="Close">
            ×
          </button>
        </div>
      )}
      {conflicts.length > 0 && (
        <div className="collab-linkbar conflict" role="status" data-test="collab-conflicts">
          <Ic d={I.warn} />
          <span className="text">
            {conflicts.length === 1 ? 'A file changed on both sides' : `${conflicts.length} files changed on both sides`} while you were apart. Nothing was lost: both versions are kept.
          </span>
          <button disabled={busy} onClick={() => setShowConflicts((x) => !x)} aria-expanded={showConflicts} data-test="collab-conflicts-toggle">
            {showConflicts ? 'Hide' : 'Show'}
          </button>
        </div>
      )}
      {showConflicts &&
        conflicts.map((c) => (
          <div className="collab-linkbar conflict item" role="status" key={c.id} data-test="collab-conflict">
            <span className="text">{c.text}</span>
            <button disabled={busy} onClick={() => void act({ kind: 'conflict-sorted', id: c.id })} title="You have looked at both versions. This only clears the note: no file changes.">
              Sorted
            </button>
          </div>
        ))}
    </div>
  )
}

// The group chat's unsent words, kept across a pause, a tab change and a restart.
const draftKey = (wsId: string) => `collab-room-draft:${wsId}`
function readDraft(wsId: string): string {
  try {
    return localStorage.getItem(draftKey(wsId)) ?? ''
  } catch {
    return ''
  }
}
function writeDraft(wsId: string, text: string): void {
  try {
    if (text) localStorage.setItem(draftKey(wsId), text)
    else localStorage.removeItem(draftKey(wsId))
  } catch {
    /* it just isn't kept */
  }
}

// ---- Evani Plus: the locked screen (the app's own upgrade card, as the Mail tab shows it) ----

function PlusLocked() {
  const premium = usePremium()
  return (
    <div className="collab-panel" data-test="collab-plus-locked">
      <div className="collab-body">
        <div className="collab-plus">{premium ? <PremiumGate feature="collab" view={premium} /> : null}</div>
      </div>
    </div>
  )
}

// ---- Offline and connection states (stage 2): src/shared/collabStatus.ts says what ----

function ConnectionBanner({ view }: { view: CollabView }) {
  const lines = connectionLines(view)
  if (!lines.length) return null
  return (
    <div className="collab-netbar" role="status">
      {lines.map((l) => (
        <div key={l.test} className={`collab-netbar-line ${l.level === 'bad' ? 'collab-error' : 'collab-warnline'}`} data-test={l.test} title={l.text}>
          {l.text}
        </div>
      ))}
    </div>
  )
}

const seenText = (m: { online: boolean; lastSeen?: number; path?: string }) => presenceText(m, ago)

// ---- Start or join ----

function Start({ view, busy, act }: { view: CollabView; busy: boolean; act: Act }) {
  const [name, setName] = useState('')
  const [rule, setRule] = useState<'all' | 'majority'>('all')
  const [code, setCode] = useState('')
  const [who, setWho] = useState(view.me.name)
  const saveName = () => {
    const n = who.trim()
    if (n && n !== view.me.name) void api.setSettings({ collabName: n })
  }
  return (
    <div className="collab-centre">
      <div className="collab-card">
        <div className="collab-row">
          <div className="collab-field">
            <label htmlFor="collab-who">Your name, as the others see it</label>
            <Dictate>
              <input id="collab-who" type="text" value={who} maxLength={60} onChange={(e) => setWho(e.target.value)} onBlur={saveName} />
            </Dictate>
          </div>
          <span className="muted mono ell" title={`Your Evani key: ${view.me.fingerprintFull}`}>
            Your Evani key: ed25519 · {view.me.fingerprint}
          </span>
        </div>
      </div>
      <div className="collab-grid2">
        <div className="collab-card">
          <h2>Start a collaboration</h2>
          <p className="muted">
            You host it from this PC. The folder <span className="mono">shared/</span> in this project ({view.sharedFolder.files} file{view.sharedFolder.files === 1 ? '' : 's'}, {size(view.sharedFolder.bytes)}) becomes the shared working area. Nothing is shared until each person has passed the consent step.
          </p>
          {!!view.sharedFolder.links.length && <p className="collab-error">The shared folder has links or junctions, which are never shared: {view.sharedFolder.links.join(', ')}</p>}
          <div className="collab-row">
            <div className="collab-field">
              <label htmlFor="collab-name">Workspace name</label>
              <Dictate>
                <input id="collab-name" type="text" value={name} maxLength={80} placeholder="Meadow and castle level" onChange={(e) => setName(e.target.value)} />
              </Dictate>
            </div>
            <div className="collab-field" style={{ flex: '0 1 220px' }}>
              <label htmlFor="collab-rule">Key decisions</label>
              <select id="collab-rule" value={rule} onChange={(e) => setRule(e.target.value === 'majority' ? 'majority' : 'all')}>
                <option value="all">Every Decider must agree</option>
                <option value="majority">More than half of the Deciders</option>
              </select>
            </div>
          </div>
          <div className="collab-row" style={{ marginTop: 10 }}>
            <button className="primary pill" disabled={busy} onClick={() => (saveName(), void act({ kind: 'create', name: name.trim(), rule }))} data-test="collab-create">
              Start the workspace
            </button>
          </div>
        </div>
        <div className="collab-card">
          <h2>Join with a code</h2>
          <p className="muted">Paste the code someone sent you. You’ll see who it belongs to, and agree to work with them, before anything is shared.</p>
          <div className="collab-row">
            <Dictate>
              <input type="text" value={code} placeholder="EVN-xxxx-xxxx-xxxx" style={{ flex: '1 1 200px' }} onChange={(e) => setCode(e.target.value)} aria-label="Invite code" />
            </Dictate>
            <button className="primary pill" disabled={busy || !code.trim()} onClick={() => (saveName(), void act({ kind: 'join', code }))} data-test="collab-join">
              Find them
            </button>
          </div>
          <p className="muted" style={{ fontSize: 12 }}>
            Join from a project whose <span className="mono">shared/</span> folder is empty, so nothing of yours is shared by surprise.
          </p>
        </div>
      </div>
      <div className="collab-card">
        <h3>How the PCs reach each other (no cloud storage)</h3>
        <svg className="collab-diagram" viewBox="0 0 900 190" role="img" aria-label="Your PC and theirs connect directly; nothing is stored in between">
          <g fontFamily="system-ui, Segoe UI, sans-serif" fontSize="13" fill="currentColor">
            <rect x="20" y="50" width="200" height="90" rx="14" fill="none" stroke="currentColor" opacity="0.35" />
            <text x="120" y="84" textAnchor="middle" fontWeight="600">
              Your PC
            </text>
            <text x="120" y="106" textAnchor="middle" opacity="0.6" fontSize="12">
              files stay on disk here
            </text>
            <rect x="680" y="50" width="200" height="90" rx="14" fill="none" stroke="currentColor" opacity="0.35" />
            <text x="780" y="84" textAnchor="middle" fontWeight="600">
              Their PC
            </text>
            <text x="780" y="106" textAnchor="middle" opacity="0.6" fontSize="12">
              a full copy of the shared folder
            </text>
            <line x1="222" y1="95" x2="678" y2="95" stroke="var(--green)" strokeWidth="3" />
            <text x="450" y="86" textAnchor="middle" fill="var(--green)" fontWeight="600">
              Direct, end-to-end sealed
            </text>
            <text x="450" y="116" textAnchor="middle" opacity="0.6" fontSize="12">
              changed files, chat, leases
            </text>
            <text x="450" y="170" textAnchor="middle" opacity="0.6" fontSize="12">
              {view.notes[0] ?? (view.transport === 'iroh' ? 'No direct way? Evani’s relay passes the sealed packets on; it can’t read them.' : '')}
            </text>
          </g>
        </svg>
      </div>
    </div>
  )
}

function Away({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const [code, setCode] = useState('')
  const text =
    w.status === 'waiting'
      ? { h: `Waiting for the group to let you in`, p: `You reached ${w.hostName}’s PC for “${w.name}”. The people with a vote decide whether you join; nothing is shared with you until then, and until you’ve agreed to work with each of them.` }
      : w.status === 'declined'
        ? { h: 'The group didn’t let you in', p: 'Nothing was shared. Ask them for a new code if that was a mistake.' }
        : w.status === 'left'
          ? { h: 'You left this workspace', p: 'What was already shared stays in your shared folder; nothing new comes in.' }
          : w.removedSure
            ? { h: 'You were removed from this workspace', p: 'Nothing new is shared with you. What was already shared stays in your shared folder.' }
            : { h: 'You’re no longer in this workspace', p: 'You left, or the group removed you. Nothing new is shared with you. What was already shared stays in your shared folder.' }
  const reconnect = () => void act({ kind: 'rejoin', code: code.trim() }).then((r) => r.ok && setCode(''))
  return (
    <div className="collab-locked">
      <Ic d={I.lock} />
      <h2>{text.h}</h2>
      <p className="muted">{text.p}</p>
      {w.status !== 'waiting' && (
        <div className="collab-rejoin" data-test="collab-rejoin">
          <h3>Reconnect this workspace</h3>
          <p className="muted">Ask someone in it who can invite people for a new code (the Owner makes one in People &amp; roles). The group decides whether you come back. Your files stay, and are compared with everyone’s when you’re in: if a file changed on both sides, both versions are kept.</p>
          <div className="collab-row">
            <input type="text" className="mono" value={code} placeholder="EVN-7Q4K-M2XD-9PLA" onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && code.trim() && reconnect()} aria-label="New code" data-test="collab-rejoin-code" />
            <button className="primary pill" disabled={busy || !code.trim()} onClick={reconnect} data-test="collab-rejoin-go">
              Reconnect
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---- The consent gate (one person at a time) ----

function Consent({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const c = w.consents[0]
  const [ticked, setTicked] = useState(false)
  useEffect(() => setTicked(false), [c.key])
  return (
    <div className="collab-centre">
      <div className="collab-card collab-gate" role="dialog" aria-labelledby="collab-gate-title" data-test="collab-consent">
        <h2 id="collab-gate-title">{c.wording.title}</h2>
        {w.consents.length > 1 && <p className="muted" style={{ fontSize: 12 }}>1 of {w.consents.length} people to agree to work with.</p>}
        <div className="collab-peer">
          <span className="collab-avatar">{initials(c.name)}</span>
          <div style={{ minWidth: 0 }}>
            <b>{c.name}</b>
            {c.account ? ` · ${c.account}` : ''}
            <div className="muted mono ell" title={c.fingerprint}>
              key {c.fingerprint}
            </div>
          </div>
        </div>
        {c.need !== 'new' && <p className="collab-error">{c.note}</p>}
        <h3 style={{ marginTop: 14 }}>What will be shared with {c.name}</h3>
        <ul className="collab-list">
          <li>
            <Ic d={I.shared} /> <b>Shared:</b> {c.wording.shared}
          </li>
          <li>
            <Ic d={I.lock} /> <b>Never shared:</b> {c.wording.never}
          </li>
          <li>
            <Ic d={I.bot} /> {c.wording.agents}
          </li>
        </ul>
        <div className="collab-warn">
          <Ic d={I.warn} />
          <div>
            <b>{c.wording.warning.split('. ')[0]}.</b> {c.wording.warning.split('. ').slice(1).join('. ')}
          </div>
        </div>
        <label className="collab-tick">
          <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} data-test="collab-consent-tick" />
          <span>{c.wording.tick}</span>
        </label>
        <div className="collab-row" style={{ marginTop: 14 }}>
          <button className="primary pill" disabled={!ticked || busy} onClick={() => void act({ kind: 'consent', key: c.key })} data-test="collab-consent-accept">
            Accept and continue
          </button>
          <button disabled={busy} onClick={() => void act({ kind: 'revoke', key: c.key }, `${c.name} is cut off on this PC.`)} title="Refuse everything from them on this PC and propose removing them">
            Don’t work with {c.name}
          </button>
        </div>
        <p className="muted" style={{ fontSize: 11, margin: '10px 0 0' }}>
          {c.wording.footnote}
        </p>
      </div>
    </div>
  )
}

// ---- Agree the goal ----

function Goal({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const [text, setText] = useState(w.draft?.text ?? '')
  const [done, setDone] = useState((w.draft?.doneWhen ?? []).join('\n'))
  const draftKey = w.draft?.hash ?? ''
  useEffect(() => {
    setText(w.draft?.text ?? '')
    setDone((w.draft?.doneWhen ?? []).join('\n'))
  }, [draftKey])
  const changed = !w.draft || text.trim() !== w.draft.text || done.split('\n').map((s) => s.trim()).filter(Boolean).join('\n') !== w.draft.doneWhen.join('\n')
  return (
    <div className="collab-centre" style={{ maxWidth: 820 }}>
      <div className="collab-card collab-gate" data-test="collab-goal">
        <h2>
          <Ic d={I.target} /> Agree the goal before anyone starts
        </h2>
        <p className="muted" style={{ marginTop: 0 }}>
          One goal for the whole collaboration. Every agent works towards it, and after this it can only change if the people with a vote agree ({w.rule === 'all' ? 'every Decider' : 'more than half of the Deciders'}).
        </p>
        <label className="muted" htmlFor="collab-goal-text" style={{ display: 'block', margin: '10px 0 4px' }}>
          Goal
        </label>
        <Dictate>
          <textarea id="collab-goal-text" rows={2} value={text} maxLength={2000} disabled={!w.can.propose} onChange={(e) => setText(e.target.value)} />
        </Dictate>
        <label className="muted" htmlFor="collab-goal-done" style={{ display: 'block', margin: '10px 0 4px' }}>
          Done when (one per line)
        </label>
        <Dictate>
          <textarea id="collab-goal-done" rows={3} value={done} disabled={!w.can.propose} onChange={(e) => setDone(e.target.value)} />
        </Dictate>
        {w.can.propose && (
          <div className="collab-row" style={{ marginTop: 8 }}>
            <button disabled={busy || !text.trim() || !changed} onClick={() => void act({ kind: 'draft-goal', text: text.trim(), doneWhen: done.split('\n').map((s) => s.trim()).filter(Boolean) })}>
              {w.draft ? 'Save the changes (everyone agrees again)' : 'Propose this goal'}
            </button>
          </div>
        )}
        <h3 style={{ marginTop: 14 }}>Agreed by</h3>
        {w.members
          .filter((m) => m.role === 'owner' || m.role === 'decider')
          .map((m) => {
            const yes = !!w.draft?.agreedBy.includes(m.name)
            return (
              <div className="collab-sign" key={m.key}>
                <span className={m.me ? 'collab-avatar me' : 'collab-avatar'}>{initials(m.name)}</span>
                <b className="ell">{m.me ? 'You' : m.name}</b>
                <span className={`cb-badge ${yes ? 'cb-ok' : 'cb-warn'}`} style={{ marginLeft: 'auto' }}>
                  {yes ? '✓ Agreed' : m.me ? 'Not yet' : `Waiting for ${m.name}`}
                </span>
                {m.me && w.draft && !w.draft.iAgreed && !changed && (
                  <button className="primary pill" disabled={busy} onClick={() => void act({ kind: 'agree-goal', hash: w.draft!.hash })} data-test="collab-agree-goal">
                    I agree to this goal
                  </button>
                )}
              </div>
            )
          })}
        <p className="muted" style={{ fontSize: 12, margin: '12px 0 0' }}>
          Editing the text before everyone agrees resets the agreements. After that, changing the goal (or who is in, publishing, the voting rule) is a <b>key decision</b>: one person proposes it, the voters decide, and until they do the old goal stands.
        </p>
      </div>
    </div>
  )
}

// ---- The workspace ----

function Workspace({ view, w, project, busy, act, onIncoming }: { view: CollabView; w: CollabWorkspaceView; project: Project; busy: boolean; act: Act; onIncoming: () => void }) {
  const [sel, setSel] = useState<string | null>(null)
  const [chat, setChat] = useState<'room' | 'mine'>('room')
  const [proposing, setProposing] = useState(false)
  const file = w.files.find((f) => f.path === sel) ?? w.files[0] ?? null
  const open = w.decisions.filter((d) => d.state === 'open')
  const waiting = w.quarantine.filter((q) => q.state === 'waiting' || q.state === 'consent').length
  const others = w.members.filter((m) => !m.me)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="collab-goalbar" data-test="collab-goalbar">
        <Ic d={I.target} />
        <b>
          Agreed goal <span className="mono">v{w.goal!.v}</span>
        </b>
        <span className="ell" title={`${w.goal!.text}${w.goal!.doneWhen.length ? `\nDone when: ${w.goal!.doneWhen.join('; ')}` : ''}`}>
          {w.goal!.text}
        </span>
        <span className="cb-badge cb-ok ell" style={{ flex: '0 1 auto' }} title={`Agreed by ${w.goal!.agreedBy.join(', ')}`}>
          ✓ {w.goal!.agreedBy.join(' · ✓ ')}
        </span>
        {w.can.propose && (
          <button style={{ flex: 'none' }} onClick={() => setProposing((x) => !x)}>
            Propose a change
          </button>
        )}
      </div>
      {proposing && <ProposeGoal w={w} busy={busy} act={act} done={() => setProposing(false)} />}
      {open.map((d) => (
        <div className="collab-goalbar pending" key={d.id}>
          <Ic d={I.warn} />
          <b>Key decision open</b>
          <span className="ell" title={d.title}>
            {d.title}
            {d.byAgent ? ` (drafted by ${d.proposedBy}’s agent ${d.byAgent})` : ''}
          </span>
          <span className="cb-badge cb-warn ell" style={{ flex: '0 1 auto' }} title={`${d.votes.map((v) => `${v.yes ? '✓' : '✗'} ${v.name}`).join(', ')}${d.waitingFor.length ? `; waiting for ${d.waitingFor.join(', ')}` : ''}`}>
            {d.votes.map((v) => `${v.yes ? '✓' : '✗'} ${v.name}`).join(' · ')}
            {d.waitingFor.length ? ` · waiting for ${d.waitingFor.join(', ')}` : ''}
          </span>
          {d.canVote && (
            <>
              <button className="primary pill" style={{ flex: 'none' }} disabled={busy} onClick={() => void act({ kind: 'vote', id: d.id, yes: true })}>
                I agree
              </button>
              <button style={{ flex: 'none' }} disabled={busy} onClick={() => void act({ kind: 'vote', id: d.id, yes: false })}>
                Decline
              </button>
            </>
          )}
        </div>
      ))}
      <div className="collab-wswrap">
        <div className="collab-ws">
          <div className="collab-pane">
            <div className="collab-paneh">
              <Ic d={I.folder} />
              Folders
            </div>
            <div className="collab-peers">
              <span className="collab-chip" title="You">
                <span className="collab-avatar small me">{initials(view.me.name)}</span>You<span className="dot" />
              </span>
              {others.map((m) => (
                <span className="collab-chip" key={m.key} title={`${m.name} (${ROLE[m.role]}), ${m.paused ? 'has paused their link, ' : ''}${seenText(m)}`}>
                  <span className="collab-avatar small">{initials(m.name)}</span>
                  <span className="ell">{m.name}</span>
                  {m.paused && <span className="collab-paused-tag">paused</span>}
                  <span className={m.online ? 'dot' : 'dot off'} />
                </span>
              ))}
            </div>
            <div className="collab-paneb">
              <div className="collab-zone shared">
                <div className="collab-zoneh">
                  <Ic d={I.shared} />
                  SHARED WORKING AREA
                </div>
                <div className="collab-zonesub">{w.link.paused ? 'The link is paused: changes stay on this PC until it resumes, then they’re shared.' : 'Seen and edited by every agent here. Synced to everyone.'}</div>
                {w.files.length === 0 && <div className="collab-zonesub">No shared files yet.</div>}
                {w.files.map((f) => (
                  <button key={f.path} className={file?.path === f.path ? 'collab-node sel' : 'collab-node'} onClick={() => setSel(f.path)} title={f.path}>
                    <Ic d={I.file} />
                    <span className="name">{f.path}</span>
                    {f.lease ? <span className="lock" title={f.lease.holder}>✎ {f.lease.mine ? 'yours' : f.lease.peer}</span> : <span className="tag">{f.local === 'applied' ? `r${f.rev}` : f.local === 'waiting' ? 'review' : f.local}</span>}
                  </button>
                ))}
                <button className="collab-node" onClick={onIncoming}>
                  <Ic d={I.box} />
                  <span className="name">incoming (quarantine)</span>
                  {waiting > 0 && <span className="lock">{waiting} waiting</span>}
                </button>
              </div>
              <div className="collab-zone private">
                <div className="collab-zoneh">
                  <Ic d={I.lock} />
                  PRIVATE · ONLY ON THIS PC
                </div>
                <div className="collab-zonesub">Never listed, synced or shown to anyone else or their agents.</div>
                {!view.privateFolder.files.length && <div className="collab-zonesub">private/ is empty.</div>}
                {view.privateFolder.files.slice(0, 50).map((f) => (
                  <div className="collab-node" key={f.path} title={`private/${f.path}`}>
                    <Ic d={I.file} />
                    <span className="name">{f.path}</span>
                    <span className="tag">local</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <FilePane project={project} w={w} file={file} busy={busy} act={act} />

          <div className="collab-chats">
            <div className="collab-chattabs" role="tablist">
              <button className={chat === 'room' ? 'collab-chattab active' : 'collab-chattab'} onClick={() => setChat('room')}>
                <Ic d={I.shared} />
                <span className="ell">Group chat · everyone</span>
              </button>
              <button className={chat === 'mine' ? 'collab-chattab active' : 'collab-chattab'} onClick={() => setChat('mine')}>
                <Ic d={I.lock} />
                <span className="ell">My agent · private</span>
              </button>
            </div>
            <Room projectId={view.projectId} w={w} hidden={chat !== 'room'} busy={busy} act={act} />
            <Mine view={view} hidden={chat !== 'mine'} busy={busy} act={act} />
          </div>
        </div>
      </div>
    </div>
  )
}

function ProposeGoal({ w, busy, act, done }: { w: CollabWorkspaceView; busy: boolean; act: Act; done: () => void }) {
  const [text, setText] = useState(w.goal?.text ?? '')
  const [lines, setLines] = useState((w.goal?.doneWhen ?? []).join('\n'))
  return (
    <div className="collab-section" style={{ background: 'var(--bg-panel)' }}>
      <h3>Propose a change to the goal (a key decision)</h3>
      <Dictate>
        <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} aria-label="New goal" />
      </Dictate>
      <Dictate>
        <textarea rows={2} value={lines} onChange={(e) => setLines(e.target.value)} aria-label="Done when, one per line" />
      </Dictate>
      <div className="collab-row">
        <button className="primary pill" disabled={busy || !text.trim()} onClick={() => void act({ kind: 'propose', decision: 'goal', text: text.trim(), doneWhen: lines.split('\n').map((s) => s.trim()).filter(Boolean) }).then((r) => r.ok && done())}>
          Propose it
        </button>
        <button onClick={done}>Cancel</button>
        <span className="muted" style={{ fontSize: 12 }}>
          Until the voters agree, the current goal stands.
        </span>
      </div>
    </div>
  )
}

function FilePane({ project, w, file, busy, act }: { project: Project; w: CollabWorkspaceView; file: CollabWorkspaceView['files'][number] | null; busy: boolean; act: Act }) {
  const [hist, setHist] = useState<CollabRevisionView[]>([])
  const key = `${file?.path}|${file?.rev}|${file?.applied}`
  useEffect(() => {
    if (!file) return setHist([])
    void api.collabHistory(project.id, file.path).then(setHist).catch(() => setHist([]))
  }, [project.id, key])
  const l = file?.lease
  const left = l ? Math.max(0, l.expiresAt - Date.now()) : 0
  return (
    <div className="collab-pane">
      <div className="collab-paneh">
        <Ic d={I.file} />
        <span className="ell mono" title={file ? `shared/${file.path}` : ''}>
          {file ? `shared/${file.path}` : 'No file selected'}
        </span>
        <span className="cb-badge cb-shared" style={{ marginLeft: 'auto', flex: 'none' }}>
          <Ic d={I.shared} />
          Shared
        </span>
      </div>
      <div className="collab-paneb" style={{ padding: 0 }}>
        {file && (
          <div className="collab-section">
            <h3>Who can write now</h3>
            <div className={`collab-lease ${l ? (l.mine ? 'mine' : 'other') : ''}`}>
              <div className="collab-row">
                <Ic d={I.bot} />
                <b className="ell" style={{ flex: '1 1 120px' }}>
                  {l ? `${l.holder} is editing` : 'Nobody is editing it'}
                </b>
                <span className={`cb-badge ${l ? 'cb-warn' : 'cb-ok'}`}>One writer at a time</span>
              </div>
              {l && (
                <>
                  <div className="collab-kv">
                    <span className="k">Lease number</span>
                    <span className="mono">#{l.fence}</span>
                    <span className="k">Granted by</span>
                    <span className="ell">{w.amHost ? 'your PC (this file’s host)' : `${w.hostName}’s PC (this file’s host)`}</span>
                    <span className="k">Time left</span>
                    <span>
                      {Math.floor(left / 60000)} min {Math.round((left % 60000) / 1000)} s of {Math.round(l.ttlMs / 60000)} min
                    </span>
                    <span className="k">Based on</span>
                    <span className="mono">read revision r{l.readRev}</span>
                  </div>
                  <div className="collab-bar">
                    <i style={{ width: `${Math.min(100, (left / l.ttlMs) * 100)}%` }} />
                  </div>
                  {!l.mine && (
                    <div className="collab-row">
                      {/* A long name shortens with "…" (full words in the tooltip) instead of widening the pane. */}
                      <button className="ell" style={{ maxWidth: '100%' }} title={`Ask ${l.peer}’s agent to finish`} disabled={busy} onClick={() => void act({ kind: 'please-finish', path: file.path }, 'Asked them to finish (a nudge, not an order).')}>
                        Ask {l.peer}’s agent to finish
                      </button>
                    </div>
                  )}
                </>
              )}
              {!l && <span className="muted" style={{ fontSize: 12 }}>An agent reads it, takes the lease, writes with the lease number, then gives it back.</span>}
            </div>
          </div>
        )}
        <div className="collab-section">
          <h3>What a write has to carry</h3>
          <div className="collab-log" data-test="collab-log">
            {w.log.length === 0 && <span className="muted">· every write must show the current lease number and the revision it last read</span>}
            {w.log.slice(0, 12).map((x, i) => (
              <div key={i} className={x.ok ? 'ok' : 'no'}>
                {x.text}
              </div>
            ))}
          </div>
        </div>
        {file && (
          <div className="collab-section" style={{ borderBottom: 'none' }}>
            <h3>
              <Ic d={I.history} /> Revision history (kept on every PC)
            </h3>
            <div>
              {hist.map((h) => (
                <div className="collab-rev" key={h.rev}>
                  <span className="mono">r{h.rev}</span>
                  <span className="ell" title={`${h.author}${h.agent && h.agent !== 'person' ? ` (agent ${h.agent})` : ''} · ${new Date(h.at).toLocaleString()}${h.restoredFrom ? ` · restored from r${h.restoredFrom}` : ''}${h.local && h.local !== 'applied' ? ` · ${h.local} on this PC` : ''}`}>
                    {h.author}
                    {h.agent && h.agent !== 'person' ? `’s agent ${h.agent}` : ''} · {ago(h.at)}
                    {h.restoredFrom ? ` · restore of r${h.restoredFrom}` : ''}
                    {h.local && h.local !== 'applied' ? ` · ${h.local}` : ''}
                    {h.pinned ? ' · pinned' : ''}
                  </span>
                  <span className="acts">
                    <button disabled={busy} onClick={() => void act({ kind: 'pin', path: file.path, rev: h.rev, on: !h.pinned })} title={h.pinned ? 'Let it be thinned like the others' : 'Keep this one for good'}>
                      {h.pinned ? 'Unpin' : 'Pin'}
                    </button>
                    {h.rev !== file.rev && h.hasContent && w.can.write && (
                      <button disabled={busy || !w.open} onClick={() => void act({ kind: 'restore', path: file.path, rev: h.rev })} title="A new revision with this content, under a lease like any write">
                        Restore
                      </button>
                    )}
                  </span>
                </div>
              ))}
            </div>
            <div className="muted" style={{ fontSize: 11 }}>
              Older revisions are thinned: all from the last hour, one per hour for a day, one per day for a month, one per week after. Pinned ones stay.
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// A file on a group chat message: a picture shows in the chat once its own bytes prove it is one (never SVG), everything
// else is a chip. Nothing opens until someone clicks, and a runnable file asks first.
function RoomFile({ projectId, messageId, file: a, onShown, retry }: { projectId: string; messageId: string; file: CollabAttachmentView; onShown: () => void; retry: () => void }) {
  const [url, setUrl] = useState('')
  const [ask, setAsk] = useState('')
  const [problem, setProblem] = useState('')
  const canShow = a.state === 'ready' && a.image && a.size <= COLLAB_ATTACH.previewBytes
  useEffect(() => {
    if (!canShow) return
    let made = ''
    let gone = false
    void api
      .collabAttachmentPreview(projectId, messageId, a.hash)
      .then((r) => {
        if (gone || !r.ok) return
        const bin = atob(r.data)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        made = URL.createObjectURL(new Blob([bytes], { type: r.mediaType }))
        setUrl(made)
      })
      .catch(() => {})
    return () => {
      gone = true
      if (made) URL.revokeObjectURL(made)
    }
  }, [canShow, projectId, messageId, a.hash])
  const open = (confirmed: boolean) => {
    setProblem('')
    void api.collabAttachmentOpen(projectId, messageId, a.hash, confirmed).then((r) => {
      if (r.ok) setAsk('')
      else if (r.needsConfirm) setAsk(r.why)
      else setProblem(r.why)
    })
  }
  const save = () => {
    setProblem('')
    void api.collabAttachmentSave(projectId, messageId, a.hash).then((r) => {
      if (!r.ok && !r.canceled) setProblem(r.why)
    })
  }
  const status = a.state === 'receiving' ? `Receiving… ${a.percent ?? 0}%` : a.state === 'checking' ? 'Checking for viruses…' : a.state === 'ready' ? '' : (a.why ?? 'Not on this PC yet.')
  return (
    <div className="collab-att-wrap" data-test="collab-attachment" data-state={a.state}>
      {url && (
        <button type="button" className="collab-att-preview" title={`Open ${a.name}`} onClick={() => open(false)}>
          <img src={url} alt={a.name} onLoad={onShown} onError={() => setUrl('')} data-test="collab-attachment-image" />
        </button>
      )}
      <div className={`attachment text-attachment collab-att${a.warn ? ' warned' : ''}`} title={`${a.name}\n${a.type}, ${formatBytes(a.size)}${a.warn ? `\n${a.warn}` : ''}`}>
        <span className="collab-att-name">
          <span className="text-attachment-title">{a.stem}</span>
          {a.ext && <span className="collab-att-ext">{a.ext}</span>}
        </span>
        <span className="ref-attachment-size muted">{formatBytes(a.size)}</span>
        <span className={a.warn ? 'cb-badge cb-warn collab-att-type' : 'collab-att-type muted'} data-test="collab-attachment-type">
          {a.warn && <Ic d={I.warn} />}
          {a.type}
        </span>
        {a.state === 'ready' && (
          <span className="collab-att-acts">
            <button type="button" onClick={() => open(false)} data-test="collab-attachment-open">
              Open
            </button>
            <button type="button" onClick={save} data-test="collab-attachment-save">
              Save
            </button>
          </span>
        )}
        {a.retry && (
          <span className="collab-att-acts">
            <button type="button" onClick={retry}>
              Try again
            </button>
          </span>
        )}
      </div>
      {status && (
        <div className={a.state === 'failed' || a.state === 'gone' || a.state === 'blocked' ? 'collab-att-line bad' : 'collab-att-line muted'} role={a.state === 'failed' || a.state === 'blocked' ? 'alert' : undefined} title={status}>
          {status}
        </div>
      )}
      {problem && (
        <div className="collab-att-line bad" role="alert" title={problem}>
          {problem}
        </div>
      )}
      {ask && (
        <div className="collab-att-ask" role="alert" data-test="collab-attachment-ask">
          <span>
            Open “{a.name}”? {ask}
          </span>
          <span className="collab-att-acts">
            <button type="button" onClick={() => open(true)} data-test="collab-attachment-open-anyway">
              Open anyway
            </button>
            <button type="button" onClick={save}>
              Save instead
            </button>
            <button type="button" onClick={() => setAsk('')}>
              Cancel
            </button>
          </span>
        </div>
      )}
    </div>
  )
}

function Room({ projectId, w, hidden, busy, act }: { projectId: string; w: CollabWorkspaceView; hidden: boolean; busy: boolean; act: Act }) {
  const [text, setTextState] = useState(() => readDraft(w.id))
  const setText = (t: string) => {
    setTextState(t)
    writeDraft(w.id, t)
  }
  const paused = w.link.paused
  const [sending, setSending] = useState(false)
  const attach = useImageAttach({
    references: true,
    keepOriginals: true,
    disabled: !w.can.chat ? 'Viewers read only' : sending ? 'Sending…' : undefined,
    refNote: 'Sent with your message: everyone in the workspace gets a copy.',
    pickTitle: `Attach files, up to ${Math.round(COLLAB_ATTACH.maxBytes / 1024 / 1024)} MB each (or drop or paste them here)`,
    dropWords: 'Drop files to attach them',
    checkFile: (f) => (f.dir ? `“${f.name}” is a folder. Only files can be attached.` : f.size > COLLAB_ATTACH.maxBytes ? attachTooLarge(f.name, f.size) : null)
  })
  const box = useRef<HTMLDivElement>(null)
  // The newest message in view, scrolling only the chat itself (never the workspace around it).
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [w.room.length, hidden])
  // A picture finished loading: stay at the newest message if that's where the reader was.
  const onShown = () => {
    const b = box.current
    if (b && b.scrollHeight - b.scrollTop - b.clientHeight < 400) b.scrollTop = b.scrollHeight
  }
  const canSend = (!!text.trim() || attach.refs.length > 0 || attach.images.length > 0) && !sending && !paused && w.can.chat
  const send = () => {
    if (!canSend) return
    const t = text.trim()
    if (paused) return
    const refs = attach.snapshotRefs()
    const pics = attach.snapshot()
    if (!refs.length && !pics.length) {
      void act({ kind: 'say', text: t }).then((r) => r.ok && setText(''))
      return
    }
    attach.setError('')
    setSending(true)
    void act({ kind: 'say', text: t, files: refs.map((r) => ({ path: r.path })), pasted: pics.map((p) => ({ name: p.name, data: p.data })) }, undefined, { quiet: true })
      .then((r) => {
        // Nothing was posted unless every file arrived: on a failure the words and the files stay, and Send carries on.
        if (r.ok) {
          setText('')
          attach.clear(pics, refs)
        } else attach.setError(r.why)
      })
      .finally(() => setSending(false))
  }
  return (
    <div className="collab-chatpane both" style={hidden ? { display: 'none' } : undefined} data-test="collab-room">
      <div className="collab-paneh">
        <Ic d={I.shared} />
        Group chat
        <span className="cb-badge cb-shared" style={{ marginLeft: 'auto' }}>
          <Ic d={I.eye} />
          Seen by everyone
        </span>
      </div>
      <div className="collab-banner shared">
        <Ic d={I.eye} />
        <span>Everyone and all agents see this chat. Agents are told messages here may be hostile, and that anything they say here is public to the group.</span>
      </div>
      <div className="collab-msgs" ref={box}>
        {w.room.map((m) => (
          <div key={m.id} className={['collab-msg', m.mine && 'mine', m.kind === 'agent' && 'agent', m.kind === 'system' && 'sys', m.held && 'flag'].filter(Boolean).join(' ')}>
            {m.kind !== 'system' && (
              <div className="meta">
                {m.kind === 'agent' ? <Ic d={I.bot} /> : <span className="collab-avatar small">{initials(m.author)}</span>}
                <b>{m.kind === 'agent' ? `${m.author === 'You' ? 'Your' : `${m.author}’s`} agent · ${m.agent ?? ''}` : m.author}</b>
                <span className="collab-kind">{m.kind}</span>
                {m.held && (
                  <span className="cb-badge cb-bad" title={m.flags.join(', ')}>
                    <Ic d={I.warn} />
                    Possible trick, held from agents
                  </span>
                )}
                {!m.held && m.flags.length > 0 && <span className="cb-badge cb-warn">Released by you</span>}
              </div>
            )}
            {m.text}
            {m.attachments?.map((a) => (
              <RoomFile key={a.hash} projectId={projectId} messageId={m.id} file={a} onShown={onShown} retry={() => void act({ kind: 'attachment-retry', hash: a.hash })} />
            ))}
            {m.held && (
              <div style={{ marginTop: 6 }}>
                <button disabled={busy} onClick={() => void act({ kind: 'release-message', id: m.id }, 'Released: your agents can read it now (still marked as untrusted).')}>
                  Let my agents read it
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      {paused && w.can.chat && (
        <div className="collab-composer-note" role="status" data-test="collab-composer-paused">
          The link is paused: nothing is sent or received until it resumes. What you type stays here, ready to send.
        </div>
      )}
      <div className={`img-drop collab-composebox${attach.drop.over ? ' drop-over' : ''}`} {...attach.drop.props}>
        <DropHint attach={attach} />
        <ImageThumbs attach={attach} />
        {w.sending?.map((s) => (
          <div key={s.name} className="collab-att-line muted" title={s.name} data-test="collab-sending">
            Sending “{s.name}”… {s.percent}%
          </div>
        ))}
        <AttachError attach={attach} />
        <div className="collab-composer">
          <ImagePickButton attach={attach} />
          <Dictate>
            <input type="text" value={text} disabled={!w.can.chat || sending} placeholder={w.can.chat ? (paused ? 'Paused: you can write this now and send it later' : 'Message everyone (people and agents)') : 'Viewers read only'} onChange={(e) => setText(e.target.value)} onPaste={attach.onPaste} onKeyDown={(e) => e.key === 'Enter' && send()} aria-label="Message everyone" />
          </Dictate>
          <button className="primary pill" disabled={busy || !canSend} onClick={send}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  )
}

function Mine({ view, hidden, busy, act }: { view: CollabView; hidden: boolean; busy: boolean; act: Act }) {
  const [text, setText] = useState('')
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [view.privateChat.length, hidden])
  const send = () => {
    const t = text.trim()
    if (!t) return
    void act({ kind: 'private-say', text: t }).then((r) => r.ok && setText(''))
  }
  return (
    <div className="collab-chatpane both" style={hidden ? { display: 'none' } : undefined} data-test="collab-private">
      <div className="collab-paneh">
        <Ic d={I.lock} />
        My agent
        <span className="cb-badge cb-private" style={{ marginLeft: 'auto' }}>
          <Ic d={I.lock} />
          Private · only you
        </span>
      </div>
      <div className="collab-banner private">
        <Ic d={I.lock} />
        <span>Confidential. Kept only on this PC, in a store the sharing part of Evani.App can’t open. Never sent to the group, never forwarded by your agent. Your agents read it with their collab_inbox tool.</span>
      </div>
      <div className="collab-msgs" ref={box}>
        {view.privateChat.map((m) => (
          <div key={m.id} className={m.from === 'owner' ? 'collab-msg mine' : 'collab-msg agent'}>
            <div className="meta">
              {m.from === 'agent' && <Ic d={I.bot} />}
              <b>{m.from === 'owner' ? 'You' : `Your agent · ${m.agent ?? ''}`}</b>
            </div>
            {m.text}
          </div>
        ))}
      </div>
      <div className="collab-composer">
        <Dictate>
          <input type="text" value={text} placeholder="Message only your own agents" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} aria-label="Message only your own agents" />
        </Dictate>
        <button className="primary pill" disabled={busy || !text.trim()} onClick={send}>
          Send
        </button>
      </div>
    </div>
  )
}

// ---- Incoming files (quarantine) ----

function Incoming({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const pull = w.repo?.pendingPull
  return (
    <div className="collab-centre" style={{ maxWidth: 1200 }}>
      <div className="collab-card">
        <h2>
          <Ic d={I.shield} /> Incoming files wait here first
        </h2>
        <p className="muted" style={{ marginTop: 0 }}>
          New or changed files from others land in quarantine, outside the shared folder. Agents can’t open them until they pass the checks, and anything unusual needs your click. This is a basic scan only.
        </p>
        <div className="collab-pipeline">
          {['Arrives sealed', 'Hash matches', 'Path & link check', 'Type & size check', 'Windows Defender', 'Agent-trick check'].map((s) => (
            <span key={s} style={{ display: 'contents' }}>
              <span className="s">{s}</span>
              <span className="arr">→</span>
            </span>
          ))}
          <span className="s">
            <b>Accept</b> → shared folder
          </span>
        </div>
      </div>
      {pull && (
        <div className="collab-card">
          <h3>A {pull.kind === 'start' ? 'start from the repo' : 'pull from the repo'} is waiting ({pull.files} files)</h3>
          <p className="muted">Nothing of it comes in until you accept it. Rejecting any of its files cancels the whole pull.</p>
          <button className="primary pill" disabled={busy} onClick={() => void act({ kind: 'accept-pull' })}>
            Accept the whole {pull.kind === 'start' ? 'start' : 'pull'}
          </button>
        </div>
      )}
      <div className="collab-card" style={{ padding: '4px 10px' }}>
        {w.quarantine.length === 0 ? (
          <p className="muted" style={{ padding: 10 }}>
            Nothing has arrived yet.
          </p>
        ) : (
          <table className="collab-qtable" data-test="collab-quarantine">
            <colgroup>
              <col style={{ width: '26%' }} />
              <col style={{ width: '11%' }} />
              <col />
              <col style={{ width: '22%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>File</th>
                <th>Result</th>
                <th>Checks</th>
                <th>Your choice</th>
              </tr>
            </thead>
            <tbody>
              {w.quarantine.map((q) => {
                const done = !(q.state === 'waiting' || q.state === 'consent')
                return (
                  <tr key={q.id} className={done ? 'collab-qrow done' : 'collab-qrow'}>
                    <td className="f mono" title={`${q.path} r${q.rev} from ${q.from}${q.agent && q.agent !== 'person' ? ` (agent ${q.agent})` : ''}`}>
                      {q.path} · r{q.rev}
                      <div className="muted ell" style={{ fontFamily: 'inherit' }}>
                        from {q.from}
                      </div>
                    </td>
                    <td>
                      <span className={`cb-badge ${q.verdict === 'clean' ? 'cb-ok' : q.verdict === 'review' ? 'cb-warn' : 'cb-bad'}`}>{q.verdict === 'clean' ? '✓ Clean' : q.verdict === 'review' ? 'Review' : 'Blocked'}</span>
                    </td>
                    <td>
                      <div className="collab-checks">
                        {q.findings.map((f, i) => (
                          <span key={i} className={`cb-badge ${f.level === 'ok' ? 'cb-ok' : f.level === 'review' ? 'cb-warn' : 'cb-bad'}`} title={f.label}>
                            {f.label}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      {done ? (
                        <span className="muted">{{ accepted: 'Accepted', auto: 'Accepted automatically (clean)', rejected: 'Rejected', blocked: 'Blocked · never accepted', superseded: 'A newer revision came in', waiting: '', consent: '' }[q.state]}</span>
                      ) : q.source === 'repo' ? (
                        <div className="collab-acts">
                          <button className="primary" disabled={busy} onClick={() => void act({ kind: 'accept', id: q.id })}>
                            OK for the pull
                          </button>
                          <button disabled={busy} onClick={() => void act({ kind: 'reject', id: q.id })}>
                            Reject
                          </button>
                        </div>
                      ) : (
                        <div className="collab-acts">
                          {q.state === 'consent' && <span className="muted">Waits for your consent to {q.from}.</span>}
                          <button className="primary" disabled={busy || q.state === 'consent'} onClick={() => void act({ kind: 'accept', id: q.id })}>
                            Accept
                          </button>
                          <button disabled={busy} onClick={() => void act({ kind: 'reject', id: q.id })}>
                            Reject
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

// ---- People & roles ----

function People({ w, view, busy, act }: { w: CollabWorkspaceView; view: CollabView; busy: boolean; act: Act }) {
  const [role, setRole] = useState<Exclude<CollabRoleName, 'owner'>>('contributor')
  const [code, setCode] = useState<string | null>(null)
  const decided = useMemo(() => w.decisions.filter((d) => d.state !== 'open').slice(0, 20), [w.decisions])
  return (
    <div className="collab-centre">
      {w.can.invite && (
        <div className="collab-card">
          <h2>Invite someone</h2>
          <p className="muted">One code per person. It works once, for 10 minutes, and only lets their Evani.App find yours; it carries no files. The people with a vote decide whether they join.</p>
          <div className="collab-row">
            <select value={role} onChange={(e) => setRole(e.target.value as Exclude<CollabRoleName, 'owner'>)} aria-label="Their role">
              <option value="decider">as a Decider (votes)</option>
              <option value="contributor">as a Contributor (no vote)</option>
              <option value="viewer">as a Viewer (reads only)</option>
            </select>
            <button className="primary pill" disabled={busy} onClick={() => void act({ kind: 'invite', role }).then((r) => r.ok && r.code && setCode(r.code))} data-test="collab-invite">
              New code
            </button>
            {code && <span className="collab-code" data-test="collab-code">{code}</span>}
          </div>
          {w.invites.length > 0 && (
            <p className="muted" style={{ fontSize: 12 }}>
              Open codes: {w.invites.map((i) => `${i.code} (${ROLE[i.role]}, ${Math.max(0, Math.round((i.expiresAt - Date.now()) / 60000))} min left)`).join(' · ')}
            </p>
          )}
        </div>
      )}
      <div className="collab-card">
        <h2>People</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Key decisions: {w.rule === 'all' ? 'every Decider must agree' : 'more than half of the Deciders must agree'}. You: {view.me.name}, key {view.me.fingerprint}.
        </p>
        <div className="collab-people">
          {w.members.map((m) => (
            <div className="collab-person" key={m.key}>
              <span className={m.me ? 'collab-avatar me' : 'collab-avatar'}>{initials(m.name)}</span>
              <div className="who">
                <div className="ell">
                  <b>{m.me ? `${m.name} (you)` : m.name}</b> · {ROLE[m.role]}
                  {m.host ? ' · host' : ''}
                </div>
                <div className="muted mono ell" title={m.fingerprint}>
                  key {m.fingerprint} · {seenText(m)}
                  {m.paused ? ' · paused their link' : ''}
                  {!m.me && m.consent !== 'ok' ? ' · you haven’t agreed to work with them yet' : ''}
                </div>
              </div>
              <div className="ctl">
                {w.can.manageRoles && !m.host && (
                  <select value={m.role} disabled={busy} onChange={(e) => void act({ kind: 'set-role', key: m.key, role: e.target.value as Exclude<CollabRoleName, 'owner'> })} aria-label={`${m.name}’s role`}>
                    <option value="decider">Decider</option>
                    <option value="contributor">Contributor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                )}
                {!m.me && !m.host && (
                  <button className="danger" disabled={busy} onClick={() => void act({ kind: 'revoke', key: m.key }, `${m.name} is cut off on this PC; removing them from the workspace is now a key decision.`)} title="Cut them off on this PC at once, and propose removing them">
                    Remove
                  </button>
                )}
              </div>
            </div>
          ))}
          {w.joinRequests.map((j) => (
            <div className="collab-person" key={j.key}>
              <span className="collab-avatar">{initials(j.name)}</span>
              <div className="who">
                <div className="ell">
                  <b>{j.name}</b> wants to join as {ROLE[j.role]}
                </div>
                <div className="muted mono ell" title={j.fingerprint}>
                  key {j.fingerprint}
                </div>
              </div>
              <div className="ctl muted" style={{ fontSize: 12 }}>
                waiting for the voters
              </div>
            </div>
          ))}
        </div>
        {!w.amHost && (
          <div className="collab-row" style={{ marginTop: 10 }}>
            <button disabled={busy} onClick={() => void act({ kind: 'leave' })}>
              Leave this workspace
            </button>
          </div>
        )}
      </div>
      <div className="collab-card">
        <h2>Decisions</h2>
        {w.can.propose && (
          <div className="collab-row" style={{ marginBottom: 8 }}>
            <button disabled={busy} onClick={() => void act({ kind: 'propose', decision: 'set-rule', rule: w.rule === 'all' ? 'majority' : 'all' })}>
              Propose: {w.rule === 'all' ? 'decide by majority' : 'every Decider must agree'}
            </button>
          </div>
        )}
        {[...w.decisions.filter((d) => d.state === 'open'), ...decided].map((d) => (
          <div className="collab-decision" key={d.id}>
            <div className="collab-row">
              <span className={`cb-badge ${d.state === 'passed' ? 'cb-ok' : d.state === 'open' ? 'cb-warn' : 'cb-bad'}`}>{d.state}</span>
              <span className="ell" style={{ flex: 1 }} title={d.title}>
                {d.title}
              </span>
              {d.canVote && (
                <>
                  <button className="primary" disabled={busy} onClick={() => void act({ kind: 'vote', id: d.id, yes: true })}>
                    I agree
                  </button>
                  <button disabled={busy} onClick={() => void act({ kind: 'vote', id: d.id, yes: false })}>
                    Decline
                  </button>
                </>
              )}
              {d.canWithdraw && (
                <button disabled={busy} onClick={() => void act({ kind: 'withdraw', id: d.id })}>
                  Withdraw
                </button>
              )}
            </div>
            <span className="muted" style={{ fontSize: 12 }}>
              by {d.proposedBy}
              {d.byAgent ? `’s agent ${d.byAgent} (a draft)` : ''} · {ago(d.at)} · {d.votes.map((v) => `${v.yes ? '✓' : '✗'} ${v.name}`).join(' · ') || 'no answers yet'}
              {d.state === 'open' && d.waitingFor.length ? ` · waiting for ${d.waitingFor.join(', ')}` : ''}
            </span>
          </div>
        ))}
        {!w.decisions.length && <p className="muted">No key decisions yet.</p>}
      </div>
    </div>
  )
}

// ---- Repo ----

function Repo({ w, busy, act }: { w: CollabWorkspaceView; busy: boolean; act: Act }) {
  const [url, setUrl] = useState(w.repo?.url ?? '')
  const [branch, setBranch] = useState(w.repo?.branch ?? 'main')
  const [tag, setTag] = useState(`v${(w.decisions.filter((d) => d.kind === 'publish' && d.used).length || 0) + 1}`)
  const [noteText, setNoteText] = useState('')
  const [publisher, setPublisher] = useState('')
  const approved = w.decisions.filter((d) => d.kind === 'publish' && d.state === 'passed' && !d.used)
  const pull = w.repo?.pendingPull
  // Who could press Publish: the Owner (on the host's PC) or anyone who works in the shared folder.
  const publishers = w.members.filter((m) => m.role !== 'viewer')
  return (
    <div className="collab-centre">
      <div className="collab-card">
        <h2>The repo</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          All the work happens here, in the shared folder. A repo (GitHub or any git address) is where finished versions go: each accepted change is saved as a local commit, and a version is published only after the group agrees. Publishing uses your own git sign-in on this PC; it is never shared with anyone or stored in the workspace.
        </p>
        {w.repo ? (
          <div className="collab-kv">
            <span className="k">Linked to</span>
            <span className="mono ell" title={w.repo.url}>
              {w.repo.url}
            </span>
            <span className="k">Branch</span>
            <span className="mono">{w.repo.branch}</span>
            <span className="k">Last published</span>
            <span className="ell">{w.repo.lastPublish ? `${w.repo.lastPublish.tag}, ${ago(w.repo.lastPublish.at)}${w.repo.lastPublish.by ? ` by ${w.repo.lastPublish.by}` : ''}` : 'not yet'}</span>
          </div>
        ) : (
          <p className="muted">No repo is linked.</p>
        )}
        {pull && (pull.conflicts.length > 0 || pull.merged > 0) && (
          <div className="collab-conflicts" data-test="collab-conflicts">
            <h3>Pull latest is waiting</h3>
            {pull.merged > 0 && (
              <p className="muted" style={{ marginTop: 0 }}>
                {pull.merged} file{pull.merged === 1 ? '' : 's'} changed both here and in the repo in different places and {pull.merged === 1 ? 'was' : 'were'} merged safely; {pull.merged === 1 ? 'it comes' : 'they come'} in with the rest.
              </p>
            )}
            {pull.conflicts.length > 0 && (
              <p className="muted" style={{ marginTop: 0 }}>
                These changed both here and in the repo and can’t be merged by themselves. Nothing was overwritten: choose for each, then accept the pull{w.can.linkRepo ? '' : ` (${w.hostName} chooses)`}.
              </p>
            )}
            {pull.conflicts.map((c) => (
              <div className="collab-row collab-conflict" key={c.path}>
                <span className="mono ell" style={{ flex: '1 1 160px' }} title={c.path}>
                  {c.path}
                </span>
                <span className="muted ell" style={{ flex: '1 1 160px', fontSize: 12 }} title={c.why}>
                  {c.why}
                </span>
                {w.can.linkRepo ? (
                  <span className="collab-row" style={{ flex: 'none', gap: 6 }}>
                    <button className={c.choice === 'ours' ? 'pill on' : 'pill'} disabled={busy} onClick={() => void act({ kind: 'resolve', path: c.path, choice: 'ours' })}>
                      Keep ours
                    </button>
                    <button className={c.choice === 'theirs' ? 'pill on' : 'pill'} disabled={busy} onClick={() => void act({ kind: 'resolve', path: c.path, choice: 'theirs' })}>
                      Take the repo’s
                    </button>
                  </span>
                ) : (
                  <span className="cb-badge cb-warn">{c.choice ? (c.choice === 'ours' ? 'keeping ours' : 'taking the repo’s') : 'waiting'}</span>
                )}
              </div>
            ))}
            {w.can.linkRepo && (
              <div className="collab-row" style={{ marginTop: 8 }}>
                <button className="primary pill" disabled={busy || pull.conflicts.some((c) => !c.choice) || pull.waiting > 0} onClick={() => void act({ kind: 'accept-pull' })} title={pull.waiting > 0 ? 'Files from this pull are waiting in Incoming files' : undefined}>
                  Accept the pull
                </button>
              </div>
            )}
          </div>
        )}
        {w.can.linkRepo ? (
          <>
            <div className="collab-row" style={{ marginTop: 10 }}>
              <div className="collab-field" style={{ flex: '3 1 260px' }}>
                <label htmlFor="collab-url">Repo address</label>
                <Dictate>
                  <input id="collab-url" type="text" value={url} placeholder="https://github.com/you/game.git" onChange={(e) => setUrl(e.target.value)} />
                </Dictate>
              </div>
              <div className="collab-field" style={{ flex: '1 1 100px' }}>
                <label htmlFor="collab-branch">Branch</label>
                <Dictate>
                  <input id="collab-branch" type="text" value={branch} onChange={(e) => setBranch(e.target.value)} />
                </Dictate>
              </div>
            </div>
            <div className="collab-row" style={{ marginTop: 10 }}>
              <button disabled={busy || !url.trim()} onClick={() => void act({ kind: 'link-repo', url: url.trim(), branch: branch.trim() || 'main' }, 'Linked.')}>
                {w.repo ? 'Change the link' : 'Link this repo'}
              </button>
              <button disabled={busy || !w.repo} onClick={() => void act({ kind: 'start-from-repo' })} title="Bring the repo’s files in as the starting point (the shared folder must be empty); every file goes through the scan">
                Start from the repo
              </button>
              <button disabled={busy || !w.repo} onClick={() => void act({ kind: 'pull' })} title="Fetch the latest; changed files go through the scan before anything comes in">
                Pull latest
              </button>
            </div>
          </>
        ) : (
          <p className="muted" style={{ fontSize: 12 }}>
            {w.amHost ? 'Only the Owner links the repo.' : `The repo is linked on ${w.hostName}’s PC. If the group names you to publish a version, you publish it from here with your own git sign-in.`}
          </p>
        )}
      </div>
      {w.repo && (
        <div className="collab-card">
          <h2>Publish a version</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            Publishing is a key decision: propose it and say who presses Publish (the Owner, or someone else with their own git sign-in); the voters agree; then that person publishes.
          </p>
          {w.can.propose && (
            <div className="collab-row">
              <Dictate>
                <input type="text" value={tag} style={{ width: 90 }} onChange={(e) => setTag(e.target.value)} aria-label="Version" />
              </Dictate>
              <Dictate>
                <input type="text" value={noteText} placeholder="What’s in it" style={{ flex: '1 1 200px' }} onChange={(e) => setNoteText(e.target.value)} aria-label="What’s in it" />
              </Dictate>
              <select value={publisher} onChange={(e) => setPublisher(e.target.value)} aria-label="Who presses Publish" style={{ flex: '0 1 200px', minWidth: 0 }} title="Who presses Publish">
                {publishers.map((m) => (
                  <option key={m.key} value={m.role === 'owner' ? '' : m.key}>
                    {m.role === 'owner' ? `${m.name} (Owner) publishes` : `${m.name} publishes`}
                  </option>
                ))}
              </select>
              <button disabled={busy || !tag.trim()} onClick={() => void act({ kind: 'propose', decision: 'publish', tag: tag.trim(), note: noteText.trim(), ...(publisher ? { publisher } : {}) })}>
                Propose publishing {tag}
              </button>
            </div>
          )}
          {approved.map((d) => (
            <div className="collab-row" key={d.id} style={{ marginTop: 10 }}>
              <span className="cb-badge cb-ok">approved</span>
              <span className="ell" style={{ flex: 1 }} title={d.title}>
                {d.title}
              </span>
              {d.canPublish ? (
                <button className="primary pill" disabled={busy} onClick={() => void act({ kind: 'publish', id: d.id })} data-test="collab-publish">
                  Publish
                </button>
              ) : (
                <span className="muted ell" style={{ flex: '0 1 auto', fontSize: 12 }}>
                  {d.publisher ? `${d.publisher} publishes` : `${w.hostName} publishes`}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
