// "Unhide browser" / "Hide browser" for a project's hidden test browser
// (src/shared/reveal.ts; src/main/reveal.ts): in the PC button's list beside
// its row, and in the Browser tab's header next to Monitor.
//
//   window  shows its real window on your main screen (no focus taken); Hide puts it back
//   live    no window (headless): opens a watch-only live view of its page in a watch panel
//   none    no window at all (headless, no port): asks whoever runs it to run it visible
//           (AskButton; confirms first if that would lose progress). Greyed out, with the
//           plain reason on hover, only when no project owns it

import { useEffect, useState } from 'react'
import { REVEAL_WORDS, type RevealInfo } from '../../../shared/reveal'
import { answerAsk, ASK_WORDS, planAsk, type AskChoice, type AskInfo, type AskPlan } from '../../../shared/unhideAsk'
import { api } from '../util'
import { closeWatch, openWatch } from '../watchHost'
import '../reveal.css'

// Which of these test browsers are hidden, and how each can be shown. Asked
// while shown (`active`), again when their list changes or one is shown or hidden.
export function useReveal(pids: number[], active: boolean): Record<number, RevealInfo> {
  const [infos, setInfos] = useState<Record<number, RevealInfo>>({})
  const key = [...new Set(pids)].sort((a, b) => a - b).join(',')
  useEffect(() => {
    if (!active || !key) {
      setInfos({})
      return
    }
    let stale = false
    const load = () =>
      api
        .revealLook(key.split(',').map(Number))
        .then((r) => !stale && setInfos(r))
        .catch(() => {})
    void load()
    const off = api.onRevealChanged(() => void load())
    return () => {
      stale = true
      off()
    }
  }, [active, key])
  return infos
}

// The one to offer when there are several: one that's out now, else a real window, else a live view, else one that can't be shown.
export function pickReveal(infos: Record<number, RevealInfo>): RevealInfo | null {
  const all = Object.values(infos)
  return all.find((i) => i.shown) ?? all.find((i) => i.how === 'window') ?? all.find((i) => i.how === 'live') ?? all[0] ?? null
}

export const liveKey = (pid: number) => `reveal:${pid}`

function Eye({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" className="reveal-eye">
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
      {!open && <path d="M2.5 13.5l11-11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />}
    </svg>
  )
}

// A browser with no window at all can't be shown, so Unhide asks whoever is running it
// to run it visible (src/shared/unhideAsk.ts). `ask`: which project it belongs to, and when it started.
export interface AskTarget {
  projectId: string
  startedAt: number
  label?: string // the process list's name for it, e.g. "Test browser: headless (Chrome)"
}

function AskButton({ info, ask, className }: { info: RevealInfo; ask: AskTarget; className: string }) {
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<{ info: AskInfo; plan: AskPlan } | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setPending(null)
    setNote(null)
    setError(null)
  }, [info.pid])

  const facts = { label: ask.label || info.label, pid: info.pid, startedAt: ask.startedAt }
  const run = async (choice: AskChoice, about: AskInfo) => {
    setPending(null)
    setChecking(true)
    setError(null)
    try {
      const said = await answerAsk(choice, about, facts, {
        sendChat: (id, text, mode) => api.sendChat(id, text, [], mode),
        sendToThread: (id, agentId, text, mode) => api.sendToThread(id, agentId, text, mode)
      })
      setNote(said)
    } catch (e) {
      setError(String((e as Error)?.message ?? e) || ASK_WORDS.failed)
    }
    setChecking(false)
  }
  const onClick = async () => {
    setError(null)
    setNote(null)
    setChecking(true)
    const about = await api.revealAskInfo(ask.projectId, ask.startedAt).catch(() => null)
    if (!about) {
      setChecking(false)
      setError("Couldn't tell who is running it.")
      return
    }
    const plan = planAsk(about)
    if (plan.kind === 'send') return void (await run('send', about))
    setChecking(false)
    setPending({ info: about, plan })
  }
  return (
    <span className={`reveal-wrap reveal-ask-wrap ${className}`}>
      <button type="button" className="reveal-button" disabled={checking || !!pending} title={ASK_WORDS.tip} onClick={() => void onClick()} data-test="reveal-button" data-how="none" data-ask="1" data-pid={info.pid}>
        <Eye open={false} />
        {checking ? 'Asking…' : REVEAL_WORDS.unhide}
      </button>
      {note && (
        <span className="reveal-sent" role="status" data-test="reveal-sent">
          {note}
        </span>
      )}
      {error && (
        <span className="reveal-error reveal-ask-error" role="alert" data-test="reveal-error">
          {error}
        </span>
      )}
      {pending && (
        <div className="proc-confirm reveal-ask" role="alertdialog" aria-label={pending.plan.title} data-test="reveal-ask-confirm">
          <div className="reveal-ask-text">
            <strong>{pending.plan.title}</strong>
            <p>{pending.plan.who} is working right now, so this test browser is probably in the middle of a run. If you restart it visible:</p>
            <ul data-test="reveal-ask-effects">
              {pending.plan.effects?.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
            <p className="muted">Or choose “{pending.plan.nextLabel}”: nothing is stopped, and it is asked once the current work is done.</p>
          </div>
          <button className="proc-confirm-yes" data-test="reveal-ask-restart" onClick={() => void run('restart', pending.info)}>
            {pending.plan.restartLabel}
          </button>
          <button className="text-button" data-test="reveal-ask-next" onClick={() => void run('next', pending.info)}>
            {pending.plan.nextLabel}
          </button>
          <button className="text-button" data-test="reveal-ask-cancel" onClick={() => setPending(null)}>
            {pending.plan.cancelLabel}
          </button>
        </div>
      )}
    </span>
  )
}

