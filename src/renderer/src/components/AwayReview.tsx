// "While you were away" (src/shared/away.ts decides; this only shows): a wide review window over the app.
//   header   what happened in one sentence, and count tiles that filter the list
//   left     every decision you haven't looked at: the question, a risk or status badge, the time, and the
//            picture it names (else an icon); search and a filter
//   right    the chosen decision: "Decision N of M", its risk, the question as the headline; Context, What
//            changed and the Related item side by side; your original question beside what was decided and
//            why (these scroll); your options at the time with the chosen one marked and what you can do
//            now stay in view under them when the pane is tall enough (else the whole decision scrolls)
//   footer   Later (keeps the list) and Done (marks them all as looked at), as before
// The actions are the same calls as ever (api.awayFeedback, showAsk, api.awayFollowUp for Undo); "Recall & apply
// new answer" (OWN-14, src/shared/awayRecall.ts) sends your new answer to the job that asked (api.awayRecall), and a
// changed decision shows "Changed by you" with how it went, in its row and in the detail. What each record
// holds is read by src/shared/awayReview.ts, which never invents a subject, picture or outcome. A part the
// record has nothing for is left out (no empty box): the others fill its place.
// Narrow (under ~820 px of its own width): one column, list then detail, with a way back.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { sourceOf, type AskRequest, type AutoDecision } from '../../../shared/askUser'
import {
  REVIEW_FILTERS,
  REVIEW_RISK_LABEL,
  answerAvailability,
  askedBy,
  askedCardOf,
  contextOf,
  decisionReason,
  decisionText,
  headline,
  originOf,
  outcomeOf,
  pictureOf,
  reasonText,
  relatedOf,
  reviewCounts,
  riskLine,
  riskOf,
  stillWaiting,
  subjectOf,
  teachAvailability,
  undoAvailability,
  visibleDecisions,
  whenText,
  type ReviewFilter,
  type SubjectKind
} from '../../../shared/awayReview'
import { CHANGED_BY_YOU, RECALL_BUTTON, recallChoices, recallLine, recallTag } from '../../../shared/awayRecall'
import { showAsk, useAsks, useProjectNames } from '../askStore'
import { openAwaySummary, unseenDecisions, useAwaySummaryOpen } from '../awayStore'
import { api, errorText } from '../util'
import { assetBase, fileUrl } from '../viewer/urls'
import { isInlineImage } from '../../../shared/fileKinds'
import { evaniStyleName } from '../../../../platform/protocol/evaniStyles'
import { AwayTeach, setTeachOpen, useTeachOpen } from './AwayTeach'
import CardFilesList from './CardFiles'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import '../ask.css'
import '../away-review.css'

type Decided = AskRequest & { auto: AutoDecision }

const NARROW_PX = 820
// With less than this height for its panes (a small or scaled-up laptop window), and in one column, the detail is
// compact: what was asked and decided come first, the options join the scrolling cards, and the actions are one
// slim bar that stays in view.
const PINNED_PX = 560

// ---- The window, connected to the app ----

export function AwaySummary() {
  const open = useAwaySummaryOpen()
  const list = unseenDecisions(useAsks()) as Decided[]
  const names = useProjectNames()
  if (!open) return null
  return (
    <AwayReviewWindow
      list={list}
      projectNames={names}
      onLater={() => openAwaySummary(false)}
      onDone={async () => {
        await api.awaySeen(list.map((r) => r.id)).catch(() => {})
        openAwaySummary(false)
      }}
      onShowInChat={(id) => {
        openAwaySummary(false)
        void showAsk(id)
      }}
    />
  )
}

// ---- The window itself (its check page draws it with sample records) ----

export interface AwayReviewProps {
  list: Decided[]
  projectNames: Record<string, string>
  onLater(): void
  onDone(): void | Promise<void>
  onShowInChat(id: string): void
}

