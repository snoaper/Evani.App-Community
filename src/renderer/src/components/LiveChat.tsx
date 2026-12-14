// Evani Live › Live Studio › Chat (redesign step 2): the stream's live chat through the YouTube connection. Each
// message shows the viewer's name, the time and the words; "Post message" sends as the connected channel; a
// message's ⋯ menu offers Remove, Time out and Ban only when the channel may (src/shared/liveShow.ts
// chatPermsOf, messageActions; a ban asks first). Poll opens the poll dialog (LivePolls.tsx).

import { useEffect, useRef, useState } from 'react'
import type { LiveChatMessage, LiveView } from '../../../shared/liveStream'
import { MOD_WORD, messageActions, type ChatPerms, type ModAction } from '../../../shared/liveShow'
import { api } from '../util'
import Dictate from './Dictate'
import type { Act, Busy } from './LiveStudio'
import { PollDialog } from './LivePolls'

const NO_PERMS: ChatPerms = { post: false, moderate: false, poll: false, why: 'The chat opens once you’re live.' }

export const timeWords = (at: number): string => (at > 0 ? new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '')

// A small round picture with the viewer's first letter, in a colour of their own.
function Avatar({ name }: { name: string }) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360
  return (
    <span className="lc-avatar" style={{ background: `hsl(${h} 55% 45%)` }} aria-hidden="true">
      {(name.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
}

function MessageMenu({ m, actions, onPick }: { m: LiveChatMessage; actions: ModAction[]; onPick: (a: ModAction) => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [open])
  if (!actions.length) return null
  return (
    <span className="lc-menu-wrap" ref={box}>
      <button type="button" className="lc-menu-btn" aria-label={`Moderate ${m.author}’s message`} aria-expanded={open} onClick={() => setOpen(!open)} data-test="lc-menu">
        ⋯
      </button>
      {open && (
        <span className="lc-menu" role="menu" data-test="lc-menu-list">
          {actions.map((a) => (
            <button key={a} type="button" role="menuitem" className={a === 'ban' ? 'danger-text' : ''} onClick={() => (setOpen(false), onPick(a))} data-test={`lc-${a}`}>
              {MOD_WORD[a]}
            </button>
          ))}
        </span>
      )}
    </span>
  )
}

export function ChatPane({ view, pid, act, busy }: { view: LiveView; pid: string; act: Act; busy: Busy }) {
  const box = useRef<HTMLDivElement>(null)
  const [text, setText] = useState('')
  const [pollOpen, setPollOpen] = useState(false)
  const [banAsk, setBanAsk] = useState<LiveChatMessage | null>(null)
  const perms = view.show?.perms ?? NO_PERMS
  const active = view.show?.activePoll ?? null
  useEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [view.chat.length])
  const send = () => {
    const t = text.trim()
    if (!t || !perms.post || busy.chatPost) return
    act('chatPost', async () => {
      const r = await api.liveChat(pid, { op: 'post', text: t })
      if (r.ok) setText('')
      return r
    })
  }
  const moderate = (m: LiveChatMessage, a: ModAction) => {
    if (a === 'ban') return setBanAsk(m)
    act(`mod:${m.id}`, () => api.liveChat(pid, { op: a, id: m.id }), a === 'delete' ? 'Message removed.' : `${m.author} is timed out for 5 minutes.`)
  }
  return (
    <div className="ls-chat" data-test="ls-chat">
      {active && (
        <div className="lc-poll-bar" data-test="lc-poll-active">
          <b className="ellipsis" title={active.question}>
            📊 {active.question}
          </b>
          <span className="small muted">{active.options.map((o) => `${o.text}${o.votes !== null ? ` ${o.votes}` : ''}`).join(' · ')}</span>
          <button type="button" className="small" disabled={busy.poll} onClick={() => act('poll', () => api.liveShow(pid, { op: 'endPoll' }), 'Poll ended.')} data-test="lc-poll-end">
            End poll
          </button>
        </div>
      )}
      <div className="ls-chat-list" ref={box} role="log" aria-label="Live chat">
        {view.chat.length === 0 && <p className="small muted">No messages yet. They show here as viewers write.</p>}
        {view.chat.map((m) => {
          const actions = messageActions(m, perms)
          return (
            <div key={m.id} className={`lc-msg${m.mine ? ' mine' : ''}`} data-test="lc-msg">
              <Avatar name={m.author} />
              <div className="lc-msg-body">
                <div className="lc-msg-head">
                  <b className="ellipsis" title={m.author}>
                    {m.author}
                  </b>
                  {m.role === 'owner' && <span className="lc-badge">Owner</span>}
                  {m.role === 'mod' && <span className="lc-badge">Mod</span>}
                  <span className="small muted lc-time">{timeWords(m.at)}</span>
                  <span className="spacer" />
                  <MessageMenu m={m} actions={actions} onPick={(a) => moderate(m, a)} />
                </div>
                <p className="lc-msg-text">{m.text}</p>
              </div>
            </div>
          )
        })}
      </div>
      {perms.why && !perms.post && <p className="small muted" data-test="lc-why">{perms.why}</p>}
      <form
        className="lc-post"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <Dictate projectId={pid}>
          <input value={text} maxLength={200} disabled={!perms.post} onChange={(e) => setText(e.target.value)} placeholder={perms.post ? 'Post message' : 'Post message (once live)'} aria-label="Post a message in the live chat as your channel" data-test="ls-chat-post" />
        </Dictate>
        <button type="submit" className="primary lc-send" disabled={!perms.post || !text.trim() || busy.chatPost} aria-label="Send" title="Send as your channel" data-test="lc-send">
          ➤
        </button>
      </form>
      <div className="lc-actions">
        <button type="button" className="lc-poll-btn" onClick={() => setPollOpen(true)} data-test="ls-poll">
          📊 Poll
        </button>
      </div>
      {pollOpen && <PollDialog view={view} pid={pid} act={act} busy={busy} onClose={() => setPollOpen(false)} />}
      {banAsk && (
        <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && setBanAsk(null)}>
          <div className="ls-modal ls-modal-small" role="alertdialog" aria-modal="true" aria-labelledby="lc-ban-title" data-test="lc-ban-confirm">
            <h2 id="lc-ban-title">Ban {banAsk.author}?</h2>
            <p>They can’t write in your channel’s live chats any more. You can lift it in YouTube Studio.</p>
            <div className="ls-modal-foot">
              <button type="button" onClick={() => setBanAsk(null)} autoFocus data-test="lc-ban-no">
                Keep them
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const m = banAsk
                  setBanAsk(null)
                  act(`mod:${m.id}`, () => api.liveChat(pid, { op: 'ban', id: m.id }), `${m.author} is banned from your chat.`)
                }}
                data-test="lc-ban-yes"
              >
                Ban
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