export function RevealButton({ info, where, className = '', ask }: { info: RevealInfo; where: string; className?: string; ask?: AskTarget }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setError(null), [info.pid, info.shown])

  if (info.how === 'none' && ask?.projectId) return <AskButton info={info} ask={ask} className={className} />
  if (info.how === 'none') {
    // Nobody to ask. A disabled button shows no tooltip of its own: the reason goes on its wrapper, and is read out with it.
    return (
      <span className={`reveal-wrap ${className}`} title={ASK_WORDS.noOwner} data-test="reveal-wrap">
        <button type="button" className="reveal-button" disabled aria-label={`${REVEAL_WORDS.unhide}: ${ASK_WORDS.noOwner}`} data-test="reveal-button" data-how="none" data-pid={info.pid}>
          <Eye open={false} />
          {REVEAL_WORDS.unhide}
        </button>
      </span>
    )
  }

  const shown = info.shown
  const onClick = async () => {
    setError(null)
    if (info.how === 'live') {
      if (shown) closeWatch(liveKey(info.pid))
      else openWatch({ key: liveKey(info.pid), title: info.label, where, live: info.pid })
      return
    }
    setBusy(true)
    const r = await (shown ? api.revealHide(info.pid) : api.revealShow(info.pid)).catch((e) => ({ ok: false as const, message: String(e?.message ?? e) }))
    setBusy(false)
    if (!r.ok) setError(r.message)
  }
  const tip = shown ? (info.how === 'live' ? REVEAL_WORDS.hideLiveTip : REVEAL_WORDS.hideTip) : info.message
  return (
    <span className={`reveal-wrap ${className}`}>
      <button
        type="button"
        className={`reveal-button${shown ? ' on' : ''}`}
        disabled={busy}
        aria-pressed={shown}
        title={error ? `${error}\n${tip}` : tip}
        onClick={() => void onClick()}
        data-test="reveal-button"
        data-how={info.how}
        data-shown={shown ? '1' : undefined}
        data-pid={info.pid}
      >
        <Eye open={!shown} />
        {busy ? (shown ? 'Hiding…' : 'Showing…') : shown ? REVEAL_WORDS.hide : REVEAL_WORDS.unhide}
      </button>
      {error && (
        <span className="reveal-error" role="alert" data-test="reveal-error">
          {error}
        </span>
      )}
    </span>
  )
}
