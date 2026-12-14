// Evani Live › Project Setup › Edit branding (redesign step 2): the project's on-stream branding: the banner's
// template and place, colours, logo, tagline, clock and up to three counters. Each element has Locked, Position
// locked or Free (src/shared/liveShow.ts canEdit, applyBrandingEdit): fields it may not change are switched off
// here, and main refuses them again on Save. A lock change saves at once, so unlocking then editing just works.
// Save goes through live:show 'branding' (main makes it into the evani-branding banner template, so the preview
// in Live Studio and the stream draw it with the same banner pipeline).

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import {
  BRAND_DOCKS,
  BRAND_TEMPLATES,
  COUNTERS_MAX,
  COUNTER_KINDS,
  COUNTER_LABEL_DEFAULT,
  COUNTER_WORD,
  DEFAULT_BRANDING,
  ELEMENT_LOCKS,
  ELEMENT_LOCK_WORD,
  canEdit,
  newShowId,
  type BrandCounter,
  type CounterKind,
  type ElementLock,
  type LiveBranding
} from '../../../shared/liveShow'
import { api } from '../util'
import Dictate from './Dictate'
import type { Act, Busy } from './LiveStudio'

const LOCK_HELP: Record<ElementLock, string> = {
  locked: 'Stays exactly as it is.',
  position: 'Keeps its place; its words and numbers can change.',
  free: 'Can be changed and moved.'
}

function LockPick({ value, onPick, test }: { value: ElementLock; onPick: (l: ElementLock) => void; test: string }) {
  return (
    <span className="lb-lock" role="radiogroup" aria-label="Lock" data-test={test}>
      {ELEMENT_LOCKS.map((l) => (
        <button key={l} type="button" role="radio" aria-checked={value === l} className={value === l ? 'on' : ''} title={LOCK_HELP[l]} onClick={() => value !== l && onPick(l)} data-test={`${test}-${l}`}>
          {l === 'locked' ? '🔒 ' : l === 'position' ? '📌 ' : ''}
          {ELEMENT_LOCK_WORD[l]}
        </button>
      ))}
    </span>
  )
}

function Part({ title, lock, onLock, test, children }: { title: string; lock: ElementLock; onLock: (l: ElementLock) => void; test: string; children: ReactNode }) {
  return (
    <section className={`lb-part${lock === 'locked' ? ' locked' : ''}`} aria-label={title} data-test={test}>
      <div className="lb-part-head">
        <b>{title}</b>
        <span className="spacer" />
        <LockPick value={lock} onPick={onLock} test={`${test}-lock`} />
      </div>
      <div className="lb-part-body">{children}</div>
    </section>
  )
}

// A small picture of the banner as it will sit on the stream: the real drawing is the banner pipeline's (Live
// Studio's preview shows it once saved); this one follows the editor as you type.
export function BrandingPreview({ b, projectName }: { b: LiveBranding; projectName: string }) {
  const c = b.colors
  const counters = b.counters.filter((x) => x.on)
  const bar = (
    <div className={`lb-bar ${b.banner.template}`} style={{ background: `linear-gradient(90deg, ${c.main}, ${c.second})`, color: c.text }}>
      {b.logo.on && b.logo.side === 'start' && <span className="lb-logo" style={{ background: c.highlight, color: c.main }}>{b.logo.file ? '★' : 'e'}</span>}
      <span className="lb-words">
        <b className="ellipsis">{projectName}</b>
        {b.tagline.on && b.tagline.text && <span className="ellipsis">{b.tagline.text}</span>}
      </span>
      {counters.map((x) => (
        <span key={x.id} className="lb-count">
          <b style={{ color: c.highlight }}>{x.kind === 'own.goal' ? `${x.value}/${x.target}` : x.kind === 'own.number' ? x.value : '24'}</b>
          <small className="ellipsis">{x.label || COUNTER_LABEL_DEFAULT[x.kind]}</small>
        </span>
      ))}
      {b.logo.on && b.logo.side === 'end' && <span className="lb-logo" style={{ background: c.highlight, color: c.main }}>{b.logo.file ? '★' : 'e'}</span>}
    </div>
  )
  return (
    <div className="lb-preview" aria-label="Branding preview" data-test="lb-preview">
      <div className="lb-screen">
        {b.clock.on && <span className={`lb-clock ${b.clock.side}`}>20:15</span>}
        {!b.on && <span className="lb-off small">Branding is off: no scene shows it.</span>}
        {b.on && <div className={`lb-dock ${b.banner.dock}`}>{bar}</div>}
      </div>
    </div>
  )
}

