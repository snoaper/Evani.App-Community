// The Evani.dev tab's Look Lab: the live controls beside the running game. It is a
// collapsible sidebar inside the tab's body, so the game's slot (and the page drawn
// over it) shrinks to make room. Everything here goes through Evani.Dev's control API
// (docs/LIVE_API.md in Evani.Dev) via the main process's one connection
// (src/main/evaniDevControl.ts); the window only sees LabState and asks for commands.
//
// Honest by construction: tiers, effects, params, slots and curves are listed from
// the running build's schema.get, so something that wasn't compiled in never shows.
// Changes made anywhere else (the AI, a worker in a thread, the game's own panel)
// arrive as notes with who and why, and the latest can be undone from the banner.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Dictate from './Dictate'
import {
  EMPTY_LAB,
  fmtMs,
  groupParams,
  clampToParam,
  paramStep,
  linearToHex,
  hexToLinear,
  shortName,
  labErrorText,
  notBuiltYet,
  tabNote,
  whoMade,
  type LabCommand,
  type LabCurve,
  type LabError,
  type LabParam,
  type LabReply,
  type LabState,
  type ParamValue
} from '../../../shared/evaniDevLab'
import { api } from '../util'

const OPEN_KEY = 'evaniDev:labOpen'
const SECTIONS_KEY = 'evaniDev:labSections'

const readJson = <T,>(key: string, dflt: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : dflt
  } catch {
    return dflt
  }
}
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    // not saved: it still applies until Evani.App closes
  }
}

const pngUrl = (b64: unknown) => (typeof b64 === 'string' && /^[A-Za-z0-9+/=]+$/.test(b64.slice(0, 200)) ? `data:image/png;base64,${b64}` : null)
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null)
const fmtNum = (x: unknown): string => {
  const n = num(x)
  if (n === null) return '–'
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (Math.abs(n) >= 1e4) return `${(n / 1e3).toFixed(0)}k`
  return String(Math.round(n * 1000) / 1000)
}
// f32 values without float noise (0.6000000238 -> 0.6).
const tidy = (n: number): string => (Number.isFinite(n) ? String(Number(n.toPrecision(6))) : '0')
const passMs = (v: unknown): number | null => num(v) ?? num((v as { avg?: unknown } | null)?.avg)

type Call = (cmd: LabCommand, params?: Record<string, unknown>, note?: string) => Promise<LabReply>

export const GAME_MIN = 420 // the game's area never gets narrower than this
export const LAB_MIN = 240 // the narrowest the Look Lab is useful at
export const labFits = (bodyWidth: number): boolean => bodyWidth >= GAME_MIN + LAB_MIN

