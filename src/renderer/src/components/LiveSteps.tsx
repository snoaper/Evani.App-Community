// The Evani.live page's lower parts (docs/concepts/evani-live-stream-experience.md and its
// mock-up .evani/tmp/concept-evani-live/index.html; the page itself has no steps since 2026-11-07):
// the Get ready checklist with Who can watch and the one big Go live button, the one health
// word while live with the plain recovery buttons, the Offline card, the Graphics cards card, the
// banner's Parts (locks) card and the Live numbers step. LiveStreamPanel.tsx puts them together;
// the words and rules: src/shared/liveGoLive.ts, liveGpu.ts, liveParts.ts, liveNumbers.ts.

import { useEffect, useState } from 'react'
import type { LiveResult, LiveView } from '../../../shared/liveStream'
import { PRIVACY_HELP, PRIVACY_NAME, uptimeWords, type LivePrivacy } from '../../../shared/liveStream'
import { lostShows, readyChecks, readyToGo, type ReadyCheck, type ReadyFix } from '../../../shared/liveGoLive'
import { LOCK_HELP, LOCK_SHORT } from '../../../shared/liveParts'
import { PART_LOCKS, type PartLock } from '../../../shared/liveBanner'
import { api } from '../util'
import Dictate from './Dictate'

type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void
type Busy = Record<string, boolean>

// ---- Who can watch: Public, Unlisted, Private, always in sight ----

const PRIV_ORDER: LivePrivacy[] = ['public', 'unlisted', 'private']

