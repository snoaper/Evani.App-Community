// "Link a PC" in Settings › Evani Plus › Evani.Link and screen share (the main process drives the agent:
// src/main/linkPair.ts; the words: src/shared/linkPair.ts, src/shared/linkSetup.ts). Step by step, for people who aren't
// programmers, inline under the row with a "Step 1 of 3" line (the owner, 18 Nov 2026):
//   1. the code shows at once ("Link my other PC" asks this PC for one); typing a code from the other PC is a small
//      link ("Already have a code? Type it");
//   2. the code, large, with its time left; or a plain box to type it (any letters, spaces or dashes);
//   3. on both PCs: the two PCs' names and numbers, in the same order on both screens, one sentence asking the
//      person to check that both screens match, and Yes / No (never confirmed by itself, no way to skip it);
//   4. "Linked with <PC>", then the last step: the shared mouse and keyboard (this PC's switch, whether the other
//      PC may use this one, and where it sits: left, right, above or below). The card offers the same for a PC
//      already linked. No screen viewer here.
// Cancel at every step ends the pairing in Evani.Link. The window never sees the agent's token or a pairing id:
// it asks for named actions, and only from the owner's own click (the browser's user activation). That is a
// courtesy, not the lock: the last Yes (linking, switching sharing on, letting a PC use this one) is a Windows box
// the main process shows (src/main/linkPair.ts), which a script in this page can't press.
// The other PC's name comes from that PC: it is cleaned in the main process (cleanName) and shown here as plain
// text in its own <bdi>. Which line is this PC is a fixed badge before the name ("This PC" / "Other PC",
// HERE_LABEL / OTHER_LABEL), never part of it, so a PC named "Desk PC (this PC)" can't pass for this one; such a
// name, or the same name, is flagged (nameWarning).

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { HERE_LABEL, IDLE_PAIR_VIEW, NO_NUMBERS, OTHER_LABEL, SAME_NAME, codeParts, normaliseCode, nameWarning, pcsReady, problemWords, stepWords, timeLeft, type LinkPairView } from '../../../shared/linkPair'
import { LINK_A_PC_LABEL, STEP_OF, TYPE_CODE_LINK } from '../../../shared/linkSetup'
import { api, errorText } from '../util'
import { SettingRow } from './SettingRow'
import '../linkPair.css'

// A request that starts, joins or confirms a pairing goes only from a real click or key press (no user activation
// known: nothing goes).
const fromOwner = (): boolean => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true

// Which of the three steps a pairing step is (none for a problem).
// After "Linked": the next thing to do is the card's one switch, below.
const LINKED_NEXT = 'To use one keyboard and mouse (and the other devices) on both PCs, switch on Allow peripherals below.'

const STEP_NUMBER: Partial<Record<LinkPairView['step'], 1 | 2 | 3>> = { idle: 1, busy: 1, showing: 1, entering: 1, checking: 2, confirm: 2, 'waiting-other': 2, linked: 3, input: 3 }

export interface LinkPairPeerLine {
  name: string
  how: string // how it is linked, or why not, in plain words
  tone: string // good | busy | bad | alert (the dot)
  mismatch?: boolean // another Evani.Link version ("Update needed")
}