export function AwayReviewWindow({ list, projectNames, onLater, onDone, onShowInChat }: AwayReviewProps) {
  const nameOf = (id: string) => projectNames[id] ?? ''
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [pane, setPane] = useState<'list' | 'detail'>('list')
  const [narrow, setNarrow] = useState(false)
  const [short, setShort] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)

  const counts = useMemo(() => reviewCounts(list), [list])
  const shown = useMemo(() => visibleDecisions(list, filter, search, nameOf), [list, filter, search, projectNames])
  const current = shown.find((r) => r.id === picked) ?? shown[0]
  const index = current ? shown.indexOf(current) : -1

  // Its own width decides one or two columns (a half-snapped window, a small laptop); the height its panes get
  // decides whether the detail's actions stay in view.
  useLayoutEffect(() => {
    const el = box.current
    const around = el?.parentElement
    if (!el || !around) return
    const fit = () => {
      setNarrow(el.getBoundingClientRect().width < NARROW_PX)
      // The most its panes can get: the space around it, less its own header and footer (the window itself is only
      // as tall as what it shows).
      const used = (el.querySelector<HTMLElement>('.awr-head')?.offsetHeight ?? 0) + (el.querySelector<HTMLElement>('.awr-foot')?.offsetHeight ?? 0)
      setShort(around.clientHeight - 32 - used < PINNED_PX)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    ro.observe(around)
    return () => ro.disconnect()
  }, [])
  // The chosen row stays in view in the list.
  useEffect(() => {
    if (!current) return
    const row = listRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(current.id)}"]`)
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [current?.id])
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ preventScroll: true })
  }, [])

  const choose = (id: string, toDetail = true) => {
    setPicked(id)
    if (toDetail) setPane('detail')
  }
  const step = (by: number) => {
    const next = shown[index + by]
    if (next) setPicked(next.id)
  }
  const pickFilter = (f: ReviewFilter) => {
    setFilter((was) => (was === f && f !== 'all' ? 'all' : f))
    setPane('list')
  }

  // Keys work wherever the focus is while the window is open (in one column the list and the detail swap, so
  // focus can fall back to the page): Esc goes back (detail → list) or closes as Later does; ← → step through
  // the decisions; ↑ ↓ and Enter in the list. Never while typing or choosing in a field.
  const onKey = (e: KeyboardEvent) => {
    const el = e.target instanceof HTMLElement ? e.target : null
    const typing =
      !!el && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el.isContentEditable)
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (typing) return void el!.blur()
      if (narrow && pane === 'detail') return setPane('list')
      return onLater()
    }
    if (typing || e.altKey || e.ctrlKey || e.metaKey) return
    const inList = !!el?.closest?.('.awr-list')
    const vertical = e.key === 'ArrowDown' || e.key === 'ArrowUp'
    if ((vertical && inList) || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      const by = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1
      const next = shown[index + by]
      if (!next) return
      setPicked(next.id)
      if (inList) setTimeout(() => listRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(next.id)}"]`)?.focus(), 0)
      return
    }
    if (inList && e.key === 'Enter' && current) {
      e.preventDefault()
      setPane('detail')
    }
  }
  const keyRef = useRef(onKey)
  keyRef.current = onKey
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyRef.current(e)
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
  }, [])
  // One column: moving between the list and the detail keeps the keyboard focus inside the window.
  useEffect(() => {
    if (!narrow) return
    if (pane === 'detail') detailRef.current?.querySelector<HTMLElement>('.awr-back')?.focus({ preventScroll: true })
    else listRef.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ preventScroll: true })
  }, [pane, narrow])

  const showList = !narrow || pane === 'list'
  const showDetail = !narrow || pane === 'detail'

  return (
    <div className="modal-backdrop away-review-backdrop" onMouseDown={onLater}>
      <div
        ref={box}
        className={`away-summary away-review${narrow ? ' narrow' : ''}${narrow || short ? ' compact' : ''}`}
        data-test="away-review"
        data-pane={narrow ? pane : 'both'}
        role="dialog"
        aria-modal="true"
        aria-labelledby="awr-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="awr-head">
          <div className="awr-head-icon" aria-hidden="true">
            <Icon name="bell" />
          </div>
          <div className="awr-head-text">
            <h2 id="awr-title">While you were away</h2>
            <p className="awr-headline" data-test="away-headline">
              {headline(counts)}
            </p>
          </div>
          {counts.total > 0 && (
            <div className="awr-tiles" role="group" aria-label="Show only">
              {/* Decisions made counts only what was decided: questions still waiting for you have their own count. */}
              <Tile id="decided" n={counts.decided} label="Decisions made" icon="check" tone="all" filter={filter} onPick={pickFilter} />
              <Tile id="lesson" n={counts.lessons} label="Used your lessons" icon="book" filter={filter} onPick={pickFilter} />
              <Tile id="medium" n={counts.medium} label="Medium risk" icon="warn" tone="medium" filter={filter} onPick={pickFilter} />
              <Tile id="high" n={counts.high} label="High risk" note="(needs review)" icon="warn" tone="high" filter={filter} onPick={pickFilter} />
              {/* The two extra counts, quieter and stacked, so the four main ones and the picture keep their place. */}
              {(counts.unclear > 0 || counts.waiting > 0) && (
                <div className="awr-tiles-minor">
                  {counts.unclear > 0 && (
                    <Tile id="unclear" n={counts.unclear} label="Unclear" icon="question" tone="unclear" filter={filter} onPick={pickFilter} />
                  )}
                  {counts.waiting > 0 && (
                    <Tile id="waiting" n={counts.waiting} label="Still waiting for you" icon="clock" tone="wait" filter={filter} onPick={pickFilter} />
                  )}
                </div>
              )}
            </div>
          )}
          <HeadArt />
        </header>

        <div className="awr-body">
          {showList && (
            <section className="awr-left" aria-label="Your decided questions">
              <div className="awr-left-head">
                {/* Waiting questions are in the list too, but never counted as decided. */}
                <h3 data-test="away-list-head">
                  {counts.waiting ? 'Your questions' : 'Your decided questions'}{' '}
                  <span className="awr-n">
                    (
                    {shown.length !== list.length
                      ? `${shown.length} of ${list.length}`
                      : counts.waiting
                        ? `${counts.decided} decided, ${counts.waiting} waiting`
                        : list.length}
                    )
                  </span>
                </h3>
                <div className="awr-tools">
                  <label className="awr-search">
                    <Icon name="search" />
                    <Dictate>
                      <input
                        type="search"
                        value={search}
                        placeholder="Search decisions…"
                        aria-label="Search decisions"
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </Dictate>
                  </label>
                  <select
                    className="awr-filter"
                    value={filter}
                    aria-label="Which decisions to show"
                    onChange={(e) => pickFilter(e.target.value as ReviewFilter)}
                  >
                    {REVIEW_FILTERS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div ref={listRef} className="awr-list" role="listbox" aria-label="Decisions" data-test="away-list">
                {shown.map((r) => (
                  <Row key={r.id} r={r} project={nameOf(r.projectId)} selected={r.id === current?.id} onPick={() => choose(r.id)} />
                ))}
                {!shown.length && (
                  <div className="awr-empty muted">
                    {list.length ? 'No decision matches. Clear the search or choose All decisions.' : 'Nothing new was decided for you.'}
                  </div>
                )}
              </div>
            </section>
          )}
          {showDetail && (
            <section className="awr-right" aria-label="The chosen decision" ref={detailRef}>
              {narrow && (
                <button type="button" className="text-button awr-back" onClick={() => setPane('list')}>
                  ← All decisions
                </button>
              )}
              {current ? (
                <Detail
                  key={current.id}
                  r={current}
                  project={nameOf(current.projectId)}
                  onShowInChat={onShowInChat}
                  nav={
                    <div className="awr-stepper">
                      <button type="button" className="awr-step" aria-label="Previous decision" disabled={index <= 0} onClick={() => step(-1)}>
                        ←
                      </button>
                      <span className="awr-step-text" data-test="away-step">
                        Decision {index + 1} of {shown.length}
                      </span>
                      <button
                        type="button"
                        className="awr-step"
                        aria-label="Next decision"
                        disabled={index >= shown.length - 1}
                        onClick={() => step(1)}
                      >
                        →
                      </button>
                      <span className="awr-stepper-badges" data-test="away-detail-badges">
                        <button type="button" className="text-button" data-test="away-show" title="Close this and show its card in the chat" onClick={() => onShowInChat(current.id)}>
                          Show in chat
                        </button>
                        <Badges r={current} />
                        <span
                          className="awr-why-level"
                          role="img"
                          aria-label={`Why this level: ${current.auto.riskWhy}`}
                          title={`Why this level: ${current.auto.riskWhy}`}
                        >
                          <Icon name="info" />
                        </span>
                      </span>
                    </div>
                  }
                />
              ) : (
                <div className="awr-empty muted">{list.length ? 'Choose a decision on the left.' : 'Nothing to review.'}</div>
              )}
            </section>
          )}
        </div>

        <footer className="awr-foot">
          <span className="muted" title="Later keeps this list; Done marks them all as looked at (the cards stay in each chat).">
            Review and adjust any decisions, or mark them all as reviewed.
          </span>
          <span className="spacer" />
          <button type="button" onClick={onLater}>
            Later
          </button>
          <button type="button" className="primary" onClick={() => void onDone()} title="Clear this list (the cards stay in each chat)">
            Done
          </button>
        </footer>
      </div>
    </div>
  )
}

