// One Visual review in a helper's own chat (src/shared/reviewRounds.ts): the back and forth between the reviewer and the
// helper, in time order, inside its own box among the helper's other updates. Each reviewer step and helper reply is
// labelled with its round and time; the pictures each round used show under it as thumbnails that open full size, with
// their progress note (ThreadMedia.tsx, the same pictures as the helper's own). Reference photos the helper marked as the
// target sit in their own "Target (reference photo)" row above the renders (reviewPictureRows). Open while the review runs, folded once
// it has finished; a click opens or folds it.

import { useEffect, useState } from 'react'
import type { ThreadMediaShown } from '../../../shared/threadMedia'
import { REVIEW_STEP_WORDS, reviewBoxLine, reviewHead, reviewPictureRows, reviewShowsWhole, roundName, type ThreadTimelineItem } from '../../../shared/reviewRounds'
import ThreadReport from './ThreadReport'
import ThreadMedia from './ThreadMedia'

type Box = Extract<ThreadTimelineItem, { type: 'review' }>

interface Props {
  box: Box
  projectId: string
  projectPath: string
  transcriptKey?: string
  replyKey?: string
  mediaOf: (index: number) => ThreadMediaShown[] // a helper update's own pictures (ThreadView's groups)
  clock: (t: number) => string
}

// What the reviewer was asked, exactly as it was sent (plain text, its own lines), shortened until "Show all".
function Brief({ text }: { text: string }) {
  const [full, setFull] = useState(false)
  const long = text.length > 420 || text.split('\n').length > 7
  return (
    <div className="tv-review-text">
      <pre className={long && !full ? 'tv-review-brief clipped' : 'tv-review-brief'} data-test="thread-review-brief">
        {text}
      </pre>
      {long && (
        <button className="text-button" onClick={() => setFull((v) => !v)}>
          {full ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}

export default function ThreadReviewBox({ box, projectId, projectPath, transcriptKey, replyKey, mediaOf, clock }: Props) {
  const [open, setOpen] = useState(box.running)
  // It folds when the review finishes (and opens again if another round starts in it).
  useEffect(() => setOpen(box.running), [box.running])
  // The round the helper's updates belong to: the one of the review step before them.
  let round: { round: number; partial?: boolean } | null = null
  return (
    <section className={box.running ? 'tv-review running' : 'tv-review'} data-test="thread-review-box" data-running={box.running ? 'true' : 'false'} aria-label={reviewBoxLine(box)}>
      <button className="tv-review-head" aria-expanded={open} data-test="thread-review-toggle" onClick={() => setOpen((v) => !v)} title={open ? 'Fold this review' : 'Show the whole review'}>
        <span className="chevron" aria-hidden="true">{open ? '▾' : '›'}</span>
        <span className="tv-review-title" title={reviewBoxLine(box)} data-test="thread-review-title">{reviewBoxLine(box)}</span>
        <span className="tv-report-time">
          {clock(box.start)}
          {box.end ? `–${clock(box.end)}` : ''}
        </span>
      </button>
      {open && (
        <div className="tv-review-body">
          {box.rows.map((row) => {
            if (row.kind === 'review' && row.review) {
              round = row.review
              // Reference photos (the target) in their own row on top, the renders below; one plain row when there is none.
              const pictureRows = reviewPictureRows(row, box.rows)
              // A reviewer's upgrade brief is read whole (QQ-08); other steps keep their preview.
              const whole = reviewShowsWhole({ step: row.review.step, text: row.text })
              return (
                <article key={`r:${row.index}`} className={`tv-review-entry ${row.review.who} ${row.review.step}`} data-test="thread-review-entry" data-who={row.review.who} data-step={row.review.step}>
                  <div className="tv-section-head">
                    <span className={`tv-review-who ${row.review.who}`} data-test="thread-review-who">{reviewHead(row.review)}</span>
                    <span className="tv-review-step">{REVIEW_STEP_WORDS[row.review.step]}</span>
                    {row.time > 0 && <span className="tv-report-time">{clock(row.time)}</span>}
                  </div>
                  {row.text.trim() &&
                    (row.review.step === 'brief' ? (
                      <Brief text={row.text} />
                    ) : (
                      <div className={whole ? 'tv-review-text upgrade-brief' : 'tv-review-text'} data-test={whole ? 'thread-review-upgrade-brief' : undefined}>
                        <ThreadReport projectId={projectId} projectPath={projectPath} text={row.text} picturesBelow whole={whole} />
                      </div>
                    ))}
                  {pictureRows.map((pr) =>
                    pr.heading ? (
                      <div key={pr.kind} className={`tv-review-pictures ${pr.kind}`} data-test="thread-review-pictures" data-kind={pr.kind}>
                        <div className="tv-review-pictures-head" data-test="thread-review-pictures-head">
                          {pr.heading}
                        </div>
                        <ThreadMedia projectId={projectId} transcriptKey={transcriptKey} items={pr.pictures} where={pr.kind === 'target' ? 'review-target' : 'review'} />
                      </div>
                    ) : (
                      <ThreadMedia key={pr.kind} projectId={projectId} transcriptKey={transcriptKey} items={pr.pictures} where="review" />
                    )
                  )}
                </article>
              )
            }
            // The helper's own update while the review ran: its reply or fix.
            const r = round as { round: number; partial?: boolean } | null
            return (
              <article key={`m:${row.index}:${row.id}`} className="tv-review-entry helper update" data-test="thread-review-entry" data-who="helper" data-step="update">
                <div className="tv-section-head">
                  <span className="tv-review-who helper">{r ? `Helper · ${roundName(r)}` : 'Helper'}</span>
                  {row.time > 0 && <span className="tv-report-time">{clock(row.time)}</span>}
                </div>
                <ThreadReport projectId={projectId} projectPath={projectPath} text={row.text} truncated={row.partial} replyKey={replyKey} picturesBelow />
                <ThreadMedia projectId={projectId} transcriptKey={transcriptKey} items={mediaOf(row.index)} where="update" />
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