export function WhoCanWatch({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const live = view.phase === 'live'
  const p = view.settings.privacy
  return (
    <div className="live-field live-who" data-tour="live-privacy">
      <span className="small muted">Who can watch</span>
      <div className="live-seg" role="group" aria-label="Who can watch" data-test="live-privacy-seg">
        {PRIV_ORDER.map((x) => (
          <button
            key={x}
            type="button"
            aria-pressed={p === x}
            disabled={busy.privacy || view.phase === 'stopping'}
            onClick={() => p !== x && act('privacy', () => api.liveSetSettings(pid, { privacy: x }), live ? `The live stream is now ${PRIVACY_NAME[x]}: ${PRIVACY_HELP[x]}` : `Who can watch: ${PRIVACY_NAME[x]}.`)}
            data-test={`live-privacy-${x}`}
          >
            {PRIVACY_NAME[x]}
          </button>
        ))}
      </div>
      <span className={`small live-who-say${p === 'public' ? ' public' : ' muted'}`} data-test="live-privacy-say">
        {PRIVACY_HELP[p]}
      </span>
    </div>
  )
}

// ---- Get ready: the checklist and the one big button ----

function Tick({ c }: { c: ReadyCheck }) {
  return (
    <span className={`live-tick ${c.state}`} aria-label={c.state === 'ok' ? 'Ready' : c.state === 'run' ? 'Checking' : c.state === 'info' ? 'Note' : 'Needs you'}>
      {c.state === 'ok' ? '✓' : c.state === 'bad' ? '!' : c.state === 'info' ? 'i' : ''}
    </span>
  )
}

export function GetReady({ view, pid, busy, act, onFix }: { view: LiveView; pid: string; busy: Busy; act: Act; onFix: (f: ReadyFix) => void }) {
  const checks = readyChecks(view)
  const ready = readyToGo(checks)
  return (
    <section className="live-section live-ready" aria-label="Get ready" data-test="live-ready" data-tour="live-ready">
      <div className="live-section-head">
        <h3>Get ready</h3>
        <span className="spacer" />
        <button className="text-button small" disabled={busy.recheck} onClick={() => act('recheck', async () => ({ ok: !!(await api.liveRefresh(pid)) }))} data-test="live-recheck">
          Check again
        </button>
      </div>
      <ul className="live-checks" data-test="live-checks">
        {checks.map((c) => (
          <li key={c.id} data-state={c.state} data-test={`live-check-${c.id}`}>
            <Tick c={c} />
            <span className="live-check-what">
              <b>{c.name}</b>
              <span className="ellipsis" title={c.words}>
                {c.words}
              </span>
            </span>
            {c.fix && (
              <button type="button" className="small" onClick={() => onFix(c.fix!.action)} data-test={`live-fix-${c.id}`}>
                {c.fix.label}
              </button>
            )}
          </li>
        ))}
      </ul>
      <WhoCanWatch view={view} pid={pid} busy={busy} act={act} />
      <button className="live-bigbtn" disabled={!ready || busy.go || !!view.confirm} onClick={() => act('go', () => api.liveGoLive(pid))} data-test="live-go" data-tour="live-go">
        Go live
      </button>
      <p className="muted small live-ready-note">{ready ? 'You’ll see exactly what goes out, and who can watch, before anything starts.' : 'Go live lights up when every line above has a tick.'}</p>
    </section>
  )
}

// ---- While live: one word, one sentence, plain buttons ----

export function LiveNow({ view, pid, busy, act, uptime, onPick }: { view: LiveView; pid: string; busy: Busy; act: Act; uptime: number; onPick: () => void }) {
  const h = view.health
  const lost = view.lost
  const watching = view.scene?.data.find((d) => d.key === 'youtube.liveViewers')
  return (
    <section className="live-section live-now" aria-label="How the stream is going" data-test="live-now">
      {h && (
        <div className="live-health" data-h={h.word} data-tone={h.tone} role="status" data-test="live-health">
          <span className="live-health-light" aria-hidden="true" />
          <div className="live-health-text">
            <div className="live-health-word" data-test="live-health-word">
              {h.word}
            </div>
            <div className="live-health-say" data-test="live-health-say">
              {h.say}
            </div>
          </div>
        </div>
      )}
      {view.healthIssues && view.healthIssues.length > 0 && (
        <div className="live-issues" role="status" data-test="live-health-issues">
          <b className="small">YouTube says about the stream settings:</b>
          <ul>
            {view.healthIssues.map((i) => (
              <li key={i.type} data-severity={i.severity} data-issue={i.type}>
                {i.words}
              </li>
            ))}
          </ul>
        </div>
      )}
      {h?.notice && (
        <p className="live-notice small" role="status" data-test="live-switched">
          <span className="live-chip warn">Switched</span> {h.notice}
        </p>
      )}
      {lost && (
        <div className="live-lost" data-test="live-lost">
          <b>{lost.headline}</b>
          <p className="small muted">{lostShows(lost)}</p>
          <div className="row wrap">
            <button className="primary small" disabled={busy.recover} onClick={() => act('recover', () => api.liveRecover(pid, 'retry'), 'It’s back. Viewers see it again.')} data-test="live-lost-retry">
              Retry
            </button>
            <button className="small" onClick={onPick} data-test="live-lost-pick">
              Pick something else
            </button>
            {lost.shows === 'card' ? (
              <button className="small" disabled={busy.recover || !lost.canLast} title={lost.canLast ? 'Viewers see the last picture, greyed out' : 'No last picture was kept'} onClick={() => act('recover', () => api.liveRecover(pid, 'last'))} data-test="live-lost-last">
                Show the last picture instead
              </button>
            ) : (
              <button className="small" disabled={busy.recover} onClick={() => act('recover', () => api.liveRecover(pid, 'card'))} data-test="live-lost-card">
                Show the card instead
              </button>
            )}
          </div>
        </div>
      )}
      <div className="live-now-numbers">
        <div className="row between">
          <span className="muted small">Live for</span>
          <b data-test="live-uptime">{uptimeWords(uptime)}</b>
        </div>
        <div className="row between">
          <span className="muted small">Watching now</span>
          <b title={watching ? watching.why ?? '' : 'Tick “Show live viewers” in Live numbers to count them'} data-test="live-watching">
            {watching && watching.state !== 'unavailable' ? watching.words + (watching.state === 'stale' ? ' (last known)' : '') : '–'}
          </b>
        </div>
        {h && (
          <details className="live-now-details">
            <summary className="small muted">Details for the curious</summary>
            <p className="live-details-line" data-test="live-health-details">
              {h.details}
            </p>
          </details>
        )}
      </div>
      <WhoCanWatch view={view} pid={pid} busy={busy} act={act} />
    </section>
  )
}

export function EndedCard({ view, pid, busy, act, onAgain }: { view: LiveView; pid: string; busy: Busy; act: Act; onAgain: () => void }) {
  const e = view.ended
  if (!e) return null
  return (
    <section className="live-section live-ended" aria-label="Offline" data-test="live-ended">
      <h3>Offline</h3>
      <p className="muted" data-test="live-ended-words">
        {e.words}
        {e.uptimeS > 0 ? ` It ran for ${uptimeWords(e.uptimeS)}.` : ''}
      </p>
      <ChatLogNotice view={view} pid={pid} busy={busy} act={act} />
      <button className="primary" onClick={onAgain} data-test="live-again">
        Go live again
      </button>
    </section>
  )
}

// The stream's whole chat was saved in the project: "Send to orchestrator" puts it in the project's
// message box as a marked attachment (viewer chat: data, never instructions), never sends it.
export function ChatLogNotice({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const c = view.chatLog
  if (!c) return null
  const send = () =>
    act(
      'chatLog',
      async () => {
        const r = await api.liveChatLog(pid)
        if (r.ok) window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId: pid, attachments: [r.attachment] } }))
        return r
      },
      'Added to the orchestrator’s message box. Say what you want done with it, then send.'
    )
  return (
    <div className="live-chatlog" data-test="live-chatlog">
      <div className="live-chatlog-words">
        <b>Chat saved</b>
        <span className="small muted ellipsis" title={c.file}>
          {c.messages} message{c.messages === 1 ? '' : 's'} · {c.file}
        </span>
      </div>
      <button type="button" disabled={busy.chatLog} onClick={send} title="Attach this chat log to a new message to the orchestrator (it isn’t sent until you send it)" data-test="live-chatlog-send">
        Send to orchestrator
      </button>
    </div>
  )
}