// ---- Header tiles ----

function Tile({
  id,
  n,
  label,
  note,
  icon,
  tone,
  filter,
  onPick
}: {
  id: ReviewFilter
  n: number
  label: string
  note?: string
  icon: IconName
  tone?: string
  filter: ReviewFilter
  onPick(f: ReviewFilter): void
}) {
  const on = filter === id
  return (
    <button
      type="button"
      className={`awr-tile${tone ? ` tone-${tone}` : ''}${on ? ' on' : ''}`}
      aria-pressed={on}
      data-filter={id}
      title={id === 'all' ? 'Show every decision' : on ? 'Showing only these: click to show all' : `Show only: ${label.toLowerCase()}`}
      onClick={() => onPick(id)}
    >
      <span className="awr-tile-icon" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="awr-tile-n">{n}</span>
      <span className="awr-tile-label">
        {label}
        {note && <span className="awr-tile-note"> {note}</span>}
      </span>
    </button>
  )
}

// ---- Badges ----

function Badges({ r, compact }: { r: Decided; compact?: boolean }) {
  const risk = riskOf(r)
  return (
    <span className="awr-badges">
      {risk ? (
        <span className={`awr-badge risk-${risk}`} title={r.auto.riskWhy} data-test="away-risk">
          {REVIEW_RISK_LABEL[risk]}
        </span>
      ) : (
        <span
          className="awr-badge unclear"
          title={`Not a risk level: Evani.App couldn’t place this question. ${r.auto.riskWhy}`}
          data-test="away-unclear"
        >
          Unclear
        </span>
      )}
      {/* In a list row these two are their icons (the header tiles' clock and book), with their words as the name. */}
      {stillWaiting(r) &&
        (compact ? (
          <span className="awr-badge wait mini" data-test="away-waiting" role="img" aria-label="Still waiting for you" title="Still waiting for you">
            <Icon name="clock" />
          </span>
        ) : (
          <span className="awr-badge wait" data-test="away-waiting">
            Waiting for you
          </span>
        ))}
      {r.auto.lesson &&
        (compact ? (
          <span
            className="awr-badge lesson mini"
            data-test="away-lesson-tag"
            role="img"
            aria-label="Your lesson"
            title={`Your lesson. Decided the way you taught it: ${r.auto.lesson.about}, ${r.auto.lesson.where}`}
          >
            <Icon name="book" />
          </span>
        ) : (
          <span
            className="awr-badge lesson"
            data-test="away-lesson-tag"
            title={`Decided the way you taught it: ${r.auto.lesson.about}, ${r.auto.lesson.where}`}
          >
            Your lesson
          </span>
        ))}
      {!compact && r.auto.tess && <span className="awr-badge tess">EVANI AI</span>}
    </span>
  )
}

