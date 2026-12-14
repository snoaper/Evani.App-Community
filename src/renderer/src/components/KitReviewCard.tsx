// A kit review card that passed QQ's gate (src/shared/kitReview.ts; raised by src/main/kitReview.ts),
// inside its chat card (AskUser.tsx). On top: the card's own summary lines, the counts, the critic
// and geocheck lines, and the pictures and run video. Under "Details" (closed): the Done-when
// table (items 1 to 28: PASS, FAIL, FLAG, Not run, Hand check, N/A), the process checks, the
// critic's scores and the geocheck's findings, and the bench.

import { useEffect, useState } from 'react'
import { STATUS_LABEL, type KitReviewCard as Card, type KitStatus } from '../../../shared/kitReview'
import { NOT_FOUND_NOTE, videoCaption, type KitVideoInfo } from '../../../shared/kitVideo'
import { assetBase, fileUrl } from '../viewer/urls'
import { api } from '../util'
import ClearedPicture from './ClearedPicture'
import '../kitReview.css'

const pill = (s: KitStatus) => (
  <span className={`kit-pill ${s}`} data-status={s}>
    {STATUS_LABEL[s]}
  </span>
)

export default function KitReviewCard({ card, startOpen = false }: { card: Card; startOpen?: boolean }) {
  const [base, setBase] = useState<string | null>(null)
  const [big, setBig] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void assetBase()
      .then((b) => live && setBase(b))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  const pic = (file: string) => (base && card.dir ? fileUrl(base, card.projectId, `${card.dir}/${file}`) : null)
  // The run video: a saved MP4 in the project (made from the recording if need be), shown as a
  // poster with a play button; a click opens it in the computer's own player. Nothing plays here.
  const [vid, setVid] = useState<KitVideoInfo | null>(null)
  const [vidError, setVidError] = useState('')
  const vfile = card.video?.file
  const vsecs = card.video?.seconds ?? null
  useEffect(() => {
    if (!vfile) return
    let live = true
    setVid(null)
    api
      .kitVideoPrepare(card.projectId, card.dir, vfile, vsecs)
      .then((v) => live && setVid(v))
      .catch(() => live && setVid({ state: 'missing', video: null, poster: null, converted: false, note: NOT_FOUND_NOTE }))
    return () => {
      live = false
    }
  }, [card.projectId, card.dir, vfile, vsecs])
  const posterSrc = vid?.poster ? pic(vid.poster.slice(vid.poster.lastIndexOf('/') + 1)) : card.shots[0] ? pic(card.shots[0].file) : null
  const playVideo = () => {
    if (!vid?.video) return
    setVidError('')
    api.kitVideoOpen(card.projectId, vid.video).catch(() => setVidError(NOT_FOUND_NOTE))
  }
  const c = card.counts
  const critic = card.critic
  const geo = card.geocheck
  return (
    <div className="kit-review" data-test="kit-review">
      <div className="kit-review-head">
        <span className="kit-verdict" data-test="kit-review-verdict">
          Passed QQ
        </span>
        <strong className="kit-title">{card.headline}</strong>
      </div>
      <div className="kit-meta muted small">
        {[card.kit && `kit ${card.kit}`, card.look && `look ${card.look}`, card.commit && `engine ${card.commit}`, card.when].filter(Boolean).join(' · ')}
      </div>
      {!!card.lines.length && (
        <ul className="kit-lines">
          {card.lines.map((l, i) => (
            <li key={i}>
              {l.label && <strong>{l.label}: </strong>}
              {l.text}
            </li>
          ))}
        </ul>
      )}
      <div className="kit-counts" data-test="kit-review-counts">
        {(['pass', 'fail', 'flag', 'not_run', 'manual', 'na'] as KitStatus[]).map((s) => (
          <span key={s} className={`kit-count ${s}${c[s] ? '' : ' zero'}`}>
            {pill(s)} {c[s]}
          </span>
        ))}
      </div>
      <div className="kit-facts">
        <div data-test="kit-review-critic">
          <strong>Critic: </strong>
          {critic ? (
            <>
              {critic.passed ? 'passed' : 'not passed'}
              {critic.mean !== null ? `, mean ${critic.mean.toFixed(2)} of 3` : ''}, round {critic.round} of {critic.maxRounds}
              {critic.mustFix.length ? `, ${critic.mustFix.length} must-fix` : ', nothing to fix'}
              {critic.summary ? <span className="muted"> · {critic.summary}</span> : null}
            </>
          ) : (
            'not run'
          )}
        </div>
        <div data-test="kit-review-geocheck">
          <strong>Geometry check: </strong>
          {geo ? (geo.untagged ? `${geo.untagged} untagged issue${geo.untagged === 1 ? '' : 's'}` : `no untagged issues${geo.tagged ? ` (${geo.tagged} tagged on purpose)` : ''}`) : 'no report'}
        </div>
      </div>
      {(!!card.shots.length || card.video) && (
        <div className="kit-media" data-test="kit-review-media">
          {card.video && (
            <figure className="kit-video">
              {vid?.state === 'ready' ? (
                <button type="button" className="kit-shot-button kit-play" onClick={playVideo} title="Play in your video player" data-test="kit-review-video">
                  {posterSrc ? <ClearedPicture src={posterSrc} alt="Run video" placeholderClassName="kit-noimg" /> : <div className="kit-noimg">Run video</div>}
                  <span className="kit-play-mark" aria-hidden="true">▶</span>
                </button>
              ) : (
                <div className="kit-play kit-play-off" data-test="kit-review-video-missing">
                  {posterSrc ? <ClearedPicture src={posterSrc} alt="Run video" placeholderClassName="kit-noimg" /> : <div className="kit-noimg">Run video</div>}
                  {vid && <span className="kit-play-note">{vid.note || NOT_FOUND_NOTE}</span>}
                </div>
              )}
              <figcaption className="muted small">
                {videoCaption(card.video.seconds)}
                {vidError || (vid?.state === 'ready' && vid.note) ? ` · ${vidError || vid?.note}` : ''}
              </figcaption>
            </figure>
          )}
          {card.shots.map((s) => {
            const src = pic(s.file)
            return (
              <figure key={s.file} className="kit-shot">
                {src ? (
                  <button type="button" className="kit-shot-button" onClick={(e) => !e.currentTarget.querySelector(".cleared-picture") && setBig(big === s.file ? null : s.file)} title="Show bigger">
                    <ClearedPicture src={src} alt={s.label} loading="lazy" placeholderClassName="kit-noimg" />
                  </button>
                ) : (
                  <div className="kit-noimg">{s.file}</div>
                )}
                <figcaption className="muted small ellipsis">{s.label}</figcaption>
              </figure>
            )
          })}
        </div>
      )}
      {big && pic(big) && (
        <button type="button" className="kit-big" onClick={() => setBig(null)} title="Close">
          <ClearedPicture src={pic(big)!} alt={big} placeholderClassName="kit-noimg" />
        </button>
      )}
      <details className="kit-details" open={startOpen} data-test="kit-review-details">
        <summary>Details</summary>
        <table className="kit-table" data-test="kit-review-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Done when</th>
              <th>Result</th>
              <th>Evidence</th>
            </tr>
          </thead>
          <tbody>
            {card.rows.map((r) => (
              <tr key={r.n} className={r.onCard ? '' : 'off-card'} title={r.text}>
                <td>{r.n}</td>
                <td>{r.title}</td>
                <td>{pill(r.status)}</td>
                <td className="kit-evidence">{r.evidence}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!!card.process.length && (
          <>
            <h4>Process checks</h4>
            <table className="kit-table">
              <tbody>
                {card.process.map((k, i) => (
                  <tr key={i}>
                    <td>{k.check}</td>
                    <td>{pill(k.status)}</td>
                    <td className="kit-evidence">{k.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {critic && !!critic.scores.length && (
          <>
            <h4>Critic scores (0 to 3)</h4>
            <table className="kit-table" data-test="kit-review-scores">
              <tbody>
                {critic.scores.map((s) => (
                  <tr key={s.id}>
                    <td>{s.id}</td>
                    <td>{s.applicable ? (s.score ?? '–') : 'n/a'}</td>
                    <td className="kit-evidence">{s.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {geo && (
          <>
            <h4>Geometry check findings</h4>
            {geo.findings.length ? (
              <ul className="kit-findings">
                {geo.findings.map((f, i) => (
                  <li key={i}>
                    <strong>{f.check}</strong> {f.object && `· ${f.object}`}: {f.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted small">No untagged issues{geo.tagged ? `; ${geo.tagged} intentional case${geo.tagged === 1 ? ' is' : 's are'} tagged with a reason` : ''}.</p>
            )}
          </>
        )}
        {!!card.bench.tiers.length && (
          <>
            <h4>Speed test</h4>
            <table className="kit-table">
              <tbody>
                {card.bench.tiers.map((t) => (
                  <tr key={t.label}>
                    <td>{t.label}</td>
                    <td>{pill(t.result === 'pass' ? 'pass' : t.result === 'fail' ? 'fail' : 'not_run')}</td>
                    <td className="kit-evidence">
                      {t.avgMs !== null ? `${t.avgMs.toFixed(1)} ms average` : ''}
                      {t.p95Ms !== null ? `, ${t.p95Ms.toFixed(1)} ms at worst (95th)` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </details>
    </div>
  )
}
