// The review window behind a review's "needs you" card (its "See pictures" / "See full review" button), paged like reviewing
// image changes in a design tool (QQ-19, the Evani Bible): one finding, or one group of related findings, per page, Critical
// first; the expected and current pictures first (PictureCompare.tsx), then "What needs changing" in one or two plain
// sentences, with the reviewer's evidence folded under "Technical evidence". On a QQloop question card each page that needs
// the owner has "Keep current" and "Apply change", saved as they are made (askUserCore.ts reviewDecide); once every one is
// decided, one final button sends the applied changes together (askUserCore.ts reviewSend), and the window says what went
// and what was kept. Other cards (a stop card, nothing to decide) page through the same way with their own choices at the
// foot. "All pictures" shows the round's whole set. Closing returns to the card.
//
// Content: src/shared/qqReviewDetail.ts (qqReviewView) and src/shared/qqReviewDialog.ts. A picture is read by the main
// process from the card's own saved list (src/main/qqReviewDetailCore.ts); one that isn't there says it "wasn't captured"
// (REPO-17). Laid out by its own width (@container rd), never the window's. Check page: scripts/review-dialog-check.mjs.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AskRequest } from '../../../shared/askUser'
import { qqReviewView, type QQReviewDetail, type QQReviewSent } from '../../../shared/qqReviewDetail'
import { QQ_DECISION_WORDS, type QQDecision, type QQDecisions, type QQFindingView, type QQReviewPage } from '../../../shared/qqFindings'
import { qqDialogHeader, qqDialogMode, qqDialogOpen, qqDotState, qqFindingState, qqPageAnnouncement, qqPagePosition, qqSendButton, qqSentLists, qqStartPage } from '../../../shared/qqReviewDialog'
import { mediaUncapturedText } from '../../../shared/threadMedia'
import { api } from '../util'
import { PictureCompare, type ComparePicture } from './PictureCompare'
import '../reviewDetail.css'

type PictureState = { state: 'loading' } | { state: 'ok'; src: string } | { state: 'missing' } | { state: 'unreadable'; why: string }

const onServer = typeof document === 'undefined'
const portal = (node: ReactNode): ReactNode => (onServer ? node : createPortal(node, document.body))

// ---- "All pictures": the round's whole set, as before (a tile reads its picture when it scrolls into view) ----

