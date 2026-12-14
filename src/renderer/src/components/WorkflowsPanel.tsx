// Evani.Workflows (docs/evani-workflow.md; the owner's picture of 2026-11-14): the Workflows tab. Three panes:
//   left    a searchable, filterable list: "Evani certified" first (generic, built into the app, locked and read-only)
//           and "Custom" (the owner's own and the ones made for him, built and kept up to date by the AI); each row with
//           its strip of step shapes, step count and last run. A copy of a certified workflow is marked Preferred, and
//           its original stays listed, greyed and switched off, with "Use the certified one again" (owner, 2026-11-15)
//   centre  the picked workflow: its header and actions, a summary strip, and its chart on a canvas (zoom, pan, full
//           screen) from the in-house layout (src/shared/workflowLayout.ts), each step in its type's shape with its
//           status from the real run record (src/shared/workflowStatus.ts); a click opens a step's technical part
//   right   the legends (step shapes, step statuses), the AI rules, and the workflow's details
// Only the AI edits workflows (WORK-22): the buttons here put a request in the chat box (Ask AI, Change, Explain), and
// Duplicate and "Use the certified one again" ask the app by id; nothing here writes a definition. A person never starts
// a workflow from this screen: only a helper or the orchestrator does (owner, 2026-11-16), so there is no Run. Theme tokens only.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MilestoneType, NodeLook } from '../../../shared/milestones'
import { STEP_TYPES, originBadge, stepTypeOf, type HandoverKind, type NeedKind, type Recipe, type StepType, type WorkflowRecipeView, type WorkflowSummary, type WorkflowsView } from '../../../shared/workflow'
import { layoutRecipe, START_ID, type FlowLayout } from '../../../shared/workflowLayout'
import { LOOK_LABEL, ago, milestoneTypeOf, runFor, runWord, shownState, stepLooks, type RunShown } from '../../../shared/workflowStatus'
import { Node as ShapeNode } from './MilestoneBar'
import {
  IconBadge, IconBranch, IconCalendar, IconCheckCircle, IconChevron, IconClock, IconCopy, IconDoc, IconExpand, IconFilter, IconFlag, IconHand, IconHandshake,
  IconInfo, IconLayers, IconLock, IconMinus, IconMore, IconNoEdit, IconPlay, IconPlus, IconPointer, IconProgress, IconRobot, IconSearch, IconShrink, IconSparkle,
  StatusIcon, WorkflowsMark
} from './WorkflowIcons'
import Dictate from './Dictate'
import { api, errorText } from '../util'
import '../workflows.css'

// ---- Words ----

const TYPE_WORDS: Record<StepType, { name: string; shape: string; says: string }> = {
  research: { name: 'Research', shape: 'circle with a dot', says: 'Look up information and gather context.' },
  plan: { name: 'Plan', shape: 'diamond', says: 'Decide how to do it.' },
  build: { name: 'Build', shape: 'square', says: 'Make the change.' },
  test: { name: 'Test', shape: 'triangle', says: 'Run checks to see it works.' },
  review: { name: 'Review', shape: 'hexagon', says: 'Look over the result.' },
  fix: { name: 'Fix', shape: 'plus', says: 'Put right what was wrong.' },
  release: { name: 'Release', shape: 'star', says: 'Hand off the finished work.' },
  step: { name: 'Step', shape: 'pill', says: 'Any other step.' }
}
const LOOK_SAYS: Record<NodeLook, string> = {
  todo: 'An empty outline.',
  current: 'A ring around the shape.',
  done: 'The shape is filled in (completed).',
  waiting: 'Needs your review or go-ahead.',
  blocked: 'Stuck on something (e.g., a dependency).',
  stopped: 'Halted before it got there.',
  skipped: 'Left out on purpose (not needed).'
}
const LEGEND_LOOKS: NodeLook[] = ['todo', 'current', 'done', 'waiting', 'blocked', 'stopped', 'skipped']
const HANDOVER_WORDS: Record<HandoverKind, string> = {
  publish: 'publishing',
  deploy: 'putting it live over what people already see',
  delete: 'deleting your data',
  spend: 'spending money',
  restart: 'restarting Evani.App',
  install: 'installing something',
  send: 'sending something out'
}
const AI_RULES = [
  'Workflows are created and edited only by AI.',
  'You request workflows in chat; AI builds and maintains them.',
  'Certified workflows are generic and locked: a helper fills in the details each time.',
  'Duplicate one to make it your own: your copy is then used instead.',
  'Custom workflows adapt to your needs, but remain AI-governed.'
]
// What a helper fills in for each kind of input (the details pane).
const NEED_WORDS: Record<NeedKind, string> = {
  text: 'words', target: 'which site, service or device', account: 'which account', project: 'which project', file: 'which file or folder', secret: 'the name a key is saved under, never the key'
}
type Section = 'certified' | 'custom'
const sectionOf = (w: Pick<WorkflowSummary, 'origin'>): Section => (w.origin === 'certified' ? 'certified' : 'custom')

// The run filter's states.
type RunFilter = 'running' | 'waiting' | 'finished' | 'failed' | 'stopped' | 'never'
const RUN_FILTERS: { key: RunFilter; label: string }[] = [
  { key: 'running', label: 'Running' }, { key: 'waiting', label: 'Waiting for you' }, { key: 'finished', label: 'Finished' },
  { key: 'failed', label: 'Failed or blocked' }, { key: 'stopped', label: 'Stopped' }, { key: 'never', label: 'Not run yet' }
]
function runFilterOf(run: RunShown | null): RunFilter {
  if (!run) return 'never'
  const s = shownState(run)
  if (s === 'running') return run.waitingOnOwner ? 'waiting' : 'running'
  if (s === 'done' || s === 'fixed') return 'finished'
  if (s === 'failed' || s === 'fixing') return 'failed'
  return 'stopped'
}

// Put a request in the chat's message box, ready to finish typing (ChatPanel listens for this; Next steps does the same).
function putInChat(projectId: string | undefined, text: string): void {
  if (!projectId) return
  window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text } }))
}
const ASK = {
  create: () => 'Create a workflow for ',
  change: (w?: WorkflowSummary) => (!w ? 'Change the workflow “' : w.origin === 'certified' ? `Make my own copy of the certified workflow “${w.title}” and change it so that ` : `Change the workflow “${w.title}” so that `),
  explain: (w?: WorkflowSummary) => (w ? `Explain the workflow “${w.title}”: ` : 'Explain the workflow “'),
  find: () => 'Which workflow fits this task: '
}

