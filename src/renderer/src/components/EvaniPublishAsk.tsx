// The card for Claude's evani_publish / evani_publish_version tools: Claude wants to put a
// folder of this project in the Evani library. It says what would go out (title, who can see
// it, licence, files, account) and waits for your click: Publish or Not now. Only this click
// uploads, and only the files it showed (src/main/evaniToolsCore.ts). Plain text only.
// It shows the one kind (picked by what it does, confirmed from the files) and why, the
// parts it is built from with their roles ("Ocean Engine — the water"), and
// any warnings that would keep the item unlisted; blocked uploads never get a card.

import { useEffect, useState } from 'react'
import { askNote, recommendationOf, type AskRequest } from '../../../shared/askUser'
import { EVANI_NOT_READY_LINE, EVANI_PUBLISH_OPTIONS, evaniBranchLine, evaniGameBuildLines, evaniKindTitle, evaniSizeText, type EvaniPublishCard } from '../../../shared/evaniPlatform'
import { includeLine, useLine, type IncludeEntry } from '../../../../platform/protocol/uploadRules'
import { ORIGIN_QUESTION, originWords, RIGHTS_LINE } from '../../../../platform/protocol/origin'
import { answerAsk } from '../askStore'
import { api, errorText } from '../util'
import { previewButtonTitle, type EvaniPreviewInfo } from '../../../shared/evaniPreview'
import { openInProjectBrowser } from './CardLinks'
import CardComment from './CardComment'
import { CardDismissSlot } from './CardDismissSlot'

// The card's Preview: a demo page opens in the Browser tab (from a local address; nothing is uploaded);
// without one, the preview picture and README show in the card itself; with neither, it says so.
function usePreview(r: AskRequest, pending: boolean) {
  const kind = r.evani?.preview?.kind ?? 'none'
  const [info, setInfo] = useState<EvaniPreviewInfo | null>(null)
  const [state, setState] = useState<'idle' | 'starting' | 'failed' | 'opened'>('idle')
  const [shown, setShown] = useState(true)
  // No page: load the picture and README as the card shows.
  useEffect(() => {
    if (!pending || kind !== 'files') return
    let live = true
    api
      .evaniPreview(r.id)
      .then((i) => live && setInfo(i))
      .catch(() => live && setInfo({ kind: 'none' }))
    return () => {
      live = false
    }
  }, [r.id, pending, kind])
  const openPage = async () => {
    setState('starting')
    try {
      const i = await api.evaniPreview(r.id)
      setInfo(i)
      if (!i.url) return setState('failed')
      setState('opened')
      await openInProjectBrowser(r.projectId, i.url)
    } catch {
      setState('failed')
    }
  }
  return { kind, info, state, shown, setShown, openPage }
}

// A biome is always shown working: its playable demo in a web page, or its video when it needs installing.
function biomeShowcase(c: EvaniPublishCard): string {
  if (c.demo) return `Its playable demo (${c.demo}), played on its page`
  if (c.video) return `Its video (${c.video})`
  return c.runs === 'install' ? 'A video of it running (not found yet)' : 'A playable demo page (not found yet)'
}

type Preview = ReturnType<typeof usePreview>
const hasFiles = (pv: Preview) => pv.kind === 'files' && !(pv.info && pv.info.kind === 'none')

// Preview, before Publish: only when there is something to look at (never a dead button).
function PreviewButton({ card, pv }: { card: EvaniPublishCard; pv: Preview }) {
  const p = card.preview
  if (!p || (p.kind !== 'web' && !hasFiles(pv)) || p.kind === 'none') return null
  if (p.kind === 'web') {
    return (
      <button type="button" className="evani-preview-button" disabled={pv.state === 'starting'} title={previewButtonTitle(p)} onClick={() => void pv.openPage()}>
        {pv.state === 'starting' ? 'Starting…' : pv.state === 'failed' ? 'Couldn’t start. Try again' : 'Preview'}
      </button>
    )
  }
  return (
    <button type="button" className="evani-preview-button" title={previewButtonTitle(p)} onClick={() => pv.setShown(!pv.shown)}>
      {pv.shown ? 'Hide preview' : 'Preview'}
    </button>
  )
}