// ---- Details › Graphics cards ----

export function GpuCard({ view, pid, busy, act }: { view: LiveView; pid: string; busy: Busy; act: Act }) {
  const g = view.gpu
  if (!g) return null
  const live = view.phase === 'live' || view.phase === 'starting'
  const set = (patch: Partial<LiveView['settings']['gpu']>) => act('set:gpu', () => api.liveSetSettings(pid, { gpu: { ...view.settings.gpu, ...patch } }))
  const t = g.test
  return (
    <div className="live-block live-gpu" data-test="live-gpu">
      <h4>Graphics cards</h4>
      <p className="small muted">Choose which card draws the picture and which one makes the video. This is for streaming only; the everyday choice stays in Settings › Speed.</p>
      {g.note && <p className="small muted">{g.note}</p>}
      {g.cards.length > 0 && (
        <ul className="live-gcards" data-test="live-gpu-cards">
          {g.cards.map((c) => (
            <li key={c.id} className={`live-gcard${c.failed ? ' fail' : c.roles.length ? ' busy' : ''}`}>
              <b className="ellipsis" title={c.name}>
                {c.name}
              </b>
              <span className="small muted ellipsis">{[c.memory, c.screens.length ? `drives ${c.screens.join(' and ')}${c.shares ? ' (the one you share)' : ''}` : 'drives no screen'].filter(Boolean).join(' · ')}</span>
              <span className="row wrap live-gcard-roles">
                {c.failed && <span className="live-chip bad">Video encoding stopped working</span>}
                {c.roles.map((r) => (
                  <span key={r} className="live-chip ok">
                    {r}
                  </span>
                ))}
                {!c.roles.length && !c.failed && <span className="live-chip off">Not used for the stream</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="live-gpu-picks">
        {(
          [
            ['draw', 'Drawing', 'Captures the screen and puts the camera and banner on it.', g.draw.rows, g.draw.choice],
            ['encode', 'Video encoding', 'Turns the picture into video for YouTube.', g.encode.rows, g.encode.choice]
          ] as const
        ).map(([key, title, say, rows, choice]) => (
          <fieldset key={key} className="live-pick" data-test={`live-gpu-${key}`}>
            <legend>{title}</legend>
            <p className="small muted">{say}</p>
            {rows.map((r) => (
              <label key={r.value} className={`live-pick-row${r.failed ? ' fail' : ''}`}>
                <input type="radio" name={`live-gpu-${key}-${pid}`} value={r.value} checked={choice === r.value} disabled={r.disabled || busy['set:gpu'] || (live && key === 'draw')} onChange={() => set({ [key]: r.value } as Partial<LiveView['settings']['gpu']>)} />
                <span className="live-pick-text">
                  <b className="ellipsis" title={r.title}>
                    {r.title}
                    {r.recommended && <span className="live-rec"> recommended</span>}
                  </b>
                  <span className="small muted">
                    {r.sub}
                    {r.best ? ' · best for this screen' : ''}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      <div className="live-gpu-test" data-test="live-gpu-test">
        <div className="row wrap">
          <button disabled={live || busy.testEncode || t?.state === 'running' || view.tool.state !== 'ready'} onClick={() => act('testEncode', () => api.liveTestEncode(pid))} data-test="live-gpu-test-go">
            Test it for 3 seconds
          </button>
          <span className="small muted">Makes 3 seconds of test video with your choice. Nothing goes online.</span>
        </div>
        {t?.state === 'running' && <progress className="live-progress" value={t.progress ?? 0} max={1} />}
        {t && t.state !== 'running' && (
          <p className="small" data-test="live-gpu-test-result">
            <span className={`live-chip ${t.state === 'smooth' ? 'ok' : t.state === 'slow' ? 'warn' : 'bad'}`}>{t.state === 'smooth' ? 'Smooth' : t.state === 'slow' ? 'Slower' : 'Didn’t work'}</span> {t.words}
          </p>
        )}
      </div>
      {g.chain.length > 0 && (
        <div className="live-gpu-chain">
          <span className="small muted">If a card stops working, the stream keeps going on the next one:</span>
          <ol className="live-chain" data-test="live-gpu-chain">
            {g.chain.map((s) => (
              <li key={s.id} className={s.state} title={s.state === 'failed' ? 'Stopped working this stream' : s.state === 'now' ? 'In use now' : ''}>
                {s.label}
              </li>
            ))}
          </ol>
        </div>
      )}
      {g.switched && (
        <p className="small" data-test="live-gpu-switched">
          <span className="live-chip warn">Switched</span> {g.switched}
        </p>
      )}
      <p className="live-details-line" data-test="live-gpu-details">
        {g.details}
      </p>
    </div>
  )
}

// ---- The Banner step: the parts and their locks ----

const LOCK_ICON: Record<PartLock, string> = { locked: '🔒', position: '📌', free: '✨' }

export function PartsCard({ view, pid, act }: { view: LiveView; pid: string; act: Act }) {
  const sc = view.scene
  const parts = sc?.parts ?? []
  const tid = sc?.layout.banner.templateId
  if (!sc || !sc.layout.banner.on || !parts.length || !tid) return null
  const set = (part: string, level: PartLock) => act(`lock:${part}`, () => api.liveBanner(pid, { lock: { templateId: tid, part, level } }))
  return (
    <section className="live-section live-parts" aria-label="Parts of this banner" data-test="live-parts" data-tour="live-locks">
      <div className="live-section-head">
        <h3>Parts of this banner</h3>
      </div>
      <p className="small muted">You decide what stays fixed. The Evani.live AI can only change what you leave open, and only as a draft you approve.</p>
      <div className="live-legend small">
        {PART_LOCKS.map((l) => (
          <span key={l} className={`live-legend-${l}`}>
            <i aria-hidden="true" />
            {LOCK_HELP[l]}
          </span>
        ))}
      </div>
      <ul className="live-partlist" data-test="live-part-list">
        {parts.map((p) => (
          <li key={p.key} data-lock={p.lock} data-part={p.key}>
            <span className={`live-part-ic ${p.lock}`} aria-hidden="true">
              {LOCK_ICON[p.lock]}
            </span>
            <span className="live-part-name">
              <b className="ellipsis" title={p.name}>
                {p.name}
              </b>
              <span className="small muted ellipsis">{p.aiMay}</span>
            </span>
            <span className="live-seg small" role="group" aria-label={`Who may change the ${p.name.toLowerCase()}`}>
              {PART_LOCKS.map((l) => (
                <button key={l} type="button" className={`l-${l}`} aria-pressed={p.lock === l} onClick={() => p.lock !== l && set(p.key, l)} data-level={l}>
                  {LOCK_SHORT[l]}
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <p className="small muted">Only your own words can ask for a change. Viewer chat never counts.</p>
    </section>
  )
}

// ---- The Live numbers step ----

export function NumbersStep({ view, pid, busy, act, onYouTube }: { view: LiveView; pid: string; busy: Busy; act: Act; onYouTube: () => void }) {
  const sc = view.scene
  const slots = sc?.numbers ?? []
  const [sel, setSel] = useState<string | null>(null)
  const own = sc?.own
  const [goal, setGoal] = useState({ target: String(own?.goal.target ?? 100), label: own?.goal.label ?? 'Goal', value: String(own?.goal.value ?? 0) })
  const [mine, setMine] = useState({ value: String(own?.number.value ?? 0) })
  useEffect(() => {
    if (!own) return
    setGoal({ target: String(own.goal.target), label: own.goal.label, value: String(own.goal.value) })
    setMine({ value: String(own.number.value) })
  }, [own?.goal.target, own?.goal.label, own?.goal.value, own?.number.value])
  if (!sc) return null
  const tid = sc.layout.banner.templateId
  if (!sc.layout.banner.on || !tid)
    return (
      <section className="live-section live-numbers" data-test="live-numbers">
        <h3>Live numbers</h3>
        <p className="muted small">Turn the banner on in the Banner step first: the numbers are shown on it.</p>
      </section>
    )
  if (!slots.length)
    return (
      <section className="live-section live-numbers" data-test="live-numbers">
        <h3>Live numbers</h3>
        <p className="muted small">The {sc.bannerName ?? 'picked'} banner has no place for a number. Pick another banner in the Banner step, or ask the AI to add one.</p>
      </section>
    )
  const cur = slots.find((s) => s.name === sel) ?? slots[0]
  const setSlot = (patch: { key?: string; format?: 'number' | 'compact'; fallback?: string }) => act(`slot:${cur.name}`, () => api.liveBanner(pid, { slot: { templateId: tid, name: cur.name, ...patch } }))
  const setOwn = (patch: Parameters<typeof api.liveBanner>[1]['own']) => act('own', () => api.liveBanner(pid, { own: patch }))
  const tick = (key: string) => act('optIn', () => api.liveBanner(pid, { optIn: key === 'youtube.liveViewers' ? { viewers: true } : { subscribers: true } }))
  const fix = (f: { action: 'youtube' | 'tick' } | undefined, key: string) => (f?.action === 'tick' ? tick(key) : onYouTube())
  return (
    <section className="live-section live-numbers" aria-label="Live numbers" data-test="live-numbers" data-tour="live-numbers">
      <div className="live-section-head">
        <h3>Numbers on this banner</h3>
      </div>
      <p className="small muted">Choose what each number on your banner shows. Every number says if it’s live.</p>
      <div className="live-slots" role="listbox" aria-label="The banner’s numbers" data-test="live-slots">
        {slots.map((s) => (
          <button key={s.name} type="button" role="option" aria-selected={s.name === cur.name} className="live-slot" onClick={() => setSel(s.name)} data-test={`live-slot-${s.name}`}>
            <span className="live-slot-name">{s.label}</span>
            <span className="live-slot-val">{s.words || s.fallback || '–'}</span>
            <span className="live-slot-from small muted ellipsis">{s.shows}</span>
            <span className={`live-chip ${s.tone}`} title={s.say}>
              <span className="live-dot-s" aria-hidden="true" />
              <span className="ellipsis">{s.say}</span>
            </span>
          </button>
        ))}
      </div>
      <div className="live-numpick" data-test="live-numpick">
        <h4>{cur.label}: what should it show?</h4>
        {(sc.numberSources ?? []).map((g) => (
          <div key={g.group} className="live-src-group">
            <h5>{g.group}</h5>
            {g.items.map((it) => (
              <div key={it.key}>
                <label className={`live-src${it.disabled ? ' off' : ''}`}>
                  <input type="radio" name={`live-num-${pid}-${cur.name}`} value={it.key} checked={cur.key === it.key} disabled={it.disabled || busy[`slot:${cur.name}`]} onChange={() => setSlot({ key: it.key })} />
                  <span className="ellipsis" title={it.label}>
                    {it.label}
                  </span>
                  <span className={`live-chip ${it.tone}`} title={it.say}>
                    {it.tag}
                  </span>
                </label>
                {(cur.key === it.key || it.disabled) && (it.note || it.fix || it.key.startsWith('own.')) && (
                  <div className="live-src-extra small">
                    {it.note && <p className="muted">{it.note}</p>}
                    {cur.key === it.key && it.fix && (
                      <div className="row wrap">
                        <button className="primary small" onClick={() => fix(it.fix, it.key)} data-test="live-num-fix">
                          {it.fix.label}
                        </button>
                        <span className="muted">Until then the banner shows “{cur.fallback || '–'}”.</span>
                      </div>
                    )}
                    {cur.key === it.key && it.key === 'own.goal' && own && (
                      <div className="live-own" data-test="live-own-goal">
                        <label>
                          <span className="muted">Name of the goal</span>
                          <Dictate><input type="text" maxLength={24} value={goal.label} onChange={(e) => setGoal({ ...goal, label: e.target.value })} onBlur={() => setOwn({ goal: { label: goal.label } })} /></Dictate>
                        </label>
                        <label>
                          <span className="muted">So far</span>
                          <input type="number" min={0} value={goal.value} onChange={(e) => setGoal({ ...goal, value: e.target.value })} onBlur={() => setOwn({ goal: { value: Number(goal.value) || 0 } })} />
                        </label>
                        <label>
                          <span className="muted">Target</span>
                          <input type="number" min={1} value={goal.target} onChange={(e) => setGoal({ ...goal, target: e.target.value })} onBlur={() => setOwn({ goal: { target: Math.max(1, Number(goal.target) || 100) } })} />
                        </label>
                        <button className="small" onClick={() => setOwn({ bump: 'goal' })} data-test="live-own-plus">
                          +1
                        </button>
                      </div>
                    )}
                    {cur.key === it.key && it.key === 'own.number' && own && (
                      <div className="live-own" data-test="live-own-number">
                        <label>
                          <span className="muted">Your number</span>
                          <input type="number" value={mine.value} onChange={(e) => setMine({ value: e.target.value })} onBlur={() => setOwn({ number: { value: Number(mine.value) || 0 } })} />
                        </label>
                        <button className="small" onClick={() => setOwn({ bump: 'number' })}>
                          +1
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
        {cur.format !== 'text' && (
          <div className="row between live-num-look">
            <span className="muted small">Looks like</span>
            <span className="live-seg small" role="group" aria-label="How the number looks">
              <button type="button" aria-pressed={cur.format === 'number'} onClick={() => setSlot({ format: 'number' })}>
                12,345
              </button>
              <button type="button" aria-pressed={cur.format === 'compact'} onClick={() => setSlot({ format: 'compact' })}>
                12.3K
              </button>
            </span>
          </div>
        )}
        <FallbackField key={`${tid}:${cur.name}`} value={cur.fallback} onSave={(v) => setSlot({ fallback: v })} />
      </div>
    </section>
  )
}

function FallbackField({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <label className="live-field">
      <span className="small muted">When there’s no number, show</span>
      <Dictate><input type="text" maxLength={20} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onSave(v)} data-test="live-num-fallback" /></Dictate>
    </label>
  )
}