// Where a Run button used to be: a person never starts a workflow from this screen (owner, 2026-11-16).
const START_NOTE = 'Helpers start workflows when a job needs one. To use one, tell the orchestrator which workflow to use.'

// ---- Small parts ----

function Chip({ tone, icon, children, title }: { tone: 'cert' | 'lock' | 'read' | 'ai' | 'custom' | 'aiedit' | 'muted' | 'pref' | 'off'; icon?: ReactNode; children: ReactNode; title?: string }) {
  return <span className={`wf-chip tone-${tone}`} title={title}>{icon}{children}</span>
}

// A step type's shape (the plan bar's own glyph) in the given status.
function Shape({ type, look = 'done', label }: { type: StepType; look?: NodeLook; label?: string }) {
  const name = TYPE_WORDS[type].name
  return <ShapeNode node={{ type: milestoneTypeOf(type) as MilestoneType, label: label ?? name, look, tip: label ? `${name} — ${label} — ${LOOK_LABEL[look].toLowerCase()}` : `${name} — ${TYPE_WORDS[type].shape}` }} />
}

function Strip({ types }: { types: StepType[] }) {
  return (
    <span className="wf-strip" aria-label={`Steps: ${types.map((t) => TYPE_WORDS[t].name).join(', ')}`}>
      {types.map((t, i) => (
        <span key={t} className="wf-strip-item">
          {i > 0 && <span className="wf-strip-arrow" aria-hidden="true" />}
          <Shape type={t} />
        </span>
      ))}
    </span>
  )
}

function Menu({ items, onClose, align = 'right' }: { items: { label: string; onClick: () => void; disabled?: boolean; title?: string }[]; onClose: () => void; align?: 'right' | 'left' }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose() }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc) }
  }, [onClose])
  return (
    <div className={`wf-menu align-${align}`} role="menu" ref={ref}>
      {items.map((it) => (
        <button key={it.label} type="button" role="menuitem" disabled={it.disabled} title={it.title} onClick={() => { onClose(); it.onClick() }}>{it.label}</button>
      ))}
    </div>
  )
}

// ---- The list ----

// The chips that say where a workflow comes from and what state it is in (a row and the picked one's header).
function OriginChips({ w, more }: { w: WorkflowSummary; more?: boolean }) {
  if (w.origin === 'certified') {
    return (
      <>
        <Chip tone="cert" icon={<IconCheckCircle size={11} />} title="Made and checked by Evani, built into the app">{originBadge(w.origin)}</Chip>
        {w.replacedBy
          ? <Chip tone="off" title={`Your copy “${w.replacedBy.title}” is used instead`}>Switched off</Chip>
          : more ? (<><Chip tone="lock" icon={<IconLock size={12} />}>Locked</Chip><Chip tone="read">Read only</Chip></>) : <Chip tone="read">Read only</Chip>}
      </>
    )
  }
  return (
    <>
      <Chip tone="custom" title={w.origin === 'user' ? 'Made for you by the AI' : 'Your own workflow'}>{originBadge(w.origin)}</Chip>
      {w.preferred && (w.copyOf?.why
        ? <Chip tone="pref" title={`Adapted for this computer from the certified “${w.copyOf.title}”, and used instead of it. Why: ${w.copyOf.why}`}>Adapted</Chip>
        : <Chip tone="pref" title={w.copyOf ? `Used instead of the certified “${w.copyOf.title}”` : 'Used instead of the certified one'}>Preferred</Chip>)}
      <Chip tone="aiedit" icon={more ? <IconNoEdit /> : undefined}>AI-edit only</Chip>
    </>
  )
}

function Row({ w, run, now, on, menuOpen, onPick, onMenu, menu }: { w: WorkflowSummary; run: RunShown | null; now: number; on: boolean; menuOpen: boolean; onPick: () => void; onMenu: () => void; menu: ReactNode }) {
  const cert = w.origin === 'certified'
  const word = runWord(run)
  const tip = `${w.title}\n${w.summary}${w.replacedBy ? `\nSwitched off: your copy “${w.replacedBy.title}” is used instead.` : ''}${w.preferred && w.copyOf ? `\n${w.copyOf.why ? 'Adapted for this computer' : 'Preferred'}: used instead of the certified “${w.copyOf.title}”.${w.copyOf.why ? `\nWhy: ${w.copyOf.why}` : ''}` : ''}${w.problems ? `\n${problemWords(w.problems)} on this computer.` : ''}`
  return (
    <li className={`wf-row${on ? ' is-on' : ''}${w.replacedBy ? ' is-off' : ''}`} data-test={`wf-item-${w.id}`} data-origin={w.origin}>
      <button type="button" className="wf-row-main" onClick={onPick} aria-current={on} title={tip}>
        <span className="wf-row-badges" aria-hidden="true">
          {cert ? (<><span className="wf-row-lock"><IconLock /></span><IconCheckCircle size={15} /></>) : <span className="wf-row-spark"><IconSparkle size={16} /></span>}
        </span>
        <Strip types={w.strip} />
        <span className="wf-row-text">
          <span className="wf-row-title">{w.title}</span>
          <span className="wf-row-says">{w.summary}</span>
          <span className="wf-row-chips">
            <OriginChips w={w} />
          </span>
        </span>
        <span className="wf-row-meta">
          <span className="wf-row-steps"><IconBranch />{w.steps} steps</span>
          <span className={`wf-row-last tone-${word.tone}`} title={run ? `${word.text} · started ${new Date(run.startedAt).toLocaleString()}` : 'No helper has followed it yet'}>
            {run ? <StatusIcon look={word.tone === 'ok' || word.tone === 'fixed' ? 'done' : word.tone === 'bad' ? 'blocked' : word.tone === 'wait' ? 'waiting' : word.tone === 'live' ? 'current' : 'stopped'} size={13} /> : <IconClock />}
            {run ? `Last run: ${ago(run.startedAt, now)}` : 'Not run yet'}
          </span>
        </span>
      </button>
      <button type="button" className="wf-row-more icon-button" aria-label={`More for ${w.title}`} aria-expanded={menuOpen} onClick={onMenu} data-test={`wf-more-${w.id}`}><IconMore /></button>
      {menuOpen && menu}
    </li>
  )
}