export default function LiveBrandingEditor({ view, pid, projectName, act, busy, onDone }: { view: LiveView; pid: string; projectName: string; act: Act; busy: Busy; onDone?: () => void }) {
  const saved = view.show?.branding ?? DEFAULT_BRANDING
  const savedKey = JSON.stringify(saved)
  const [d, setD] = useState<LiveBranding>(() => structuredClone(saved))
  const [refused, setRefused] = useState<string[]>([])
  const [logoErr, setLogoErr] = useState('')
  const dirty = useMemo(() => JSON.stringify(d) !== savedKey, [d, savedKey])
  // saved elsewhere (a lock click, another window): follow it while nothing here is being changed
  useEffect(() => {
    if (!dirty) setD(structuredClone(saved))
  }, [savedKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const ok = (lock: ElementLock, what: 'content' | 'place') => canEdit(lock, what)
  const send = (value: LiveBranding, words?: string) =>
    act(
      'branding',
      async () => {
        const r = await api.liveShow(pid, { op: 'branding', value })
        if (r.ok) setRefused(Array.isArray(r.refused) ? r.refused : [])
        return r
      },
      words
    )
  // a lock change saves straight away (on top of what's saved), and the draft follows
  const lock = (set: (b: LiveBranding, l: ElementLock) => void) => (l: ElementLock) => {
    const next = structuredClone(saved)
    set(next, l)
    setD((x) => {
      const y = structuredClone(x)
      set(y, l)
      return y
    })
    send(next, `Lock saved: ${ELEMENT_LOCK_WORD[l]}.`)
  }
  const up = (f: (b: LiveBranding) => void) =>
    setD((x) => {
      const y = structuredClone(x)
      f(y)
      return y
    })
  const pickLogo = async () => {
    setLogoErr('')
    const r = await api.liveShow(pid, { op: 'logo' })
    if (r.ok) up((b) => (b.logo.file = r.file))
    else if (r.error) setLogoErr(r.error)
  }
  const addCounter = () =>
    up((b) => {
      const kind: CounterKind = COUNTER_KINDS.find((k) => !b.counters.some((c) => c.kind === k)) ?? 'youtube.subscribers'
      b.counters.push({ id: newShowId(b.counters.map((c) => c.id), 'count'), on: true, kind, label: COUNTER_LABEL_DEFAULT[kind], value: 0, target: 100, lock: 'free' })
    })
  const setCounter = (id: string, patch: Partial<BrandCounter>) => up((b) => (b.counters = b.counters.map((c) => (c.id === id ? { ...c, ...patch } : c))))
  const moveCounter = (i: number, by: -1 | 1) =>
    up((b) => {
      const j = i + by
      if (j < 0 || j >= b.counters.length) return
      ;[b.counters[i], b.counters[j]] = [b.counters[j], b.counters[i]]
    })
  const ownTaken = (kind: CounterKind, id: string) => (kind === 'own.number' || kind === 'own.goal') && d.counters.some((c) => c.kind === kind && c.id !== id)

  const ban = d.banner
  return (
    <div className="lb" data-test="lb-editor">
      <div className="lb-cols">
        <div className="lb-parts">
          <label className="lb-onoff">
            <input type="checkbox" checked={d.on} disabled={!ok(ban.lock, 'content')} onChange={(e) => up((b) => (b.on = e.target.checked))} data-test="lb-on" />
            <span>
              <b>Show the branding in every scene</b>
              <span className="small muted"> · the banner below, in the preview and on the stream</span>
            </span>
          </label>

          <Part title="Banner" lock={ban.lock} onLock={lock((b, l) => (b.banner.lock = l))} test="lb-banner">
            <label className="lb-row">
              <span>Template</span>
              <select value={ban.template} disabled={!ok(ban.lock, 'place')} onChange={(e) => up((b) => (b.banner.template = e.target.value as LiveBranding['banner']['template']))} data-test="lb-template">
                {BRAND_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="lb-row">
              <span>Placement</span>
              <select value={ban.dock} disabled={!ok(ban.lock, 'place')} onChange={(e) => up((b) => (b.banner.dock = e.target.value as LiveBranding['banner']['dock']))} data-test="lb-dock">
                {BRAND_DOCKS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          </Part>

          <Part title="Colours" lock={d.colors.lock} onLock={lock((b, l) => (b.colors.lock = l))} test="lb-colors">
            <div className="lb-swatches">
              {(['main', 'second', 'text', 'highlight'] as const).map((k) => (
                <label key={k} className="lb-swatch">
                  <input type="color" value={d.colors[k]} disabled={!ok(d.colors.lock, 'content')} onChange={(e) => up((b) => (b.colors[k] = e.target.value))} data-test={`lb-color-${k}`} />
                  <span className="small">{k === 'main' ? 'Main' : k === 'second' ? 'Second' : k === 'text' ? 'Text' : 'Highlight'}</span>
                </label>
              ))}
            </div>
          </Part>

          <Part title="Logo" lock={d.logo.lock} onLock={lock((b, l) => (b.logo.lock = l))} test="lb-logo">
            <label className="lb-check">
              <input type="checkbox" checked={d.logo.on} disabled={!ok(d.logo.lock, 'content')} onChange={(e) => up((b) => (b.logo.on = e.target.checked))} data-test="lb-logo-on" />
              <span>Show a logo</span>
            </label>
            <div className="lb-row">
              <span>Picture</span>
              <span className="lb-file ellipsis" title={d.logo.file ?? ''} data-test="lb-logo-file">
                {d.logo.file ?? 'The Evani logo'}
              </span>
              <button type="button" className="small" disabled={!ok(d.logo.lock, 'content')} onClick={() => void pickLogo()} data-test="lb-logo-pick">
                {d.logo.file ? 'Replace' : 'Pick…'}
              </button>
            </div>
            {logoErr && <p className="small lb-refused">{logoErr}</p>}
            <label className="lb-row">
              <span>Side</span>
              <select value={d.logo.side} disabled={!ok(d.logo.lock, 'place')} onChange={(e) => up((b) => (b.logo.side = e.target.value === 'end' ? 'end' : 'start'))} data-test="lb-logo-side">
                <option value="start">Left</option>
                <option value="end">Right</option>
              </select>
            </label>
          </Part>

          <Part title="Tagline" lock={d.tagline.lock} onLock={lock((b, l) => (b.tagline.lock = l))} test="lb-tagline">
            <label className="lb-check">
              <input type="checkbox" checked={d.tagline.on} disabled={!ok(d.tagline.lock, 'content')} onChange={(e) => up((b) => (b.tagline.on = e.target.checked))} data-test="lb-tagline-on" />
              <span>Show a tagline</span>
            </label>
            <label className="lb-row">
              <span>Words</span>
              <Dictate projectId={pid}><input value={d.tagline.text} maxLength={80} disabled={!ok(d.tagline.lock, 'content')} placeholder="Building Holly Hell live" onChange={(e) => up((b) => (b.tagline.text = e.target.value))} data-test="lb-tagline-text" /></Dictate>
            </label>
          </Part>

          <Part title="Clock" lock={d.clock.lock} onLock={lock((b, l) => (b.clock.lock = l))} test="lb-clock">
            <label className="lb-check">
              <input type="checkbox" checked={d.clock.on} disabled={!ok(d.clock.lock, 'content')} onChange={(e) => up((b) => (b.clock.on = e.target.checked))} data-test="lb-clock-on" />
              <span>Show the time in the corner</span>
            </label>
            <label className="lb-row">
              <span>Corner</span>
              <select value={d.clock.side} disabled={!ok(d.clock.lock, 'place')} onChange={(e) => up((b) => (b.clock.side = e.target.value === 'start' ? 'start' : 'end'))} data-test="lb-clock-side">
                <option value="start">Left</option>
                <option value="end">Right</option>
              </select>
            </label>
          </Part>

          <section className="lb-part" aria-label="Viewer counters" data-test="lb-counters">
            <div className="lb-part-head">
              <b>Viewer counters</b>
              <span className="small muted">up to {COUNTERS_MAX}</span>
              <span className="spacer" />
              <button type="button" className="small" disabled={d.counters.length >= COUNTERS_MAX} onClick={addCounter} data-test="lb-counter-add">
                ＋ Add a counter
              </button>
            </div>
            {d.counters.length === 0 && <p className="small muted">No counters.</p>}
            {d.counters.map((c, i) => {
              const savedC = saved.counters.find((x) => x.id === c.id)
              const cl = savedC?.lock ?? 'free'
              return (
                <div key={c.id} className={`lb-counter${cl === 'locked' ? ' locked' : ''}`} data-test="lb-counter">
                  <div className="lb-part-head">
                    <label className="lb-check">
                      <input type="checkbox" checked={c.on} disabled={!ok(cl, 'content')} onChange={(e) => setCounter(c.id, { on: e.target.checked })} />
                      <span>Counter {i + 1}</span>
                    </label>
                    <span className="spacer" />
                    {savedC ? (
                      <LockPick value={c.lock} onPick={lock((b, l) => (b.counters = b.counters.map((x) => (x.id === c.id ? { ...x, lock: l } : x))))} test={`lb-counter-lock-${i}`} />
                    ) : (
                      <span className="small muted">New: save it to lock it</span>
                    )}
                  </div>
                  <div className="lb-counter-body">
                    <select value={c.kind} disabled={!ok(cl, 'content')} onChange={(e) => setCounter(c.id, { kind: e.target.value as CounterKind, label: COUNTER_LABEL_DEFAULT[e.target.value as CounterKind] })} aria-label="What it counts" data-test="lb-counter-kind">
                      {COUNTER_KINDS.map((k) => (
                        <option key={k} value={k} disabled={ownTaken(k, c.id)}>
                          {COUNTER_WORD[k]}
                        </option>
                      ))}
                    </select>
                    <Dictate projectId={pid}><input value={c.label} maxLength={24} disabled={!ok(cl, 'content')} onChange={(e) => setCounter(c.id, { label: e.target.value })} aria-label="Words under it" placeholder={COUNTER_LABEL_DEFAULT[c.kind]} /></Dictate>
                    {(c.kind === 'own.number' || c.kind === 'own.goal') && (
                      <input type="number" min={0} value={c.value} disabled={!ok(cl, 'content')} onChange={(e) => setCounter(c.id, { value: Math.max(0, Math.round(Number(e.target.value) || 0)) })} aria-label="The number" />
                    )}
                    {c.kind === 'own.goal' && <input type="number" min={1} value={c.target} disabled={!ok(cl, 'content')} onChange={(e) => setCounter(c.id, { target: Math.max(1, Math.round(Number(e.target.value) || 1)) })} aria-label="The goal" />}
                    <span className="lb-counter-moves">
                      <button type="button" className="small" disabled={!ok(cl, 'place') || i === 0} onClick={() => moveCounter(i, -1)} aria-label="Move left">
                        ←
                      </button>
                      <button type="button" className="small" disabled={!ok(cl, 'place') || i === d.counters.length - 1} onClick={() => moveCounter(i, 1)} aria-label="Move right">
                        →
                      </button>
                      <button type="button" className="small" disabled={cl !== 'free'} onClick={() => up((b) => (b.counters = b.counters.filter((x) => x.id !== c.id)))} aria-label="Remove this counter">
                        ✕
                      </button>
                    </span>
                  </div>
                </div>
              )
            })}
          </section>
        </div>

        <div className="lb-side">
          <BrandingPreview b={d} projectName={projectName} />
          <p className="small muted">Saved branding is drawn by the stream’s banner, so Live Studio’s preview and what viewers see match.</p>
          {refused.length > 0 && (
            <ul className="lb-refused small" data-test="lb-refused">
              {refused.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="ls-modal-foot">
        <button type="button" className="primary" disabled={!dirty || busy.branding} onClick={() => send(d)} data-test="lb-save">
          💾 Save branding
        </button>
        <button type="button" disabled={!dirty || busy.branding} onClick={() => (setD(structuredClone(saved)), setRefused([]))} data-test="lb-discard">
          Discard changes
        </button>
        <span className="small muted">{dirty ? 'Not saved yet.' : 'All saved for this project.'}</span>
        <span className="spacer" />
        {onDone && (
          <button type="button" onClick={onDone}>
            Done
          </button>
        )}
      </div>
    </div>
  )
}