// ---- A row of the list: the picture or an icon, the question, its badge and time ----

function Row({ r, project, selected, onPick }: { r: Decided; project: string; selected: boolean; onPick(): void }) {
  const subject = subjectOf(r, project)
  return (
    <div
      role="option"
      tabIndex={selected ? 0 : -1}
      aria-selected={selected}
      data-id={r.id}
      className={`awr-row away-summary-row${selected ? ' on' : ''}`}
      title={[subject.title, project].filter(Boolean).join(' · ')}
      onClick={onPick}
      onKeyDown={(e) => {
        if (e.key === ' ') {
          e.preventDefault()
          onPick()
        }
      }}
    >
      <Thumb r={r} kind={subject.kind} />
      <div className="awr-row-main">
        <div className="awr-row-title away-summary-question">{r.question}</div>
        {/* Changed by you, and how it reached the job (OWN-14). */}
        <ChangedTags r={r} />
      </div>
      <div className="awr-row-meta">
        <Badges r={r} compact />
        <span className="awr-row-time">{whenText(r.auto.at)}</span>
      </div>
      <span className="awr-row-go" aria-hidden="true">
        <Icon name="chevron" />
      </span>
    </div>
  )
}

const KIND_ICON: Record<SubjectKind, IconName> = { picture: 'image', file: 'file', asset: 'cube', project: 'folder', task: 'task', tab: 'file' }

// A question about an Evani.App tab: a small drawn picture of a tab (its bar and two buttons), not a folder icon.
function TabPreview() {
  return (
    <span className="awr-thumb awr-tab-preview" aria-hidden="true" data-test="away-tab-preview">
      <span className="awr-tabp-bar">
        <span />
        <span />
      </span>
      <span className="awr-tabp-body">
        <span className="awr-tabp-btn">Undo</span>
        <span className="awr-tabp-btn on">Send</span>
      </span>
    </span>
  )
}

// The picture the record links (a file the card names), else an icon for what it is about.
function Thumb({ r, kind, big }: { r: Decided; kind: SubjectKind; big?: boolean }) {
  const pic = pictureOf(r)
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    if (pic && isInlineImage(pic.path))
      assetBase()
        .then((base) => live && setSrc(fileUrl(base, r.projectId, pic.path)))
        .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [pic?.path, r.projectId])
  if (pic && src && !failed)
    return (
      <span className={`awr-thumb${big ? ' big' : ''}`}>
        <img src={src} alt={big ? pic.name : ''} loading="lazy" onError={() => setFailed(true)} />
      </span>
    )
  // A question about one of Evani.App's tabs: a small picture of a tab.
  if (!pic && kind === 'tab' && !big) return <TabPreview />
  // No picture: an icon for what it is about; a high-risk question nobody approved gets the shield.
  const icon: IconName = pic && failed ? 'image' : r.auto.risk === 'high' && (kind === 'task' || kind === 'project') ? 'shield' : KIND_ICON[kind]
  return (
    <span className={`awr-thumb icon${big ? ' big' : ''}`} aria-hidden={!big}>
      <Icon name={icon} />
      {big && pic && failed && <span className="small muted">The picture couldn’t be shown here</span>}
    </span>
  )
}

// ---- The chosen decision ----

// One of the cards across the top of the detail (Context, What changed, Related item).
function Fact({ title, icon, children, test, className = '' }: { title: string; icon: IconName; children: ReactNode; test?: string; className?: string }) {
  return (
    <section className={`awr-fact ${className}`} data-test={test}>
      <h4>
        <Icon name={icon} />
        {title}
      </h4>
      <div className="awr-fact-body">{children}</div>
    </section>
  )
}

