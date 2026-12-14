// Custom tabs in Settings › Tabs: make one (asks this project's Evani), change or remove one, share
// one (a ZIP, or one-click Share to the website: the check runs quietly, the result is one line, and
// only a version already live asks once before it's replaced), and install one. Every install (a ZIP, the
// gallery's Install button, an agent's custom_tab_install, Check with AI) is checked first: pattern
// checks, then two AI reviews on your own AI account. Nothing installs until you read the report here
// and choose Install (a warning takes a second "Install anyway"; a block has no override). Remove is
// only ever your own confirmed click; hiding a tab (the lists above) deletes nothing.

import { useEffect, useState } from 'react'
import { STATE_WORDS, isCoreTabView } from '../../../shared/customTabs'
import type { TabGalleryAiCheckResult, TabImportView, TabPublishResult } from '../../../shared/customTabSharing'
import { BLOCKED_WORDS, REVIEW_LEVEL_WORDS } from '../../../shared/customTabSharing'
import type { GalleryTabStatus, GalleryTabVersion, MyGalleryTab } from '../../../shared/tabGallery'
import { setCustomTabs, useCustomTabs } from '../customTabsStore'
import { api, errorText } from '../util'
import { SettingGroup } from './SettingRow'
import Dictate from './Dictate'
import TabCheckReport, { warningsOf } from './TabCheckReport'
import { usageLine, type TabAbilityStatus } from '../../../shared/tabAbilities'
import '../customTabsSettings.css'
import type { AppState } from '../../../shared/types'
import { NEW_TAB_PICK_MS, workspaceById, type TabWorkspaces } from '../../../shared/tabWorkspaces'

// What Make and Change send to the project's chat, as your own words.
export const makeTabMessage = (words: string): string => `Make a custom tab: ${words.trim()}`
export const changeTabMessage = (id: string, name: string, words: string): string =>
  `Change my custom tab "${name}" (id ${id}) with custom_tab_update: ${words.trim()}`

const SOURCE_WORDS = { gallery: 'From the gallery', import: 'From a ZIP', recheck: 'Check with AI of your installed tab' } as const
const GALLERY_STATUS_WORDS: Record<GalleryTabStatus, string> = { listed: 'Listed', 'ai-pending': 'Waiting for its AI check', blocked: 'Blocked', withdrawn: 'Withdrawn' }
const aiStateWords = (v: GalleryTabVersion) => (v.scorecard.ai.state === 'pending' ? 'AI check not run yet' : `AI check: ${REVIEW_LEVEL_WORDS[v.scorecard.ai.state]}`)
const without = <T,>(o: Record<string, T>, key: string): Record<string, T> => { const next = { ...o }; delete next[key]; return next }
const checkingWords = 'Checking it: pattern checks, then two AI reviews on your own AI account. This can take a few minutes.'

