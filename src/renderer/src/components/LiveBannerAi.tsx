// "Make a banner with AI", inside the Layout panel (LiveLayoutPanel.tsx puts it under the template row).
//
// The owner types a plain request; the AI answers with a banner (checked and drawn with sample numbers);
// they see the picture and Approve (it is saved and switched to, live too), ask for a Change, or Cancel.
// Undo brings the previous version of an AI-changed banner back. The AI never writes code or uses a
// web address outside a chat banner's sealed-off code (the checks, and the trial with stand-in chat, are in
// src/main/liveBannerAiCore.ts); the flow lives in src/main/liveStream.ts. "Make a playing copy" turns a
// data-only banner that talks about chat or a game (yesterday's hangman) into a new one that plays; the
// original stays as it is.
// It sizes by its own space (the panel's container), so it holds at a half-snapped window and on a wide screen.

import { useState } from 'react'
import type { LiveBannerDraft, LiveResult, LiveSceneView } from '../../../shared/liveStream'
import { api, errorText } from '../util'
import Dictate from './Dictate'

type Act = (key: string, fn: () => Promise<LiveResult | { ok: boolean }>, ok?: string) => void

const IDEAS = ['A blue Evani strip with my logo, my Launch Pad stats and my live viewers', 'A hangman game banner that viewers play by typing letters in the chat', 'A small dark card in the corner with my stream title and subscriber count', 'A tall column on the right with live viewers, subscribers and a heading I can change']