// nav: the stepper ("Decision N of M", its badges, Show in chat), drawn by the window and kept above the cards.
function Detail({ r, project, nav, onShowInChat }: { r: Decided; project: string; nav: ReactNode; onShowInChat(id: string): void }) {
  const a = r.auto
  const subject = subjectOf(r, project)
  const origin = originOf(r)
  const outcome = outcomeOf(r)
  const who = askedBy(r)
  const risk = riskLine(r)
  const context = contextOf(r, project)
  const asked = askedCardOf(r)
  const hasFiles = !!r.outputs?.files.length
  const pic = pictureOf(r)
  const related = relatedOf(r)
  const thread = r.thread.trim()
  const facts = useRef<HTMLDivElement>(null)
  const where = [project || 'This project', thread && !/^orchestrator$/i.test(thread) ? thread : ''].filter(Boolean).join(' · ')

  return (
    <article className="awr-detail" data-test="away-detail" aria-label={r.question}>
      {nav}
      <div className="awr-scroll" data-test="away-scroll">
        <header className="awr-d-head">
          <span className="awr-d-icon" aria-hidden="true" title={subject.from}>
            <Icon name={KIND_ICON[subject.kind]} />
          </span>
          <h3 className="awr-d-title">{r.question}</h3>
        </header>
        {/* Compact windows put the question and the answer first: this says what is further down, and goes there. */}
        <button type="button" className="text-button awr-more" data-test="away-more" title={`Asked by ${who} · ${where}`} onClick={() => facts.current?.scrollIntoView?.({ block: 'start' })}>
          Context, what changed and options below ↓
        </button>

        {/* Context | What changed | Related item: a card the record has nothing for is left out, the others fill the row. */}
        <div className="awr-facts" ref={facts}>
          <Fact title="Context" icon="target" test="away-context" className="awr-fact-context">
            {/* ASK-20: which job asked, the situation, and what each option meant; never the wait (that is "Why I decided this"). */}
            <p className="awr-job" data-test="away-job" title={`${context.job} · ${context.jobFrom}`}>
              <span className="muted">Job:</span> <strong>{context.job}</strong>
            </p>
            {context.lines.map((line, i) => (
              <p key={i} className="awr-context-line" data-test="away-where" title={i === 0 ? `Asked by ${who} · ${where}` : undefined}>
                {line}
              </p>
            ))}
          </Fact>
          <Fact title="What changed" icon="flow" test="away-outcome">
            <p>
              <strong>{risk.level}.</strong> {risk.why}
            </p>
            {outcome.lines.map((l, i) => (
              <p key={i} className={`awr-out ${l.tone}`} title={outcome.unknown}>
                {l.text}
              </p>
            ))}
            {/* Nothing recorded after the decision: said plainly. (With something recorded, it is those lines' tooltip.) */}
            {!outcome.known && (
              <p className="muted small" data-test="away-no-record">
                {outcome.unknown}
              </p>
            )}
          </Fact>
          {(pic || hasFiles || r.commons) && (
            <Fact title="Related item" icon="cube" test="away-related" className="awr-fact-related">
              {/* As the mock-up: the picture, what it is, its round and its file, and a button that opens it. */}
              <div className="awr-related">
                {pic && <Thumb r={r} kind={subject.kind} big />}
                <div className="awr-related-text">
                  <strong className="awr-related-title" data-test="away-related-title">
                    {related.title}
                  </strong>
                  {r.commons && (
                    <div className="muted small">
                      Evani.commons item · {evaniStyleName(r.commons.style)} · {r.commons.files} file{r.commons.files === 1 ? '' : 's'}
                    </div>
                  )}
                  {related.round && (
                    <div className="small awr-related-line" data-test="away-related-round">
                      <span className="muted">Round:</span> {related.round}
                    </div>
                  )}
                  {related.file && (
                    <div className="small awr-related-line" data-test="away-related-file" title={related.file.path}>
                      <span className="muted">File:</span> <span className="awr-related-name">{related.file.name}</span>
                    </div>
                  )}
                  {/* More than one file: the full list, with Open and Show in folder for each. */}
                  {hasFiles && r.outputs!.files.length > 1 && (
                    <CardFilesList askId={r.id} projectId={r.projectId} outputs={r.outputs!} title="Files it named" />
                  )}
                </div>
                {related.file && (
                  <button
                    type="button"
                    className="awr-related-open"
                    data-test="away-related-open"
                    title={`Open ${related.file.name}`}
                    aria-label={`Open ${related.file.name}`}
                    onClick={() => void api.cardFileOpen(r.projectId, related.file!.path).catch(() => {})}
                  >
                    <Icon name="external" />
                  </button>
                )}
              </div>
            </Fact>
          )}
        </div>

        {/* The question as it was asked, beside what was decided and why. */}
        <div className="awr-qd">
          <section className="awr-card awr-asked" data-test="away-question">
            <h4>
              <Icon name="question" />
              Your original question
            </h4>
            {/* The card as it was: its own wording (when it differs from the headline), why, if nobody answered, each choice. */}
            {asked.question && (
              <p className="awr-question" title={`Asked by ${who} in these words; the card showed it as “${r.question}”.`}>
                {asked.question}
              </p>
            )}
            {asked.reason && (
              <div className="awr-sub" data-test="away-why-asked">
                <h5>Why this was asked</h5>
                <p>{asked.reason}</p>
              </div>
            )}
            {asked.impact && (
              <div className="awr-sub" data-test="away-impact">
                <h5>If nobody answered</h5>
                <p>{asked.impact}</p>
              </div>
            )}
            {asked.options.length > 0 && (
              <div className="awr-sub" data-test="away-asked-options">
                <h5>The choices</h5>
                <ul className="awr-asked-options">
                  {asked.options.map((o, i) => (
                    <li key={i} className={o.chosen ? 'chosen' : ''}>
                      <span className="awr-asked-label">
                        {o.label}
                        {o.recommended && <span className="awr-opt-tag rec">recommended</span>}
                      </span>
                      {o.effect && <span className="awr-asked-effect">{o.effect}</span>}
                    </li>
                  ))}
                </ul>
                {asked.recommendedWhy && (
                  <p className="small" data-test="away-rec-why">
                    <span className="muted">Recommended because:</span> {asked.recommendedWhy}
                  </p>
                )}
              </div>
            )}
          </section>
          <section className={`awr-card awr-decision${a.action === 'reject' ? ' safe' : ''}`} data-test="away-decision-made">
            <h4>
              <span className="awr-done-mark" aria-hidden="true">
                <Icon name="check" />
              </span>
              What I decided
              <span className="awr-origin" data-origin={origin.kind}>
                <span className="awr-origin-label" title={origin.detail}>
                  {origin.label}
                </span>
              </span>
            </h4>
            <p className="awr-decision-text">{decisionText(a)}</p>
            <div className="awr-sub" data-test="away-why-decided">
              <h5>Why I decided this</h5>
              <p title={reasonText(a)}>{decisionReason(r)}</p>
              {/* EVANI AI's own line says how sure she was; the other kinds' detail repeats the reason (it is the label's tooltip). */}
              {origin.kind === 'assistant' && <p className="muted small">{origin.detail}</p>}
            </div>
            {a.ceo && (
              <div className="awr-sub small" data-test="away-ceo">
                <h5>CEO mode record</h5>
                <p>
                  <span className="muted">Risk class:</span> {a.ceo.risk} · <span className="muted">Undo:</span> {a.ceo.undo}
                </p>
                <p className="muted awr-ceo-facts" title={a.ceo.facts.join(' · ')}>
                  What the check saw: {a.ceo.facts.join('; ')}
                </p>
              </div>
            )}
            {a.lesson && (
              <div className="awr-lesson small" data-test="away-lesson-detail">
                The lesson: {a.lesson.answer ? `“${a.lesson.answer}”` : a.lesson.action === 'safe' ? 'give the safe answer' : 'go ahead'} for{' '}
                {a.lesson.about}, in {a.lesson.where}.
              </div>
            )}
          </section>
        </div>
        {/* Compact windows show the options here, with the cards; roomy ones show them beside the actions below. */}
        {optionMarks(r).options.length > 0 && (
          <section className="awr-card awr-opts-compact" data-test="away-options-card">
            <h4>
              <Icon name="question" />
              Your options <span className="awr-n">(at the time)</span>
            </h4>
            <OptionsList r={r} test="away-options-compact" />
          </section>
        )}
      </div>

      <Actions r={r} project={project} onShowInChat={onShowInChat} />
    </article>
  )
}