// A tab's abilities (src/shared/tabAbilities.ts, TOOL-26): whether it may start helpers, what it used, its last
// calls (the audit log), and Turn off (the owner's own click).
const CALL_WORDS: Record<string, string> = {
  'agents/start': 'started a helper',
  'agents/send': 'woke a helper',
  'agents/stop': 'stopped a helper',
  'files/read': 'read a project file',
  'files/list': 'listed a project folder',
  'files/copy': 'copied a project file into its own folder',
  'images/generate': 'made a picture',
  'accounts/list': 'read the account names',
  result: 'a helper finished a turn',
  grant: 'you allowed it',
  'run/start': 'you pressed Go: it may start helpers and make pictures for this run, within its limits',
  'run/end': 'the tab ended its run',
  'run-end': 'a new Go ended the run before',
  answer: 'you answered its card',
  ask: 'it asked you',
  revoke: 'you turned it off'
}
function TabAbilitiesLine({ tabId, projectId }: { tabId: string; projectId?: string }) {
  const [status, setStatus] = useState<TabAbilityStatus | null>(null)
  const [recent, setRecent] = useState<Record<string, unknown>[]>([])
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!window.api?.customTabAbilities) return
    let alive = true
    const load = () => void api.customTabAbilities(tabId, projectId).then((r) => { if (alive) { setStatus(r?.status?.declared?.length ? r.status : null); setRecent(Array.isArray(r?.recent) ? r.recent : []) } }).catch(() => {})
    load()
    const off = api.onCustomTabAbilitiesChanged((id) => id === tabId && load())
    return () => { alive = false; off?.() }
  }, [tabId, projectId])
  if (!status) return null
  const g = status.agents
  const im = status.images
  const line = usageLine(status, Date.now())
  const reads = [status.files ? 'reads files in the open project' : '', status.accounts ? 'sees account and model names' : ''].filter(Boolean).join(' and ')
  const run = status.run
  const off = (g?.granted || im?.granted || run?.open) && <button type="button" className="link-button small" data-test="custom-tab-abilities-revoke" disabled={busy} onClick={() => { setBusy(true); void api.revokeCustomTabAbilities(tabId).finally(() => setBusy(false)) }}>Turn off</button>
  const notYet = <span className="muted">not allowed yet: it asks you on the tab the first time</span>
  return <div className="settings-tab-abilities" data-test="custom-tab-abilities">
    {run && <p className="small" data-test="custom-tab-run"><strong>Go:</strong> {run.open ? <span title={line}>a run is open · {line}</span> : <span className="muted">pressing its Go lets it start helpers and make pictures for that run, within its limits</span>}</p>}
    {g && <p className="small"><strong>Helpers:</strong> {g.granted ? <span title={line}>allowed · {line}</span> : notYet}</p>}
    {im && <p className="small"><strong>Pictures:</strong> {im.granted ? <span>allowed · {im.used.images} of {im.budget.images} made</span> : notYet}</p>}
    {reads && <p className="small muted" title="These need no card: the tab says so in its manifest.">It also {reads}.</p>}
    {off && <p className="small">{off}</p>}
    {recent.length > 0 && <details className="muted small"><summary>Recent use</summary><ul>{recent.slice(0, 8).map((e, i) => {
      const call = String(e.call ?? '')
      const at = typeof e.at === 'string' ? new Date(e.at).toLocaleString() : ''
      return <li key={i}>{at} · {CALL_WORDS[call] ?? call}{e.outcome === 'refused' ? ' (refused)' : ''}</li>
    })}</ul></details>}
  </div>
}

