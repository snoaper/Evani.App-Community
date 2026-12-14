// The card for Claude Code's Artifact tool: an agent wants to put a page on claude.ai
// (or add files to one, or delete them). It says what would be published and waits for
// your click: Publish or Don't publish. Only this click allows it (src/main/publishGateCore.ts).
// Everything shown is plain text: the page itself is never opened or run here.

import { useState } from 'react'
import { askNote, recommendationOf, type AskRequest } from '../../../shared/askUser'
import { formatBytes, PUBLISH_OPTIONS } from '../../../shared/publishGuard'
import { answerAsk } from '../askStore'
import { errorText } from '../util'
import CardComment from './CardComment'
import { CardDismissSlot } from './CardDismissSlot'

export default function PublishAsk({ r, projectName, flash, cardRef, readOnly = false }: { r: AskRequest; projectName: string; flash: boolean; cardRef: React.Ref<HTMLDivElement>; readOnly?: boolean }) {
  const card = r.publish!
  const pending = r.state === 'pending'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choose = async (option: number) => {
    setBusy(true)
    setError('')
    try {
      await answerAsk(r.id, { option })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const published = r.state === 'answered' && r.answer === PUBLISH_OPTIONS[0]
  // The suggested choice (src/shared/cardSuggest.ts): a mark and a reason; nothing is picked.
  const rec = recommendationOf(r)
  const state = pending ? '' : r.state === 'resolved' ? 'Not published' : published ? 'Published' : 'Not published'
  return (
    <div ref={cardRef} data-ask={r.id} className={`ask-card publish ${r.state}${flash ? ' flash' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon" aria-hidden>
          ↑
        </span>
        <span className="ask-card-who" title="The project and thread asking">
          {projectName ? `${projectName} · ` : ''}
          {r.thread} wants to publish
        </span>
        {!pending && <span className="ask-card-state">{state}</span>}
      </div>
      <div className="ask-card-question">{r.question}</div>
      <div className="publish-body">
        {card.subtitle && <div className="publish-subtitle">{card.subtitle}</div>}
        <dl className="publish-facts">
          <dt>Goes to</dt>
          <dd>claude.ai, under your account{card.updates ? ' (changes a page you already have there)' : ''}</dd>
          {card.file && !card.files && (
            <>
              <dt>File</dt>
              <dd className="mono">
                {card.file}
                {card.bytes !== undefined && <span className="muted"> · {formatBytes(card.bytes)}</span>}
              </dd>
            </>
          )}
          {card.files && (
            <>
              <dt>Files</dt>
              <dd className="mono">{card.files.join('\n')}</dd>
            </>
          )}
          {card.updates && (
            <>
              <dt>Changes</dt>
              <dd className="mono">{card.updates}</dd>
            </>
          )}
          {card.assetId && (
            <>
              <dt>Removes</dt>
              <dd className="mono">{card.assetId}</dd>
            </>
          )}
          {!!card.capabilities?.length && (
            <>
              <dt>Asks claude.ai for</dt>
              <dd>{card.capabilities.join(', ')}</dd>
            </>
          )}
          {card.pin && (
            <>
              <dt>Also</dt>
              <dd>Pins it to your claude.ai sidebar</dd>
            </>
          )}
          {card.force && (
            <>
              <dt>Warning</dt>
              <dd className="publish-warn">Overwrites a newer version someone else saved</dd>
            </>
          )}
        </dl>
        {card.excerpt && (
          <div className="publish-excerpt" title="The start of the page's own words">
            {card.excerpt}
          </div>
        )}
        {card.note && <div className="publish-note">{card.note}</div>}
      </div>
      {pending ? (
        <div className="ask-card-options publish-options">
          <button className={rec?.index === 0 ? 'primary recommended' : 'primary'} disabled={busy} onClick={() => void choose(0)}>
            {PUBLISH_OPTIONS[0]}
            {rec?.index === 0 && <span className="rec-badge">Recommended</span>}
          </button>
          <button className={rec?.index === 1 ? 'recommended' : undefined} disabled={busy} onClick={() => void choose(1)}>
            {PUBLISH_OPTIONS[1]}
            {rec?.index === 1 && <span className="rec-badge">Recommended</span>}
          </button>
          <span className="muted small ask-card-note">{askNote(r)}</span>
        </div>
      ) : null}
      {pending && rec?.why && (
        <div className="rec-why">
          <strong>Recommended:</strong> {rec.why}
        </div>
      )}
      {pending ? null : (
        <div className="ask-card-result muted small">{r.resolvedWhy || (published ? 'You chose Publish.' : r.state === 'answered' ? "You chose Don't publish. Nothing was sent." : 'Nothing was sent.')}</div>
      )}
      {error && <div className="error-line">{error}</div>}
      {/* A comment never publishes; "Send and decline" does what Don't publish does. */}
      {!readOnly && (
        <CardComment
          cardKey={`ask:${r.id}`}
          projectId={r.projectId}
          card={{ kind: 'Publish a page', title: r.question, worker: r.thread }}
          decline={pending ? { label: "Send and don't publish", run: () => choose(1) } : undefined}
        />
      )}
    </div>
  )
}