// ---- Your options at the time, and what you can do now: the same calls as before ----

// The question's options, which was chosen and which were recommended, as the record holds them.
function optionMarks(r: Decided): { options: string[]; chosen: Set<number>; recommended: Set<number> } {
  const options = r.options ?? r.original.options ?? []
  const chosen = new Set<number>(r.answerOptions ?? [])
  options.forEach((o, i) => {
    if (r.auto.option && (o === r.auto.option || r.original.options?.[i] === r.auto.option)) chosen.add(i)
  })
  return { options, chosen, recommended: new Set<number>(r.recommendedList ?? (r.recommended !== undefined ? [r.recommended] : [])) }
}

function OptionsList({ r, test }: { r: Decided; test: string }) {
  const who = askedBy(r)
  const { options, chosen, recommended } = optionMarks(r)
  return (
    <ul className="awr-options" aria-label="Your options at the time" data-test={test}>
      {options.map((o, i) => (
        <li
          key={i}
          className={chosen.has(i) ? 'chosen' : ''}
          title={[chosen.has(i) ? 'The one that was chosen' : 'Not chosen', recommended.has(i) ? `recommended by ${who}` : ''].filter(Boolean).join(', ')}
        >
          {chosen.has(i) && (
            <span className="awr-opt-mark" role="img" aria-label="Chosen">
              <Icon name="check" />
            </span>
          )}
          <span className="awr-opt-text">{o}</span>
          {recommended.has(i) && <span className="awr-opt-tag rec">recommended</span>}
        </li>
      ))}
    </ul>
  )
}

// A changed decision's two tags (OWN-14): "Changed by you", and how the new answer reached the job.
function ChangedTags({ r }: { r: Decided }) {
  const o = r.auto.override
  if (!o) return null
  const line = recallLine(o, askedBy(r))
  return (
    <span className="awr-changed-tags" data-test="away-changed-tags">
      <span className="awr-badge changed" title={`Your new answer: “${o.answer}”`}>
        {CHANGED_BY_YOU}
      </span>
      <span className={`awr-badge how${o.waiting ? ' waiting' : ''}`} data-how={o.waiting ? 'waiting' : o.how} title={line}>
        {recallTag(o)}
      </span>
    </span>
  )
}

