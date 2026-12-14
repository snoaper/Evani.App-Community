// Settings > Mail assistant (src/main/mailAssist.ts): the reviewer model and what the
// orchestrator may do with mail (both switches off by default), then for one project's Mail
// tab: its plain-English rules (add, edit, delete, automatic or ask first, Apply to existing
// mail), Rules activity, the Important list (Open / Dismiss) and the important-mail memory
// (view, add a note, forget, clear). Everything saves straight away.
//
// MailImportantList is also the Mail tab's "Important" view (MailPanel.tsx).

import { useEffect, useState } from 'react'
import {
  REVIEWER_MODELS,
  RULE_ACTIONS,
  RULE_MODES,
  RULE_STATE_LABEL,
  ruleActionText,
  type ImportantMail,
  type MailAssistView,
  type MemoryEntry,
  type PromptRule,
  type PromptRuleAction,
  type PromptRuleMode,
  type ReviewerModel
} from '../../../shared/mailAgent'
import { TESS_MAIL_SCOPE } from '../../../shared/mail'
import { userProjects } from '../../../shared/assistant'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow, Toggle, controlId } from './SettingRow'
import Dictate from './Dictate'
import '../mailAssist.css'

type RuleForm = { id?: string; text: string; action: PromptRuleAction; folder: string; mode: PromptRuleMode; enabled: boolean }
const BLANK: RuleForm = { text: '', action: 'move', folder: '', mode: 'ask', enabled: true }

