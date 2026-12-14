// Settings > Evani library: which Evani account it uses (signing in and out, and the
// developer-only server address, are in Settings > Evani account, EvaniAccountSettings.tsx),
// How to upload (the guide and the template: uploads only
// happen through the orchestrator's Publish card), your items (with why one isn't
// listed) and the library, with "Download into" a project. The sign-in itself never reaches this window
// (src/main/evaniPlatform.ts keeps it encrypted); answers are plain fields.

import { useEffect, useState } from 'react'
import { evaniKindTitle, evaniVersionWords, type EvaniItem, type EvaniStanding, type EvaniStatus } from '../../../shared/evaniPlatform'
import { api, errorText } from '../util'
import { SettingRow } from './SettingRow'
import Dictate from './Dictate'
import EvaniHowToUpload from './EvaniHowToUpload'
import { publicName } from '../../../../platform/protocol/publicName'
import '../github.css'

type Fail = { ok: false; error: string }
const failed = (r: unknown): r is Fail => !!r && typeof r === 'object' && (r as { ok?: unknown }).ok === false

// Settings leaves out 'account' (the library sign-in is the Evani account under Accounts & plan).
export type LibraryPart = 'account' | 'library'

export default function EvaniLibrarySettings({ projectId, parts }: { projectId?: string; parts?: LibraryPart[] }) {
  const showPart = (p: LibraryPart) => !parts || parts.includes(p)
  const [status, setStatus] = useState<EvaniStatus | null>(null)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const [howTo, setHowTo] = useState(false)
  const [mine, setMine] = useState<EvaniItem[] | null>(null)
  const [standing, setStanding] = useState<EvaniStanding | null>(null)
  const [library, setLibrary] = useState<EvaniItem[] | null>(null)
  const [query, setQuery] = useState('')
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([])
  const [target, setTarget] = useState(projectId ?? '')

  const show = (s: unknown) => {
    if (failed(s)) setNote({ text: s.error, bad: true })
    else if (s && typeof s === 'object' && 'signedIn' in s) {
      setStatus(s as EvaniStatus)
      if (!(s as EvaniStatus).signedIn) {
        setMine(null)
        setStanding(null)
      }
    }
  }

  const loadLists = async () => {
    const [m, l] = await Promise.all([api.evaniMyItems(), api.evaniLibrary({ q: query.trim() || undefined })])
    if (failed(m)) setNote({ text: m.error, bad: true })
    else {
      setMine(m.items)
      setStanding(m.standing ?? null)
    }
    if (!failed(l)) setLibrary(l.items)
  }

  // Signed in or out somewhere else (the account gate, the Evani.app tab): say so here too.
  useEffect(
    () =>
      api.onEvaniChanged(() =>
        void api.evaniStatus().then((s) => {
          show(s)
          if (!failed(s) && s.signedIn) void loadLists()
        })
      ),
    []
  )

  useEffect(() => {
    void api.evaniStatus().then((s) => {
      show(s)
      if (!failed(s) && s.signedIn) void loadLists()
    })
    void api.getState().then((st) => {
      const list = st.projects.map((p) => ({ id: p.id, name: p.name }))
      setProjects(list)
      setTarget((t) => (t && list.some((p) => p.id === t) ? t : (list[0]?.id ?? '')))
    })
  }, [])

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

  // Signing in and out lives in Settings > Evani account (one account for evani.app too).
  const openAccount = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'evani-account' } }))

  const download = (item: EvaniItem) =>
    run(`dl:${item.id}`, async () => {
      if (!target) {
        setNote({ text: 'Choose a project to download into.', bad: true })
        return
      }
      const r = await api.evaniDownload(item.id, target)
      const where = projects.find((p) => p.id === target)?.name ?? 'the project'
      setNote(failed(r) ? { text: r.error, bad: true } : { text: `Downloaded “${r.title}” into ${where}, folder ${r.folder}.` })
    })

  const fork = (item: EvaniItem) =>
    run(`fork:${item.id}`, async () => {
      const r = await api.evaniFork(item.id)
      if (failed(r)) setNote({ text: r.error, bad: true })
      else {
        setNote({ text: `Forked “${item.title}”: your private copy is in My items.` })
        await loadLists()
      }
    })

  const signedIn = !!status?.signedIn
  const line = !status
    ? 'Checking…'
    : status.signedIn
      ? `Signed in as ${publicName(status.handle)}.`
      : status.server === 'unreachable'
        ? 'Not signed in. The Evani server can’t be reached right now.'
        : 'Not signed in.'

  const notice = () => note && <div className={note.bad ? 'gh-hint bad' : 'gh-ok small'}>{note.text}</div>

  const itemRow = (item: EvaniItem, own: boolean) => (
    <li key={item.id}>
      <b>{item.title}</b> <span className="muted">
        {evaniKindTitle(item.kind, item.assetType, item.form) /* "Biome", "Asset · Engine": two kinds, old ones read safely */}
        {own ? ` · ${item.visibility === 'private' ? 'private' : 'public'}` : ` · by ${publicName(item.creator)}`} · {item.licence.name || item.licence.id}
        {` · ${evaniVersionWords(item)}`}
        {item.forkOf ? ` · fork of ${publicName(item.forkOf.creatorHandle)}` : ''}
        {own && item.visibility === 'public' && item.listed === false ? ' · not listed' : ''}
      </span>{' '}
      {item.latestVersion !== null && (
        <button className="text-button small" disabled={!!busy || !target} onClick={() => void download(item)}>
          {busy === `dl:${item.id}` ? 'Downloading…' : 'Download into project'}
        </button>
      )}
      {!own && item.latestVersion !== null && (
        <button className="text-button small" disabled={!!busy} onClick={() => void fork(item)}>
          Fork
        </button>
      )}
      {own && item.hold && item.hold.length > 0 && (
        <details className="evani-hold">
          <summary>Why isn’t it listed?</summary>
          <ul>
            {item.hold.map((h, i) => (
              <li key={i}>
                {h.message} <span className="muted">{h.fix}</span>
              </li>
            ))}
          </ul>
          <span className="muted small">Fix these, then ask the orchestrator to publish a new version.</span>
        </details>
      )}
    </li>
  )

  return (
    <>
      {showPart('account') && <SettingRow id="evaniLibraryAccount" stack labelFor={false}>
        <div className="gh-settings">
          <span className="gh-account" data-evani-library-account>
            <b>{line}</b>{' '}
            <button type="button" className="text-button link small" style={{ textDecoration: 'underline', textUnderlineOffset: 2 }} onClick={openAccount}>
              {signedIn ? 'Change in Evani account' : 'Sign in in Evani account'}
            </button>
          </span>
        </div>
      </SettingRow>}

      {showPart('library') && <>
      <SettingRow id="evaniStanding" stack labelFor={false}>
        <div className="gh-settings">
          {!signedIn ? (
            <span className="muted small">Sign in to see your numbers.</span>
          ) : standing ? (
            <>
              <div className="evani-crown-line">
                <b>{standing.owner ? '♛ Owner crown' : standing.crown ? '♛ You have a crown' : 'No crown yet'}</b>
              </div>
              <ul className="gh-files evani-numbers">
                <li>
                  <b>{standing.uploads}</b> {standing.uploads === 1 ? 'upload' : 'uploads'} in all <span className="muted">(each new version counts)</span>
                </li>
                <li>
                  <b>{standing.downloads}</b> {standing.downloads === 1 ? 'download' : 'downloads'} of your items by other people
                </li>
                <li>
                  <b>{standing.trustedItems}</b> Trusted {standing.trustedItems === 1 ? 'item' : 'items'}
                </li>
                <li>
                  <b>{standing.uploadsThisMonth}</b> {standing.uploadsThisMonth === 1 ? 'upload' : 'uploads'} in the last {standing.windowDays} days
                </li>
              </ul>
              <span className="small">{standing.words}</span>
            </>
          ) : (
            <span className="muted small">{mine ? 'Your numbers aren’t available from the Evani server yet.' : 'Loading…'}</span>
          )}
        </div>
      </SettingRow>

      <SettingRow id="evaniHowTo" stack labelFor={false}>
        <div className="gh-settings">
          <div className="gh-hint">There’s no upload button: send the template to a project’s orchestrator. It checks the folder, works out the kind and shows a Publish card; only your click uploads.</div>
          <div className="gh-actions">
            <button onClick={() => setHowTo(true)}>How to upload</button>
          </div>
        </div>
      </SettingRow>

      <SettingRow id="evaniItems" stack labelFor={false}>
        <div className="gh-settings">
          <div className="gh-row">
            <select aria-label="Download into project" value={target} onChange={(e) => setTarget(e.target.value)}>
              {projects.length === 0 && <option value="">No projects</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  Download into: {p.name}
                </option>
              ))}
            </select>
            <button className="text-button small" disabled={!signedIn || !!busy} onClick={() => void run('lists', loadLists)}>
              Refresh
            </button>
          </div>
          <div className="gh-hint">My items</div>
          {!signedIn ? (
            <span className="muted small">Sign in to see your items and the library.</span>
          ) : mine && mine.length ? (
            <ul className="gh-files">{mine.map((i) => itemRow(i, true))}</ul>
          ) : (
            <span className="muted small">{mine ? 'Nothing uploaded yet.' : 'Loading…'}</span>
          )}
          {signedIn && (
            <>
              <form
                className="gh-row"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run('lists', loadLists)
                }}
              >
                <Dictate>
                  <input aria-label="Search the library" placeholder="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} />
                </Dictate>
                <button type="submit" disabled={!!busy}>
                  Search
                </button>
              </form>
              {library && library.length ? (
                <ul className="gh-files">{library.map((i) => itemRow(i, false))}</ul>
              ) : (
                <span className="muted small">{library ? 'Nothing in the library matches.' : 'Loading…'}</span>
              )}
            </>
          )}
          {notice()}
        </div>
      </SettingRow>
      {howTo && <EvaniHowToUpload projectId={projectId} projectName={projects.find((p) => p.id === projectId)?.name} onClose={() => setHowTo(false)} />}
      </>}
    </>
  )
}