export default function LiveBannerAi({ sc, pid, busy, act, setError, setSaid }: { sc: LiveSceneView; pid: string; busy: Record<string, boolean>; act: Act; setError: (s: string) => void; setSaid: (s: string) => void }) {
  const [open, setOpen] = useState(false)
  const [request, setRequest] = useState('')
  const [draft, setDraft] = useState<LiveBannerDraft | null>(null)
  const [changing, setChanging] = useState<string | null>(null)
  const [problem, setProblem] = useState('')
  const [changeOf, setChangeOf] = useState<string | null>(null) // an own banner the AI is asked to change (its old version is kept)
  const [copyOf, setCopyOf] = useState<string | null>(null) // an own banner the AI makes a playing copy of (it stays as it is)
  const picked = sc.templates.find((t) => t.id === sc.layout.banner.templateId) ?? null
  const mine = picked && picked.source === 'project' && picked.ok ? picked : null // an own banner can be changed (Undo keeps the old one)
  const work = sc.bannerAi
  const making = !!work || !!busy.aiMake

  const make = (text: string, o: { changeOf?: string | null; copyOf?: string | null; fromDraft?: string | null }) =>
    act('aiMake', async () => {
      setProblem('')
      setError('')
      const r = await api.liveBannerAiMake(pid, { request: text, ...o }).catch((e) => ({ ok: false as const, error: errorText(e) }))
      if (r.ok) {
        setDraft(r.draft)
        setChanging(null)
      } else setProblem(r.error)
      return { ok: true }
    })

  const close = () => {
    if (draft) void api.liveBannerAiCancel(pid, draft.draftId)
    setDraft(null)
    setChanging(null)
    setProblem('')
    setChangeOf(null)
    setCopyOf(null)
    setOpen(false)
  }

  return (
    <div className="live-ai" data-test="live-ai">
      <div className="live-layout-row">
        <button
          className="small"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
          title="Describe a banner in plain words; the AI designs it and shows a preview before anything is saved"
          data-test="live-ai-open"
        >
          {open ? 'Close the AI banner maker' : 'Make a banner with AI…'}
        </button>
        {mine && (
          <button
            className="small"
            disabled={making}
            onClick={() => {
              setOpen(true)
              setDraft(null)
              setRequest('')
              setChanging(null)
              setProblem('')
              setChangeOf(mine.id)
              setCopyOf(null)
            }}
            title={`Ask the AI to change “${mine.name}”; the old version is kept`}
            data-test="live-ai-change-picked"
          >
            Change this banner with AI…
          </button>
        )}
        {mine?.chatHint && (
          <button
            className="small"
            disabled={making}
            onClick={() => {
              setOpen(true)
              setDraft(null)
              setRequest('')
              setChanging(null)
              setProblem('')
              setChangeOf(null)
              setCopyOf(mine.id)
            }}
            title={`Make a new banner that looks like “${mine.name}” and really plays with live chat; “${mine.name}” stays as it is`}
            data-test="live-ai-playing-copy"
          >
            Make a playing copy with AI…
          </button>
        )}
        {picked && picked.versions > 0 && (
          <button
            className="small"
            disabled={busy.aiUndo}
            onClick={() =>
              act('aiUndo', async () => {
                setError('')
                const r = await api.liveBannerAiUndo(pid, picked.id).catch((e) => ({ ok: false as const, error: errorText(e) }))
                if (!r.ok) setError(r.error)
                else setSaid(r.words)
                return { ok: true }
              })
            }
            title="Bring back the version of this banner from before the last AI change"
            data-test="live-ai-undo"
          >
            Undo the last AI change ({picked.versions})
          </button>
        )}
      </div>

      {open && (
        <div className="live-ai-card" role="group" aria-label="Make a banner with AI">
          {!draft && (
            <>
              <label className="live-ai-field">
                <span className="small muted">
                  {copyOf
                    ? `Anything to add for the playing copy of “${sc.templates.find((t) => t.id === copyOf)?.name ?? copyOf}”? (optional)`
                    : changeOf
                      ? `What should change in “${sc.templates.find((t) => t.id === changeOf)?.name ?? changeOf}”?`
                      : 'What banner do you want?'}
                </span>
                <Dictate projectId={pid}>
                  <textarea
                    value={request}
                    rows={3}
                    maxLength={800}
                    disabled={making}
                    placeholder={IDEAS[0]}
                    onChange={(e) => setRequest(e.target.value)}
                    aria-label="Describe the banner"
                    data-test="live-ai-request"
                  />
                </Dictate>
              </label>
              {!request && !changeOf && !copyOf && (
                <div className="live-ai-ideas" aria-label="Ideas">
                  {IDEAS.map((i) => (
                    <button key={i} className="small live-ai-idea" onClick={() => setRequest(i)} title={i} disabled={making}>
                      <span className="ellipsis">{i}</span>
                    </button>
                  ))}
                </div>
              )}
              <p className="small muted live-ai-hint">{copyOf ? 'A new banner with the same look whose game plays from viewers’ chat; the original stays as it is. ' : ''}The AI draws it with shapes, words and the Evani logo, and can show only live numbers from the list (YouTube, Evani Center, this stream). For a game, poll or quiz it can make a banner that plays with live chat: its game runs sealed off and is tried with stand-in chat first. You see a preview first; nothing is saved until you approve.</p>
              {making ? (
                <div className="live-ai-working row" role="status" aria-live="polite" data-test="live-ai-working">
                  <span className="live-ai-spin" aria-hidden="true" />
                  <span className="ellipsis">
                    {work?.words ?? 'Designing your banner…'}
                    {work ? ` (try ${work.attempt} of ${work.of})` : ''}
                  </span>
                  <span className="spacer" />
                  <button className="small" onClick={() => void api.liveBannerAiCancel(pid, null)} data-test="live-ai-stop">
                    Stop
                  </button>
                </div>
              ) : (
                <div className="live-layout-row">
                  <button className="primary small" disabled={!request.trim() && !copyOf} onClick={() => make(request, copyOf ? { copyOf } : { changeOf })} data-test="live-ai-make">
                    {copyOf ? 'Make the playing copy' : changeOf ? 'Make the change' : 'Make my banner'}
                  </button>
                  <button className="small" onClick={close} data-test="live-ai-close">
                    Cancel
                  </button>
                </div>
              )}
            </>
          )}

          {problem && !making && (
            <p className="error-line small live-ai-msg" role="alert" data-test="live-ai-problem">
              {problem}
            </p>
          )}

          {draft && (
            <div className="live-ai-draft" data-test="live-ai-draft">
              <div className="live-ai-title">
                <b className="ellipsis" title={draft.name}>
                  {draft.name}
                </b>
                <span className="small muted ellipsis">
                  {draft.width} × {draft.height}
                  {draft.attempts > 1 ? ` · made on try ${draft.attempts}` : ''}
                </span>
              </div>
              <div className="live-ai-shot" data-test="live-ai-preview">
                <img src={draft.preview} alt={`Preview of ${draft.name}, drawn with sample numbers`} draggable={false} />
              </div>
              <p className="small live-ai-summary">
                <span className="live-chip draft" data-test="live-ai-draft-chip">
                  Draft: not on the stream yet
                </span>{' '}
                {draft.summary}
              </p>
              {draft.interactive && (
                <div className="live-layout-row live-ai-chat" data-test="live-ai-draft-chat">
                  <span className="live-chip chat">Reads chat</span>
                  {draft.interactive.say && <span className="live-chip off">Can post in chat: off until you switch it on</span>}
                  <span className="small muted live-ai-how">Tried with stand-in chat: the preview shows it after a few guesses.{draft.interactive.howToPlay ? ` How to play: ${draft.interactive.howToPlay}` : ''}</span>
                </div>
              )}
              {draft.copyOf && <p className="small muted">A new banner: “{sc.templates.find((t) => t.id === draft.copyOf)?.name ?? draft.copyOf}” stays as it is.</p>}
              {(draft.refused?.length ?? 0) > 0 && (
                // what the owner's locks kept from changing, one plain line each
                <ul className="small live-ai-refused" aria-label="Not done, because of your locks" data-test="live-ai-refused">
                  {draft.refused!.map((r) => (
                    <li key={r}>
                      <span aria-hidden="true">✕</span> Not done: {r}
                    </li>
                  ))}
                </ul>
              )}
              {draft.sources.length > 0 && (
                <p className="small muted live-ai-sources">
                  Live numbers it shows: {draft.sources.join(', ')}. The preview uses made-up sample values; YouTube’s numbers show only when ticked below.
                </p>
              )}
              {draft.note && <p className="small muted live-ai-note">{draft.note}</p>}
              {draft.warnings.length > 0 && (
                <ul className="small live-ai-warn" aria-label="Advice">
                  {draft.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
              {changing === null ? (
                <div className="live-layout-row">
                  <button
                    className="primary small"
                    disabled={busy.aiApprove}
                    onClick={() =>
                      act('aiApprove', async () => {
                        setError('')
                        const r = await api.liveBannerAiApprove(pid, draft.draftId).catch((e) => ({ ok: false as const, error: errorText(e) }))
                        if (!r.ok) setError(r.error)
                        else {
                          setSaid(r.words)
                          setDraft(null)
                          setOpen(false)
                          setRequest('')
                          setChangeOf(null)
                          setCopyOf(null)
                        }
                        return { ok: true }
                      })
                    }
                    title="Save it in this project and switch the banner to it (while live, with a cross-fade)"
                    data-test="live-ai-approve"
                  >
                    Approve and use it
                  </button>
                  <button className="small" disabled={busy.aiApprove} onClick={() => setChanging('')} data-test="live-ai-change">
                    Change…
                  </button>
                  <button className="small" disabled={busy.aiApprove} onClick={close} title="Throw the draft away: nothing changes on the stream" data-test="live-ai-cancel">
                    Discard
                  </button>
                </div>
              ) : (
                <>
                  <label className="live-ai-field">
                    <span className="small muted">What should be different?</span>
                    <Dictate projectId={pid}>
                      <textarea value={changing} rows={2} maxLength={800} disabled={making} placeholder="Make the strip red and the numbers bigger" onChange={(e) => setChanging(e.target.value)} aria-label="What should change" data-test="live-ai-change-text" />
                    </Dictate>
                  </label>
                  {making ? (
                    <div className="live-ai-working row" role="status" aria-live="polite">
                      <span className="live-ai-spin" aria-hidden="true" />
                      <span className="ellipsis">
                        {work?.words ?? 'Changing your banner…'}
                        {work ? ` (try ${work.attempt} of ${work.of})` : ''}
                      </span>
                      <span className="spacer" />
                      <button className="small" onClick={() => void api.liveBannerAiCancel(pid, null)}>
                        Stop
                      </button>
                    </div>
                  ) : (
                    <div className="live-layout-row">
                      <button className="primary small" disabled={!changing.trim()} onClick={() => make(changing, { fromDraft: draft.draftId, changeOf: draft.changeOf })} data-test="live-ai-change-go">
                        Make the change
                      </button>
                      <button className="small" onClick={() => setChanging(null)}>
                        Back
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
