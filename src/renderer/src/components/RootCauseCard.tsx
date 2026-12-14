// "What we found and what we're doing about it": a problem request's 5 Whys report, posted by its worker
// (share_root_cause; src/shared/fiveWhys.ts, src/main/rootCauseCore.ts) and updated by it once the fix is
// checked. Easy to scan, in this order: the fault title, a status strip, the impact in one sentence, five
// numbered Why rows (a bold question, a short answer, the evidence closed behind "Evidence ▸"), the root
// cause in a box of its own, then the corrective action and the verification. A step the report does not
// give reads "Not yet established"; a reasoned step is tagged "Likely, not proven" and opens as "Reasoning ▸".
// Reports saved in the older shape (a plain numbered list, no Why questions) still render, under the same
// strip. Information only: no approve button, the work never waits for it. The comment box sends your words
// to that worker's thread as your own message (it takes them into account as it goes).

import type { ReactNode } from 'react'
import {
  NOT_ESTABLISHED,
  UNPROVEN_TAG,
  evidenceLines,
  hasWhyQuestions,
  isWhysReport,
  reachedAtWhy,
  rootCauseCommentText,
  rootCauseEvidenceText,
  rootCauseStatus,
  rootCauseStatusParts,
  whyRows,
  type RootCauseBranch,
  type RootCauseCard as Card,
  type WhyRow
} from '../../../shared/fiveWhys'
import { api } from '../util'
import CardComment from './CardComment'
import { onPhone } from '../onPhone'
import { PhoneWordsBox } from './PhoneCards'
import '../rootCause.css'
import { CardDismissSlot } from './CardDismissSlot'

// "Evidence ▸" (or "Reasoning ▸"): closed until it is opened.
function Closed({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <details className="rc-ev" data-testid={testId}>
      <summary>
        {label} <span className="rc-chev" aria-hidden="true">▸</span>
      </summary>
      {children}
    </details>
  )
}

function WhyItem({ row }: { row: WhyRow }) {
  if (!row.established) {
    return (
      <li className="rc-why empty" data-testid="root-cause-why" data-established="false">
        <span className="rc-n">{row.n}</span>
        <div>
          <span className="rc-lab">WHY {row.n} —</span> <span className="rc-q">{NOT_ESTABLISHED}</span>
        </div>
      </li>
    )
  }
  const hasBody = !!(row.evidence || row.reason)
  return (
    <li className="rc-why" data-testid="root-cause-why" data-established="true">
      <span className="rc-n">{row.n}</span>
      <div>
        <span className="rc-lab">WHY {row.n} —</span> <span className="rc-q">{row.question}</span>
        <p className="rc-a">{row.answer}</p>
        {(hasBody || row.unproven) && (
          <div className="rc-links">
            {hasBody && (
              <Closed label={row.unproven ? 'Reasoning' : 'Evidence'} testId="root-cause-evidence">
                {row.reason && <p className="rc-reason">{row.reason}</p>}
                {row.evidence && <pre title={row.evidence}>{row.evidence}</pre>}
              </Closed>
            )}
            {row.unproven && <span className="rc-tag" data-testid="root-cause-unproven">{UNPROVEN_TAG}</span>}
          </div>
        )}
      </div>
    </li>
  )
}

function Chain({ b }: { b: RootCauseBranch }) {
  const at = reachedAtWhy(b)
  return (
    <>
      <ol className="rc-whys">
        {whyRows(b).map((r) => (
          <WhyItem key={r.n} row={r} />
        ))}
      </ol>
      {at && <p className="rc-quiet" data-testid="root-cause-reached">The root cause was reached at Why {at}.</p>}
    </>
  )
}

function RootBox({ text }: { text: string }) {
  return (
    <div className="rc-call" data-testid="root-cause-root">
      <div className="rc-k">Root cause</div>
      <p>{text}</p>
    </div>
  )
}