function Tile({ id, index, label, role, onOpen }: { id: string; index: number; label: string; role?: string; onOpen: (src: string, label: string) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [pic, setPic] = useState<PictureState>({ state: 'loading' })
  useEffect(() => {
    const el = box.current
    if (!el) return
    let gone = false
    const load = () => api.askReviewPicture(id, index).then((r) => !gone && setPic(r ?? { state: 'missing' })).catch(() => !gone && setPic({ state: 'missing' }))
    if (typeof IntersectionObserver === 'undefined') {
      void load()
      return () => {
        gone = true
      }
    }
    const seen = new IntersectionObserver((e) => {
      if (e.some((x) => x.isIntersecting)) {
        seen.disconnect()
        void load()
      }
    })
    seen.observe(el)
    return () => {
      gone = true
      seen.disconnect()
    }
  }, [id, index])
  return (
    <figure className="rd-tile" data-test="review-picture" data-state={pic.state}>
      <div ref={box} className="rd-shot">
        {pic.state === 'ok' ? (
          <button type="button" className="rd-shot-btn" title="Click to enlarge" aria-label={`Enlarge: ${label}`} onClick={() => onOpen(pic.src, label)}>
            <img src={pic.src} alt={label} decoding="async" draggable={false} />
          </button>
        ) : pic.state === 'loading' ? (
          <span className="muted small">…</span>
        ) : (
          <span className="rd-missing muted small" title={pic.state === 'missing' ? mediaUncapturedText('image', label) : pic.why}>
            {pic.state === 'missing' ? mediaUncapturedText('image', label) : `This picture is ${pic.why}`}
          </span>
        )}
      </div>
      <figcaption className="rd-cap" title={label}>
        {role === 'reference' && <span className="rd-ref">Reference</span>}
        <span className="rd-cap-text">{label}</span>
      </figcaption>
    </figure>
  )
}

function AllPictures({ r, detail, onOpen }: { r: AskRequest; detail: QQReviewDetail; onOpen: (src: string, label: string) => void }) {
  return (
    <div className="rd-all" data-test="review-all-pictures">
      {detail.pictures.length > 0 ? (
        <div className="rd-grid">
          {detail.pictures.map((p, i) => (
            <Tile key={`${i}-${p.file}`} id={r.id} index={i} label={p.label} role={p.role} onOpen={onOpen} />
          ))}
        </div>
      ) : (
        <div className="muted small">No pictures were kept with this review.</div>
      )}
      {!!detail.numbers?.length && (
        <section className="rd-section" aria-label="Measured">
          <h3>Measured</h3>
          <ul className="rd-list">
            {detail.numbers.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}
      {!!detail.brief?.length && (
        <section className="rd-section" aria-label="Fix list">
          <h3>The reviewer’s fix list</h3>
          <ul className="rd-list">
            {detail.brief.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

// ---- One page ----

const levelClass = (level: string): string => `rd-sev rd-sev-${level}`

function compareOf(state: PictureState | undefined): ComparePicture {
  if (!state || state.state === 'loading') return { status: 'loading' }
  if (state.state === 'ok') return { src: state.src }
  if (state.state === 'missing') return { status: 'missing' }
  return { status: 'unreadable', why: state.why }
}

function Pictures({ f, pics }: { f: QQFindingView; pics: Record<number, PictureState> }) {
  const p = f.picture
  if (p.mode === 'none') {
    return (
      <div className="rd-nopics muted small" data-test="review-no-pictures">
        No pictures go with this finding.
      </div>
    )
  }
  return (
    <PictureCompare
      key={f.key}
      expected={p.mode === 'side-by-side' && p.expected !== undefined ? compareOf(pics[p.expected]) : null}
      current={p.current !== undefined ? compareOf(pics[p.current]) : null}
      {...(p.outline ? { areaFractions: [p.outline] } : {})}
    />
  )
}

function Evidence({ f, detail, open, onToggle, position, middle }: { f: QQFindingView; detail: QQReviewDetail; open: boolean; onToggle: () => void; position: string; middle?: ReactNode }) {
  const named = (i: number | undefined, what: string) => (i !== undefined && detail.pictures[i] ? [{ label: what, text: detail.pictures[i].label }] : [])
  const rows = [...f.evidenceRows, ...named(f.picture.mode === 'side-by-side' ? f.picture.expected : undefined, 'Expected picture'), ...named(f.picture.current, 'Current picture')]
  const id = `rd-ev-${f.key.replace(/[^\w-]/g, '_')}`
  return (
    <>
      <div className="rd-evrow">
        <button type="button" className="rd-evbtn" aria-expanded={open} aria-controls={id} data-test="review-evidence-toggle" onClick={onToggle} disabled={!rows.length}>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> Technical evidence
        </button>
        {middle}
        <span className="rd-count muted small" data-test="review-page-count">
          {position}
        </span>
      </div>
      {open && (
        <dl className="rd-evidence" id={id} data-test="review-evidence">
          {f.derived && (
            <div className="rd-evpair">
              <dt>Note</dt>
              <dd>This finding’s plain words were made from the reviewer’s evidence.</dd>
            </div>
          )}
          {rows.map((row, i) => (
            <div key={i} className="rd-evpair">
              <dt>{row.label}</dt>
              <dd>{row.text}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  )
}

// "Keep current" (outlined) and "Apply change" (filled); the chosen one shows a tick and is pressed. Pressing it again
// takes the choice back.
function DecisionButtons({ chosen, disabled, onDecide, small, about }: { chosen: QQDecision | 'mixed' | undefined; disabled: boolean; onDecide: (c: QQDecision | null) => void; small?: boolean; about: string }) {
  const one = (c: QQDecision) => {
    const on = chosen === c
    return (
      <button
        type="button"
        className={`rd-decide rd-decide-${c}${c === 'apply' && (!small || on) ? ' primary' : ''}${on ? ' rd-on' : ''}${small ? ' rd-small' : ''}`}
        aria-pressed={on}
        aria-label={`${QQ_DECISION_WORDS[c].button}: ${about}`}
        title={on ? `${QQ_DECISION_WORDS[c].does} Press again to undo.` : QQ_DECISION_WORDS[c].does}
        disabled={disabled}
        data-test={`review-${c}`}
        onClick={() => onDecide(on ? null : c)}
      >
        {on && <span aria-hidden="true">✓ </span>}
        {QQ_DECISION_WORDS[c].button}
      </button>
    )
  }
  return (
    <div className={`rd-decisions${small ? ' rd-decisions-small' : ''}`}>
      {one('keep')}
      {one('apply')}
    </div>
  )
}

function Words({ f }: { f: QQFindingView }) {
  return (
    <section className="rd-words" aria-label="What needs changing">
      <h4>{f.change ? 'What needs changing' : 'What it noticed'}</h4>
      {f.change && <p className="rd-change">{f.change}</p>}
      <p className={f.change ? 'rd-why muted' : 'rd-change'}>{f.explanation}</p>
    </section>
  )
}

const handlingLine = (f: QQFindingView): string | undefined =>
  f.handling === 'info' ? 'For your information: nothing to decide here.' : f.handling === 'auto' ? 'Handled without you: Evani.App passes this on by itself.' : undefined

// ---- The window ----

export default function ReviewDetailDialog({
  r,
  detail,
  busy,
  onChoose,
  onClose,
  startPage
}: {
  r: AskRequest
  detail: QQReviewDetail
  busy: boolean
  onChoose?: (i: number) => void
  onClose: () => void
  startPage?: number // tests and the check page: open on this page
}) {
  const [decisions, setDecisions] = useState<QQDecisions>(detail.decisions ?? {})
  // Another card of the round (or this one after a reload) saved a choice: show it.
  useEffect(() => setDecisions(detail.decisions ?? {}), [detail.decisions])
  const view = useMemo(() => qqReviewView(detail, decisions), [detail, decisions])
  const pages = view.pages
  const mode = qqDialogMode(r, view)
  const [sentHere, setSentHere] = useState<QQReviewSent | undefined>()
  const sent = sentHere ?? detail.sent
  const open = qqDialogOpen(r, detail) && !sentHere
  const header = qqDialogHeader(detail.kind, view, mode)
  const send = qqSendButton(view)

  const [page, setPage] = useState(() => Math.min(Math.max(0, startPage ?? qqStartPage(qqReviewView(detail).pages)), Math.max(0, pages.length - 1)))
  const [picked, setPicked] = useState<Record<string, string>>({}) // a group page's selected finding
  const [evidence, setEvidence] = useState<Record<string, boolean>>({})
  const [allPictures, setAllPictures] = useState(false)
  const [big, setBig] = useState<{ src: string; label: string } | null>(null)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [announce, setAnnounce] = useState('')
  const [pics, setPics] = useState<Record<number, PictureState>>({})
  const modal = useRef<HTMLDivElement>(null)

  const at = Math.min(page, Math.max(0, pages.length - 1))
  const current: QQReviewPage | undefined = pages[at]
  const firstWithPictures = (p: QQReviewPage) => p.findings.find((f) => f.handling === 'decide' && f.picture.mode !== 'none') ?? p.findings.find((f) => f.picture.mode !== 'none') ?? p.findings[0]
  const findingOf = (p: QQReviewPage): QQFindingView => p.findings.find((f) => f.key === picked[p.key]) ?? firstWithPictures(p)
  const shown = current ? findingOf(current) : undefined

  // Read the pictures this page and the next one need, once each.
  const wanted = useMemo(() => {
    const out = new Set<number>()
    for (const p of [pages[at], pages[at + 1]])
      for (const f of p?.findings ?? []) {
        if (f.picture.expected !== undefined) out.add(f.picture.expected)
        if (f.picture.current !== undefined) out.add(f.picture.current)
      }
    return [...out]
  }, [pages, at])
  // Each picture is asked for once and its answer kept for as long as the window is open: the list of pages is rebuilt
  // whenever a card refreshes or a decision is saved, which re-runs this effect, and an answer must never be dropped
  // because of that (it used to stay on "Loading…" for good).
  const asked = useRef(new Set<string>())
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    for (const i of wanted) {
      const key = `${r.id}:${i}`
      if (asked.current.has(key)) continue
      asked.current.add(key)
      setPics((m) => ({ ...m, [i]: { state: 'loading' } }))
      api
        .askReviewPicture(r.id, i)
        .then((x) => alive.current && setPics((m) => ({ ...m, [i]: x ?? { state: 'missing' } })))
        .catch(() => alive.current && setPics((m) => ({ ...m, [i]: { state: 'missing' } })))
    }
  }, [wanted, r.id])

  const go = useCallback(
    (to: number) => {
      if (!pages.length) return
      const next = Math.max(0, Math.min(pages.length - 1, to))
      setPage(next)
      setAnnounce(qqPageAnnouncement(pages[next], next, pages.length))
    },
    [pages]
  )

  // Esc closes (an enlarged picture or All pictures first); left and right change page unless a picture, a slider or a
  // text box has the keys; Tab stays inside the window.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (big) setBig(null)
        else if (allPictures) setAllPictures(false)
        else onClose()
        return
      }
      const t = e.target as HTMLElement | null
      const busyKeys = !!t?.closest?.('input, textarea, select, [contenteditable="true"], .pc-stage, .pc-mix')
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !busyKeys && !e.altKey && !e.ctrlKey && !e.metaKey && !allPictures && !big) {
        e.preventDefault()
        go(at + (e.key === 'ArrowRight' ? 1 : -1))
        return
      }
      if (e.key === 'Tab' && modal.current) {
        const list = [...modal.current.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null)
        if (!list.length) return
        const first = list[0]
        const last = list[list.length - 1]
        if (e.shiftKey && (document.activeElement === first || document.activeElement === modal.current)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [big, allPictures, onClose, go, at])
  useEffect(() => {
    modal.current?.focus()
  }, [])

  const decide = (keys: string[], choice: QQDecision | null) => {
    if (!open || !keys.length) return
    const before = decisions
    const next = { ...decisions }
    for (const k of keys) {
      if (choice) next[k] = choice
      else delete next[k]
    }
    setDecisions(next)
    setError('')
    api
      .askReviewDecide(r.id, keys, choice)
      .then((saved) => setDecisions(saved))
      .catch((e: Error) => {
        setDecisions(before)
        setError(e.message || 'That choice could not be saved.')
      })
  }

  const finish = () => {
    if (!send.enabled || sending) return
    setSending(true)
    setError('')
    api
      .askReviewSend(r.id)
      .then((s) => setSentHere(s))
      .catch((e: Error) => setError(e.message || 'The changes could not be sent.'))
      .finally(() => setSending(false))
  }

  const deciding = mode === 'decide'
  const pageKeys = current ? current.findings.filter((f) => f.handling === 'decide').map((f) => f.key) : []
  const sentLists = sent ? qqSentLists(view, sent) : undefined
  const options = r.options ?? []

  const pageBody = current && shown && (
    <article className="rd-page" data-test="review-page" data-page={current.key} data-kind={current.kind} aria-labelledby="rd-page-title">
      <div className="rd-page-head">
        <h3 id="rd-page-title" title={current.title}>
          {current.title}
        </h3>
        <span className={levelClass(current.level)} data-test="review-level">
          {current.levelWords}
        </span>
      </div>
      <div className="rd-pos muted small" title={qqPagePosition(pages, at, view.summary.total)}>
        {qqPagePosition(pages, at, view.summary.total)}
      </div>
      {current.kind === 'group' && (
        <ul className="rd-members" aria-label="Findings in this group" data-test="review-members">
          {current.findings.map((f) => {
            const on = f.key === shown.key
            const state = qqFindingState(f, decisions)
            return (
              <li key={f.key}>
                <button type="button" className={`rd-member${on ? ' rd-member-on' : ''}`} aria-pressed={on} aria-label={`${f.title}, ${f.levelWords}, ${state}`} title={`${f.title} · ${f.levelWords} · ${state}`} onClick={() => setPicked((m) => ({ ...m, [current.key]: f.key }))} data-test="review-member">
                  <span className={`rd-dot-sev rd-dot-${f.level}`} aria-hidden="true" />
                  <span className="rd-member-title">{f.title}</span>
                  <span className={`rd-member-state rd-state-${f.handling === 'decide' ? decisions[f.key] ?? 'open' : f.handling}`}>{state}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <Pictures f={shown} pics={pics} />
      <Words f={shown} />
      <Evidence f={shown} detail={detail} open={!!evidence[shown.key]} onToggle={() => setEvidence((m) => ({ ...m, [shown.key]: !m[shown.key] }))} position={`${at + 1} / ${pages.length}`}
        middle={
          deciding && open && current.kind === 'group' && shown.handling === 'decide' && pageKeys.length > 1 ? (
            <div className="rd-one" data-test="review-one">
              <span className="muted small">Just this finding:</span>
              <DecisionButtons small chosen={decisions[shown.key]} disabled={!open} about={shown.title} onDecide={(c) => decide([shown.key], c)} />
            </div>
          ) : undefined
        }
      />
      {deciding && handlingLine(shown) && current.kind === 'finding' && <div className="rd-handled muted small">{handlingLine(shown)}</div>}
      {deciding && current.needsDecision && !open ? (
        <div className="rd-handled muted small" data-test="review-chosen">
          {current.decision === 'apply' ? 'You chose: Apply change.' : current.decision === 'keep' ? 'You chose: Keep current.' : current.decision === 'mixed' ? 'You chose finding by finding: see each one above.' : 'No choice was made here.'}
        </div>
      ) : deciding && current.needsDecision ? (
        <div className="rd-page-decide" data-test="review-page-decide">
          <DecisionButtons chosen={current.decision} disabled={!open} about={current.title} onDecide={(c) => decide(pageKeys, c)} />
          {current.kind === 'group' && pageKeys.length > 1 && <div className="muted small rd-for">For the {pageKeys.length} findings in this group that need you{current.decision === 'mixed' ? ' (decided one by one so far)' : ''}.</div>}
        </div>
      ) : (
        deciding && current.kind === 'group' && <div className="rd-handled muted small">{current.findings.some((f) => f.handling === 'auto') ? 'Nothing here needs your decision: Evani.App passes these on by itself.' : 'For your information: nothing to decide here.'}</div>
      )}
    </article>
  )

  return portal(
    <div className="modal-backdrop rd-backdrop" onMouseDown={onClose}>
      <div
        ref={modal}
        className="modal rd-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rd-title"
        aria-describedby="rd-sub"
        tabIndex={-1}
        data-test="review-detail"
        data-mode={mode}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="rd-head">
          <div className="rd-title">
            <h2 id="rd-title" title={detail.title}>
              {header.title}
            </h2>
            <span id="rd-sub" className="muted small rd-sub" title={[header.sub, header.levels].filter(Boolean).join(' · ')} data-test="review-sub">
              {header.sub}
              {header.levels ? <span className="rd-levels"> · {header.levels}</span> : null}
            </span>
          </div>
          <div className="rd-head-side">
            {header.badge && !sent && (
              <span className={`rd-badge rd-badge-${header.badge.tone}`} data-test="review-badge">
                {header.badge.text}
              </span>
            )}
            {detail.pictures.length > 0 && (
              <button type="button" className="rd-allbtn" aria-pressed={allPictures} data-test="review-all-toggle" onClick={() => setAllPictures((v) => !v)} title={allPictures ? 'Back to the findings, one at a time' : 'Every picture of this review round'}>
                {allPictures ? 'Back to findings' : `All pictures (${detail.pictures.length})`}
              </button>
            )}
            <button type="button" className="icon-button" aria-label="Close and go back to the card" title="Close (Esc)" onClick={onClose}>
              ✕
            </button>
          </div>
        </header>
        <div className="rd-body">
          {sent && sentLists && (
            <section className="rd-sent" data-test="review-sent" aria-label="What was sent">
              <div className="rd-sent-line">{sent.line}</div>
              {sentLists.applied.length > 0 && (
                <div className="rd-sent-col">
                  <h4>Sent to be changed</h4>
                  <ul>
                    {sentLists.applied.map((t, i) => (
                      <li key={i} title={t}>
                        {t}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {sentLists.kept.length > 0 && (
                <div className="rd-sent-col">
                  <h4>Kept as it is</h4>
                  <ul>
                    {sentLists.kept.map((t, i) => (
                      <li key={i} title={t}>
                        {t}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}
          {allPictures ? (
            <AllPictures r={r} detail={detail} onOpen={(src, label) => setBig({ src, label })} />
          ) : pages.length === 0 ? (
            <div className="muted small" data-test="review-no-findings">
              No findings were kept with this card.
            </div>
          ) : (
            pageBody
          )}
        </div>
        {!allPictures && pages.length > 1 && (
          <nav className="rd-pager" aria-label="Pages">
            <button type="button" className="text-button rd-prev" onClick={() => go(at - 1)} disabled={at === 0} data-test="review-prev">
              ‹ Previous
            </button>
            <div className={`rd-dots${pages.length > 14 ? ' rd-dots-many' : ''}`}>
              {pages.length > 14 ? (
                <span className="muted small">
                  {at + 1} / {pages.length}
                </span>
              ) : (
                pages.map((p, i) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`rd-dot rd-dot-${qqDotState(p)}${i === at ? ' rd-dot-here' : ''}`}
                    aria-label={qqPageAnnouncement(p, i, pages.length).replace(/^Page/, 'Go to page')}
                    aria-current={i === at ? 'page' : undefined}
                    title={p.title}
                    onClick={() => go(i)}
                    data-test="review-dot"
                  />
                ))
              )}
            </div>
            <button type="button" className="text-button rd-next" onClick={() => go(at + 1)} disabled={at >= pages.length - 1} data-test="review-next">
              Next ›
            </button>
          </nav>
        )}
        <div className="rd-sr" aria-live="polite" data-test="review-announce">
          {announce}
        </div>
        {error && (
          <div className="error-line" role="alert">
            {error}
          </div>
        )}
        <footer className="rd-foot">
          {deciding && !sent ? (
            <>
              <div className="rd-foot-info">
                {header.tally && (
                  <span className="rd-tally" data-test="review-tally" aria-label="Your decisions so far">
                    <span className="rd-chip rd-chip-apply">
                      <strong>{header.tally.apply}</strong> to apply
                    </span>
                    <span className="rd-chip rd-chip-keep">
                      <strong>{header.tally.kept}</strong> kept
                    </span>
                    <span className={`rd-chip rd-chip-open${header.tally.toDecide ? ' rd-chip-attn' : ''}`}>
                      <strong>{header.tally.toDecide}</strong> to decide
                    </span>
                  </span>
                )}
                <span className="muted small rd-send-hint" data-test="review-send-hint" title={send.hint}>
                  {open ? send.hint : 'This card is settled.'}
                </span>
              </div>
              <div className="rd-foot-btns">
                <button type="button" data-test="review-detail-back" onClick={onClose}>
                  Back to the card
                </button>
                <button type="button" className="primary rd-send" data-test="review-send" disabled={!open || !send.enabled || sending || busy} onClick={finish} title={send.hint}>
                  {sending ? 'Sending…' : send.label}
                </button>
              </div>
            </>
          ) : (
            <>
              {r.state === 'pending' && !sent && options.length > 0 ? (
                <div className="rd-choices">
                  {options.map((label, i) => (
                    <button key={i} type="button" disabled={busy} className={r.recommended === i ? 'primary' : undefined} title={label} onClick={() => onChoose?.(i)}>
                      <span className="rd-choice-text">{label}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <span className="muted small">{sent ? 'Your decisions were sent; the card is settled.' : 'This card is settled.'}</span>
              )}
              <button type="button" data-test="review-detail-back" onClick={onClose}>
                Back to the card
              </button>
            </>
          )}
        </footer>
      </div>
      {big &&
        portal(
          <div
            className="lightbox"
            onMouseDown={(e) => {
              e.stopPropagation()
              setBig(null)
            }}
            title="Click or press Esc to close"
          >
            <img src={big.src} alt={big.label} onMouseDown={(e) => e.stopPropagation()} />
          </div>
        )}
    </div>
  )
}
