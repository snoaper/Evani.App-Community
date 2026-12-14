// "Details for the builders", closed by default, under an open research card (PriorArtCard.tsx for picking an
// approach, ResearchInfoCard.tsx for research that was for information only): the verdict, the long recommendation
// and each find with its link, licence, rank reason, signals and what to borrow. `info`: research that was for
// information only (ORCH-34): no verdict pill and no Recommended badge, which would read like a choice to make.

import { LICENCE_LABEL, VERDICT_LABEL, type PriorArtCard as Card } from '../../../shared/research'
import { api } from '../util'
import { openInProjectBrowser } from './CardLinks'

export default function ResearchDetails({ card, phone, pickedIndex = -1, info = false }: { card: Card; phone: boolean; pickedIndex?: number; info?: boolean }) {
  const r = card.report
  return (
    <details className="pa-details">
      <summary>Details for the builders</summary>
      <div className="pa-details-body">
        <div className="row pa-details-verdict">
          {!info && (
            <span className={`pa-verdict ${r.verdict}`} title="The research worker's recommendation">
              {VERDICT_LABEL[r.verdict]}
            </span>
          )}
          {card.file && <span className="muted small">Saved in {card.file}</span>}
        </div>
        {r.recommendation && <div className="ask-card-summary pa-recommendation">{r.recommendation}</div>}
        {r.ranked && !info && <div className="muted small pa-ranked-note">Best first: the top pick is marked, and each one says why it sits where it does.</div>}
        <ol className="pa-findings">
          {r.findings.map((f, i) => {
            const lic = LICENCE_LABEL[f.licenceClass]
            // Reports from before ranking have no top pick or reasons: no badge, nothing extra.
            const top = !info && r.ranked && !!f.topPick
            return (
              <li key={i} className={`pa-finding${i === pickedIndex ? ' picked' : ''}${top ? ' top' : ''}`}>
                <div className="pa-title-row">
                  <a
                    href={f.url}
                    title={`Open ${f.url} in the Browser tab`}
                    {...(phone ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                    onClick={(e) => {
                      if (phone) return // a plain link in the phone's own browser
                      e.preventDefault()
                      void openInProjectBrowser(card.projectId, f.url)
                    }}
                  >
                    {f.title}
                  </a>
                  {!phone && (
                    <button type="button" className="text-button pa-external" title="Open in your own web browser" onClick={() => void api.browserOpenExternal(f.url)}>
                      ↗
                    </button>
                  )}
                  <span className={`pa-licence ${f.licenceClass}`} title={`${f.licence}: ${lic.title}`}>
                    {f.licence && f.licence.toLowerCase() !== 'unknown' ? `${f.licence} · ` : ''}
                    {lic.text}
                  </span>
                  {top && <span className="rec-badge pa-top">Recommended</span>}
                </div>
                {r.ranked && f.whyRank && (
                  <div className="rec-why pa-why">
                    <strong>{top ? 'Why it’s the top pick:' : `Why it’s #${f.rank ?? i + 1}:`}</strong> {f.whyRank}
                  </div>
                )}
                {f.what && <div className="pa-what">{f.what}</div>}
                {f.signals && <div className="muted small">{f.signals}</div>}
                {f.borrow && (
                  <div className="pa-borrow">
                    <span className="muted">Borrow:</span> {f.borrow}
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      </div>
    </details>
  )
}
