// A job's one ask for owner-approved admin work (AskUser.tsx, source 'adminjob'; SAFE-33, src/shared/adminJobs.ts):
// Evani.App's own fixed words on what a yes allows and whom it covers, then the job's own title and plan quoted apart as
// its words (S5 of the 18 Nov review), the code the phone shows too, and the two buttons. Answering here is the weaker way, and the card says so. Only the owner's own click
// answers it. Long lines wrap; the card sizes itself by its own width (REPO-11).

import {
  ADMIN_JOB_CARD_WORDS,
  ADMIN_JOB_NO,
  ADMIN_JOB_PLAN_LABEL,
  ADMIN_JOB_TITLE_LABEL,
  ADMIN_JOB_YES,
  ADMIN_PC_ANSWER_NOTE,
  adminCodeWords,
  type AdminJobCard as Card
} from '../../../shared/adminJobs'
import { deviceMayAct } from '../onPhone'

export default function AdminJobCard({ card, pending, busy, pressedClass, onYes, onNo }: { card: Card; pending: boolean; busy: boolean; pressedClass: (i: number) => string; onYes: () => void; onNo: () => void }) {
  const mayAct = deviceMayAct()
  return (
    <div className="admin-job-card" data-test="admin-job-card">
      <p className="admin-job-words">{ADMIN_JOB_CARD_WORDS}</p>
      <div className="admin-job-plan">
        <div className="muted small">{ADMIN_JOB_TITLE_LABEL}</div>
        <blockquote className="admin-job-quote" data-test="admin-job-title">
          “{card.jobTitle}”
        </blockquote>
      </div>
      <div className="admin-job-plan">
        <div className="muted small">{ADMIN_JOB_PLAN_LABEL}</div>
        <blockquote className="admin-job-quote" data-test="admin-job-purpose">
          “{card.purpose}”
          {card.steps.length > 0 && (
            <ul className="admin-job-steps">
              {card.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
        </blockquote>
      </div>
      <div className="admin-job-code" data-test="admin-job-code">
        {adminCodeWords(card.code, card.phone)}
      </div>
      {pending && mayAct && (
        <>
          <div className="admin-job-actions">
            <button type="button" className={['primary', pressedClass(0)].filter(Boolean).join(' ')} data-test="admin-job-yes" disabled={busy} onClick={onYes}>
              {ADMIN_JOB_YES}
            </button>
            <button type="button" className={pressedClass(1) || undefined} data-test="admin-job-no" disabled={busy} onClick={onNo}>
              {ADMIN_JOB_NO}
            </button>
          </div>
          <div className="muted small admin-job-weaker" data-test="admin-job-weaker">
            {ADMIN_PC_ANSWER_NOTE}
          </div>
        </>
      )}
    </div>
  )
}