// What Preview shows: where a page opened, or the picture and README here, or plainly that there is nothing.
function PreviewPanel({ card, pv }: { card: EvaniPublishCard; pv: Preview }) {
  const p = card.preview
  const where = card.folder === '.' ? 'the project folder' : card.folder
  if (!p || p.kind === 'none' || (p.kind === 'files' && pv.info?.kind === 'none')) {
    return (
      <div className="evani-preview muted small">
        <span className="evani-preview-head">Preview</span>
        Nothing to preview here: it has no demo page, preview picture or README. Look at the files in {where} (the Files tab) before you decide.
      </div>
    )
  }
  if (p.kind === 'web') {
    return (
      <div className="evani-preview muted small">
        <span className="evani-preview-head">Preview</span>
        {pv.state === 'opened' && pv.info?.url
          ? 'Opened in the Browser tab, from this computer only. Nothing is uploaded by looking.'
          : pv.state === 'failed'
            ? pv.info?.error || 'The preview didn’t start. Try again.'
            : 'This has a demo page. Preview opens it in the Browser tab, from this computer only. Nothing is uploaded by looking.'}
      </div>
    )
  }
  if (!pv.shown) return null
  return (
    <div className="evani-preview">
      <span className="evani-preview-head">Preview</span>
      {!pv.info && <span className="muted small">Loading the preview…</span>}
      {pv.info?.imageUrl && <img className="evani-preview-image" src={pv.info.imageUrl} alt={`Preview picture of ${card.title}`} />}
      {pv.info?.readme && (
        <pre className="evani-preview-readme">
          {pv.info.readme}
          {pv.info.readmeMore ? ' …' : ''}
        </pre>
      )}
      <span className="muted small">No web page to open, so this is its preview picture and README. Nothing is uploaded by looking.</span>
    </div>
  )
}