export default function RootCauseCard({ card }: { card: Card }) {
  const whys = isWhysReport(card)
  const several = card.branches.length > 1
  const status = rootCauseStatus(card)
  const parts = rootCauseStatusParts(card)
  const heading = card.faultTitle || card.title
  const oldEvidence = whys ? '' : rootCauseEvidenceText(card)
  const details = [oldEvidence && `Evidence\n${oldEvidence}`, card.details].filter(Boolean).join('\n\n')
  const v = status.verification !== 'not-yet' ? card.verification : undefined
  return (
    <section className="root-cause" data-testid="root-cause-card" data-shape={whys ? 'whys' : 'old'} aria-label={heading}>
      <header className="rc-head">
        <CardDismissSlot />
        <span className="rc-badge">For your information</span>
        <h3 title={heading}>{heading}</h3>
        <span className="rc-from">From {card.worker}. The work carries on{card.replyNeeded ? '' : '; you don’t need to reply'}.</span>
      </header>
      <div className="rc-strip" role="group" aria-label="Status" data-testid="root-cause-status">
        {parts.map((p, i) => (
          <span key={p.text} className="rc-strip-part">
            {i > 0 && <span className="rc-dot" aria-hidden="true">·</span>}
            <span className={`rc-chip ${p.tone}`}>{p.text}</span>
          </span>
        ))}
      </div>
      {whys && card.impact ? (
        <p className="rc-impact" data-testid="root-cause-impact">{card.impact}</p>
      ) : (
        <div>
          <p className="rc-sub">The problem</p>
          <p className="rc-impact">{card.problem}</p>
        </div>
      )}
      {card.branches.map((b, i) => (
        <div className="rc-branch" key={i}>
          {several && <p className="rc-cause-label">Cause {i + 1} of {card.branches.length}</p>}
          {hasWhyQuestions(b) ? (
            <Chain b={b} />
          ) : (
            <div>
              <p className="rc-sub">Why it happens</p>
              <ol className="rc-old-list">
                {b.whys.map((w, j) => (
                  <li key={j}>
                    {w}
                    {b.proofs?.[j]?.basis === 'inferred' && <span className="rc-tag rc-tag-inline">{UNPROVEN_TAG}</span>}
                  </li>
                ))}
              </ol>
            </div>
          )}
          <RootBox text={b.root} />
        </div>
      ))}
      <div className="rc-fix" data-testid="root-cause-fix">
        <p className="rc-sub">{whys ? `Corrective action · ${card.fixApplied ? 'applied' : 'planned'}` : 'What we’re doing about it'}</p>
        <p>{card.fix}</p>
      </div>
      {whys &&
        (v ? (
          <div className={`rc-ver ${v.result}`} data-testid="root-cause-verification" data-result={v.result}>
            <div className="rc-k">{v.result === 'passed' ? '✓ Verified' : '✗ Check failed'}</div>
            <p>{v.summary}</p>
            <Closed label="Evidence" testId="root-cause-verification-evidence">
              <pre title={evidenceLines(v.evidence)}>{evidenceLines(v.evidence)}</pre>
            </Closed>
          </div>
        ) : (
          <div className="rc-ver none" data-testid="root-cause-verification" data-result="none">
            <div className="rc-k">Verification</div>
            <p>Not yet checked. This card updates when the fix has been checked.</p>
          </div>
        ))}
      {details && (
        <details className="rc-details">
          <summary>Details</summary>
          <pre>{details}</pre>
        </details>
      )}
      {onPhone() ? (
        <PhoneWordsBox
          label="Send comment"
          placeholder="Comment on what was found"
          sent="Comment sent to the worker"
          send={(words) => api.sendToThread(card.projectId, card.agentId, rootCauseCommentText(words), 'steer')}
        />
      ) : (
        <CardComment
          cardKey={`root-cause:${card.id}`}
          projectId={card.projectId}
          card={{ kind: '5 Whys', title: heading, worker: card.worker }}
          target={{
            send: (words, images) => api.sendToThread(card.projectId, card.agentId, rootCauseCommentText(words), 'steer', images, true),
            sent: 'Comment sent to the worker',
            note: 'Goes to the worker doing the fix (the orchestrator sees it too). The work keeps going.',
            title: 'Comment on what was found. The worker takes it into account as it goes; nothing stops or waits.'
          }}
        />
      )}
    </section>
  )
}