export default function EvaniDevLab({ visible }: { visible: boolean }) {
  const [st, setSt] = useState<LabState>(EMPTY_LAB)
  // Sized by its own space: the game area keeps GAME_MIN px, so the Look Lab only opens when the body beside it has room.
  const root = useRef<HTMLElement>(null)
  const [room, setRoom] = useState(true)
  const [open, setOpen] = useState<boolean>(() => readJson(OPEN_KEY, true))
  const [sections, setSections] = useState<Record<string, boolean>>(() => readJson(SECTIONS_KEY, { overlay: true, tiers: true, effects: true }))
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  const [busyCmd, setBusyCmd] = useState('')

  useEffect(() => {
    const off = api.onEvaniDevLab((s) => setSt(s))
    void api
      .evaniDevLab()
      .then(setSt)
      .catch(() => {})
    return off
  }, [])

  const toggleOpen = () => {
    setOpen((o) => {
      writeJson(OPEN_KEY, !o)
      return !o
    })
  }
  const toggleSection = (key: string) =>
    setSections((s) => {
      const next = { ...s, [key]: !s[key] }
      writeJson(SECTIONS_KEY, next)
      return next
    })

  const call: Call = async (cmd, params = {}, note) => {
    setBusyCmd(cmd)
    try {
      const r = await api.evaniDevLabCall(cmd, params, note ? { note } : {})
      if (!r.ok && r.error.code !== 'compile_error') setMsg({ text: labErrorText(r.error, describe(cmd)), bad: !notBuiltYet(r.error) })
      else if (r.ok) setMsg(clampNote(r.result))
      return r
    } catch (e) {
      const error: LabError = { code: 'internal', message: e instanceof Error ? e.message : String(e) }
      setMsg({ text: labErrorText(error, describe(cmd)), bad: true })
      return { ok: false, error }
    } finally {
      setBusyCmd('')
    }
  }

  useEffect(() => {
    const parent = root.current?.parentElement
    if (!parent) return
    const measure = () => setRoom(labFits(parent.clientWidth))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(parent)
    return () => ro.disconnect()
  }, [open, visible])

  if (!visible) return null
  if (!open || !room)
    return (
      <aside className="evanilab collapsed" ref={root}>
        <button
          className="evanilab-open"
          onClick={toggleOpen}
          disabled={!room}
          title={room ? 'Show the Look Lab' : 'The Look Lab needs a wider window: it opens when the game still has room beside it'}
          data-test="evanilab-open"
        >
          Look Lab
        </button>
      </aside>
    )

  const ready = st.conn === 'ready' && !!st.schema
  const section = (key: string, title: ReactNode, body: () => ReactNode, extra?: ReactNode) => (
    <section className="evanilab-section" data-test={`evanilab-${key}`}>
      <div className="evanilab-head row">
        <button className="evanilab-fold" onClick={() => toggleSection(key)} aria-expanded={!!sections[key]}>
          {sections[key] ? '▾' : '▸'} {title}
        </button>
        <span className="spacer" />
        {extra}
      </div>
      {sections[key] && <div className="evanilab-body">{body()}</div>}
    </section>
  )

  return (
    <aside className="evanilab" ref={root} data-test="evanilab">
      <div className="evanilab-top row">
        <b>Look Lab</b>
        <span className={`evanilab-dot ${st.conn}`} title={connLabel(st)} />
        <span className="muted small ellipsis">{st.schema ? `${st.schema.game}${st.schema.build.look ? ` · ${st.schema.build.look}` : ''}` : connLabel(st)}</span>
        <span className="spacer" />
        <button className="icon-button small" onClick={toggleOpen} title="Hide the Look Lab" aria-label="Hide the Look Lab">
          ⇥
        </button>
      </div>
      {!ready && (
        <div className={st.conn === 'error' ? 'evanilab-state error-line' : 'evanilab-state muted'} data-test="evanilab-state">
          <p>{st.reason ?? connLabel(st)}</p>
          {st.fix && <p className="small">{st.fix}</p>}
        </div>
      )}
      <LatestChange st={st} call={call} />
      {msg && (
        <div className={msg.bad ? 'evanilab-msg error-line row' : 'evanilab-msg info-line row'} data-test="evanilab-msg">
          <span>{msg.text}</span>
          <span className="spacer" />
          <button className="icon-button small" onClick={() => setMsg(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {st.busy && (
        <div className="evanilab-busy info-line" data-test="evanilab-busy">
          {st.busy.what} running{typeof st.busy.progress === 'number' ? ` · ${Math.round(st.busy.progress * 100)}%` : '…'} Live changes wait until it finishes.
        </div>
      )}
      {ready && (
        <div className="evanilab-scroll">
          {section('overlay', 'Overlay', () => <Overlay st={st} />)}
          {section('tiers', 'Tier', () => <Tiers st={st} call={call} busy={busyCmd} />)}
          {section('effects', 'Effects', () => <Effects st={st} call={call} />, <Budget st={st} />)}
          {section('params', 'Parameters', () => <Params st={st} call={call} />)}
          {st.schema!.slots.length > 0 && section('slots', 'Shader slots', () => <Slots st={st} call={call} />)}
          {st.schema!.curves.length > 0 && section('curves', 'Curves', () => <Curves st={st} call={call} />)}
          {st.policy && section('policy', 'Adaptive quality', () => <Policy st={st} call={call} />)}
          {section('measure', 'Capture, bench, A/B', () => <Measure st={st} call={call} />)}
          {section('snapshots', `Snapshots (${st.snapshots.length})`, () => <Snapshots st={st} call={call} />)}
          {section('history', 'History', () => <History st={st} call={call} />, <UndoRedo st={st} call={call} />)}
          {section('bake', 'Bake into files', () => <Bake call={call} />)}
        </div>
      )}
    </aside>
  )
}

function connLabel(st: LabState): string {
  switch (st.conn) {
    case 'ready':
      return 'Connected to the live game'
    case 'connecting':
      return 'Connecting to the live server…'
    case 'waiting':
      return 'Waiting for the game…'
    case 'error':
      return 'Not connected'
    default:
      return 'The Look Lab connects when the game is running.'
  }
}

function describe(cmd: string): string {
  const words: Record<string, string> = {
    'capture.frame': 'Capture',
    'bench.run': 'The bench run',
    'compare.ab': 'The A/B compare',
    'bake.export': 'The bake',
    'slot.set': 'The shader change',
    'tier.set': 'The tier switch',
    'effect.toggle': 'The effect switch',
    'snapshot.restore': 'Restoring the snapshot',
    'snapshot.save': 'Saving the snapshot',
    'history.undo': 'Undo',
    'history.redo': 'Redo'
  }
  return words[cmd] ?? 'That change'
}

// A value the engine kept inside its range (5.4 `clamped`): say so once.
function clampNote(result: any): { text: string } | null {
  const applied = Array.isArray(result?.applied) ? result.applied : []
  const c = applied.find((a: any) => a?.clamped)
  if (c) return { text: `${c.name ?? 'A value'} was kept inside its range (${JSON.stringify(c.requested)} → ${JSON.stringify(c.new)}).` }
  const off = result?.budget?.switched_off
  if (Array.isArray(off) && off.length) return { text: `Over the tier’s points budget, so these were switched off: ${off.join(', ')}.` }
  return null
}

// ---- The latest change banner (anyone's; undo from here) ----

function LatestChange({ st, call }: { st: LabState; call: Call }) {
  const last = [...st.notes].reverse().find((n) => n.kind === 'change' || n.kind === 'revert' || n.kind === 'info')
  const [hidden, setHidden] = useState(0)
  if (!last || last.id <= hidden) return null
  const canUndo = !!st.history?.can_undo && last.kind === 'change' && last.tx === st.history.head
  return (
    <div className={`evanilab-latest ${last.kind}`} data-test="evanilab-latest">
      <div className="row">
        <span className="evanilab-who">{last.kind === 'revert' ? 'Auto-revert' : (last.who ?? 'Change')}</span>
        <span className="ellipsis grow" title={last.text}>
          {last.text}
        </span>
        {canUndo && (
          <button className="text-button small" onClick={() => void call('history.undo', { steps: 1 }, tabNote(`undo #${last.tx}`))} data-test="evanilab-undo-latest">
            Undo
          </button>
        )}
        <button className="icon-button small" onClick={() => setHidden(last.id)} aria-label="Dismiss">
          ×
        </button>
      </div>
      {last.why && <div className="muted small evanilab-why">{last.why}</div>}
    </div>
  )
}

// ---- Overlay (telemetry 6.12) ----

function Overlay({ st }: { st: LabState }) {
  const t = st.telemetry
  if (!t) return <p className="muted small">Waiting for the first timing sample…</p>
  const passes = Object.entries(t.gpu_ms?.passes ?? {}).sort((a, b) => (passMs(b[1]) ?? 0) - (passMs(a[1]) ?? 0))
  return (
    <div className="evanilab-overlay">
      <div className="evanilab-stats">
        <Stat label="fps" value={fmtMs(t.fps, 0)} />
        <Stat label="frame ms" value={fmtMs(t.frame_ms?.avg)} sub={t.frame_ms?.p95 !== undefined ? `p95 ${fmtMs(t.frame_ms.p95)}` : undefined} />
        <Stat label="CPU ms" value={fmtMs(t.cpu_ms?.avg)} />
        <Stat label="GPU ms" value={t.gpu_ms ? fmtMs(t.gpu_ms.avg_total) : 'n/a'} />
        <Stat label="draws" value={fmtNum(t.draw_calls)} />
        <Stat label="tris" value={fmtNum(t.triangles)} />
        <Stat label="tier" value={t.tier} />
        <Stat label="points" value={t.budget ? `${t.budget.used}/${t.budget.limit}` : '–'} />
      </div>
      {passes.length > 0 && (
        <table className="evanilab-table">
          <tbody>
            {passes.map(([name, ms]) => (
              <tr key={name}>
                <td>{name}</td>
                <td className="num">{fmtMs(passMs(ms), 2)} ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!t.gpu_ms && <p className="muted small">GPU timings aren’t available on this device (no timestamp queries).</p>}
      {st.watch?.auto_revert === 'armed' && (
        <p className={st.watch.over ? 'small error-line' : 'muted small'} data-test="evanilab-watch">
          Watching change #{st.watch.tx}: it’s undone automatically if frames stay over {fmtMs(st.watch.limit_ms)} ms{st.watch.over ? ' (over right now)' : ''}.
        </p>
      )}
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="evanilab-stat">
      <span className="v">{value}</span>
      <span className="l">{label}</span>
      {sub && <span className="l">{sub}</span>}
    </div>
  )
}

// ---- Tiers (6.11) ----

function Tiers({ st, call, busy }: { st: LabState; call: Call; busy: string }) {
  const tiers = st.schema!.tiers
  return (
    <div className="evanilab-tiers row wrap">
      {tiers.available.map((t) => (
        <button
          key={t}
          className={t === tiers.active ? 'evanilab-tier on' : 'evanilab-tier'}
          disabled={busy === 'tier.set' || t === tiers.active}
          onClick={() => void call('tier.set', { tier: t }, tabNote(`switch to the ${t} tier`))}
          title={`${tiers.points[t] ?? '?'} budget points`}
          data-test={`evanilab-tier-${t}`}
        >
          {t === 'vr' ? 'VR' : t.charAt(0).toUpperCase() + t.slice(1)}
        </button>
      ))}
    </div>
  )
}

// ---- Effects (6.10) with the points budget ----

function Budget({ st }: { st: LabState }) {
  const b = st.telemetry?.budget
  const s = st.schema!
  const used = b?.used ?? s.effects.filter((e) => e.on).reduce((n, e) => n + (e.cost_points || 0), 0)
  const limit = b?.limit ?? s.tiers.points[s.tiers.active]
  return (
    <span className={typeof limit === 'number' && used > limit ? 'small error-line' : 'muted small'} title="Budget points used by the effects that are on, against the active tier’s limit">
      {used}/{limit ?? '?'} points
    </span>
  )
}

function Effects({ st, call }: { st: LabState; call: Call }) {
  const [scope, setScope] = useState<'session' | 'tier'>('session')
  const effects = st.schema!.effects
  if (!effects.length) return <p className="muted small">No effects are compiled into this game.</p>
  return (
    <div className="evanilab-effects">
      {effects.map((e) => (
        <label key={e.name} className="evanilab-effect row" data-test={`evanilab-effect-${e.name}`}>
          <input
            type="checkbox"
            checked={e.on}
            onChange={(ev) => void call('effect.toggle', { effect: e.name, on: ev.target.checked, scope }, tabNote(`${e.name} ${ev.target.checked ? 'on' : 'off'}${scope === 'tier' ? ` in the ${st.schema!.tiers.active} preset` : ''}`))}
          />
          <span className="grow">{e.name}</span>
          <span className="muted small">{e.cost_points} pt</span>
        </label>
      ))}
      <label className="evanilab-scope row small muted">
        <input type="checkbox" checked={scope === 'tier'} onChange={(ev) => setScope(ev.target.checked ? 'tier' : 'session')} />
        <span>Also change the {st.schema!.tiers.active} tier’s preset (what bake writes)</span>
      </label>
    </div>
  )
}

// ---- Parameters (6.1, 6.3) ----

function Params({ st, call }: { st: LabState; call: Call }) {
  const [filter, setFilter] = useState('')
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const groups = useMemo(() => groupParams(st.schema!.params, st.schema!.tiers.available), [st.schema])
  const f = filter.trim().toLowerCase()
  const shown = groups.map((g) => ({ ...g, params: f ? g.params.filter((p) => p.name.toLowerCase().includes(f)) : g.params })).filter((g) => g.params.length)
  if (!groups.length) return <p className="muted small">This game has no tunable parameters.</p>
  return (
    <div className="evanilab-params">
      <Dictate><input className="evanilab-filter" placeholder="Find a parameter" value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} /></Dictate>
      {shown.map((g) => {
        const isOpen = f ? true : !!openGroups[g.key]
        return (
          <div key={g.key} className="evanilab-group">
            <button className="evanilab-fold small" onClick={() => setOpenGroups((o) => ({ ...o, [g.key]: !o[g.key] }))} aria-expanded={isOpen}>
              {isOpen ? '▾' : '▸'} {g.label} <span className="muted">({g.params.length})</span>
            </button>
            {isOpen && g.params.map((p) => <ParamRow key={p.name} p={p} call={call} />)}
          </div>
        )
      })}
    </div>
  )
}

function ParamRow({ p, call }: { p: LabParam; call: Call }) {
  const commit = (value: ParamValue) => {
    if (JSON.stringify(value) === JSON.stringify(p.value)) return
    void call('param.set', { values: { [p.name]: value } }, tabNote(`${p.name} → ${Array.isArray(value) ? value.join(', ') : String(value)}`))
  }
  const resetable = p.default !== undefined && JSON.stringify(p.default) !== JSON.stringify(p.value)
  return (
    <div className="evanilab-param" title={p.desc ?? p.name} data-test={`evanilab-param-${p.name}`}>
      <div className="row">
        <span className="evanilab-pname ellipsis grow">
          {shortName(p.name)}
          {p.unit ? <span className="muted"> ({p.unit})</span> : null}
        </span>
        {resetable && (
          <button className="text-button small" onClick={() => commit(p.default as ParamValue)} title={`Back to the default: ${JSON.stringify(p.default)}`}>
            ↺
          </button>
        )}
      </div>
      <ParamInput p={p} commit={commit} />
    </div>
  )
}

function ParamInput({ p, commit }: { p: LabParam; commit: (v: ParamValue) => void }) {
  if (p.type === 'bool') return <input type="checkbox" checked={!!p.value} onChange={(e) => commit(e.target.checked)} />
  if (p.type === 'enum')
    return (
      <select value={String(p.value)} onChange={(e) => commit(e.target.value)}>
        {(p.options ?? [String(p.value)]).map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    )
  if (p.type === 'color') return <ColorInput p={p} commit={commit} />
  if (p.type === 'vec2' || p.type === 'vec3' || p.type === 'vec4') return <VecInput p={p} commit={commit} />
  return <NumberInput p={p} commit={commit} />
}

// A slider and a box, held to the range; the change is sent when you let go (or press Enter).
function NumberInput({ p, commit }: { p: LabParam; commit: (v: ParamValue) => void }) {
  const value = typeof p.value === 'number' ? p.value : 0
  const [draft, setDraft] = useState<number>(value)
  const [text, setText] = useState(tidy(value))
  const dragging = useRef(false)
  useEffect(() => {
    if (dragging.current) return
    setDraft(value)
    setText(tidy(value))
  }, [value])
  const ranged = typeof p.min === 'number' && typeof p.max === 'number'
  const send = (n: number) => {
    const v = clampToParam(p, n)
    setDraft(v)
    setText(tidy(v))
    commit(v)
  }
  return (
    <div className="evanilab-num row">
      {ranged && (
        <input
          type="range"
          min={p.min as number}
          max={p.max as number}
          step={paramStep(p)}
          value={draft}
          onPointerDown={() => (dragging.current = true)}
          onChange={(e) => {
            setDraft(Number(e.target.value))
            setText(e.target.value)
          }}
          onPointerUp={(e) => {
            dragging.current = false
            send(Number((e.target as HTMLInputElement).value))
          }}
          onKeyUp={(e) => send(Number((e.target as HTMLInputElement).value))}
        />
      )}
      <input
        className="evanilab-numbox"
        type="number"
        step={paramStep(p)}
        min={p.min ?? undefined}
        max={p.max ?? undefined}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text !== tidy(value) && send(Number(text))}
        onKeyDown={(e) => e.key === 'Enter' && send(Number(text))}
      />
    </div>
  )
}

function ColorInput({ p, commit }: { p: LabParam; commit: (v: ParamValue) => void }) {
  const hex = linearToHex(p.value)
  const [draft, setDraft] = useState(hex)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setDraft(hex), [hex])
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])
  return (
    <input
      type="color"
      value={draft}
      onChange={(e) => {
        const next = e.target.value
        setDraft(next)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          const lin = hexToLinear(next)
          if (!lin) return
          const old = Array.isArray(p.value) ? p.value : []
          commit(old.length === 4 ? [...lin, Number(old[3]) || 1] : lin)
        }, 350)
      }}
    />
  )
}

function VecInput({ p, commit }: { p: LabParam; commit: (v: ParamValue) => void }) {
  const n = p.type === 'vec2' ? 2 : p.type === 'vec3' ? 3 : 4
  const cur = Array.isArray(p.value) ? p.value.map(Number) : Array(n).fill(0)
  const [draft, setDraft] = useState(cur.map(tidy))
  useEffect(() => setDraft(cur.map(tidy)), [JSON.stringify(cur)])
  const send = () => commit(draft.slice(0, n).map((s) => clampToParam(p, Number(s))))
  return (
    <div className="evanilab-vec row">
      {draft.slice(0, n).map((s, i) => (
        <input
          key={i}
          className="evanilab-numbox"
          type="number"
          step={paramStep(p)}
          value={s}
          onChange={(e) => setDraft((d) => d.map((x, j) => (j === i ? e.target.value : x)))}
          onBlur={send}
          onKeyDown={(e) => e.key === 'Enter' && send()}
        />
      ))}
    </div>
  )
}

// ---- Shader slots (6.4, 6.5): errors inline, the old shader keeps running ----

interface CompileMessage {
  severity?: string
  line?: number
  col?: number
  message?: string
  source_line?: string | null
}

function Slots({ st, call }: { st: LabState; call: Call }) {
  const slots = st.schema!.slots
  const [name, setName] = useState(slots[0]?.name ?? '')
  const [loaded, setLoaded] = useState<{ name: string; source: string; default_source?: string; signature?: string; hash?: string } | null>(null)
  const [source, setSource] = useState('')
  const [result, setResult] = useState<{ ok: boolean; text: string; messages: CompileMessage[] } | null>(null)
  const [working, setWorking] = useState(false)
  const hash = slots.find((s) => s.name === name)?.hash

  const load = async (slot: string) => {
    setWorking(true)
    const r = await call('slot.get', { name: slot })
    setWorking(false)
    if (r.ok) {
      setLoaded({ name: slot, source: String(r.result?.source ?? ''), default_source: r.result?.default_source, signature: r.result?.signature, hash: r.result?.hash })
      setSource(String(r.result?.source ?? ''))
      setResult(null)
    }
  }
  // Load the picked slot, and again when its source changed elsewhere (another hash) and nothing is being edited here.
  useEffect(() => {
    if (!name) return
    if (!loaded || loaded.name !== name || (hash && loaded.hash && hash !== loaded.hash && source === loaded.source)) void load(name)
  }, [name, hash])

  const apply = async (body: string) => {
    setWorking(true)
    const r = await call('slot.set', { name, source: body }, tabNote(`${name} slot edited`))
    setWorking(false)
    if (r.ok) {
      const c = r.result?.compile
      setResult({ ok: true, text: c?.checked === 'structural' || r.result?.checked === 'structural' ? 'Accepted (structural check only: this build has no renderer).' : `Compiled and swapped in${typeof c?.ms === 'number' ? ` in ${c.ms} ms` : ''}.`, messages: [] })
      setLoaded((l) => (l ? { ...l, source: body, hash: undefined } : l))
    } else {
      const data = (r.error.data ?? {}) as { messages?: CompileMessage[] }
      setResult({ ok: false, text: r.error.code === 'compile_error' ? 'Rejected. The old shader keeps running.' : labErrorText(r.error, 'The shader change'), messages: Array.isArray(data.messages) ? data.messages : [] })
    }
  }

  const lines = source.split('\n').length
  const errLines = new Set((result?.messages ?? []).map((m) => m.line).filter((l): l is number => typeof l === 'number' && l > 0))
  return (
    <div className="evanilab-slots">
      <select value={name} onChange={(e) => setName(e.target.value)} data-test="evanilab-slot-pick">
        {slots.map((s) => (
          <option key={s.name} value={s.name}>
            {s.name} ({s.lang})
          </option>
        ))}
      </select>
      {loaded?.signature && <code className="evanilab-sig">{loaded.signature} {'{'}</code>}
      <div className="evanilab-code">
        <div className="evanilab-gutter" aria-hidden>
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className={errLines.has(i + 1) ? 'bad' : ''}>
              {i + 1}
            </div>
          ))}
        </div>
        <Dictate><textarea value={source} onChange={(e) => setSource(e.target.value)} spellCheck={false} rows={Math.min(16, Math.max(4, lines + 1))} data-test="evanilab-slot-source" onKeyDown={(e) => e.stopPropagation()} /></Dictate>
      </div>
      {loaded?.signature && <code className="evanilab-sig">{'}'}</code>}
      <div className="row wrap evanilab-actions">
        <button className="primary" disabled={working || !loaded || source === loaded.source} onClick={() => void apply(source)} data-test="evanilab-slot-apply">
          {working ? 'Compiling…' : 'Apply'}
        </button>
        <button disabled={working || !loaded || source === loaded.source} onClick={() => setSource(loaded?.source ?? '')}>
          Discard edits
        </button>
        {loaded?.default_source !== undefined && loaded.default_source !== loaded.source && (
          <button className="text-button small" disabled={working} onClick={() => void apply(loaded.default_source ?? '')}>
            Back to default
          </button>
        )}
      </div>
      {result && (
        <div className={result.ok ? 'info-line small' : 'error-line small'} data-test="evanilab-slot-result">
          <p>{result.text}</p>
          {result.messages.map((m, i) => (
            <div key={i} className="evanilab-compile-msg">
              <b>{m.line ? `Line ${m.line}${m.col ? `:${m.col}` : ''}` : 'Wrapper'}</b> {m.message}
              {m.source_line && <pre>{m.source_line}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---- Curves (6.6, 6.7) ----

function Curves({ st, call }: { st: LabState; call: Call }) {
  const curves = st.schema!.curves
  const [name, setName] = useState(curves[0]?.name ?? '')
  const curve = curves.find((c) => c.name === name) ?? curves[0]
  const [pts, setPts] = useState<string[][]>(() => (curve?.points ?? []).map(([x, y]) => [String(x), String(y)]))
  const key = JSON.stringify(curve?.points ?? [])
  useEffect(() => setPts((curve?.points ?? []).map(([x, y]) => [String(x), String(y)])), [name, key])
  if (!curve) return null
  const parsed = pts.map(([x, y]) => [Number(x), Number(y)] as [number, number])
  const valid = parsed.length >= 2 && parsed.length <= curve.max_points && parsed.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) && parsed.every((p, i) => i === 0 || p[0] > parsed[i - 1][0])
  const dirty = JSON.stringify(parsed) !== key
  return (
    <div className="evanilab-curves">
      <select value={curve.name} onChange={(e) => setName(e.target.value)}>
        {curves.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name}
          </option>
        ))}
      </select>
      {curve.desc && <p className="muted small">{curve.desc}</p>}
      <CurvePlot curve={curve} points={valid ? parsed : curve.points} />
      <table className="evanilab-table">
        <thead>
          <tr>
            <th>{curve.x.name ?? 'x'}</th>
            <th>{curve.y.name ?? 'y'}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {pts.map((p, i) => (
            <tr key={i}>
              {[0, 1].map((j) => (
                <td key={j}>
                  <input className="evanilab-numbox" type="number" value={p[j]} onChange={(e) => setPts((all) => all.map((q, k) => (k === i ? (j === 0 ? [e.target.value, q[1]] : [q[0], e.target.value]) : q)))} />
                </td>
              ))}
              <td>
                <button className="icon-button small" disabled={pts.length <= 2} onClick={() => setPts((all) => all.filter((_, k) => k !== i))} aria-label="Remove point">
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row wrap evanilab-actions">
        <button
          disabled={pts.length >= curve.max_points}
          onClick={() => {
            const last = parsed[parsed.length - 1] ?? [0, 0]
            setPts((all) => [...all, [String(last[0] + 0.1), String(last[1])]])
          }}
        >
          Add point
        </button>
        <button className="primary" disabled={!valid || !dirty} onClick={() => void call('curve.set', { curves: { [curve.name]: parsed } }, tabNote(`${curve.name} curve edited`))}>
          Apply
        </button>
        {!valid && <span className="small error-line">2 to {curve.max_points} points, x always increasing.</span>}
      </div>
    </div>
  )
}

function CurvePlot({ curve, points }: { curve: LabCurve; points: [number, number][] }) {
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const x0 = curve.x.min ?? Math.min(...xs)
  const x1 = curve.x.max ?? Math.max(...xs)
  const y0 = curve.y.min ?? Math.min(...ys)
  const y1 = curve.y.max ?? Math.max(...ys)
  const sx = (x: number) => (x1 > x0 ? ((x - x0) / (x1 - x0)) * 200 : 100)
  const sy = (y: number) => (y1 > y0 ? 80 - ((y - y0) / (y1 - y0)) * 80 : 40)
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ')
  return (
    <svg className="evanilab-plot" viewBox="-4 -4 208 88" preserveAspectRatio="none" aria-hidden>
      <rect x={0} y={0} width={200} height={80} className="frame" />
      <path d={d} className="line" />
      {points.map((p, i) => (
        <circle key={i} cx={sx(p[0])} cy={sy(p[1])} r={2.5} className="dot" />
      ))}
    </svg>
  )
}

// ---- Adaptive-quality policy (6.8, 6.9) ----

function Policy({ st, call }: { st: LabState; call: Call }) {
  const pol = st.policy ?? {}
  const set = (patch: Record<string, unknown>, what: string) => void call('policy.set', { set: patch }, tabNote(`adaptive quality: ${what}`))
  const fields = Object.entries(pol).filter(([k]) => k !== 'weights')
  const weights = (pol.weights && typeof pol.weights === 'object' ? pol.weights : {}) as Record<string, number>
  const paramOf = (field: string) => st.schema!.params.find((p) => p.name === `aq.${field}`)
  return (
    <div className="evanilab-policy">
      {fields.map(([k, v]) => {
        const p = paramOf(k)
        return (
          <div key={k} className="evanilab-param" title={p?.desc ?? `aq.${k}`}>
            <span className="evanilab-pname">{k.replace(/_/g, ' ')}</span>
            {typeof v === 'boolean' ? (
              <input type="checkbox" checked={v} onChange={(e) => set({ [k]: e.target.checked }, `${k} ${e.target.checked ? 'on' : 'off'}`)} />
            ) : k === 'degrade_order' ? (
              <select value={String(v)} onChange={(e) => set({ [k]: e.target.value }, `${k} ${e.target.value}`)}>
                {(p?.options ?? ['value_per_point', 'scale_first']).map((o) => (
                  <option key={o} value={o}>
                    {o.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            ) : typeof v === 'number' ? (
              <NumberInput p={p ?? { name: `aq.${k}`, type: 'f32', value: v }} commit={(n) => set({ [k]: n }, `${k} ${String(n)}`)} />
            ) : (
              <span className="muted small">{JSON.stringify(v)}</span>
            )}
          </div>
        )
      })}
      {Object.keys(weights).length > 0 && (
        <>
          <p className="muted small">Value weights (lower goes first when frames get slow)</p>
          {Object.entries(weights).map(([e, w]) => {
            const p = st.schema!.params.find((x) => x.name === `fx.${e}.value_weight`)
            return (
              <div key={e} className="evanilab-param">
                <span className="evanilab-pname">{e}</span>
                <NumberInput p={p ?? { name: `fx.${e}.value_weight`, type: 'f32', min: 0, max: 1, value: w }} commit={(n) => set({ weights: { [e]: n } }, `${e} weight ${String(n)}`)} />
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}

// ---- Capture, bench, A/B (6.14–6.16; handled before and after they land) ----

function Measure({ st, call }: { st: LabState; call: Call }) {
  const [capture, setCapture] = useState<any>(null)
  const [bench, setBench] = useState<any>(null)
  const [ab, setAb] = useState<any>(null)
  const [missing, setMissing] = useState<Record<string, string>>({})
  const [seconds, setSeconds] = useState(8)
  const [a, setA] = useState('current')
  const [b, setB] = useState(st.snapshots[st.snapshots.length - 1]?.snapshot ?? 'current')
  const [working, setWorking] = useState('')
  const run = async (cmd: LabCommand, params: Record<string, unknown>, keep: (r: any) => void) => {
    setWorking(cmd)
    const r = await call(cmd, params)
    setWorking('')
    if (r.ok) keep(r.result)
    else if (notBuiltYet(r.error)) setMissing((m) => ({ ...m, [cmd]: labErrorText(r.error, describe(cmd)) }))
  }
  const disabled = !!working || !!st.busy
  const sides = [{ snapshot: 'current', name: 'Now (current session)' }, ...st.snapshots]
  return (
    <div className="evanilab-measure">
      <div className="row wrap evanilab-actions">
        <button disabled={disabled} onClick={() => void run('capture.frame', { width: 480, hide_overlay: true }, setCapture)} data-test="evanilab-capture">
          {working === 'capture.frame' ? 'Capturing…' : 'Capture frame'}
        </button>
        <label className="small muted row">
          seconds
          <input className="evanilab-numbox" type="number" min={1} max={120} value={seconds} onChange={(e) => setSeconds(Math.min(120, Math.max(1, Number(e.target.value) || 1)))} />
        </label>
        <button disabled={disabled} onClick={() => void run('bench.run', { seconds, warmup_s: 1, capture_at: [Math.min(2, seconds / 2)], capture_width: 320 }, setBench)} data-test="evanilab-bench">
          {working === 'bench.run' ? 'Running…' : 'Bench run'}
        </button>
      </div>
      {missing['capture.frame'] && <p className="muted small">{missing['capture.frame']}</p>}
      {capture && <Picture b64={capture.png_base64} caption={`Frame ${capture.frame ?? '?'} · ${capture.width}×${capture.height}${capture.stats?.frame_ms !== undefined ? ` · ${fmtMs(capture.stats.frame_ms)} ms` : ''}`} />}
      {missing['bench.run'] && <p className="muted small">{missing['bench.run']}</p>}
      {bench && <BenchResult r={bench} />}
      <div className="evanilab-ab">
        <div className="row wrap evanilab-actions">
          <label className="small muted">
            A{' '}
            <select value={a} onChange={(e) => setA(e.target.value)}>
              {sides.map((s) => (
                <option key={s.snapshot} value={s.snapshot}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="small muted">
            B{' '}
            <select value={b} onChange={(e) => setB(e.target.value)} data-test="evanilab-ab-b">
              {sides.map((s) => (
                <option key={s.snapshot} value={s.snapshot}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={disabled || a === b} onClick={() => void run('compare.ab', { a, b, seconds, order: 'ABBA', capture_at: [Math.min(3, seconds / 2)], capture_width: 320 }, setAb)} data-test="evanilab-ab-run">
            {working === 'compare.ab' ? 'Comparing…' : 'A/B compare'}
          </button>
        </div>
        {st.snapshots.length === 0 && <p className="muted small">Save a snapshot to compare it with now.</p>}
        {missing['compare.ab'] && <p className="muted small">{missing['compare.ab']}</p>}
        {ab && <AbResult r={ab} />}
      </div>
    </div>
  )
}

function Picture({ b64, caption }: { b64: unknown; caption?: string }) {
  const src = pngUrl(b64)
  if (!src) return null
  return (
    <figure className="evanilab-pic">
      <img src={src} alt={caption ?? 'Captured frame'} />
      {caption && <figcaption className="muted small">{caption}</figcaption>}
    </figure>
  )
}

function BenchResult({ r }: { r: any }) {
  const passes = Object.entries((r.gpu_ms?.passes ?? {}) as Record<string, any>)
  return (
    <div className="evanilab-result" data-test="evanilab-bench-result">
      <p className={r.pass === false ? 'error-line small' : 'small'}>
        {r.pass === false ? 'Over the tier’s limits' : 'Within the tier’s limits'} · {r.tier} · {r.frames ?? '?'} frames · avg {fmtMs(r.frame_ms?.avg)} ms, p95 {fmtMs(r.frame_ms?.p95)} ms, max {fmtMs(r.frame_ms?.max)} ms
      </p>
      {Array.isArray(r.failures) &&
        r.failures.map((f: any, i: number) => (
          <p key={i} className="error-line small">
            {f.limit}: {fmtNum(f.seen)} seen, limit {fmtNum(f.max ?? f.min)}
          </p>
        ))}
      {passes.length > 0 && (
        <table className="evanilab-table">
          <thead>
            <tr>
              <th>pass</th>
              <th className="num">avg</th>
              <th className="num">p95</th>
            </tr>
          </thead>
          <tbody>
            {passes.map(([k, v]) => (
              <tr key={k}>
                <td>{k}</td>
                <td className="num">{fmtMs(passMs(v), 2)}</td>
                <td className="num">{fmtMs(v?.p95, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="evanilab-pics">{Array.isArray(r.captures) && r.captures.map((c: any, i: number) => <Picture key={i} b64={c.png_base64} caption={`t = ${c.t} s`} />)}</div>
    </div>
  )
}

// The A/B picture difference (changed_pct: pixels that differ by more than 8 of 255).
const diffText = (d: any): string => (d?.psnr_db === null && num(d?.changed_pct) === 0 ? 'identical' : `${fmtMs(d?.changed_pct, 1)}% of pixels changed${num(d?.psnr_db) !== null ? `, PSNR ${fmtMs(d.psnr_db, 1)} dB` : ''}`)

function AbResult({ r }: { r: any }) {
  const aPass = (r.a?.gpu_ms?.passes ?? {}) as Record<string, unknown>
  const bPass = (r.b?.gpu_ms?.passes ?? {}) as Record<string, unknown>
  const names = [...new Set([...Object.keys(aPass), ...Object.keys(bPass)])]
  const delta = (x: unknown) => {
    const n = num(x)
    return n === null ? '–' : `${n > 0 ? '+' : ''}${n.toFixed(2)}`
  }
  return (
    <div className="evanilab-result" data-test="evanilab-ab-result">
      {Array.isArray(r.captures) &&
        r.captures.map((c: any, i: number) => (
          <div key={i} className="evanilab-pics two">
            <Picture b64={c.a_png_base64} caption={`A · t = ${c.t} s`} />
            <Picture b64={c.b_png_base64} caption={`B · t = ${c.t} s${c.diff ? ` · ${diffText(c.diff)}` : ''}`} />
          </div>
        ))}
      {r.diff && <p className="muted small">Picture difference: {diffText(r.diff)}</p>}
      {r.kept && <p className="small">Kept B as change #{r.kept.tx}.</p>}
      <table className="evanilab-table">
        <thead>
          <tr>
            <th />
            <th className="num">A</th>
            <th className="num">B</th>
            <th className="num">B − A</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>frame avg</td>
            <td className="num">{fmtMs(r.a?.frame_ms?.avg, 2)}</td>
            <td className="num">{fmtMs(r.b?.frame_ms?.avg, 2)}</td>
            <td className="num">{delta(r.delta?.frame_ms_avg)}</td>
          </tr>
          <tr>
            <td>GPU total</td>
            <td className="num">{fmtMs(r.a?.gpu_ms?.avg_total, 2)}</td>
            <td className="num">{fmtMs(r.b?.gpu_ms?.avg_total, 2)}</td>
            <td className="num">{delta(r.delta?.gpu_ms_total)}</td>
          </tr>
          {names.map((k) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="num">{fmtMs(passMs(aPass[k]), 2)}</td>
              <td className="num">{fmtMs(passMs(bPass[k]), 2)}</td>
              <td className="num">{delta(r.delta?.passes?.[k] ?? ((passMs(bPass[k]) ?? NaN) - (passMs(aPass[k]) ?? NaN)))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ---- Snapshots (6.17–6.19) ----

function Snapshots({ st, call }: { st: LabState; call: Call }) {
  const [name, setName] = useState('')
  return (
    <div className="evanilab-snaps">
      <div className="row evanilab-actions">
        <Dictate><input className="grow" placeholder="Snapshot name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.stopPropagation()} data-test="evanilab-snap-name" /></Dictate>
        <button
          onClick={() => {
            void call('snapshot.save', name.trim() ? { name: name.trim() } : {})
            setName('')
          }}
          data-test="evanilab-snap-save"
        >
          Save
        </button>
      </div>
      {[...st.snapshots].reverse().map((s) => (
        <div key={s.snapshot} className="evanilab-snap row">
          <span className="grow ellipsis" title={s.note ?? ''}>
            {s.name} <span className="muted small">#{s.tx}</span>
          </span>
          <button className="text-button small" onClick={() => void call('snapshot.restore', { snapshot: s.snapshot }, tabNote(`restore snapshot ${s.name}`))}>
            Restore
          </button>
        </div>
      ))}
    </div>
  )
}

// ---- Undo, redo and history (6.20–6.22) ----

function UndoRedo({ st, call }: { st: LabState; call: Call }) {
  return (
    <span className="row">
      <button className="text-button small" disabled={!st.history?.can_undo} onClick={() => void call('history.undo', { steps: 1 })} data-test="evanilab-undo">
        Undo
      </button>
      <button className="text-button small" disabled={!st.history?.can_redo} onClick={() => void call('history.redo', { steps: 1 })} data-test="evanilab-redo">
        Redo
      </button>
    </span>
  )
}

function History({ st }: { st: LabState; call: Call }) {
  const entries = st.history?.entries ?? []
  if (!entries.length) return <p className="muted small">No changes yet this session.</p>
  const head = st.history?.head ?? 0
  return (
    <div className="evanilab-history">
      {entries.map((e) => {
        const who = whoMade(e.source, e.mine)
        const undone = e.state === 'undone' || e.tx > head
        return (
          <div key={e.tx} className={`evanilab-entry${undone ? ' undone' : ''}${e.state === 'auto_reverted' ? ' reverted' : ''}`}>
            <div className="row">
              <span className="muted small">#{e.tx}</span>
              <b className="small">{e.cmd === 'auto_revert' ? 'Auto-revert' : who}</b>
              <span className="ellipsis grow small">{e.summary || e.cmd}</span>
              {e.state !== 'applied' && <span className="muted small">{e.state === 'auto_reverted' ? `reverted (${e.revert_reason ?? '?'})` : e.state}</span>}
            </div>
            {e.note && <div className="muted small evanilab-why">{e.note}</div>}
          </div>
        )
      })}
    </div>
  )
}

// ---- Bake (6.23): preview first, then write; show the files and CHANGES.md ----

function Bake({ call }: { call: Call }) {
  const [title, setTitle] = useState('')
  const [preview, setPreview] = useState<any>(null)
  const [done, setDone] = useState<any>(null)
  const [working, setWorking] = useState('')
  const [shown, setShown] = useState<string | null>(null)
  const params = (dry: boolean) => ({ dry_run: dry, ...(title.trim() ? { title: title.trim() } : {}) })
  const go = async (dry: boolean) => {
    setWorking(dry ? 'preview' : 'write')
    const r = await call('bake.export', params(dry))
    setWorking('')
    if (!r.ok) return
    if (dry) {
      setPreview(r.result)
      setDone(null)
    } else {
      setDone(r.result)
      setPreview(null)
    }
  }
  const res = done ?? preview
  const files: any[] = Array.isArray(res?.written) ? res.written : []
  return (
    <div className="evanilab-bake">
      <Dictate><input placeholder="Title for CHANGES.md (optional)" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.stopPropagation()} /></Dictate>
      <div className="row wrap evanilab-actions">
        <button disabled={!!working} onClick={() => void go(true)} data-test="evanilab-bake-preview">
          {working === 'preview' ? 'Checking…' : 'Preview'}
        </button>
        <button className="primary" disabled={!!working || !preview} onClick={() => void go(false)} title={preview ? 'Write these files into the game’s source' : 'Preview first'} data-test="evanilab-bake-write">
          {working === 'write' ? 'Writing…' : 'Write files'}
        </button>
      </div>
      {res && (
        <div className="evanilab-result" data-test="evanilab-bake-result">
          <p className="small">
            {res.dry_run ? 'Would write' : 'Wrote'} {files.length} file{files.length === 1 ? '' : 's'}
            {typeof res.from_tx === 'number' ? ` (changes #${res.from_tx}–${res.to_tx})` : ''}.{files.length === 0 ? ' Nothing in this session differs from the files.' : ''}
          </p>
          {files.map((f) => (
            <div key={f.path} className="evanilab-file">
              <button className="text-button small" onClick={() => setShown((s) => (s === f.path ? null : f.path))} disabled={!f.preview}>
                {f.action} · {f.path}
              </button>
              {shown === f.path && f.preview && <pre className="evanilab-pre">{String(f.preview)}</pre>}
            </div>
          ))}
          {Array.isArray(res.unchanged) && res.unchanged.length > 0 && <p className="muted small">Unchanged: {res.unchanged.join(', ')}</p>}
          {done?.changes_md_text && (
            <>
              <p className="small">
                <b>{done.changes_md}</b>
              </p>
              <pre className="evanilab-pre">{String(done.changes_md_text).slice(0, 6000)}</pre>
            </>
          )}
          {res.rebuild && <p className="muted small">To rebuild without live: {res.rebuild}</p>}
        </div>
      )}
    </div>
  )
}