// tabWorkspaces: the lane's workspaces (src/shared/tabWorkspaces.ts): Make a new tab can say which one the new tab joins.
export default function CustomTabsSettings({ projectId, projectName, tabWorkspaces, onStateChange }: { projectId?: string; projectName?: string; tabWorkspaces?: TabWorkspaces; onStateChange?: (state: AppState) => void }) {
  // Your own tabs only: a core tab (Evani.commons, isCoreTabView) is part of Evani.App, so it has no Change, Share or Remove here.
  const tabs = useCustomTabs().filter((v) => !isCoreTabView(v))
  // Which workspace the next new tab joins: the default one unless you pick another, or none (it is still in the launcher).
  const [makeIn, setMakeIn] = useState<string>(() => tabWorkspaces?.defaultId ?? '')
  const makeInValue = makeIn === '' || (tabWorkspaces && workspaceById(tabWorkspaces, makeIn)) ? makeIn : tabWorkspaces?.defaultId ?? ''
  const [imports, setImports] = useState<TabImportView[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [makeWords, setMakeWords] = useState('')
  // The tab whose "Change…" box is open, and its words.
  const [changing, setChanging] = useState('')
  const [changeWords, setChangeWords] = useState('')
  // The tab whose "Remove…" is waiting for the second click.
  const [removing, setRemoving] = useState('')
  // Long AI checks (Share, Run AI check) run without holding every other button.
  const [running, setRunning] = useState<Record<string, boolean>>({})
  const [shared, setShared] = useState<Record<string, TabPublishResult>>({})
  const [gallery, setGallery] = useState<MyGalleryTab[] | null>(null)
  const [galleryResults, setGalleryResults] = useState<Record<string, TabGalleryAiCheckResult>>({})
  useEffect(() => {
    let alive = true
    const update = (list: TabImportView[]) => { if (alive) setImports(list) }
    const stop = api.onCustomTabImports(update)
    // The gallery's Install link: its check started (the report shows below), or it couldn't start.
    const stopReview = api.onCustomTabReview((e) => {
      if (!alive) return
      if (e.error) { setError(e.error); void api.customTabLinkProblem() } else { setNotice('Checking the gallery tab. Its report shows under Install a tab.'); void api.listCustomTabImports().then(update) }
    })
    void api.customTabLinkProblem().then((p) => { if (alive && p) setError(p) }).catch(() => {})
    Promise.all([api.listCustomTabs().then((list) => { if (alive) setCustomTabs(list) }), api.listCustomTabImports().then(update)])
      .catch((e) => alive && setError(errorText(e)))
      .finally(() => alive && setLoading(false))
    return () => { alive = false; stop(); stopReview() }
  }, [])
  const act = async (id: string, fn: () => Promise<void>) => {
    setBusy(id); setError(''); setNotice('')
    try { await fn() } catch (e) { setError(errorText(e)) } finally { setBusy('') }
  }
  const long = async (key: string, fn: () => Promise<void>) => {
    setRunning((r) => ({ ...r, [key]: true })); setError(''); setNotice('')
    try { await fn() } catch (e) { setError(errorText(e)) } finally { setRunning((r) => without(r, key)) }
  }
  const refresh = async () => { setImports(await api.listCustomTabImports()); setCustomTabs(await api.listCustomTabs()) }
  const sentTo = `Sent to ${projectName ?? 'this project'}’s chat: Evani builds it there, and the tab shows up when it’s ready.`
  const send = (key: string, text: string, done: () => void) => void act(key, async () => {
    await api.sendChat(projectId!, text, [], 'queue', true)
    done()
    setNotice(sentTo)
  })
  // The user's confirm, bound to the package and the result the report shows.
  const confirmItem = (item: TabImportView) => void act(item.id, async () => {
    const level = item.report?.outcome.level
    if (level !== 'pass' && level !== 'warn') throw new Error('This tab isn’t waiting for your confirm.')
    const v = await api.confirmCustomTabImport(item.id, { hash: item.hash, level, ...(item.confirmStep === 'second' ? { acknowledgeWarnings: true } : {}) })
    await refresh()
    setNotice(v.message)
  })
  const cancel = (item: TabImportView) => void act(item.id, async () => { await api.cancelCustomTabImport(item.id); setImports(await api.listCustomTabImports()) })

  const importItem = (item: TabImportView) => {
    if (item.mode !== 'ai') return <li key={item.id}>
      <div><strong>{item.name}</strong><p className="small" role="status">{item.message}</p><details className="muted small"><summary>Review task details</summary>{item.reviewNotes && <p>{item.reviewNotes}</p>}<p>Task: {item.taskId}<br />Package: {item.hash}<br />Status: {item.state}</p></details></div>
      {item.state !== 'installed' && <div>
        {item.state !== 'reviewing' && <button disabled={!!busy} onClick={() => void act(item.id, async () => { await api.retryCustomTabImport(item.id); setImports(await api.listCustomTabImports()) })}>Retry review</button>}
        {item.state !== 'failed' && <button disabled={!!busy} onClick={() => cancel(item)}>Cancel import</button>}
      </div>}
    </li>
    const step = item.confirmStep
    const blocked = item.state === 'blocked'
    return <li key={item.id} data-import={item.id} data-state={item.state}>
      <div className="tab-import">
        <strong>{item.name}</strong> <span className="muted small">{SOURCE_WORDS[item.source ?? 'import']}{item.version ? ` · version ${item.version}` : ''}</span>
        {blocked ? <p className="error-line small" role="alert">{BLOCKED_WORDS}</p> : <p className="small" role="status">{item.state === 'reviewing' ? checkingWords : item.message}</p>}
        {blocked && item.message !== BLOCKED_WORDS && <p className="muted small">{item.message.replace(BLOCKED_WORDS, '').trim()}</p>}
        {item.report && <TabCheckReport report={item.report} />}
        {step === 'second' && item.report && <div className="tab-report-accept" role="alert">
          <p className="small"><strong>Install anyway accepts these warnings:</strong></p>
          <ul className="small">{warningsOf(item.report).map((f, i) => <li key={i}>{f.path ? `${f.path}${f.line > 0 ? `:${f.line}` : ''}: ` : ''}{f.why}</li>)}</ul>
        </div>}
        <details className="muted small"><summary>Check details</summary><p>Package: {item.hash}<br />Status: {item.state}</p></details>
      </div>
      {!blocked && item.state !== 'installed' && <div className="settings-custom-tabs-actions">
        {step === 'install' && <button type="button" className="primary" data-test="tab-install" disabled={!!busy} onClick={() => confirmItem(item)}>{busy === item.id ? 'Installing…' : 'Install'}</button>}
        {step === 'first' && <button type="button" data-test="tab-install-first" disabled={!!busy} onClick={() => confirmItem(item)}>Install…</button>}
        {step === 'second' && <button type="button" className="primary" data-test="tab-install-anyway" disabled={!!busy} onClick={() => confirmItem(item)}>{busy === item.id ? 'Installing…' : 'Install anyway'}</button>}
        {item.state === 'failed' && <button type="button" disabled={!!busy} onClick={() => void act(item.id, async () => { await api.retryCustomTabImport(item.id); setImports(await api.listCustomTabImports()) })}>Retry check</button>}
        {(item.state === 'reviewing' || step) && <button type="button" disabled={!!busy} onClick={() => cancel(item)}>{item.state === 'reviewing' ? 'Stop check' : 'Cancel'}</button>}
      </div>}
    </li>
  }

  // One-click Share: the click is the approval. The check runs quietly; only a live version asks once.
  const publish = (tabId: string, replace?: string) => void long(`share:${tabId}`, async () => {
    setShared((s) => without(s, tabId))
    let r: TabPublishResult
    try { r = await api.publishCustomTab(tabId, replace) } catch (e) { r = { state: 'failed', tabId, reason: errorText(e).split('\n')[0] || 'Something went wrong.', details: [errorText(e)] } }
    setShared((s) => ({ ...s, [tabId]: r }))
    if (r.state === 'published' && gallery) setGallery(await api.myGalleryTabs().catch(() => gallery))
  })
  const shareResult = (tabId: string, r: TabPublishResult) => <div className="tab-share" data-test="tab-share-result" data-state={r.state}>
    {r.state === 'published' && <p className="small" role="status">
      <strong>{r.already ? 'Already published' : 'Published'}</strong>{' · '}
      {/^https?:\/\//.test(r.url) ? <a href={r.url} data-test="tab-share-link" onClick={(e) => { e.preventDefault(); void api.browserOpenExternal(r.url) }}>Open its page</a> : <span className="muted">version {r.version}</span>}
      {!r.listed && <span className="muted"> · not showing on the website yet</span>}
    </p>}
    {r.state === 'confirm-replace' && <p className="small" role="alert">Version {r.liveVersion} of {r.name} is already live on the website. Replace the live version with version {r.version}?</p>}
    {r.state === 'failed' && <>
      <p className="error-line small" role="alert">Couldn’t publish: {r.reason}</p>
      {(r.report || r.details.length > 0) && <details className="muted small" data-test="tab-share-details"><summary>Details</summary>
        {r.report && <TabCheckReport report={r.report} />}
        {!r.report && <ul>{r.details.map((line, i) => <li key={i}>{line}</li>)}</ul>}
      </details>}
    </>}
    <div className="settings-custom-tabs-actions">
      {r.state === 'confirm-replace' && <button type="button" className="primary" data-test="tab-share-replace" onClick={() => publish(tabId, r.liveVersion)}>Replace it</button>}
      <button type="button" onClick={() => setShared((s) => without(s, tabId))}>{r.state === 'confirm-replace' ? 'Keep the live one' : 'OK'}</button>
    </div>
  </div>

  return <div data-setting="customTabs" data-test="custom-tabs-settings">
    <SettingGroup title="Make a new tab">
      <p className="muted small">Say what it’s for, for example “a tab that shows my project’s next steps”. Evani builds it in this project’s chat; it then appears in every project, and you choose what it can access.</p>
      {!projectId && <p className="muted small">Open a project to ask its Evani to build the tab.</p>}
      <form className="settings-custom-tabs-ask" onSubmit={(e) => {
        e.preventDefault()
        if (!makeWords.trim()) return
        // The workspace pick waits for the new tab (tabWorkspaces.ts reconcileWorkspaces); only the next new tab uses it.
        if (tabWorkspaces) void api.setSettings({ tabWorkspaces: { ...tabWorkspaces, newTabTo: { workspace: makeInValue, until: Date.now() + NEW_TAB_PICK_MS } } }).then((st) => onStateChange?.(st)).catch(() => {})
        send('make', makeTabMessage(makeWords), () => setMakeWords(''))
      }}>
        <Dictate projectId={projectId}>
          <input type="text" data-test="custom-tab-make" value={makeWords} placeholder="What should the tab do?" aria-label="What should the new tab do?" disabled={!projectId} onChange={(e) => setMakeWords(e.target.value)} />
        </Dictate>
        <button type="submit" className="primary" disabled={!!busy || !projectId || !makeWords.trim()}>{busy === 'make' ? 'Sending…' : 'Make it'}</button>
      </form>
      {tabWorkspaces && <label className="settings-custom-tabs-workspace small">
        <span>Put it in workspace</span>
        <select data-test="custom-tab-make-workspace" value={makeInValue} disabled={!projectId} onChange={(e) => setMakeIn(e.target.value)}>
          {tabWorkspaces.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}{w.id === tabWorkspaces.defaultId ? ' (default)' : ''}</option>)}
          <option value="">No workspace (find it with Ctrl+K)</option>
        </select>
      </label>}
    </SettingGroup>
    <SettingGroup title="Your custom tabs">
      <p className="muted small">Change one by saying what to change; Download ZIP gives a copy to keep or share (its saved data and access approvals stay on this computer). Share publishes it to the Evani website: it’s checked quietly first, and anything wrong is reported in one line.</p>
      {loading ? <p role="status">Loading custom tabs…</p> : tabs.length === 0 ? <p className="muted">No custom tabs installed yet.</p> : <ul className="settings-custom-tabs">
        {tabs.map((tab) => <li key={tab.id} data-tab={tab.id}>
          <div>
            <strong>{tab.name}</strong> <span className="muted small">{tab.version ? `v${tab.version} · ` : ''}{STATE_WORDS[tab.state]}</span>{tab.reason && <p className="muted small">{tab.reason}</p>}
            {tab.state === 'needs-check' && <p className="muted small">Its files were added or changed outside Evani.App. Check with AI runs the same check as an install; you then read the report and confirm.</p>}
            {tab.state === 'ready' && <TabAbilitiesLine tabId={tab.id} projectId={projectId} />}
            {tab.state === 'ready' && tab.agents && <p className="small" data-test="custom-tab-agents-setting" data-state={tab.agents}>
              <strong>Agents:</strong>{' '}
              {tab.agents === 'approved'
                ? <><span>can use this tab (only things that cost money ask you)</span>{' · '}<button type="button" className="link-button small" data-test="custom-tab-agents-setting-off" disabled={!!busy} onClick={() => void act(`agents:${tab.id}`, async () => { await api.revokeCustomTabAgents(tab.id); setCustomTabs(await api.listCustomTabs()) })}>Turn off</button></>
                : <><span className="muted">turned off for this tab</span>{' · '}<button type="button" className="link-button small" data-test="custom-tab-agents-setting-allow" disabled={!!busy || !tab.agentsKey} onClick={() => void act(`agents:${tab.id}`, async () => { await api.allowCustomTabAgents(tab.id, tab.agentsKey ?? ''); setCustomTabs(await api.listCustomTabs()) })}>Allow</button></>}
            </p>}
            {changing === tab.id && <form className="settings-custom-tabs-ask" onSubmit={(e) => { e.preventDefault(); if (changeWords.trim()) send(`change:${tab.id}`, changeTabMessage(tab.id, tab.name, changeWords), () => { setChanging(''); setChangeWords('') }) }}>
              <Dictate projectId={projectId}>
                <input type="text" autoFocus value={changeWords} placeholder="What should change?" aria-label={`What should change in ${tab.name}?`} onChange={(e) => setChangeWords(e.target.value)} />
              </Dictate>
              <button type="submit" className="primary" disabled={!!busy || !changeWords.trim()}>{busy === `change:${tab.id}` ? 'Sending…' : 'Send'}</button>
              <button type="button" onClick={() => { setChanging(''); setChangeWords('') }}>Cancel</button>
            </form>}
            {removing === tab.id && <p className="error-line small" role="alert">Deletes {tab.name} from every project, with anything it saved. This can’t be undone. (To only hide it, turn it off above.)</p>}
            {shared[tab.id] && !running[`share:${tab.id}`] && shareResult(tab.id, shared[tab.id])}
          </div>
          <div className="settings-custom-tabs-actions">
            {removing === tab.id ? <>
              <button type="button" className="danger" data-test="custom-tab-remove-confirm" disabled={!!busy} onClick={() => void act(tab.id, async () => {
                await api.removeCustomTab(tab.id)
                setCustomTabs(await api.listCustomTabs())
                setRemoving('')
                setNotice(`Removed ${tab.name}.`)
              })}>{busy === tab.id ? 'Removing…' : 'Yes, remove it'}</button>
              <button type="button" onClick={() => setRemoving('')}>Keep it</button>
            </> : <>
              {tab.state === 'needs-check' && <button type="button" className="primary" data-test="custom-tab-recheck" disabled={!!busy} onClick={() => void act(`recheck:${tab.id}`, async () => {
                const v = await api.recheckCustomTab(tab.id, projectId ?? '')
                setImports(await api.listCustomTabImports())
                setNotice(v.state === 'reviewing' ? `Checking ${tab.name}. Its report shows under Install a tab.` : v.message)
              })}>{busy === `recheck:${tab.id}` ? 'Starting…' : 'Check with AI'}</button>}
              <button type="button" data-test="custom-tab-change" disabled={!!busy || !projectId} title={projectId ? undefined : 'Open a project to ask its Evani'} onClick={() => { setRemoving(''); setChanging(tab.id); setChangeWords('') }}>Change…</button>
              <button type="button" disabled={!!busy || tab.state !== 'ready'} onClick={() => void act(tab.id, async () => {
                const result = await api.exportCustomTabZip(tab.id)
                if (!result.cancelled) setNotice(`Saved ${result.name}.`)
              })}>{busy === tab.id ? 'Saving…' : 'Download ZIP'}</button>
              <button type="button" data-test="custom-tab-share" title="Publish this tab to the Evani website" disabled={!!busy || tab.state !== 'ready' || !!running[`share:${tab.id}`]} onClick={() => publish(tab.id)}>{running[`share:${tab.id}`] ? 'Checking…' : 'Share'}</button>
              <button type="button" data-test="custom-tab-remove" disabled={!!busy} onClick={() => { setChanging(''); setRemoving(tab.id) }}>Remove…</button>
            </>}
          </div>
        </li>)}
      </ul>}
    </SettingGroup>
    <SettingGroup title="Install a tab">
      <p className="muted small">Every tab is checked before it’s installed: pattern checks, then two AI reviews on your own AI account. You read the report, then choose Install. Tabs from the gallery’s Install button, a ZIP, or one an agent found all wait here. Access still needs your usual approval.</p>
      <button disabled={!!busy} onClick={() => void act('import', async () => {
        const result = await api.importCustomTabZip(projectId ?? '')
        if (!result.cancelled) { setImports(await api.listCustomTabImports()); setNotice(result.import.state === 'reviewing' ? `Checking ${result.import.name}. Its report shows below.` : result.import.message) }
      })}>{busy === 'import' ? 'Reading the ZIP…' : 'Import ZIP'}</button>
      <ul className="settings-custom-tabs" aria-label="Tab checks">
        {imports.map(importItem)}
      </ul>
    </SettingGroup>
    <SettingGroup title="Your gallery tabs">
      <p className="muted small">Tabs you shared to the Evani gallery. A tab uploaded on the website waits for its AI check, which runs here on your own AI account.</p>
      {gallery === null ? <button type="button" disabled={!!busy} onClick={() => void act('gallery', async () => setGallery(await api.myGalleryTabs()))}>{busy === 'gallery' ? 'Loading…' : 'Show your gallery tabs'}</button>
        : gallery.length === 0 ? <p className="muted">You haven’t shared any tabs yet.</p>
        : <ul className="settings-custom-tabs" aria-label="Your gallery tabs">
          {gallery.flatMap((t) => t.versions.map((v) => {
            const key = `${t.id}@${v.version}`
            const result = galleryResults[key]
            return <li key={key} data-gallery-tab={key}>
              <div>
                <strong>{t.name}</strong> <span className="muted small">version {v.version} · {GALLERY_STATUS_WORDS[v.status] ?? v.status} · {aiStateWords(v)}</span>
                {running[`gallery:${key}`] && <p className="small" role="status">{checkingWords}</p>}
                {result && <>
                  <TabCheckReport report={result.report} />
                  <p className={result.uploaded ? 'muted small' : 'error-line small'}>{result.uploaded ? 'The result went to the gallery.' : result.why ?? 'Nothing was sent to the gallery.'}</p>
                </>}
              </div>
              {v.scorecard.ai.state === 'pending' && !result?.uploaded && <div className="settings-custom-tabs-actions">
                <button type="button" disabled={!!running[`gallery:${key}`]} onClick={() => void long(`gallery:${key}`, async () => {
                  const r = await api.galleryAiCheckCustomTab(t.id, v.version, v.sha256)
                  setGalleryResults((g) => ({ ...g, [key]: r }))
                  if (r.uploaded) setGallery(await api.myGalleryTabs())
                })}>{running[`gallery:${key}`] ? 'Checking…' : 'Run AI check'}</button>
              </div>}
            </li>
          }))}
        </ul>}
    </SettingGroup>
    {error && <p className="error-line" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </div>
}