const when = (ms: number): string => {
  if (!ms) return ''
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

const KIND_LABEL: Record<MemoryEntry['kind'], string> = { sender: 'Sender', domain: 'Domain', thread: 'Thread' }

function signals(e: MemoryEntry): string {
  const parts = Object.entries(e.counts)
    .filter(([, n]) => n)
    .map(([k, n]) => `${k} ${n}×`)
  return parts.join(', ')
}

// The Important list: flagged emails you haven't opened or dismissed. Open goes to the email
// in the Mail tab (onOpen); Dismiss takes it off the list.
export function MailImportantList({
  projectId,
  items,
  onChange,
  onOpen,
  busy: outerBusy
}: {
  projectId: string
  items: ImportantMail[]
  onChange: (v: MailAssistView) => void
  onOpen?: (item: ImportantMail) => void
  busy?: boolean
}) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const act = async (id: string, state: 'opened' | 'dismissed', item?: ImportantMail) => {
    setBusy(id)
    setError('')
    try {
      onChange(await api.mailAssistSetImportant(projectId, [id], state))
      if (item && onOpen) onOpen(item)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }
  if (!items.length) return <p className="muted small mail-assist-empty">Nothing flagged as important right now.</p>
  return (
    <>
      <ul className="mail-assist-important" data-test="mail-important-list">
        {items.map((x) => (
          <li key={x.id} data-test="mail-important-item">
            <div className="mail-assist-important-text">
              <div className="ellipsis">
                <b>{x.subject || '(no subject)'}</b>
              </div>
              <div className="muted small ellipsis">
                {x.from || 'Unknown sender'} · {when(x.at)} · {x.by === 'orchestrator' ? 'flagged by your orchestrator' : x.by === 'rule' ? 'your rule' : 'the reviewer'}
              </div>
              <div className="small mail-assist-why">{x.why}</div>
            </div>
            <div className="mail-assist-actions">
              {onOpen && (
                <button className="primary small" disabled={!!busy || outerBusy} onClick={() => void act(x.id, 'opened', x)}>
                  Open
                </button>
              )}
              <button className="small" disabled={!!busy || outerBusy} onClick={() => void act(x.id, 'dismissed')}>
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error && <div className="error-line">{error}</div>}
    </>
  )
}

// Which part to show: 'permissions' (what agents may do with mail, under Safety) and
// 'helper' (the reviewer, rules, activity and memory). Leave out for both.
export type MailPart = 'permissions' | 'helper'

export default function MailAssistSettings({ projectId, projectName, parts }: { projectId?: string; projectName?: string; parts?: MailPart[] }) {
  const [projects, setProjects] = useState<{ id: string; name: string }[]>(projectId ? [{ id: projectId, name: projectName ?? 'This project' }] : [])
  const [scope, setScope] = useState(projectId && projectId !== TESS_MAIL_SCOPE ? projectId : '')
  const [v, setV] = useState<MailAssistView | null>(null)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const [form, setForm] = useState<RuleForm | null>(null)
  const [folders, setFolders] = useState<string[]>([])
  const [noteEdit, setNoteEdit] = useState<{ kind: MemoryEntry['kind']; key: string; text: string } | null>(null)

  useEffect(() => {
    void api.getState().then((st) => {
      const list = userProjects(st.projects).map((p) => ({ id: p.id, name: p.name }))
      setProjects(list)
      setScope((s) => (s && list.some((p) => p.id === s) ? s : (list[0]?.id ?? '')))
    })
  }, [])

  const load = (id: string) => {
    if (!id) return
    void api
      .mailAssistGet(id)
      .then(setV)
      .catch((e) => setNote({ text: errorText(e), bad: true }))
  }
  useEffect(() => {
    setV(null)
    setForm(null)
    setFolders([])
    load(scope)
    if (!scope) return
    // Folder names for "Move to a folder", from the project's first connected account.
    void api
      .mailAccounts(scope)
      .then(async (accounts) => {
        const a = accounts.find((x) => x.status === 'connected')
        if (!a) return
        const list = await api.mailFolders(scope, a.id)
        setFolders(list.filter((f) => f.selectable && f.special !== 'inbox').map((f) => f.path))
      })
      .catch(() => undefined)
    return api.onMailAssistChanged((e) => {
      if (e.projectId === scope) load(scope)
    })
  }, [scope])

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what)
    setNote(null)
    try {
      await fn()
    } catch (e) {
      setNote({ text: errorText(e), bad: true })
    } finally {
      setBusy('')
    }
  }

  const setSetting = (patch: Parameters<typeof api.mailAssistSetSettings>[0]) =>
    run('settings', async () => {
      const s = await api.mailAssistSetSettings(patch)
      setV((x) => (x ? { ...x, settings: s } : x))
    })

  const saveRule = () =>
    run('rule', async () => {
      if (!form) return
      const next = await api.mailAssistSaveRule(scope, { ...(form.id ? { id: form.id } : {}), text: form.text, action: form.action, folder: form.folder, mode: form.mode, enabled: form.enabled })
      setV(next)
      setForm(null)
      setNote({ text: form.id ? 'Rule saved. If you changed its words, it looks at new mail again.' : 'Rule added. It looks at new mail from now on.' })
    })

  const patchRule = (r: PromptRule, patch: Partial<PromptRule>) =>
    run(`r:${r.id}`, async () => {
      setV(await api.mailAssistSaveRule(scope, { ...r, ...patch }))
    })

  const deleteRule = (r: PromptRule) =>
    run(`r:${r.id}`, async () => {
      setV(await api.mailAssistDeleteRule(scope, r.id))
      setNote({ text: 'Rule deleted.' })
    })

  const applyExisting = (ruleId?: string) =>
    run(ruleId ? `apply:${ruleId}` : 'apply', async () => {
      const r = await api.mailAssistApplyExisting(scope, ruleId)
      setV(r.view)
      const did = `Looked at ${r.checked} recent email${r.checked === 1 ? '' : 's'}: ${r.applied} sorted${r.waiting ? `, ${r.waiting} waiting for your OK` : ''}.`
      setNote({ text: r.problems.length ? `${did} ${r.problems.join(' ')}` : did, bad: !!r.problems.length && !r.checked })
    })

  const name = projects.find((p) => p.id === scope)?.name ?? 'this project'
  const s = v?.settings
  const has = (p: MailPart) => !parts || parts.includes(p)
  // Settings > Safety shows only what agents may do with mail; Evani Plus the rest.
  if (!has('helper'))
    return (
      <div className="mail-assist" data-test="mail-assist-settings">
        <SettingGroup title="Mail" hint={!scope ? 'Add a project with a Evani.Mail tab first.' : undefined}>
          <SettingRow id="mailAllowSend" more="Even when it's on, an email to someone you haven't written to before waits for your OK, and it sends at most a few emails an hour.">
            <Toggle id="mailAllowSend" checked={!!s?.allowSend} disabled={!s || !!busy} onChange={(on) => void setSetting({ allowSend: on })} />
          </SettingRow>
          <SettingRow id="mailAllowDelete" more="This only covers moving mail to the bin, where you can take it back out. Deleting an email for good always shows you a card first.">
            <Toggle id="mailAllowDelete" checked={!!s?.allowDelete} disabled={!s || !!busy} onChange={(on) => void setSetting({ allowDelete: on })} />
          </SettingRow>
          {note && <div className={note.bad ? 'error-line' : 'mail-done small'}>{note.text}</div>}
        </SettingGroup>
      </div>
    )

  return (
    <div className="mail-assist" data-test="mail-assist-settings">
      {has('permissions') && (
        <SettingGroup title="Mail">
          <SettingRow id="mailAllowSend" more="Even when it's on, an email to someone you haven't written to before waits for your OK, and it sends at most a few emails an hour.">
            <Toggle id="mailAllowSend" checked={!!s?.allowSend} disabled={!s || !!busy} onChange={(on) => void setSetting({ allowSend: on })} />
          </SettingRow>
          <SettingRow id="mailAllowDelete" more="This only covers moving mail to the bin, where you can take it back out. Deleting an email for good always shows you a card first.">
            <Toggle id="mailAllowDelete" checked={!!s?.allowDelete} disabled={!s || !!busy} onChange={(on) => void setSetting({ allowDelete: on })} />
          </SettingRow>
        </SettingGroup>
      )}

      <SettingGroup title="Mail helper">
        <SettingRow id="mailWatchImportant" more="Flagged mail shows in the Evani.Mail tab’s Important list, and one card lists it when you come back after being away.">
          <Toggle id="mailWatchImportant" checked={s?.watchImportant !== false} disabled={!s || !!busy} onChange={(on) => void setSetting({ watchImportant: on })} />
        </SettingRow>
        <SettingRow id="mailReviewer">
          <select id={controlId('mailReviewer')} value={s?.reviewerModel ?? 'haiku'} disabled={!s || !!busy} onChange={(e) => void setSetting({ reviewerModel: e.target.value as ReviewerModel })}>
            {REVIEWER_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup
        title="Mail rules"
        settingId="mailRules"
        hint={`For ${name}’s Evani.Mail tab. Rules only look at mail that arrives from now on; “Apply to existing mail” sorts the most recent emails already there.`}
        actions={
          projects.length > 1 ? (
            <select aria-label="Project" value={scope} onChange={(e) => setScope(e.target.value)} data-test="mail-assist-project">
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : undefined
        }
      >
        {!scope ? (
          <p className="muted small">Add a project first: rules belong to a project’s Evani.Mail tab.</p>
        ) : !v ? (
          <p className="muted small">Loading…</p>
        ) : (
          <div className="mail-assist-rules" data-test="mail-assist-rules">
            {!v.rules.length && !form && <p className="muted small mail-assist-empty">No rules yet. Add one in your own words, like “Invoices from suppliers go to Finance”.</p>}
            {v.rules.map((r) =>
              form?.id === r.id ? null : (
                <div key={r.id} className={`mail-assist-rule${r.enabled ? '' : ' off'}`} data-test="mail-assist-rule">
                  <Toggle id={`mailRule-${r.id}`} checked={r.enabled} disabled={!!busy} title={r.enabled ? 'On' : 'Off'} onChange={(on) => void patchRule(r, { enabled: on })} />
                  <div className="mail-assist-rule-text">
                    <div>{r.text}</div>
                    <div className="muted small">
                      Then {ruleActionText(r)}
                      {r.when ? ' · checked by sender, no model needed' : ''}
                    </div>
                  </div>
                  <select aria-label="Mode" value={r.mode} disabled={!!busy} onChange={(e) => void patchRule(r, { mode: e.target.value as PromptRuleMode })}>
                    {RULE_MODES.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <button className="text-button small" disabled={!!busy} onClick={() => setForm({ id: r.id, text: r.text, action: r.action, folder: r.folder ?? '', mode: r.mode, enabled: r.enabled })}>
                    Edit
                  </button>
                  <button className="text-button small" disabled={!!busy || !r.enabled} title="Sort the most recent emails already in the Inbox with this rule" onClick={() => void applyExisting(r.id)}>
                    {busy === `apply:${r.id}` ? 'Applying…' : 'Apply to existing'}
                  </button>
                  <button className="icon-button small" disabled={!!busy} title="Delete this rule" onClick={() => void deleteRule(r)}>
                    ×
                  </button>
                </div>
              )
            )}
            {form ? (
              <form
                className="mail-assist-form"
                data-test="mail-assist-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void saveRule()
                }}
              >
                <Dictate>
                  <input
                    autoFocus
                    value={form.text}
                    maxLength={300}
                    placeholder="e.g. Newsletters: archive after reading"
                    onChange={(e) => setForm({ ...form, text: e.target.value })}
                    data-test="mail-assist-rule-text"
                  />
                </Dictate>
                <div className="mail-assist-form-row">
                  <span className="muted small">Then</span>
                  <select value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value as PromptRuleAction })} data-test="mail-assist-rule-action">
                    {RULE_ACTIONS.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                  {form.action === 'move' && (
                    <>
                      <Dictate>
                        <input
                          className="mail-assist-folder"
                          list="mail-assist-folders"
                          value={form.folder}
                          placeholder="Folder"
                          onChange={(e) => setForm({ ...form, folder: e.target.value })}
                          data-test="mail-assist-rule-folder"
                        />
                      </Dictate>
                      <datalist id="mail-assist-folders">
                        {folders.map((f) => (
                          <option key={f} value={f} />
                        ))}
                      </datalist>
                    </>
                  )}
                  <select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as PromptRuleMode })} data-test="mail-assist-rule-mode">
                    {RULE_MODES.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <span className="spacer" />
                  <button type="button" disabled={busy === 'rule'} onClick={() => setForm(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="primary" disabled={busy === 'rule' || !form.text.trim() || (form.action === 'move' && !form.folder.trim())} data-test="mail-assist-rule-save">
                    {busy === 'rule' ? 'Saving…' : form.id ? 'Save rule' : 'Add rule'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="row">
                <button className="text-button" disabled={!!busy} onClick={() => setForm({ ...BLANK })} data-test="mail-assist-add">
                  + Add a rule
                </button>
                <span className="spacer" />
                {v.rules.some((r) => r.enabled) && (
                  <button disabled={!!busy} onClick={() => void applyExisting()} title="Sort the most recent emails already in the Inbox with all your rules">
                    {busy === 'apply' ? 'Applying…' : 'Apply to existing mail'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {note && <div className={note.bad ? 'error-line' : 'mail-done small'}>{note.text}</div>}
      </SettingGroup>

      {v && (
        <>
          <SettingGroup title="Rules activity" settingId="mailRulesActivity">
            {!v.activity.length ? (
              <p className="muted small mail-assist-empty">Nothing yet: your rules haven’t seen new mail.</p>
            ) : (
              <ul className="mail-assist-activity" data-test="mail-assist-activity">
                {v.activity.slice(0, 40).map((a) => (
                  <li key={a.id}>
                    <span className={`mail-assist-state ${a.state}`}>{RULE_STATE_LABEL[a.state]}</span>
                    <span className="muted small">{when(a.at)}</span>
                    <span className="ellipsis">
                      {a.ruleText ? <b>{a.ruleText}</b> : <span className="muted">No rule</span>} · {a.from || 'unknown'}: “{a.subject || '(no subject)'}” · {a.detail}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </SettingGroup>

          <SettingGroup
            title="Important-mail memory"
            settingId="mailMemory"
            hint="What the reviewer keeps in mind about who and what matters to you, learnt from what you open, answer, dismiss and flag. Add a note to steer it."
            actions={
              v.memory.length ? (
                <button
                  className="small"
                  disabled={!!busy}
                  data-test="mail-memory-clear"
                  onClick={() =>
                    void run('clear', async () => {
                      setV(await api.mailAssistClearMemory(scope))
                      setNote({ text: 'Memory cleared.' })
                    })
                  }
                >
                  Clear memory
                </button>
              ) : undefined
            }
          >
            {!v.memory.length ? (
              <p className="muted small mail-assist-empty">Empty. It fills in as you open, answer and flag mail.</p>
            ) : (
              <ul className="mail-assist-memory" data-test="mail-memory-list">
                {v.memory.slice(0, 60).map((e) => (
                  <li key={`${e.kind}:${e.key}`}>
                    <span className="mail-assist-kind">{KIND_LABEL[e.kind]}</span>
                    <div className="mail-assist-memory-text">
                      <div className="ellipsis">{e.key}</div>
                      <div className="muted small ellipsis">
                        {signals(e)}
                        {e.reasons.length ? ` · ${e.reasons[e.reasons.length - 1]}` : ''}
                      </div>
                      {noteEdit?.kind === e.kind && noteEdit.key === e.key ? (
                        <form
                          className="mail-assist-note-edit"
                          onSubmit={(ev) => {
                            ev.preventDefault()
                            void run(`m:${e.key}`, async () => {
                              setV(await api.mailAssistEditMemory(scope, e.kind, e.key, { note: noteEdit.text }))
                              setNoteEdit(null)
                            })
                          }}
                        >
                          <Dictate>
                            <input autoFocus value={noteEdit.text} maxLength={200} placeholder="e.g. My accountant: always important" onChange={(ev) => setNoteEdit({ ...noteEdit, text: ev.target.value })} />
                          </Dictate>
                          <button type="submit" className="small primary">
                            Save
                          </button>
                          <button type="button" className="small" onClick={() => setNoteEdit(null)}>
                            Cancel
                          </button>
                        </form>
                      ) : (
                        e.note && <div className="small">Your note: {e.note}</div>
                      )}
                    </div>
                    <button className="text-button small" disabled={!!busy} onClick={() => setNoteEdit({ kind: e.kind, key: e.key, text: e.note ?? '' })}>
                      {e.note ? 'Edit note' : 'Add note'}
                    </button>
                    <button
                      className="icon-button small"
                      disabled={!!busy}
                      title="Forget this"
                      onClick={() => void run(`m:${e.key}`, async () => setV(await api.mailAssistEditMemory(scope, e.kind, e.key, { remove: true })))}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SettingGroup>
        </>
      )}
    </div>
  )
}
