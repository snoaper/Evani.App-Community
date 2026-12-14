// Evani Live › Project Setup › Planner (redesign step 2; the owner: "plan ahead, maybe five weeks ahead, then just
// come on and hit go"): five weeks of planned streams for this project (src/shared/liveShow.ts planWeeks), and a
// planned stream's details: when, title, description, tagline, tags, thumbnail, opening scene, playlist, notes,
// who can watch and a script. "Draft with AI" fills the words from a short note (the owner's Claude plan,
// src/main/liveShowAi.ts) and saves them at once, with Undo; "Make thumbnail" asks the project's existing image
// route. On the day, Live Studio's "Load today's plan" fills This stream and opens Review & go live.
//
// Schedule on YouTube (the owner, 8 Dec 2026: "if you have a planner, you can click it and say whether or not to
// schedule it on YouTube"): a plain review first (what goes to YouTube, and that a public event shows on the
// channel at once), then a scheduled event on the owner's click (src/main/livePlanYtCore.ts). A scheduled plan
// shows its time and a link; an edit offers to update the event; Unschedule asks first; an event removed or
// changed on YouTube itself is said plainly. Going live from the plan uses that same event.
//
// Re-schedule (the owner, 8 Dec 2026: "I started it way early and stopped it, so I just need to re-schedule it"):
// when the linked event has run, is on air or is gone, the same review (with the start time to pick) makes a new
// scheduled event and relinks the plan to it. The old event is never changed; it stays a small "earlier" link.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { PLAN_PRIVACIES, PLAN_WEEKS, PRIVACY_WORD, SCHEDULE_LEAD_MS, canReschedule, fieldWords, newShowId, planPrivacy, planThumbWords, planWeeks, sameDay, scheduleReview, startOfWeek, type PlanPrivacy, type PlanYtView, type PlannedStream } from '../../../shared/liveShow'
import { api } from '../util'
import Dictate from './Dictate'
import type { Act, Busy } from './LiveStudio'

const DAY = 86_400_000
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

const pad = (n: number) => String(n).padStart(2, '0')
export const localInput = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const timeOf = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dayWords = (t: number) => new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
const monthWords = (t: number) => new Date(t).toLocaleDateString([], { month: 'short' })
const whenWords = (t: number) => `${dayWords(t)}, ${timeOf(t)}`

const blankPlan = (at: number, taken: string[]): PlannedStream => ({ id: newShowId(taken, 'plan'), at, title: '', description: '', tagline: '', tags: [], thumbnail: null, scene: null, playlist: '', notes: '', scriptId: null, broadcastId: null, privacy: null, yt: null })