function Actions({ r, project, onShowInChat }: { r: Decided; project: string; onShowInChat(id: string): void }) {
  const a = r.auto
  const who = askedBy(r)
  const teachOpen = useTeachOpen(r.id)
  const [answering, setAnswering] = useState(false)
  const [text, setText] = useState('')
  // The original choice picked as the new answer (its place), or none: your own instruction alone.
  const [pick, setPick] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pics = useImageAttach()
  const undo = undoAvailability(r)
  const answer = answerAvailability(r)
  const teach = teachAvailability(r)
  const { options } = optionMarks(r)
  const choices = recallChoices(r)
  // A form open (your own answer, what you would have done): the whole decision becomes one scrolling page, so the
  // cards above stay readable, and the form is brought into view.
  const formOpen = answering || teachOpen
  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    if (formOpen) section.current?.scrollIntoView?.({ block: 'end' })
  }, [formOpen])
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  // Something to send: another of the original choices, your own instruction, or both.
  const canSend = (pick !== null || !!text.trim()) && !pics.adding
  const send = async () => {
    if (!canSend) return
    const input = { ...(pick !== null ? { option: pick } : {}), ...(text.trim() ? { text: text.trim() } : {}) }
    if (await run(() => api.awayRecall(r.id, input, pics.payload()))) {
      setAnswering(false)
      setText('')
      setPick(null)
      pics.clear()
    }
  }
  // Each action that isn't offered says why, in plain words (never a button that does nothing).
  const reasons: string[] = []
  if (!answer.can && answer.why && !a.override) reasons.push(answer.why)
  if (!undo.can && undo.why && !a.followUp && !a.override && !stillWaiting(r)) reasons.push(undo.why)
  if (!teach.can && teach.why) reasons.push(teach.why)
  const canTeach = teach.can && !teachOpen

  return (
    <section ref={section} className="awr-card awr-actions" data-test="away-actions" data-form={formOpen ? 'open' : undefined} aria-label="Your options, and what you can do now">
      <div className="awr-act-row">
        {(options.length > 0 || canTeach) && (
          <div className="awr-act-group awr-act-then">
            <h4>
              <Icon name="question" />
              {options.length > 0 ? (
                <>
                  Your options <span className="awr-n">(at the time)</span>
                </>
              ) : (
                'Was it the right call?'
              )}
            </h4>
            <div className="awr-act-line">
              {options.length > 0 && <OptionsList r={r} test="away-options" />}
              {canTeach && (
                <div className="awr-buttons awr-teach-buttons">
                  <button
                    type="button"
                    data-test="away-right"
                    disabled={busy}
                    title="It did what you would have done"
                    onClick={() => void run(() => api.awayFeedback(r.id, { verdict: 'right' }))}
                  >
                    Right call
                  </button>
                  <button
                    type="button"
                    data-test="away-different"
                    title="Say what you would have done, so Evani.App can do that next time"
                    onClick={() => setTeachOpen(r.id, true)}
                  >
                    I’d have done it differently
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
        {(undo.can || answer.can || stillWaiting(r)) && (
        <div className="awr-act-group awr-act-now">
          <h4>
            <Icon name="arrow" />
            What you can do now
          </h4>
          <div className="awr-buttons">
            {undo.can && !answering && (
              <button
                type="button"
                data-test="away-undo"
                disabled={busy}
                title="Ask whoever asked to undo it (a revert; nothing is deleted)"
                onClick={() => void run(() => api.awayFollowUp(r.id, a.undo!, []))}
              >
                Undo
              </button>
            )}
            {answer.can && !answering && (
              <button
                type="button"
                className="primary"
                data-test="away-recall"
                disabled={busy}
                title={`Send a new answer to ${who}: it changes course if it is still working, and starts again if it has finished`}
                onClick={() => setAnswering(true)}
              >
                {RECALL_BUTTON}
              </button>
            )}
            {/* Still open: its card in the chat is where it is answered. */}
            {stillWaiting(r) && (
              <button type="button" className="primary" data-test="away-answer-in-chat" title="Close this and show its card in the chat, to answer it there" onClick={() => onShowInChat(r.id)}>
                Answer it in chat
              </button>
            )}
          </div>
        </div>
        )}
      </div>
      {a.followUp && (
        <p className="small awr-answered">
          <strong>You answered later:</strong> {a.followUp.text}
        </p>
      )}
      {/* Changed by you (OWN-14): the new answer, when, and how it reached the job. What was decided stays above. */}
      {a.override && (
        <div className="small awr-answered awr-changed" data-test="away-changed">
          <ChangedTags r={r} />
          <span className="awr-changed-text">
            <strong>Your new answer:</strong> {a.override.answer} <span className="muted">· {whenText(a.override.at)}</span>
          </span>
        </div>
      )}
      {answering && (
        <form
          className="ask-card-answer awr-answer awr-recall"
          data-test="away-recall-form"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <div className="awr-recall-title">Your new answer</div>
          {choices.length > 0 && (
            <div className="awr-recall-choices" role="radiogroup" aria-label="Pick another of the original choices" data-test="away-recall-choices">
              {choices.map((c) => (
                <label
                  key={c.index}
                  className={`awr-recall-choice${pick === c.index ? ' on' : ''}${c.chosen ? ' was' : ''}`}
                  title={c.chosen ? 'The answer it already got' : undefined}
                >
                  <input
                    type="radio"
                    name={`recall-${r.id}`}
                    checked={pick === c.index}
                    disabled={c.chosen}
                    // A click on the picked one takes the pick back (your own instruction alone).
                    onClick={() => pick === c.index && setPick(null)}
                    onChange={() => setPick(c.index)}
                  />
                  <span className="awr-recall-label">{c.label}</span>
                  {c.chosen && <span className="awr-opt-tag">the answer it got</span>}
                </label>
              ))}
            </div>
          )}
          <ImageBox attach={pics}>
            <Dictate projectId={r.projectId}>
              <textarea
                data-slash={r.projectId}
                rows={choices.length ? 2 : 3}
                autoFocus={!choices.length}
                value={text}
                aria-label="Your own instruction"
                placeholder={choices.length ? (pick !== null ? 'Add your own words to it (optional)' : 'Or write your own instruction') : `Write your own instruction; it goes to ${who}`}
                onPaste={pics.onPaste}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send()
                  }
                }}
              />
            </Dictate>
          </ImageBox>
          <p className="small muted awr-recall-note" data-test="away-recall-note">
            This goes to {who}. If it is still working it changes course; if it has finished it starts again with your new answer. Nothing is undone by itself, and
            it still asks before anything that needs your approval.
          </p>
          <div className="row">
            <ImagePickButton attach={pics} />
            <span className="spacer" />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAnswering(false)
                setPick(null)
              }}
            >
              Cancel
            </button>
            <button type="submit" className="primary" data-test="away-recall-send" disabled={busy || !canSend}>
              {busy ? 'Sending…' : 'Send new answer'}
            </button>
          </div>
        </form>
      )}
      {reasons.length > 0 && (
        <ul className="awr-reasons small muted" data-test="away-unavailable">
          {reasons.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {error && <div className="error-line">{error}</div>}
      {sourceOf(r) !== 'permission' && <AwayTeach r={r} project={project || 'this project'} />}
    </section>
  )
}

// ---- The header's picture: a laptop with a ticked list and a cup (decoration only; it takes the theme's colours) ----

function HeadArt() {
  // As the mock-up's: a shaded laptop with a checklist and a cup, on a soft hill, in the app's accent colours.
  const stop = (offset: string, color: string, opacity = 1) => <stop offset={offset} style={{ stopColor: color, stopOpacity: opacity }} />
  return (
    <svg className="awr-art" viewBox="0 0 200 96" width="200" height="96" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="awr-art-hill" x1="0" y1="0" x2="0" y2="1">
          {stop('0', 'var(--accent)', 0.26)}
          {stop('1', 'var(--accent)', 0.04)}
        </linearGradient>
        <linearGradient id="awr-art-body" x1="0" y1="0" x2="1" y2="1">
          {stop('0', 'color-mix(in srgb, var(--accent) 70%, white)')}
          {stop('0.55', 'var(--accent)')}
          {stop('1', 'color-mix(in srgb, var(--accent) 62%, black)')}
        </linearGradient>
        <linearGradient id="awr-art-glass" x1="0" y1="0" x2="1" y2="1">
          {stop('0', 'var(--awr-card)')}
          {stop('1', 'color-mix(in srgb, var(--accent) 12%, var(--awr-card))')}
        </linearGradient>
        <linearGradient id="awr-art-base" x1="0" y1="0" x2="0" y2="1">
          {stop('0', 'color-mix(in srgb, var(--accent) 80%, white)')}
          {stop('1', 'color-mix(in srgb, var(--accent) 58%, black)')}
        </linearGradient>
        <linearGradient id="awr-art-cupg" x1="0" y1="0" x2="1" y2="0">
          {stop('0', 'color-mix(in srgb, var(--accent) 45%, white)')}
          {stop('0.6', 'var(--accent)')}
          {stop('1', 'color-mix(in srgb, var(--accent) 65%, black)')}
        </linearGradient>
      </defs>
      <path d="M8 90c6-26 30-40 62-40 22 0 36-12 62-12 30 0 52 18 62 52z" fill="url(#awr-art-hill)" />
      <ellipse cx="98" cy="86" rx="58" ry="4" className="awr-art-shadow" />
      <g className="awr-art-line" strokeWidth="3" strokeLinecap="round">
        <path d="M40 10l6 8M28 25l9 3M32 43l8-3" />
      </g>
      <path d="M60 10h76a7 7 0 0 1 7 7v53H53V17a7 7 0 0 1 7-7z" fill="url(#awr-art-body)" />
      <rect x="59" y="16" width="78" height="50" rx="3" fill="url(#awr-art-glass)" />
      <path d="M59 16h78v8H59z" className="awr-art-glare" />
      <g strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" className="awr-art-tick">
        <path d="M70 31l4 4 7-8M70 50l4 4 7-8" />
        <path d="M90 31h34M90 50h26" className="awr-art-rule" />
      </g>
      <path d="M42 70h112l-5 11a5 5 0 0 1-4.6 3H51.6a5 5 0 0 1-4.6-3z" fill="url(#awr-art-base)" />
      <path d="M44 70h108" strokeWidth="1.5" className="awr-art-shine" />
      <path d="M181 59h3a8 8 0 0 1 0 16h-3" strokeWidth="4" strokeLinecap="round" className="awr-art-handle" />
      <path d="M158 52h24v24a9 9 0 0 1-9 9h-6a9 9 0 0 1-9-9z" fill="url(#awr-art-cupg)" />
      <path d="M162 56v18" strokeWidth="2.5" strokeLinecap="round" className="awr-art-shine" />
    </svg>
  )
}

// ---- Icons (inline, take the text colour) ----

type IconName =
  | 'bell'
  | 'check'
  | 'book'
  | 'warn'
  | 'question'
  | 'clock'
  | 'search'
  | 'image'
  | 'file'
  | 'cube'
  | 'folder'
  | 'task'
  | 'info'
  | 'flow'
  | 'arrow'
  | 'target'
  | 'chevron'
  | 'shield'
  | 'external'

const PATHS: Record<IconName, string> = {
  bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
  check: 'M20 6 9 17l-5-5',
  book: 'M2 4h7a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H2zM22 4h-7a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h8z',
  warn: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  question: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 6v6l4 2',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.3-4.3',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3M21 15l-5-5L5 21',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
  cube: 'M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7zM3.3 7 12 12l8.7-5M12 22V12',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  task: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 16v-4M12 8h.01',
  flow: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  arrow: 'M15 14l5-5-5-5M20 9H9a5 5 0 0 0-5 5v6',
  target: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 6a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  chevron: 'M9 6l6 6-6 6',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'
}

function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="awr-icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