export default function EvaniPublishAsk({ r, projectName, flash, cardRef, readOnly = false }: { r: AskRequest; projectName: string; flash: boolean; cardRef: React.Ref<HTMLDivElement>; readOnly?: boolean }) {
  const card = r.evani!
  const pending = r.state === 'pending'
  const pv = usePreview(r, pending)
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
  // Raised by the Evani.dev tab's Publish button: the game build's lines; a build that isn't ready has no Publish.
  const build = card.build
  const blocked = !!build?.blocked
  const published = !blocked && r.state === 'answered' && r.answer === EVANI_PUBLISH_OPTIONS[0]
  const state = pending ? '' : published ? 'Publishing' : blocked ? 'Closed' : 'Not published'
  const more = card.files - card.list.length
  // The suggested choice (src/shared/cardSuggest.ts): Publish only when the card shows it is ready
  // and your own; a mark and a reason, nothing is picked.
  const rec = recommendationOf(r)
  return (
    <div ref={cardRef} data-ask={r.id} className={`ask-card publish evani-publish ${r.state}${flash ? ' flash' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon" aria-hidden>
          ↑
        </span>
        <span className="ask-card-who" title="The project and thread asking">
          {projectName ? `${projectName} · ` : ''}
          {build ? 'From the Evani.dev tab’s Publish button' : `${r.thread} wants to publish to the Evani library`}
        </span>
        {!pending && <span className="ask-card-state">{state}</span>}
      </div>
      <div className="ask-card-question">{r.question}</div>
      <div className="publish-body">
        {(card.tagline || card.description) && <div className="publish-subtitle">{card.tagline || card.description}</div>}
        <dl className="publish-facts">
          <dt>Goes to</dt>
          <dd>The Evani library, as @{card.handle}</dd>
          <dt>Who can see it</dt>
          <dd>{card.visibility === 'private' ? 'Only you (private)' : 'Anyone (public)'}</dd>
          <dt>Licence</dt>
          <dd>
            {card.licence.name}
            {card.licenceWas ? ` (was ${card.licenceWas}: everything on Evani is now open for anyone to use)` : ''}
          </dd>
          <dt title={ORIGIN_QUESTION}>Whose work</dt>
          <dd className="evani-origin">{originWords(card.origin ?? { type: 'own' })}</dd>
          <dt>Kind</dt>
          <dd className="evani-kind">
            {evaniKindTitle(card.kind, card.assetType, card.form)}
            {card.kindBecause ? <span className="muted"> — because {card.kindBecause}</span> : null}
            {card.kindReason ? <div className="muted">The agent’s reason: {card.kindReason}</div> : null}
          </dd>
          {card.kind === 'biome' && (card.demo || card.video || card.runs) && (
            <>
              <dt>Shown by</dt>
              <dd className="evani-showcase">{biomeShowcase(card)}</dd>
            </>
          )}
          <dt>What</dt>
          <dd>
            {build && !card.files
              ? evaniSizeText(card.bytes)
              : build && !blocked
                ? `${card.files} file${card.files === 1 ? '' : 's'}, ${evaniSizeText(card.bytes)}, in the publish folder`
                : `${card.files} file${card.files === 1 ? '' : 's'} (${evaniSizeText(card.bytes)})`}
            {card.itemId ? `, as version ${card.version ?? 'next'}` : ''}
          </dd>
          {card.branch?.of && (
            <>
              <dt>Branch</dt>
              <dd className="evani-branch">
                {evaniBranchLine(card.branch)}
                {card.branch.kept ? <span className="muted"> (kept from the item)</span> : null}
              </dd>
            </>
          )}
          {card.tags && card.tags.length > 0 && (
            <>
              <dt>Tags</dt>
              <dd>{card.tags.join(', ')}</dd>
            </>
          )}
          {card.kind === 'biome' && card.includes && card.includes.length > 0 && (
            <>
              <dt>Included</dt>
              <dd className="evani-uses">
                {card.includes.map((e, i) => (
                  <div key={i}>{includeLine(e as IncludeEntry)}</div>
                ))}
              </dd>
            </>
          )}
          {card.uses && card.uses.length > 0 && (
            <>
              <dt>Uses</dt>
              <dd className="evani-uses">
                {card.uses.map((u, i) => (
                  <div key={i}>{typeof u === 'string' ? u : useLine(u)}</div>
                ))}
              </dd>
            </>
          )}
        </dl>
        {build && (
          <div className={`evani-build${blocked ? ' blocked' : ''}`} data-test="evani-build">
            <b>This build{build.title ? ` of ${build.title}` : ''}</b>
            <ul>
              {evaniGameBuildLines(build, card.version)
                .filter((l) => !(blocked && l.text === EVANI_NOT_READY_LINE)) // the card's headline already says it
                .map((l, i) => (
                <li key={i} className={l.tone}>
                  {l.text}
                  {l.fix && <div className="evani-build-fix">Fix: {l.fix}</div>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {card.warnings && card.warnings.length > 0 && (
          <div className="publish-hold">
            <b>It would stay unlisted until these are fixed:</b>
            <ul>
              {card.warnings.map((w, i) => (
                <li key={i}>
                  {w.message} <span className="muted">{w.fix}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {pending && !blocked && <PreviewPanel card={card} pv={pv} />}
        {!blocked && <div className="muted small">{RIGHTS_LINE}</div>}
      </div>
      <details className="ask-card-original evani-details">
        <summary>Details</summary>
        <div className="ask-card-context">From this project’s folder: {card.folder === '.' ? 'the whole project' : card.folder}</div>
        <div className="ask-card-context mono">{card.list.join('\n')}{more > 0 ? `\n… and ${more} more` : ''}</div>
        {card.skipped > 0 && <div className="ask-card-context">Left out: {card.skipped} (hidden folders, node_modules, .env files)</div>}
      </details>
      {pending ? (
        <div className="ask-card-options publish-options">
          {blocked ? (
            <button className={rec?.index === 1 ? 'recommended' : undefined} disabled={busy} onClick={() => void choose(1)} title="Nothing can be uploaded until the build is ready. Fix what it says, then press Publish in the Evani.dev tab again.">
              Close
              {rec?.index === 1 && <span className="rec-badge">Recommended</span>}
            </button>
          ) : (
            <>
              <PreviewButton card={card} pv={pv} />
              <button className={rec?.index === 0 ? 'primary recommended' : 'primary'} disabled={busy} onClick={() => void choose(0)}>
                {EVANI_PUBLISH_OPTIONS[0]}
                {rec?.index === 0 && <span className="rec-badge">Recommended</span>}
              </button>
              <button className={rec?.index === 1 ? 'recommended' : undefined} disabled={busy} onClick={() => void choose(1)}>
                {EVANI_PUBLISH_OPTIONS[1]}
                {rec?.index === 1 && <span className="rec-badge">Recommended</span>}
              </button>
            </>
          )}
          <span className="muted small ask-card-note">{blocked ? 'Nothing can be uploaded until the build is ready. Fix what it says, then press Publish in the Evani.dev tab again.' : askNote(r)}</span>
        </div>
      ) : null}
      {pending && rec?.why && (
        <div className="rec-why">
          <strong>Recommended:</strong> {rec.why}
        </div>
      )}
      {pending ? null : (
        <div className="ask-card-result muted small">
          {r.resolvedWhy || (published ? 'You chose Publish. The result shows here in the chat when it’s done.' : blocked ? 'Closed. Nothing was uploaded.' : 'You chose Not now. Nothing was uploaded.')}
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
      {/* A comment never publishes; "Send and decline" does what Not now does. */}
      {!readOnly && (
        <CardComment
          cardKey={`ask:${r.id}`}
          projectId={r.projectId}
          card={{ kind: 'Evani library publish', title: r.question, worker: r.thread }}
          decline={pending ? { label: blocked ? 'Send and close' : 'Send and not now', run: () => choose(1) } : undefined}
        />
      )}
    </div>
  )
}