// enabled: the owner's Evani.Link switch; linked: the PCs the card already shows as linked; peers: one line each;
// onTurnOn: the card's own switch. The shared mouse and keyboard are no longer a step here: the card's one "Allow
// peripherals" switch does it for both PCs (shared/linkPeripherals.ts).
export default function LinkPairPanel({ enabled, linked, peers = [], onTurnOn }: { enabled: boolean; linked: string[]; peers?: LinkPairPeerLine[]; onTurnOn: () => void }) {
  const [open, setOpen] = useState(false)
  const [v, setV] = useState<LinkPairView>(IDLE_PAIR_VIEW)
  const [typing, setTyping] = useState(false)
  const [typed, setTyped] = useState('')
  const [note, setNote] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const live = useRef(true)
  const opened = useRef(false)

  useEffect(() => {
    live.current = true
    const off = api.onLinkPair((x) => live.current && setV(x))
    return () => {
      live.current = false
      off()
      // Settings closed while linking: the pairing is cancelled in Evani.Link.
      if (opened.current) void api.linkPairClose().catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (v.step !== 'showing') return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [v.step])

  const act = async (fn: () => Promise<LinkPairView>, needsClick = false) => {
    if (needsClick && !fromOwner()) return
    setNote('')
    try {
      const x = await fn()
      if (live.current) setV(x)
    } catch (e) {
      if (live.current) setNote(errorText(e))
    }
  }

  // "Link my other PC": the screen opens and this PC's code shows at once (only from the owner's own click).
  const start = () => {
    const click = fromOwner()
    opened.current = true
    setOpen(true)
    setTyping(false)
    setNote('')
    void (async () => {
      try {
        const x = await api.linkPairOpen()
        if (!live.current) return
        setV(x)
        if (click && x.step === 'idle' && !x.firewallMissing) {
          const y = await api.linkPairShow()
          if (live.current) setV(y)
        }
      } catch (e) {
        if (live.current) setNote(errorText(e))
      }
    })()
  }
  // "Already have a code? Type it": the code shown here is cancelled, then the box to type one.
  const typeInstead = () => {
    setTyped('')
    setTyping(true)
    void act(() => api.linkPairCancel())
  }
  const close = () => {
    opened.current = false
    setOpen(false)
    setTyping(false)
    setTyped('')
    void act(() => api.linkPairClose())
  }
  const cancel = () => {
    setTyping(false)
    void act(() => api.linkPairCancel())
  }
  const submit = () => {
    if (!normaliseCode(typed)) return
    void act(() => api.linkPairEnter(typed), true)
  }

  const names = open && v.linked.length ? v.linked : linked
  const linkedLine = names.length && peers.length ? '' : names.length ? `Linked now with ${names.join(', ')}.` : enabled ? 'Not linked with another PC yet.' : 'Turn Evani.Link on first.'
  const row = (
    <SettingRow
      id="evaniLinkPair"
      label={LINK_A_PC_LABEL}
      labelFor={false}
      description={
        <span data-testid="link-pair-row">
          {linkedLine}
          {peers.length > 0 && (
            <ul className="link-setup-peers" data-testid="link-setup-peers">
              {peers.map((p, i) => (
                <li key={i}>
                  <span className="link-setup-dot" data-tone={p.tone} aria-hidden="true" />
                  <bdi className="link-setup-peer-name" title={p.name}>
                    {p.name}
                  </bdi>
                  <span className="link-setup-peer-how" title={p.how}>
                    {p.how}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </span>
      }
    >
      {!open && (
        <span className="link-pair-row-buttons">
          <button type="button" className="primary" onClick={start} data-testid="link-pair-start">
            {names.length ? 'Link another PC' : 'Link my other PC'}
          </button>
        </span>
      )}
    </SettingRow>
  )
  if (!open) return row

  const w = stepWords(v)
  const codeOk = !!normaliseCode(typed)
  let body: ReactElement
  if (v.step === 'problem' && v.problem) {
    const p = problemWords(v.problem, v.peer?.name)
    const doIt = () => {
      if (p.action === 'turn-on') {
        onTurnOn()
        setTimeout(() => void act(() => api.linkPairOpen()), 1500)
      } else if (p.action === 'back' && v.problem === 'bad-code') {
        setTyping(true)
        void act(() => api.linkPairOpen())
      } else void act(() => api.linkPairOpen())
    }
    body = (
      <div className="link-pair-problem" data-testid="link-pair-problem" data-problem={v.problem}>
        <h4>{p.title}</h4>
        <p>{p.text}</p>
        <div className="link-pair-buttons">
          <button type="button" className="primary" onClick={doIt} data-testid="link-pair-problem-action">
            {p.button}
          </button>
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
      </div>
    )
  } else if (v.step === 'idle' && typing) {
    body = (
      <form
        className="link-pair-enter"
        data-testid="link-pair-enter"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <h4>Type the code from your other PC</h4>
        <p>It’s a number and two words, like 4 amber kite. Capital letters, spaces or dashes don’t matter.</p>
        <input
          className="link-pair-input"
          data-testid="link-pair-input"
          aria-label="The code from your other PC"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="4 amber kite"
          autoFocus
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={64}
        />
        {typed.trim() && !codeOk && <p className="link-pair-hint">That doesn’t look like a code yet: a number from 1 to 99, then two words.</p>}
        <div className="link-pair-buttons">
          <button type="submit" className="primary" disabled={!codeOk} data-testid="link-pair-enter-go">
            Link
          </button>
          <button type="button" onClick={() => setTyping(false)}>
            Back
          </button>
        </div>
      </form>
    )
  } else if (v.step === 'idle') {
    body = (
      <div className="link-pair-idle" data-testid="link-pair-idle">
        <p>{w.text}</p>
        {v.firewallMissing && <p className="link-pair-warn">{problemWords('firewall').text}</p>}
        <div className="link-pair-buttons">
          <button type="button" className="primary" onClick={() => void act(() => api.linkPairShow(), true)} data-testid="link-pair-show">
            Show a code on this PC
          </button>
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
        <button
          type="button"
          className="link-setup-textbtn"
          onClick={() => {
            setTyped('')
            setTyping(true)
          }}
          data-testid="link-pair-type"
        >
          {TYPE_CODE_LINK}
        </button>
      </div>
    )
  } else if (v.step === 'showing') {
    const left = timeLeft(v.expiresAt, now)
    body = (
      <div className="link-pair-showing" data-testid="link-pair-showing">
        <h4>{w.title}</h4>
        <div className="link-pair-code" data-testid="link-pair-code" aria-label={`The code: ${codeParts(v.code).join(' ')}`}>
          {codeParts(v.code).map((part, i) => (
            <span key={i}>{part}</span>
          ))}
        </div>
        <p className="link-pair-left" data-testid="link-pair-left">
          {left.seconds > 0 ? `Works once, for ${left.text} more.` : 'This code has run out.'}
        </p>
        <p>{w.text}</p>
        <div className="link-pair-buttons">
          <button type="button" onClick={cancel} data-testid="link-pair-cancel">
            Cancel
          </button>
        </div>
        <button type="button" className="link-setup-textbtn" onClick={typeInstead} data-testid="link-pair-type">
          {TYPE_CODE_LINK}
        </button>
      </div>
    )
  } else if (v.step === 'confirm' || v.step === 'waiting-other') {
    const ready = pcsReady(v.pcs)
    const warn = nameWarning(v)
    body = (
      <div className="link-pair-confirm" data-testid={`link-pair-${v.step}`}>
        <h4>{w.title}</h4>
        <ul className="link-pair-pcs" data-testid="link-pair-pcs">
          {v.pcs.map((pc, i) => (
            <li key={i}>
              <span className="link-pair-pc-name">
                <span className="link-pair-who" data-here={pc.here ? 'yes' : 'no'} data-testid="link-pair-who">
                  {pc.here ? HERE_LABEL : OTHER_LABEL}
                </span>
                <bdi className="link-pair-pc-label" title={pc.name}>
                  {pc.name}
                </bdi>
              </span>
              <bdi className="link-pair-fp">{pc.fingerprint}</bdi>
            </li>
          ))}
        </ul>
        {v.step === 'confirm' && ready && <p className="link-pair-check">{w.text}</p>}
        {v.step === 'confirm' && !ready && (
          <p className="link-pair-warn" data-testid="link-pair-no-numbers">
            {NO_NUMBERS}
          </p>
        )}
        {v.step === 'confirm' && ready && (v.sameName || warn) && (
          <p className="link-pair-warn" data-testid="link-pair-same-name">
            {warn || SAME_NAME}
          </p>
        )}
        {v.step === 'waiting-other' && <p>{w.text}</p>}
        {v.alreadyLinked && v.step === 'confirm' && <p className="link-pair-hint">This PC is already linked with {v.peer?.name || 'that PC'}. Yes links them again, which is safe; No keeps the link you have.</p>}
        <div className="link-pair-buttons">
          {v.step === 'confirm' && ready && (
            <button type="button" className="primary" onClick={() => void act(() => api.linkPairConfirm(), true)} data-testid="link-pair-yes">
              Yes, they match
            </button>
          )}
          <button type="button" onClick={cancel} data-testid="link-pair-no">
            {v.step === 'confirm' ? 'No' : 'Cancel'}
          </button>
        </div>
      </div>
    )
  } else if (v.step === 'linked') {
    body = (
      <div className="link-pair-linked" data-testid="link-pair-linked">
        <h4>✓ {w.title}</h4>
        <p>{w.text}</p>
        <p className="link-pair-hint" data-testid="link-pair-to-peripherals">
          {LINKED_NEXT}
        </p>
        <div className="link-pair-buttons">
          <button type="button" className="primary" onClick={close} data-testid="link-pair-done">
            Done
          </button>
        </div>
      </div>
    )
  } else {
    // busy, entering, checking
    body = (
      <div className="link-pair-wait" data-testid={`link-pair-${v.step}`}>
        <h4>
          <span className="link-pair-spin" aria-hidden="true" /> {w.title}
        </h4>
        {w.text && <p>{w.text}</p>}
        <div className="link-pair-buttons">
          <button type="button" onClick={cancel} data-testid="link-pair-cancel">
            Cancel
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      {row}
      <div className="link-pair" data-testid="link-pair" data-step={v.step}>
        {(typing || STEP_NUMBER[v.step]) && (
          <span className="link-pair-stepline" data-testid="link-pair-stepline">
            {STEP_OF(typing ? 1 : STEP_NUMBER[v.step]!)}
          </span>
        )}
        {body}
        {note && <p className="link-pair-hint">{note}</p>}
      </div>
    </>
  )
}