function SkeletonRows({ n }: { n: number }) {
  return <>{Array.from({ length: n }, (_, i) => <li key={i} className="wf-row is-skeleton" aria-hidden="true"><span className="wf-skel wf-skel-strip" /><span className="wf-skel-lines"><span className="wf-skel" /><span className="wf-skel short" /></span></li>)}</>
}

// ---- The canvas ----

const ZOOMS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5]

function Canvas({ recipe, run, open, onOpen, full, onFull }: { recipe: Recipe; run: RunShown | null; open: string | null; onOpen: (id: string) => void; full: boolean; onFull: (on: boolean) => void }) {
  const layout: FlowLayout = useMemo(() => layoutRecipe(recipe), [recipe])
  const looks = useMemo(() => stepLooks(recipe, run), [recipe, run])
  const scroller = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(1)
  const [tool, setTool] = useState<'select' | 'hand'>('select')
  const [frameW, setFrameW] = useState(0)
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const ro = new ResizeObserver(() => setFrameW(el.clientWidth))
    ro.observe(el)
    setFrameW(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  // Fitted to the width (never above 100%) for each workflow and whenever the space changes, until the owner zooms by
  // hand; a new workflow or full screen fits again.
  const byHand = useRef('')
  const key = `${recipe.id}:${recipe.version}:${full}`
  useEffect(() => {
    if (!frameW || byHand.current === key) return
    const fit = Math.min(1, (frameW - 16) / layout.width)
    setZoom(Math.max(0.5, Math.floor(fit * 100) / 100))
  }, [frameW, layout.width, key])
  const setByHand = (z: number | ((z: number) => number)) => { byHand.current = key; setZoom(z) }
  const step = (dir: 1 | -1) => setByHand((z) => (dir > 0 ? ZOOMS.find((x) => x > z + 0.001) ?? z : [...ZOOMS].reverse().find((x) => x < z - 0.001) ?? z))
  const passedArrows = useMemo(() => {
    const out = new Set<string>()
    if (!run) return out
    for (const e of run.events) if (e.kind === 'done' || e.kind === 'skipped') {
      const taken = recipe.edges.find((x) => x.from === e.node && (e.decision ? x.outcome === e.decision : !x.outcome))
      if (taken) out.add(`${taken.from}>${taken.outcome ?? ''}>${taken.to}`)
    }
    if (run.events.length) out.add(`${START_ID}>>${recipe.start}`)
    return out
  }, [recipe, run])
  const onWheel = (e: React.WheelEvent) => { if (e.ctrlKey) { e.preventDefault(); step(e.deltaY < 0 ? 1 : -1) } }
  const down = (e: React.PointerEvent) => {
    if (tool !== 'hand' || !scroller.current || e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, left: scroller.current.scrollLeft, top: scroller.current.scrollTop, moved: false }
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  }
  const move = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d || !scroller.current) return
    const dx = e.clientX - d.x, dy = e.clientY - d.y
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
    scroller.current.scrollLeft = d.left - dx
    scroller.current.scrollTop = d.top - dy
  }
  const up = () => { setTimeout(() => { drag.current = null }, 0) }
  useEffect(() => {
    if (!full) return
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onFull(false) }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [full, onFull])
  const nodeOf = (id: string) => recipe.nodes.find((n) => n.id === id)
  const markOf = layout.callout ? layout.marks.find((m) => m.key === layout.callout!.mark) : undefined
  return (
    <div className={`wf-canvas${tool === 'hand' ? ' is-hand' : ''}`} data-test="wf-chart">
      <div className="wf-tools" role="toolbar" aria-label="Chart tools">
        <span className="wf-tool-group">
          <button type="button" className={`icon-button${tool === 'select' ? ' is-on' : ''}`} aria-pressed={tool === 'select'} title="Select: click a step to see its technical part" onClick={() => setTool('select')} data-test="wf-tool-select"><IconPointer /></button>
          <button type="button" className={`icon-button${tool === 'hand' ? ' is-on' : ''}`} aria-pressed={tool === 'hand'} title="Pan: drag to move around the chart" onClick={() => setTool('hand')} data-test="wf-tool-hand"><IconHand /></button>
        </span>
        <span className="wf-tool-group">
          <button type="button" className="icon-button" title="Zoom out" aria-label="Zoom out" onClick={() => step(-1)} disabled={zoom <= ZOOMS[0]} data-test="wf-zoom-out"><IconMinus /></button>
          <button type="button" className="wf-zoom-pct" title="Back to 100%" onClick={() => setByHand(1)} data-test="wf-zoom">{Math.round(zoom * 100)}%</button>
          <button type="button" className="icon-button" title="Zoom in" aria-label="Zoom in" onClick={() => step(1)} disabled={zoom >= ZOOMS[ZOOMS.length - 1]} data-test="wf-zoom-in"><IconPlus /></button>
        </span>
        <span className="wf-tool-group">
          <button type="button" className="icon-button" title={full ? 'Leave full screen (Esc)' : 'Full screen'} aria-label={full ? 'Leave full screen' : 'Full screen'} onClick={() => onFull(!full)} data-test="wf-full">{full ? <IconShrink /> : <IconExpand />}</button>
        </span>
      </div>
      <div className="wf-scroller" data-scroll-x ref={scroller} onWheel={onWheel} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="wf-sizer" style={{ width: layout.width * zoom, height: layout.height * zoom }}>
          <div className="wf-chart" style={{ width: layout.width, height: layout.height, transform: zoom === 1 ? undefined : `scale(${zoom})` }}>
            <svg className="wf-arrows" width={layout.width} height={layout.height} aria-hidden="true">
              <defs>
                <marker id="wf-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className="wf-arrowhead" /></marker>
                <marker id="wf-head-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className="wf-arrowhead is-on" /></marker>
              </defs>
              {layout.arrows.map((a) => {
                const on = passedArrows.has(a.key)
                return (
                  <g key={a.key} className={`wf-arrow${a.back ? ' is-back' : ''}${on ? ' is-taken' : ''}`}>
                    <polyline points={a.points.map((p) => p.join(',')).join(' ')} markerEnd={on ? 'url(#wf-head-on)' : 'url(#wf-head)'} />
                    {a.label && a.labelAt && <text x={a.labelAt.x} y={a.labelAt.y} textAnchor={a.labelAt.anchor}>{a.label}</text>}
                  </g>
                )
              })}
              {layout.callout && markOf && (
                <line className="wf-callout-line" x1={markOf.x} y1={markOf.y} x2={Math.max(layout.callout.x, Math.min(markOf.x, layout.callout.x + layout.callout.w))} y2={markOf.y < layout.callout.y ? layout.callout.y : layout.callout.y + layout.callout.h} />
              )}
            </svg>
            {layout.boxes.map((b) => {
              if (b.kind === 'start') {
                return <div key={b.id} className={`wf-pill wf-start${run ? ' is-done' : ''}`} style={{ left: b.x, top: b.y, width: b.w, height: b.h }}><IconPlay size={12} />Start</div>
              }
              const n = nodeOf(b.id)!
              const look = looks[b.id] ?? 'todo'
              if (b.kind === 'end') {
                return (
                  <button key={b.id} type="button" className={`wf-pill wf-end k-${look}${open === b.id ? ' is-open' : ''}`} style={{ left: b.x, top: b.y, width: b.w, height: b.h }} title={`${n.front.title}\n${n.front.says}`}
                    onClick={() => { if (!drag.current?.moved) onOpen(b.id) }} data-test={`wf-box-${b.id}`}>
                    <IconFlag /><span className="wf-pill-text">{recipe.nodes.filter((x) => x.kind === 'end').length > 1 ? n.front.title : 'Finish'}</span>
                  </button>
                )
              }
              const type = stepTypeOf(n)
              return (
                <button key={b.id} type="button" className={`wf-node t-${milestoneTypeOf(type)} k-${look}${open === b.id ? ' is-open' : ''}${n.kind === 'decision' ? ' is-decision' : ''}`}
                  style={{ left: b.x, top: b.y, width: b.w, height: b.h }} onClick={() => { if (!drag.current?.moved) onOpen(b.id) }} aria-pressed={open === b.id}
                  aria-label={`${TYPE_WORDS[type].name} step: ${n.front.title}. ${n.front.says} Status: ${LOOK_LABEL[look]}.`} title={`${n.front.title}\n${n.front.says}`} data-test={`wf-box-${b.id}`} data-look={look} data-type={type}>
                  <span className="wf-node-shape"><Shape type={type} look={look} label={n.front.title} /></span>
                  <span className="wf-node-text">
                    <span className="wf-node-title">{n.front.title}</span>
                    <span className="wf-node-says">{n.front.says}</span>
                  </span>
                  <span className={`wf-status k-${look}`}><StatusIcon look={look} size={13} />{LOOK_LABEL[look]}</span>
                </button>
              )
            })}
            {layout.marks.map((m) => (
              <span key={m.key} className="wf-handover" style={{ left: m.x, top: m.y }} role="img" aria-label={`Handover: your go-ahead is needed here (${HANDOVER_WORDS[m.kind]})`} title={`Handover: your go-ahead is needed here (${HANDOVER_WORDS[m.kind]}). The helper asks with its usual card; the workflow raises none itself.`} data-test="wf-handover">
                <IconHandshake size={15} />
              </span>
            ))}
            {layout.callout && (
              <div className="wf-callout" style={{ left: layout.callout.x, top: layout.callout.y, width: layout.callout.w, height: layout.callout.h }} data-test="wf-callout">
                <span className="wf-callout-icon"><IconHandshake size={16} /></span>
                <span><strong>Handover</strong><span className="wf-callout-says">Your review &amp; go-ahead is needed here.</span></span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function CanvasSkeleton() {
  return (
    <div className="wf-canvas is-skeleton" aria-hidden="true">
      <div className="wf-skel-chart">{Array.from({ length: 5 }, (_, i) => <span key={i} className="wf-skel" />)}</div>
    </div>
  )
}

// A step's technical part: what the helper doing it is given. Read here; changed only by asking the AI.
function Technical({ recipe, nodeId, onClose }: { recipe: Recipe; nodeId: string; onClose: () => void }) {
  const n = recipe.nodes.find((x) => x.id === nodeId)
  if (!n) return null
  const p = n.payload
  return (
    <section className="wf-tech" aria-label="The technical part of this step" data-test="wf-tech">
      <header className="wf-tech-head">
        <div>
          <h4>{n.front.title}</h4>
          <p className="muted">{n.front.says}</p>
        </div>
        <button type="button" className="text-button" onClick={onClose}>Close</button>
      </header>
      <p className="wf-tech-note muted">What the helper is given for this step. To change it, ask the AI in the chat.</p>
      {n.kind === 'decision' && (<><h5>Answers</h5><p className="wf-tech-text">{(n.outcomes ?? []).map((o) => o.label).join(' · ')}</p></>)}
      <h5>What to do</h5>
      <p className="wf-tech-text">{p.instructions}</p>
      {!!p.commands?.length && (<><h5>Commands</h5><ul className="wf-tech-code">{p.commands.map((c, i) => <li key={i}><code>{c}</code></li>)}</ul></>)}
      {!!p.constraints?.length && (<><h5>Rules for this step</h5><ul className="wf-tech-list">{p.constraints.map((c, i) => <li key={i}>{c}</li>)}</ul></>)}
      {!!p.refs?.length && (<><h5>References</h5><ul className="wf-tech-code">{p.refs.map((c, i) => <li key={i}><code>{c}</code></li>)}</ul></>)}
      {p.troubleshooting && (<><h5>If it goes wrong</h5><p className="wf-tech-text">{p.troubleshooting}</p></>)}
    </section>
  )
}

// The workflow's own technical details ("Show technical details"): its id, version, what a helper must know, changes.
function WorkflowTechnical({ detail, onClose }: { detail: WorkflowRecipeView; onClose: () => void }) {
  const r = detail.recipe
  return (
    <section className="wf-tech" aria-label="Technical details of this workflow" data-test="wf-tech-workflow">
      <header className="wf-tech-head">
        <div><h4>{r.title}</h4><p className="muted">Technical details</p></div>
        <button type="button" className="text-button" onClick={onClose}>Close</button>
      </header>
      <dl className="wf-tech-dl">
        <dt>Id</dt><dd><code>{r.id}</code></dd>
        <dt>Version</dt><dd>{r.version}{detail.patches ? ` · corrected ${detail.patches} time${detail.patches === 1 ? '' : 's'}` : ''}{detail.kept.length ? ` · earlier versions kept: ${detail.kept.join(', ')}` : ''}</dd>
        <dt>Boxes</dt><dd>{r.nodes.length} ({r.nodes.filter((n) => n.kind === 'decision').length} decisions) · {r.edges.length} arrows</dd>
      </dl>
      {!!r.needs?.length && (<><h5>{r.origin === 'custom' ? 'What a helper must know first' : 'Inputs the helper fills in'}</h5><ul className="wf-tech-list">{r.needs.map((n) => <li key={n.name}><code>{n.name}</code>{n.required ? '' : ' (optional)'}{n.kind && n.kind !== 'text' ? ` [${NEED_WORDS[n.kind]}]` : ''}: {n.about}</li>)}</ul></>)}
      {r.output && (<><h5>What it hands back</h5><p className="wf-tech-text">{r.output}</p></>)}
      {detail.copyOf && <p className="wf-tech-note muted">A copy of {detail.copyOf.certified ? 'the Evani certified ' : ''}“{detail.copyOf.title}” (version {detail.copyOf.version}){detail.copyOf.why ? <>, adapted because: {detail.copyOf.why}</> : '.'}</p>}
      {!!detail.problems?.length && (<><h5>Problems helpers reported on this computer</h5><ul className="wf-tech-list" data-test="wf-tech-problems">{detail.problems.map((p) => <li key={p.at}>{new Date(p.at).toLocaleDateString()}, at “{p.step}”: {p.why}</li>)}</ul></>)}
      {detail.fromProject && <p className="wf-tech-note muted">Added to Custom from a project’s own workflows folder.</p>}
      {!!r.changelog?.length && (<><h5>Changes</h5><ul className="wf-tech-list">{[...r.changelog].reverse().slice(0, 10).map((c) => <li key={c.version}>Version {c.version}: {c.why}</li>)}</ul></>)}
      <p className="wf-tech-note muted">Click a step in the chart to see what the helper is given for it.</p>
    </section>
  )
}

// "1 problem reported", "3 problems reported".
const problemWords = (n: number): string => `${n} problem${n === 1 ? '' : 's'} reported`

// ---- The right rail ----

function Panel({ icon, title, info, children, test }: { icon: ReactNode; title: string; info?: string; children: ReactNode; test?: string }) {
  return (
    <section className="wf-card" aria-label={title} data-test={test}>
      <h3 className="wf-card-head">{icon}<span>{title}</span>{info && <span className="wf-card-info" title={info}><IconInfo /></span>}</h3>
      {children}
    </section>
  )
}

function Rail({ summary, run, now }: { summary?: WorkflowSummary; run: RunShown | null; now: number }) {
  const cert = summary?.origin === 'certified'
  const word = runWord(run)
  const type = !summary ? '' : cert ? `${originBadge(summary.origin)}${summary.replacedBy ? ' (switched off)' : ''}` : summary.origin === 'user' ? `Custom, made for you${summary.preferred ? (summary.copyOf?.why ? ' (adapted for this computer)' : ' (preferred)') : ''}` : 'Custom, your own'
  return (
    <>
      <Panel icon={<IconLayers />} title="Step Shapes (Step Types)" test="wf-legend-shapes">
        <ul className="wf-legend">
          {STEP_TYPES.map((t) => (
            <li key={t}><span className="wf-legend-glyph"><Shape type={t} /></span><span><strong>{TYPE_WORDS[t].name} – {TYPE_WORDS[t].shape}</strong><span className="wf-legend-says">{TYPE_WORDS[t].says}</span></span></li>
          ))}
        </ul>
      </Panel>
      <Panel icon={<IconProgress />} title="Step Status (Progress)" test="wf-legend-status">
        <ul className="wf-legend is-status">
          {LEGEND_LOOKS.map((l) => (
            <li key={l}><span className="wf-legend-glyph"><StatusIcon look={l} /></span><span><strong>{LOOK_LABEL[l]}</strong><span className="wf-legend-dash"> – </span><span className="wf-legend-says">{LOOK_SAYS[l]}</span></span></li>
          ))}
        </ul>
      </Panel>
      <Panel icon={<span className="wf-rules-icon"><IconSparkle /></span>} title="Evani AI Rules" info="Evani.App keeps these: only the AI's checked tools change a workflow, and Evani certified ones change only with an app update." test="wf-rules">
        <ul className="wf-rules">{AI_RULES.map((r) => <li key={r}><span className="wf-rule-tick" aria-hidden="true">✓</span>{r}</li>)}</ul>
      </Panel>
      <Panel icon={<IconDoc />} title="Workflow Details" info="The picked workflow, and its newest run." test="wf-details">
        {summary ? (
          <dl className="wf-details">
            <dt>Type</dt><dd>{type}</dd>
            <dt>Access</dt><dd><IconLock size={13} />{cert ? 'Read only (locked)' : 'AI-edit only'}</dd>
            <dt>AI owner</dt><dd><IconRobot size={13} />Evani AI</dd>
            <dt>Steps</dt><dd><IconBranch />{summary.steps}</dd>
            {!!summary.inputs && (<><dt>Inputs</dt><dd title="What the helper fills in when it starts: which site, account, project or file">{summary.inputs} filled in by the helper</dd></>)}
            {summary.output && (<><dt>Output</dt><dd className="wf-details-long" title={summary.output}>{summary.output}</dd></>)}
            {summary.copyOf && (<><dt>Came from</dt><dd className="wf-details-long" data-test="wf-details-from" title={`“${summary.copyOf.title}”${summary.copyOf.version ? `, version ${summary.copyOf.version}` : ''}`}>“{summary.copyOf.title}”{summary.copyOf.version ? `, version ${summary.copyOf.version}` : ''}</dd></>)}
            {summary.copyOf?.why && (<><dt>Why changed</dt><dd className="wf-details-long" data-test="wf-details-why" title={summary.copyOf.why}>{summary.copyOf.why}</dd></>)}
            {!!summary.problems && (<><dt>Problems</dt><dd data-test="wf-details-problems" title="Problems helpers reported with it on this computer (open its technical details to read them)">{problemWords(summary.problems)}</dd></>)}
            <dt>Last run</dt><dd><IconClock />{run ? `${ago(run.startedAt, now)} (${word.text})` : 'Not run yet'}</dd>
          </dl>
        ) : <p className="muted small">Pick a workflow to see its details.</p>}
      </Panel>
    </>
  )
}

// ---- The tab ----

export default function WorkflowsPanel({ visible, projectId }: { visible: boolean; projectId?: string }) {
  const [view, setView] = useState<WorkflowsView | null>(null)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [detail, setDetail] = useState<WorkflowRecipeView | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [techWorkflow, setTechWorkflow] = useState(false)
  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const [sections, setSections] = useState<Set<Section>>(new Set())
  const [types, setTypes] = useState<Set<StepType>>(new Set())
  const [states, setStates] = useState<Set<RunFilter>>(new Set())
  const [askOpen, setAskOpen] = useState(false)
  const [rowMenu, setRowMenu] = useState<string | null>(null)
  const [railOpen, setRailOpen] = useState(false)
  const [listOpen, setListOpen] = useState(false) // the list as a drawer, in a one-column (half window) layout
  const [full, setFull] = useState(false)
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(() => Date.now())

  // The shell draws at once; the list and chart fill in when they arrive.
  useEffect(() => {
    if (!visible) return
    let live = true
    const load = () => api.getWorkflows().then((v) => { if (live) { setView(v); setError(''); setNow(Date.now()) } }).catch((e) => live && setError(errorText(e)))
    load()
    const off = api.onWorkflows((v) => { setView(v); setNow(Date.now()) })
    // "Waiting for you" follows the helper's open question, which changes outside the workflow: look again now and then.
    const tick = setInterval(() => { setNow(Date.now()); load() }, 20_000)
    return () => { live = false; off(); clearInterval(tick) }
  }, [visible])

  const runs = view?.runs ?? []
  const all = view?.workflows ?? []
  const lastRun = useCallback((id: string) => runFor(runs, id), [runs])
  const q = query.trim().toLowerCase()
  const shown = all.filter((w) =>
    (!q || w.title.toLowerCase().includes(q) || w.summary.toLowerCase().includes(q)) &&
    (!sections.size || sections.has(sectionOf(w))) &&
    (!types.size || w.types.some((t) => types.has(t))) &&
    (!states.size || states.has(runFilterOf(lastRun(w.id))))
  )
  const certified = shown.filter((w) => sectionOf(w) === 'certified')
  const custom = shown.filter((w) => sectionOf(w) === 'custom')
  // Picked by hand, else the one a helper is following now, else the first in the list.
  const live = shown.find((w) => { const r = lastRun(w.id); return !!r && (shownState(r) === 'running' || shownState(r) === 'fixing') })
  const chosen = picked && all.some((w) => w.id === picked) ? picked : (live?.id ?? shown[0]?.id ?? all[0]?.id ?? null)
  const summary = all.find((w) => w.id === chosen)
  const version = summary?.version
  const [loadingRecipe, setLoadingRecipe] = useState(false)
  useEffect(() => {
    if (!chosen) { setDetail(null); return }
    let live = true
    setLoadingRecipe(true)
    api.getWorkflowRecipe(chosen).then((d) => { if (live) { setDetail(d); setLoadingRecipe(false) } }).catch((e) => { if (live) { setError(errorText(e)); setLoadingRecipe(false) } })
    return () => { live = false }
  }, [chosen, version])
  const recipe = detail && detail.recipe.id === chosen ? detail.recipe : null
  const run = chosen ? lastRun(chosen) : null
  const word = runWord(run)
  const cert = summary?.origin === 'certified'
  const filtersOn = sections.size + types.size + states.size

  const pick = (id: string) => { setPicked(id); setOpen(null); setTechWorkflow(false); setListOpen(false) }
  const duplicate = async (w: WorkflowSummary) => {
    setNotice('')
    try {
      const res = await api.duplicateWorkflow(w.id)
      if (res.ok) {
        setNotice(res.preferred
          ? `Made “${res.title}”, your own copy. Helpers now use it instead of the certified one; ask the AI to change it for you.`
          : `Made “${res.title}”, a Custom copy the AI can change for you.`)
        setPicked(res.id)
      } else setNotice(res.why)
    } catch (e) { setNotice(errorText(e)) }
  }
  // "Use the certified one again": for a certified workflow switched off by a copy, or from that copy.
  const certifiedOf = (w?: WorkflowSummary): WorkflowSummary | undefined =>
    !w ? undefined : w.replacedBy ? w : w.preferred && w.copyOf ? all.find((x) => x.id === w.copyOf!.id && x.replacedBy?.id === w.id) : undefined
  const useCertified = async (w: WorkflowSummary) => {
    setNotice('')
    try {
      const res = await api.useCertifiedWorkflow(w.id)
      if (res.ok) { setNotice(`Helpers use the certified “${res.title}” again. Your copy stays in Custom.`); setPicked(w.id) }
      else setNotice(res.why)
    } catch (e) { setNotice(errorText(e)) }
  }
  const rowItems = (w: WorkflowSummary) => {
    const back = certifiedOf(w)
    return [
      { label: 'Duplicate', onClick: () => void duplicate(w) },
      ...(back ? [{ label: 'Use the certified one again', onClick: () => void useCertified(back) }] : []),
      { label: w.origin === 'certified' ? 'Ask AI for a changed copy…' : 'Ask AI to change…', onClick: () => putInChat(projectId, ASK.change(w)), disabled: !projectId },
      { label: 'Explain…', onClick: () => putInChat(projectId, ASK.explain(w)), disabled: !projectId },
      { label: 'Show technical details', onClick: () => { pick(w.id); setTechWorkflow(true) } }
    ]
  }
  const toggle = <T,>(set: Set<T>, v: T, put: (s: Set<T>) => void) => { const n = new Set(set); if (n.has(v)) n.delete(v); else n.add(v); put(n) }
  const backTo = certifiedOf(summary)

  const section = (key: Section, list: WorkflowSummary[]) => (
    <ul className="wf-rows" aria-label={key === 'certified' ? 'Evani certified workflows' : 'Custom workflows'}>
      {!view && !error && <SkeletonRows n={key === 'certified' ? 3 : 2} />}
      {view && list.map((w) => (
        <Row key={w.id} w={w} run={lastRun(w.id)} now={now} on={w.id === chosen} menuOpen={rowMenu === w.id} onPick={() => pick(w.id)} onMenu={() => setRowMenu(rowMenu === w.id ? null : w.id)}
          menu={<Menu items={rowItems(w)} onClose={() => setRowMenu(null)} />} />
      ))}
      {view && !list.length && (
        <li className="wf-empty" data-test={`wf-empty-${key}`}>
          {q || filtersOn ? 'No workflow here matches your search or filter.' : key === 'certified' ? 'No Evani certified workflows in this version.' : 'No custom workflows yet. Use “Ask AI to create workflow” to have one made for you, or duplicate a certified one.'}
        </li>
      )}
    </ul>
  )

  return (
    <div className={`wf-panel${full ? ' has-full' : ''}`} data-testid="workflows-panel">
      <header className="wf-top">
        <div className="wf-brand">
          <WorkflowsMark />
          <div className="wf-brand-text">
            <h2>Evani.Workflows</h2>
            <p>AI-powered workflows for work that gets done.</p>
          </div>
        </div>
        <div className="wf-banner" role="note">
          <span className="wf-banner-icon"><IconSparkle size={16} /></span>
          <span><strong>Workflows are created and edited only by AI.</strong><span className="wf-banner-sub">You request a workflow in chat; AI builds, maintains, and runs it for you.</span></span>
        </div>
        <div className="wf-ask">
          <button type="button" className="primary wf-ask-main" onClick={() => putInChat(projectId, ASK.create())} disabled={!projectId} title="Puts “Create a workflow for …” in the chat box, ready to finish" data-test="wf-ask">
            <IconSparkle size={15} />Ask AI to create workflow
          </button>
          <button type="button" className="primary wf-ask-more" aria-label="More ways to ask the AI" aria-expanded={askOpen} onClick={() => setAskOpen(!askOpen)} disabled={!projectId} data-test="wf-ask-more"><IconChevron /></button>
          {askOpen && (
            <Menu onClose={() => setAskOpen(false)} items={[
              { label: 'Create a workflow…', onClick: () => putInChat(projectId, ASK.create()) },
              { label: 'Change a workflow…', onClick: () => putInChat(projectId, ASK.change(summary)) },
              { label: 'Explain a workflow…', onClick: () => putInChat(projectId, ASK.explain(summary)) },
              { label: 'Find a workflow for a task…', onClick: () => putInChat(projectId, ASK.find()) }
            ]} />
          )}
        </div>
      </header>
      {error && <p className="wf-error" role="alert">{error}</p>}
      {notice && <p className="wf-notice" role="status">{notice}<button type="button" className="text-button" onClick={() => setNotice('')}>Dismiss</button></p>}

      <div className="wf-grid">
        <aside className={`wf-left${listOpen ? " is-open" : ""}`} aria-label="Workflows">
          <div className="wf-search">
            <label className="wf-search-field">
              <IconSearch />
              <Dictate>
                <input type="search" placeholder="Search workflows…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search workflows" data-test="wf-search" />
              </Dictate>
            </label>
            <span className="wf-filter-wrap">
              <button type="button" className={`wf-filter-btn${filtersOn ? ' is-on' : ''}`} aria-label={filtersOn ? `Filter (${filtersOn} on)` : 'Filter'} aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)} title="Filter by section, step type and run state" data-test="wf-filter"><IconFilter />{filtersOn ? <span className="wf-filter-count">{filtersOn}</span> : null}</button>
              {filterOpen && (
                <FilterPop onClose={() => setFilterOpen(false)} clear={() => { setSections(new Set()); setTypes(new Set()); setStates(new Set()) }}>
                  <fieldset><legend>Section</legend>
                    {(['certified', 'custom'] as const).map((s) => <label key={s}><input type="checkbox" checked={sections.has(s)} onChange={() => toggle(sections, s, setSections)} />{s === 'certified' ? 'Evani certified' : 'Custom'}</label>)}
                  </fieldset>
                  <fieldset><legend>Step type</legend>
                    {STEP_TYPES.map((t) => <label key={t}><input type="checkbox" checked={types.has(t)} onChange={() => toggle(types, t, setTypes)} /><span className="wf-filter-glyph"><Shape type={t} /></span>{TYPE_WORDS[t].name}</label>)}
                  </fieldset>
                  <fieldset><legend>Run state</legend>
                    {RUN_FILTERS.map((s) => <label key={s.key}><input type="checkbox" checked={states.has(s.key)} onChange={() => toggle(states, s.key, setStates)} />{s.label}</label>)}
                  </fieldset>
                </FilterPop>
              )}
            </span>
          </div>
          <button type="button" className="wf-list-toggle" aria-expanded={listOpen} onClick={() => setListOpen(!listOpen)} data-test="wf-list-toggle">
            <span className="wf-list-toggle-text">{summary ? summary.title : "All workflows"}</span><span className="muted small">{all.length} workflows</span><IconChevron />
          </button>
          {/* While the filter pop-up is open it lies over the list: the rows under it can't be clicked through, and a
              click on the list only closes the pop-up (as the app's other overlays do). */}
          <div className="wf-left-scroll" inert={filterOpen}>
            <section className="wf-section" data-test="wf-section-certified">
              <header className="wf-section-head">
                <span className="wf-section-badge"><IconBadge size={26} /></span>
                <div>
                  <h3>Evani certified <Chip tone="cert" icon={<IconCheckCircle size={11} />}>Evani certified</Chip></h3>
                  <p>Generic workflows made and checked by Evani, built into the app. The helper fills in the details each time. Locked: duplicate one to make it your own.</p>
                </div>
              </header>
              {section('certified', certified)}
            </section>
            <section className="wf-section" data-test="wf-section-custom">
              <header className="wf-section-head">
                <span className="wf-section-badge is-custom"><IconRobot size={24} /></span>
                <div>
                  <h3>Custom <Chip tone="ai" icon={<IconSparkle size={11} />}>AI-built</Chip><Chip tone="aiedit" icon={<IconNoEdit />}>AI-edit only</Chip></h3>
                  <p>Your own workflows and copies made for you, built and kept up to date by AI.</p>
                </div>
              </header>
              <p className="wf-info"><IconInfo /><span>You can request a workflow in chat (e.g., “Create a workflow for …”), or duplicate a certified one. AI will build and keep it up to date. Humans cannot build or edit workflows.</span></p>
              {section('custom', custom)}
            </section>
          </div>
        </aside>

        <main className={`wf-center${full ? ' is-full' : ''}`} aria-label="The picked workflow">
          {summary ? (
            <>
              <header className="wf-head">
                <div className="wf-head-title">
                  {cert ? <IconCheckCircle size={22} /> : <span className="wf-row-spark"><IconSparkle size={20} /></span>}
                  <h2 title={summary.title}>{summary.title}</h2>
                  <span className="wf-head-chips">
                    <OriginChips w={summary} more />
                    <Chip tone="ai" icon={<IconRobot size={12} />}>AI-managed</Chip>
                  </span>
                </div>
                <p className="wf-head-says" title={summary.summary}>{summary.summary}</p>
                {(summary.replacedBy || (summary.preferred && summary.copyOf)) && (
                  <p className="wf-prefer" role="note" data-test="wf-prefer">
                    <span className="wf-prefer-text" title={!summary.replacedBy && summary.copyOf?.why ? `Why it was changed: ${summary.copyOf.why}` : undefined}>
                      {summary.replacedBy
                        ? <>Switched off for you: helpers use your copy “{summary.replacedBy.title}” instead.</>
                        : summary.copyOf!.why
                          ? <>Adapted for this computer from the certified “{summary.copyOf!.title}”, and used instead of it.<span className="wf-prefer-why" title={summary.copyOf!.why} data-test="wf-prefer-why">Why: {summary.copyOf!.why}</span></>
                          : <>Your copy, used instead of the certified “{summary.copyOf!.title}”.</>}
                    </span>
                    {backTo && <button type="button" className="text-button" onClick={() => void useCertified(backTo)} data-test="wf-use-certified">Use the certified one again</button>}
                  </p>
                )}
                <div className="wf-actions">
                  <button type="button" onClick={() => void duplicate(summary)} title={cert ? 'Make your own copy the AI can change for you; helpers then use it instead' : 'Make a Custom copy the AI can change for you'} data-test="wf-duplicate"><IconCopy />Duplicate</button>
                  <button type="button" disabled title="Only the AI edits workflows: ask in the chat (Ask AI to create workflow › Change a workflow…)" data-test="wf-edit"><span>Edit (AI only)</span><IconNoEdit /></button>
                  <span className="wf-start-note muted small" title={START_NOTE} data-test="wf-start-note">{START_NOTE}</span>
                </div>
              </header>
              <div className="wf-summary">
                <span className={`wf-run-chip tone-${word.tone}`} data-test="wf-run-state">{word.tone === 'live' ? <IconPlay size={11} /> : <StatusIcon look={word.tone === 'ok' || word.tone === 'fixed' ? 'done' : word.tone === 'bad' ? 'blocked' : word.tone === 'wait' ? 'waiting' : 'stopped'} size={12} />}{word.text}</span>
                <span className="wf-sum-item"><IconBranch />{summary.steps} steps</span>
                <span className="wf-sum-item"><IconCalendar />{run ? `Last run: ${ago(run.startedAt, now)}` : 'Not run yet'}</span>
                <span className="wf-sum-item"><IconSparkle />Managed by Evani AI</span>
                <span className="wf-sum-cert"><IconLock size={12} />{cert ? 'Evani certified • Read only' : 'AI-built • AI-edit only'}</span>
              </div>
              {run && (run.helper || run.problem) && (
                <p className="wf-run-line muted small" title={run.problem?.why}>
                  {run.helper ? <>Run by <span className="wf-run-who">{run.helper}</span></> : null}
                  {run.problem ? <span className="wf-run-problem"> · What failed: {run.problem.why}{run.problem.patched ? ' · the workflow was corrected' : ''}</span> : null}
                </p>
              )}
              <div className="wf-stage">
                {recipe ? <Canvas recipe={recipe} run={run} open={open} onOpen={(id) => { setOpen(id); setTechWorkflow(false) }} full={full} onFull={setFull} /> : <CanvasSkeleton />}
                {recipe && open && <Technical recipe={recipe} nodeId={open} onClose={() => setOpen(null)} />}
                {detail && techWorkflow && !open && <WorkflowTechnical detail={detail} onClose={() => setTechWorkflow(false)} />}
                {loadingRecipe && !recipe && <span className="wf-sr">Loading the chart…</span>}
              </div>
            </>
          ) : view ? (
            <div className="wf-none"><p>No workflow to show yet.</p><p className="muted small">Use “Ask AI to create workflow” and the AI builds one for you.</p></div>
          ) : (
            <>
              <div className="wf-head is-skeleton" aria-hidden="true"><span className="wf-skel wide" /><span className="wf-skel" /></div>
              <div className="wf-stage"><CanvasSkeleton /></div>
            </>
          )}
        </main>

        <aside className={`wf-rail${railOpen ? ' is-open' : ''}`} aria-label="Legend and details">
          <button type="button" className="wf-rail-toggle" aria-expanded={railOpen} onClick={() => setRailOpen(!railOpen)} data-test="wf-rail-toggle"><IconLayers />Legend &amp; details<IconChevron /></button>
          <div className="wf-rail-body">
            <Rail summary={summary} run={run} now={now} />
          </div>
        </aside>
      </div>
    </div>
  )
}

function FilterPop({ children, onClose, clear }: { children: ReactNode; onClose: () => void; clear: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const away = (e: MouseEvent) => { const t = e.target as HTMLElement; if (ref.current && !ref.current.contains(t) && !t.closest('[data-test=wf-filter]')) onClose() }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc) }
  }, [onClose])
  return (
    <div className="wf-filter-pop" ref={ref} role="dialog" aria-label="Filter workflows" data-test="wf-filter-pop">
      {children}
      <div className="wf-filter-foot"><button type="button" className="text-button" onClick={clear}>Clear</button><button type="button" onClick={onClose}>Done</button></div>
    </div>
  )
}

