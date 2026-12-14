// Work paused near an account's plan limit (src/main/usagePause.ts): a banner
// at the bottom of the sidebar. Only when the work can't move to another account
// (shared/usagePause.ts showsCard; the owner, 2026-11-22: "it should just auto
// switch without asking"): while another account of the bundle has room the work
// moves by itself and nothing shows here.
//
//   Every account of the bundle out of room: one plain card for all of them,
//   "All your Claude accounts are at their weekly limit, so work waits until
//   Tue 12:00 AM.", with one choice, "OK", which folds it into one line.
//   Only one account (or Manual): "Resume now anyway" and "Keep paused" (which
//   folds it into one line; click that to unfold it).

import { useEffect, useState } from 'react'
import { pausedProjectsLine, resetTimeLabel, showsCard, usagePauseText, type UsagePauseView } from '../../../shared/usagePause'
import { summaryText } from '../../../shared/shrink'
import { api, errorText } from '../util'
import '../usagePause.css'

const POOL = 'bundle' // the merged card's key while it is unfolded

export default function UsagePauseBanner() {
  const [views, setViews] = useState<UsagePauseView[]>([])
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    api.getUsagePauses().then(setViews).catch(() => {})
    const off = api.onUsagePauses(setViews)
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      off()
      clearInterval(timer)
    }
  }, [])

  const shown = views.filter(showsCard)
  if (!shown.length) return null

  const act = async (account: string, fn: () => Promise<void>) => {
    setBusy(account)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(null)
  }

  // Every account of the bundle out of room: one card for all of them (each account keeps its own pause).
  const pool = shown.filter((v) => v.pool && v.phase === 'paused').sort((a, b) => a.resetsAt - b.resetsAt)
  const others = shown.filter((v) => !pool.includes(v))
  const poolCard = () => {
    if (!pool.length) return null
    const first = pool[0]
    const text = usagePauseText(first, now)
    const which = pausedProjectsLine({ ...first, projectNames: pool.flatMap((v) => v.projectNames ?? []) })
    if (pool.every((v) => v.folded) && !unfolded.has(POOL)) {
      return (
        <button
          key={POOL}
          className="text-button usage-pause-folded ellipsis"
          title={[text, which].filter(Boolean).join(' ')}
          onClick={() => setUnfolded(new Set([...unfolded, POOL]))}
        >
          ⏸ All {first.bundle || 'Claude'} accounts at their limit until {resetTimeLabel(first.resetsAt, now)}
        </button>
      )
    }
    return (
      <div key={POOL} className="usage-pause paused" role="status" data-test="usage-pause">
        <div className="usage-pause-text">{text}</div>
        {which && <div className="usage-pause-saved">{which}</div>}
        <div className="usage-pause-actions">
          <button
            className="text-button"
            title="Work carries on by itself when an account has room again"
            onClick={() => {
              setUnfolded(new Set([...unfolded].filter((a) => a !== POOL)))
              void act(POOL, async () => {
                for (const v of pool) await api.keepUsagePaused(v.account)
              })
            }}
          >
            OK
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="usage-pauses">
      {poolCard()}
      {others.map((v) => {
        const text = usagePauseText(v, now)
        // Only this account's projects are paused; the others carry on.
        const which = pausedProjectsLine(v)
        if (v.folded && !unfolded.has(v.account)) {
          return (
            <button
              key={v.account}
              className="text-button usage-pause-folded ellipsis"
              title={[text, which, 'Click for options.'].filter(Boolean).join(' ')}
              onClick={() => setUnfolded(new Set([...unfolded, v.account]))}
            >
              ⏸ {v.accountLabel ? `${v.accountLabel} paused` : 'Work paused'} until {resetTimeLabel(v.resetsAt, now)}
            </button>
          )
        }
        const saved = v.phase === 'paused' && v.shrink ? summaryText(v.shrink) : ''
        return (
          <div key={v.account} className={`usage-pause ${v.phase}`} role="status" data-test="usage-pause">
            <div className="usage-pause-text">
              {(v.phase === 'pausing' || v.phase === 'tidying' || v.phase === 'resuming') && <span className="pause-spinner" />}
              {text}
            </div>
            {which && v.phase !== 'resuming' && <div className="usage-pause-saved">{which}</div>}
            {saved && <div className="usage-pause-saved">{saved}</div>}
            {v.phase !== 'resuming' && (
              <div className="usage-pause-actions">
                <button
                  className="text-button"
                  disabled={busy === v.account}
                  title="Carry on now; this limit window won't pause again"
                  onClick={() => act(v.account, () => api.resumeUsagePause(v.account))}
                >
                  Resume now anyway
                </button>
                {v.phase === 'paused' && (
                  <button
                    className="text-button"
                    title="Stay paused until the limit resets, and fold this away"
                    onClick={() => {
                      setUnfolded(new Set([...unfolded].filter((a) => a !== v.account)))
                      void act(v.account, () => api.keepUsagePaused(v.account))
                    }}
                  >
                    Keep paused
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}