function tagsOf(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

// a chip's YouTube mark: scheduled, or needs a look (removed, changed there)
const chipState = (p: PlannedStream, yt: PlanYtView | undefined): string => (!p.broadcastId ? '' : yt?.state === 'removed' ? ' gone' : yt?.state === 'changedThere' ? ' warn' : ' sched')
const chipWords = (p: PlannedStream, yt: PlanYtView | undefined): string => (!p.broadcastId ? '' : yt?.state === 'removed' ? ' · removed on YouTube' : yt?.state === 'changedThere' ? ' · changed on YouTube' : ' · scheduled on YouTube')

// review: Schedule on YouTube, or (again) Re-schedule with the start time picked in the review
type Ask = { kind: 'review'; privacy: PlanPrivacy; again?: { at: number } } | { kind: 'unschedule' | 'forget' | 'delete' }

export default function LivePlanner({ view, pid, act, busy, now = Date.now() }: { view: LiveView; pid: string; act: Act; busy: Busy; now?: number }) {
  const plans = view.show?.plans ?? []
  const [from, setFrom] = useState(() => startOfWeek(now))
  const weeks = useMemo(() => planWeeks(plans, from, now, PLAN_WEEKS), [plans, from, now])
  const [draft, setDraft] = useState<PlannedStream | null>(null)
  const [tagsText, setTagsText] = useState('')
  const [note, setNote] = useState('')
  const [ask, setAsk] = useState<Ask | null>(null)
  // "Draft with AI" saved it: Undo puts back the plan as it was (or removes the new one) and the form as it was
  const [undo, setUndo] = useState<{ planId: string; before: PlannedStream | null; form: PlannedStream; tags: string } | null>(null)
  const justSaved = useRef<string | null>(null)
  const draftIdRef = useRef<string | null>(null) // the plan open now (an answer for another plan leaves the form alone)
  const saved = draft ? plans.find((p) => p.id === draft.id) : undefined
  const dirty = !!draft && JSON.stringify(saved ?? null) !== JSON.stringify({ ...draft, tags: tagsOf(tagsText) })
  const drafting = !!draft && (view.show?.drafting ?? []).includes(draft.id)
  const thumb = draft ? view.show?.thumbs?.[draft.id] : undefined
  const scenes = view.scene?.scenes ?? []
  const scripts = view.show?.scripts ?? []
  const ytViews = view.show?.yt ?? {}
  const projectPrivacy = view.settings.privacy as PlanPrivacy
  const anyScheduled = plans.some((p) => p.broadcastId)
  draftIdRef.current = draft?.id ?? null

  // how the scheduled events stand on YouTube: asked as the planner opens (main asks at most once a minute)
  useEffect(() => {
    if (anyScheduled && view.youtube.signedIn) void api.liveShow(pid, { op: 'ytCheck' }).catch(() => undefined)
  }, [pid, anyScheduled, view.youtube.signedIn])

  const open = (p: PlannedStream) => {
    setDraft(structuredClone(p))
    setTagsText(p.tags.join(', '))
    setNote('')
    setAsk(null)
    setUndo((u) => (u && u.planId === p.id ? u : null))
  }
  // what main saved (cleaned) comes back: the open plan follows it once, so it doesn't stay "not saved"
  const savedKey = saved ? JSON.stringify(saved) : ''
  useEffect(() => {
    if (saved && justSaved.current === saved.id) {
      justSaved.current = null
      open(saved)
    }
  }, [savedKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // the thumbnail is main's (Make thumbnail, Browse…, a made picture attached): the open form follows it, keeping
  // the owner's other edits (it used to keep null, so the row said "Ready: null" and a Save wiped the picture)
  const savedThumb = saved?.thumbnail ?? null
  useEffect(() => {
    if (saved) setDraft((d) => (d && d.id === saved.id && d.thumbnail !== savedThumb ? { ...d, thumbnail: savedThumb } : d))
  }, [saved?.id, savedThumb]) // eslint-disable-line react-hooks/exhaustive-deps
  const newOn = (day: number) => {
    const at = day + 19 * 3600_000 // 7 pm by default
    open(blankPlan(at < now ? now + 3600_000 - (now % 3600_000) : at, plans.map((p) => p.id)))
  }
  const set = (patch: Partial<PlannedStream>) => setDraft((d) => (d ? { ...d, ...patch } : d))
  const save = () => {
    if (!draft) return
    const value = { ...draft, tags: tagsOf(tagsText) }
    justSaved.current = draft.id
    setUndo(null)
    act('planSave', () => api.liveShow(pid, { op: 'savePlan', value }), draft.broadcastId ? 'Planned stream saved. Update the YouTube event when you’re ready.' : 'Planned stream saved.')
  }
  const removePlan = async (id: string) => {
    const r = await api.liveShow(pid, { op: 'plans', value: plans.filter((p) => p.id !== id) })
    if (r.ok) setDraft(null)
    return r
  }
  const remove = () => {
    if (!draft) return
    if (saved?.broadcastId) return setAsk({ kind: 'delete' })
    const id = draft.id
    act('planSave', () => removePlan(id), 'Planned stream removed.')
  }
  // the draft is saved by main the moment it arrives (even if this editor has closed meanwhile)
  const aiDraft = () => {
    if (!draft) return
    const form = { ...draft, tags: tagsOf(tagsText) }
    const tags = tagsText
    act('planDraft', async () => {
      const r = await api.liveShow(pid, { op: 'draft', value: { note, planId: form.id, when: dayWords(form.at), plan: form } })
      if (r.ok) {
        setDraft((d) => (d && d.id === form.id ? { ...d, title: r.draft.title, description: r.draft.description, tagline: r.draft.tagline, tags: r.draft.tags } : d))
        setTagsText((t) => (draftIdRef.current === form.id ? r.draft.tags.join(', ') : t))
        if (r.saved) setUndo({ planId: form.id, before: r.before ?? null, form, tags })
        return { ok: true }
      }
      return r
    })
  }
  const undoDraft = () => {
    const u = undo
    if (!u) return
    setUndo(null)
    act(
      'planSave',
      async () => {
        const r = u.before ? await api.liveShow(pid, { op: 'savePlan', value: u.before }) : await api.liveShow(pid, { op: 'plans', value: plans.filter((p) => p.id !== u.planId) })
        if (r.ok && draftIdRef.current === u.planId) {
          setDraft(structuredClone(u.form))
          setTagsText(u.tags)
        }
        return r
      },
      u.before ? 'The AI draft was undone.' : 'The AI draft was undone; the new plan isn’t saved.'
    )
  }

  // ---- YouTube ----
  const yt = draft ? ytViews[draft.id] : undefined
  const sched = saved?.broadcastId ? saved : null
  const reviewAt = ask?.kind === 'review' && ask.again ? ask.again.at : (draft?.at ?? 0)
  const review = draft && ask?.kind === 'review' ? scheduleReview({ plan: { ...draft, at: reviewAt, privacy: ask.privacy }, projectPrivacy, signedIn: view.youtube.signedIn, channel: view.youtube.channel, thumbReady: thumb === 'ready', saved: !!saved && !dirty, now, when: whenWords(reviewAt) }) : null
  const schedule = () => {
    if (!draft || ask?.kind !== 'review' || !review || review.problems.length) return
    const id = draft.id
    const privacy = ask.privacy
    const again = ask.again
    setAsk(null)
    justSaved.current = id
    act('planYt', () => api.liveShow(pid, again ? { op: 'reschedule', value: { planId: id, privacy, at: again.at, confirmed: true } } : { op: 'schedule', value: { planId: id, privacy, confirmed: true } }))
  }
  const updateYt = () => {
    if (!draft) return
    justSaved.current = draft.id
    act('planYt', () => api.liveShow(pid, { op: 'ytUpdate', value: { planId: draft.id } }))
  }
  const unschedule = (thenDelete: boolean) => {
    if (!draft) return
    const id = draft.id
    setAsk(null)
    justSaved.current = id
    act('planYt', async () => {
      const r = await api.liveShow(pid, { op: 'unschedule', value: { planId: id, confirmed: true } })
      return r.ok && thenDelete ? removePlan(id) : r
    })
  }
  const openYt = (where: 'watch' | 'studio' | 'prev') => draft && act('planYtOpen', () => api.liveShow(pid, { op: 'ytOpen', planId: draft.id, where }))
  const tooSoon = !!draft && draft.at < now + SCHEDULE_LEAD_MS

  return (
    <div className={`lpl${draft ? ' editing' : ''}`} data-test="lpl-planner">
      <section className="lsu-card lpl-cal" aria-label="Planned streams" data-test="lpl-calendar">
        <div className="lpl-cal-head">
          <h3>Planner</h3>
          <span className="small muted">{plans.filter((p) => p.at >= now - DAY).length} planned ahead</span>
          <span className="spacer" />
          <button type="button" className="small" onClick={() => setFrom(from - 7 * DAY)} aria-label="A week earlier" data-test="lpl-prev">
            ‹
          </button>
          <button type="button" className="small" onClick={() => setFrom(startOfWeek(now))} data-test="lpl-today">
            This week
          </button>
          <button type="button" className="small" onClick={() => setFrom(from + 7 * DAY)} aria-label="A week later" data-test="lpl-next">
            ›
          </button>
        </div>
        <div className="lpl-grid" role="grid" aria-label={`${PLAN_WEEKS} weeks`}>
          {WEEKDAYS.map((w) => (
            <span key={w} className="lpl-wd small muted" role="columnheader">
              {w}
            </span>
          ))}
          {weeks.flat().map((d) => {
            const date = new Date(d.at)
            return (
              <div key={d.at} role="gridcell" className={`lpl-day${d.today ? ' today' : ''}${d.past ? ' past' : ''}${draft && sameDay(draft.at, d.at) ? ' on' : ''}`} data-test="lpl-day">
                <button type="button" className="lpl-date" disabled={d.past} onClick={() => newOn(d.at)} title={d.past ? dayWords(d.at) : `Plan a stream on ${dayWords(d.at)}`} data-test="lpl-day-add">
                  <span>{date.getDate() === 1 || d === weeks[0][0] ? `${date.getDate()} ${monthWords(d.at)}` : date.getDate()}</span>
                  {!d.past && (
                    <span className="lpl-add" aria-hidden="true">
                      ＋
                    </span>
                  )}
                </button>
                {d.plans.map((p) => (
                  <button key={p.id} type="button" className={`lpl-chip${draft?.id === p.id ? ' on' : ''}${chipState(p, ytViews[p.id])}`} onClick={() => open(p)} title={`${timeOf(p.at)} · ${p.title || 'Untitled stream'}${chipWords(p, ytViews[p.id])}`} data-test="lpl-chip" data-plan={p.id}>
                    <b>
                      {p.broadcastId && (
                        <span className="lpl-chip-yt" aria-hidden="true">
                          {ytViews[p.id]?.state === 'removed' ? '⚠' : '▶'}
                        </span>
                      )}
                      {timeOf(p.at)}
                    </b>
                    <span className="ellipsis">{p.title || 'Untitled stream'}</span>
                  </button>
                ))}
              </div>
            )
          })}
        </div>
      </section>

      {draft ? (
        <section className="lsu-card lpl-edit" aria-label="Planned stream" data-test="lpl-editor">
          <div className="lpl-cal-head">
            <h3 className="ellipsis">{saved ? draft.title || 'Untitled stream' : 'New planned stream'}</h3>
            <span className="spacer" />
            <button type="button" className="ls-x" aria-label="Close" onClick={() => setDraft(null)} data-test="lpl-close">
              ×
            </button>
          </div>
          <div className="lpl-ai" data-test="lpl-ai">
            <Dictate projectId={pid}>
              <input value={note} maxLength={600} onChange={(e) => setNote(e.target.value)} placeholder="A short note: what this stream is about" aria-label="A short note for the AI" data-test="lpl-note" />
            </Dictate>
            <button type="button" disabled={!note.trim() || drafting || busy.planDraft} onClick={aiDraft} title="Writes the title, description, tagline and tags on your Claude plan, and saves them" data-test="lpl-draft">
              {drafting || busy.planDraft ? 'Drafting…' : '✨ Draft with AI'}
            </button>
          </div>
          {undo && undo.planId === draft.id && (
            <div className="lpl-saved small" role="status" data-test="lpl-autosaved">
              <span className="ellipsis">✓ The AI’s draft is saved. You can still change it.</span>
              <button type="button" className="small" disabled={busy.planSave} onClick={undoDraft} data-test="lpl-undo-draft">
                Undo
              </button>
            </div>
          )}
          <label className="lsu-row">
            <span className="lsu-label">Date and time</span>
            <input type="datetime-local" value={localInput(draft.at)} onChange={(e) => e.target.value && set({ at: new Date(e.target.value).getTime() })} data-test="lpl-at" />
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Title</span>
            <Dictate projectId={pid}>
              <input value={draft.title} maxLength={100} onChange={(e) => set({ title: e.target.value })} placeholder="What the stream is called on YouTube" data-test="lpl-title" />
            </Dictate>
          </label>
          <label className="lsu-row top">
            <span className="lsu-label">Description</span>
            <Dictate projectId={pid}>
              <textarea rows={3} value={draft.description} onChange={(e) => set({ description: e.target.value })} data-test="lpl-description" />
            </Dictate>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Tagline</span>
            <Dictate projectId={pid}>
              <input value={draft.tagline} maxLength={80} onChange={(e) => set({ tagline: e.target.value })} placeholder="One line for the banner" data-test="lpl-tagline" />
            </Dictate>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Tags</span>
            <Dictate projectId={pid}>
              <input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="gamedev, indie, devlog" data-test="lpl-tags" />
            </Dictate>
          </label>
          <div className="lsu-row lpl-thumb-row">
            <span className="lsu-label">Thumbnail</span>
            <span className="lpl-thumb-line">
              <span className="small ellipsis" title={(saved?.thumbnail ?? draft.thumbnail) || ''} data-test="lpl-thumb">
                {planThumbWords(saved?.thumbnail ?? draft.thumbnail, thumb)}
              </span>
              <span className="lpl-thumb-btns">
                <button type="button" className="small" disabled={!saved || busy.planThumb || thumb === 'making'} title={!saved ? 'Save the planned stream first' : thumb === 'making' ? 'Already asked for: it is attached when it is saved' : 'Asks this project’s image route; any paid use shows its own approval card'} onClick={() => act('planThumb', () => api.liveShow(pid, { op: 'thumbnail', planId: draft.id }))} data-test="lpl-make-thumb">
                  🖼 Make thumbnail
                </button>
                <button type="button" className="small" disabled={!saved || busy.planBrowse} title={saved ? 'Pick a PNG or JPEG on this computer: it is made 1280x720 and attached' : 'Save the planned stream first'} onClick={() => act('planBrowse', () => api.liveShow(pid, { op: 'browseThumb', planId: draft.id }))} data-test="lpl-browse-thumb">
                  📁 Browse…
                </button>
              </span>
            </span>
          </div>
          <label className="lsu-row">
            <span className="lsu-label">Who can watch</span>
            <select value={draft.privacy ?? ''} onChange={(e) => set({ privacy: (e.target.value || null) as PlanPrivacy | null })} title="Who can see it on YouTube once it is scheduled" data-test="lpl-privacy">
              <option value="">Project Setup’s choice ({PRIVACY_WORD[projectPrivacy] ?? projectPrivacy})</option>
              {PLAN_PRIVACIES.map((p) => (
                <option key={p} value={p}>
                  {PRIVACY_WORD[p]}
                </option>
              ))}
            </select>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Opening scene</span>
            <select value={draft.scene ?? ''} onChange={(e) => set({ scene: e.target.value || null })} data-test="lpl-scene">
              <option value="">Project Setup’s starting scene</option>
              <option value="intro">Intro</option>
              {scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="lsu-row top">
            <span className="lsu-label">Playlist</span>
            <Dictate projectId={pid}>
              <textarea rows={2} value={draft.playlist} onChange={(e) => set({ playlist: e.target.value })} placeholder="Music, games or segments in order" data-test="lpl-playlist" />
            </Dictate>
          </label>
          <label className="lsu-row top">
            <span className="lsu-label">Notes</span>
            <Dictate projectId={pid}>
              <textarea rows={2} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Just for you" data-test="lpl-notes" />
            </Dictate>
          </label>
          <label className="lsu-row">
            <span className="lsu-label">Script</span>
            <select value={draft.scriptId ?? ''} onChange={(e) => set({ scriptId: e.target.value || null })} data-test="lpl-script">
              <option value="">None</option>
              {scripts.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            {draft.scriptId && saved?.scriptId === draft.scriptId && (
              <button type="button" className="small" disabled={!!view.show?.running} onClick={() => act('script', () => api.liveShow(pid, { op: 'runScript', scriptId: draft.scriptId, from: 'the planner' }), 'Script started.')} data-test="lpl-run-script">
                ▶ Run
              </button>
            )}
          </label>

          <YouTubeBox
            plan={sched}
            yt={yt}
            busy={!!busy.planYt}
            canSchedule={!!saved && !dirty && !tooSoon}
            scheduleHint={!saved || dirty ? 'Save it first' : tooSoon ? 'Pick a time at least a few minutes from now' : 'Shows what goes to YouTube before anything is sent'}
            onSchedule={() => draft && setAsk({ kind: 'review', privacy: planPrivacy(draft, projectPrivacy) })}
            onUpdate={updateYt}
            onUnschedule={() => setAsk({ kind: 'unschedule' })}
            onForget={() => setAsk({ kind: 'forget' })}
            onReschedule={() => draft && setAsk({ kind: 'review', privacy: planPrivacy(draft, projectPrivacy), again: { at: draft.at } })}
            canReschedule={!!saved && !dirty}
            onOpen={openYt}
            dirty={dirty}
          />

          <div className="ls-modal-foot">
            <button type="button" className="primary" disabled={!dirty || busy.planSave} onClick={save} data-test="lpl-save">
              💾 Save
            </button>
            {saved && (
              <button type="button" className="text-button" disabled={busy.planSave || busy.planYt} onClick={remove} data-test="lpl-delete">
                Delete
              </button>
            )}
            <span className="small muted">{dirty ? 'Not saved yet.' : 'Saved for this project.'}</span>
          </div>
        </section>
      ) : (
        <section className="lsu-card lpl-edit lpl-empty" aria-label="Planned stream" data-test="lpl-editor-empty">
          <h3>Plan a stream</h3>
          <p className="muted">Click a day to plan a stream, or a planned one to change it. You can schedule it on YouTube ahead, so it shows on your channel as an upcoming live stream. On the day, Live Studio offers “Load today’s plan”, then the usual Review &amp; go live.</p>
        </section>
      )}

      {draft && review && ask?.kind === 'review' && (
        <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && setAsk(null)}>
          <div className="ls-modal lpl-review" role="dialog" aria-modal="true" aria-labelledby="lpl-review-title" data-test="lpl-review">
            <div className="ls-modal-head">
              <h2 id="lpl-review-title">{ask.again ? 'Re-schedule on YouTube?' : 'Schedule on YouTube?'}</h2>
              <button type="button" className="ls-x" aria-label="Close" onClick={() => setAsk(null)}>
                ×
              </button>
            </div>
            {ask.again ? (
              <p className="small muted" data-test="lpl-review-again">
                Nothing has been sent yet. This makes a <b>new</b> upcoming live event on your channel with these details, and links this plan to it. The earlier event isn’t changed or removed: it stays on your channel exactly as it is now.
              </p>
            ) : (
              <p className="small muted">Nothing has been sent yet. This makes an upcoming live event on your channel with these details. You can change or remove it later.</p>
            )}
            <dl className="ls-review-rows">
              {review.rows.map((r) => (
                <div key={r.test} data-test={`lpl-review-${r.test}`} className={r.test === 'privacy' && review.publicFacing ? 'public' : ''}>
                  <dt>{r.label}</dt>
                  <dd>
                    {r.test === 'when' && ask.again ? (
                      <input type="datetime-local" value={localInput(ask.again.at)} onChange={(e) => e.target.value && setAsk({ ...ask, again: { at: new Date(e.target.value).getTime() } })} aria-label="Starts" data-test="lpl-review-at" />
                    ) : r.test === 'privacy' ? (
                      <span className="lpl-review-privacy">
                        <select value={ask.privacy} onChange={(e) => setAsk({ ...ask, privacy: e.target.value as PlanPrivacy })} aria-label="Who can watch" data-test="lpl-review-privacy-pick">
                          {PLAN_PRIVACIES.map((p) => (
                            <option key={p} value={p}>
                              {PRIVACY_WORD[p]}
                            </option>
                          ))}
                        </select>
                        <span className="small">{r.value}</span>
                      </span>
                    ) : (
                      <span className="lpl-review-value">{r.value}</span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            {review.publicFacing && (
              <p className="lpl-public small" role="note" data-test="lpl-review-public">
                👁 This is public. The upcoming event appears on your channel for everyone as soon as you schedule it.
              </p>
            )}
            {review.problems.length > 0 && (
              <ul className="error-line small lpl-problems" role="alert" data-test="lpl-review-problems">
                {review.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}
            <div className="ls-modal-foot">
              <button type="button" onClick={() => setAsk(null)} data-test="lpl-review-back">
                Back
              </button>
              <span className="spacer" />
              <button type="button" className="primary" disabled={review.problems.length > 0 || busy.planYt} onClick={schedule} data-test="lpl-review-yes">
                {ask.again ? '📅 Schedule the new event' : '📅 Schedule it'}
              </button>
            </div>
          </div>
        </div>
      )}

      {draft && sched && ask && ask.kind !== 'review' && (
        <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && setAsk(null)}>
          <div className="ls-modal ls-modal-small" role="alertdialog" aria-modal="true" aria-labelledby="lpl-unschedule-title" data-test="lpl-unschedule">
            <h2 id="lpl-unschedule-title">{ask.kind === 'delete' ? 'Delete this plan and its YouTube event?' : ask.kind === 'forget' ? 'Forget the YouTube event?' : 'Remove the event from YouTube?'}</h2>
            <p>
              {ask.kind === 'forget'
                ? 'It’s already gone from YouTube, so nothing more is removed there. The plan stays here and you can schedule it again.'
                : `“${sched.title || 'Untitled stream'}” on ${whenWords(sched.at)} disappears from your channel’s upcoming streams, and anyone who set a reminder won’t get one. ${ask.kind === 'delete' ? 'The plan is deleted here too.' : 'The plan stays here, so you can still go live on the day.'}`}
            </p>
            <div className="ls-modal-foot">
              <button type="button" onClick={() => setAsk(null)} autoFocus data-test="lpl-unschedule-no">
                Keep it
              </button>
              <span className="spacer" />
              <button type="button" className="danger" disabled={busy.planYt} onClick={() => unschedule(ask.kind === 'delete')} data-test="lpl-unschedule-yes">
                {ask.kind === 'delete' ? 'Delete both' : ask.kind === 'forget' ? 'Forget it' : 'Remove from YouTube'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// The YouTube part of a planned stream: not scheduled (Schedule on YouTube), scheduled (time, link, Unschedule),
// changed here (Update the YouTube event), changed or removed on YouTube itself, live now, or run. Removed, live
// and run offer Re-schedule (a new event; the old one stays as it is); after it, the old one is an "earlier" link.
function YouTubeBox(p: { plan: PlannedStream | null; yt: PlanYtView | undefined; busy: boolean; canSchedule: boolean; scheduleHint: string; dirty: boolean; canReschedule: boolean; onSchedule: () => void; onUpdate: () => void; onUnschedule: () => void; onForget: () => void; onReschedule: () => void; onOpen: (where: 'watch' | 'studio' | 'prev') => void }) {
  const { plan, yt } = p
  const again = (
    <button type="button" className="small primary" disabled={p.busy || !p.canReschedule} title={p.canReschedule ? 'Makes a new scheduled YouTube event for this plan. The earlier one stays on your channel as it is.' : 'Save it first'} onClick={p.onReschedule} data-test="lpl-reschedule">
      {p.busy ? 'Scheduling…' : '📅 Re-schedule'}
    </button>
  )
  if (!plan?.broadcastId) {
    return (
      <div className="lpl-yt" data-test="lpl-yt">
        <span className="lsu-label">YouTube</span>
        <div className="lpl-yt-body">
          <span className="small" data-test="lpl-sched-state">
            Not scheduled yet. It can still go live on the day.
          </span>
          <div className="lpl-yt-acts">
            <button type="button" className="small" disabled={!p.canSchedule || p.busy} title={p.scheduleHint} onClick={p.onSchedule} data-test="lpl-schedule">
              {p.busy ? 'Scheduling…' : '📅 Schedule on YouTube'}
            </button>
          </div>
        </div>
      </div>
    )
  }
  const state = yt?.state ?? 'unknown'
  const sent = plan.yt
  const at = sent?.at ?? plan.at
  const priv = sent?.privacy ?? plan.privacy
  if (state === 'removed') {
    return (
      <div className="lpl-yt gone" data-test="lpl-yt">
        <span className="lsu-label">YouTube</span>
        <div className="lpl-yt-body">
          <span className="small" role="status" data-test="lpl-sched-state">
            ⚠ <b>Removed on YouTube.</b> This event isn’t on your channel any more. The plan is kept here, and you can still go live on the day.
          </span>
          <div className="lpl-yt-acts">
            {again}
            <button type="button" className="small" disabled={p.busy} onClick={p.onForget} data-test="lpl-forget">
              Forget it, so I can schedule again
            </button>
          </div>
        </div>
      </div>
    )
  }
  const here = state === 'live' || state === 'ended' ? [] : (yt?.changedHere ?? [])
  const offerAgain = canReschedule(state)
  const there = state === 'changedThere' ? (yt?.changedThere ?? []) : []
  return (
    <div className={`lpl-yt sched${there.length ? ' warn' : ''}`} data-test="lpl-yt">
      <span className="lsu-label">YouTube</span>
      <div className="lpl-yt-body">
        <span className="small" data-test="lpl-sched-state">
          {state === 'live' ? (
            <>
              <b>● Live on YouTube now.</b>
            </>
          ) : state === 'ended' ? (
            <>
              <b>✓ Went live on YouTube.</b> The event has run; its video is on your channel.
            </>
          ) : (
            <>
              <b>✓ Scheduled on YouTube</b> for {whenWords(at)}
              {priv ? ` · ${PRIVACY_WORD[priv]}` : ''}
            </>
          )}
        </span>
        {there.length > 0 && (
          <span className="small lpl-yt-note" role="status" data-test="lpl-changed-there">
            Changed on YouTube itself: the {fieldWords(there)}
            {there.includes('time') && yt?.remoteAt ? ` (YouTube now says ${whenWords(yt.remoteAt)})` : ''}
            {there.includes('title') && yt?.remoteTitle ? ` (now “${yt.remoteTitle}”)` : ''}. Going live still uses this event.
          </span>
        )}
        {offerAgain && (
          <span className="small muted lpl-yt-note" data-test="lpl-reschedule-hint">
            Started by mistake, or want another go? Re-schedule makes a new event for this plan’s time. This one stays on your channel as it is.
          </span>
        )}
        {here.length > 0 && !p.dirty && (
          <span className="small lpl-yt-note" role="status" data-test="lpl-changed-here">
            You changed the {fieldWords(here)} here. YouTube still shows the old {here.length === 1 ? 'one' : 'details'} until you update it.
          </span>
        )}
        <div className="lpl-yt-acts">
          {(here.length > 0 || there.length > 0) && state !== 'live' && state !== 'ended' && (
            <button type="button" className="small primary" disabled={p.busy || p.dirty} title={p.dirty ? 'Save it first' : 'Sends this plan’s time, title, description, privacy and thumbnail to the event'} onClick={p.onUpdate} data-test="lpl-yt-update">
              {p.busy ? 'Updating…' : '↻ Update the YouTube event'}
            </button>
          )}
          {offerAgain && again}
          <button type="button" className="small" onClick={() => p.onOpen('watch')} data-test="lpl-yt-open">
            ▶ Open on YouTube
          </button>
          {plan.prevBroadcastId && !offerAgain && (
            <button type="button" className="text-button small" onClick={() => p.onOpen('prev')} title="The event this plan had before you re-scheduled it. It is still on your channel, unchanged." data-test="lpl-yt-prev">
              Earlier event ↗
            </button>
          )}
          {state !== 'live' && state !== 'ended' && (
            <button type="button" className="small" disabled={p.busy} onClick={p.onUnschedule} data-test="lpl-unschedule-btn">
              Unschedule
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
