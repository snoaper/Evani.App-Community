// The Plugins part of the MCP & plugins tab: what this project's last chat loaded
// (plugins, skills, agents, errors), the plugins installed for every project (Claude
// Code's own and Evani.App's) with this project's switch and "used here" mark, and the
// ones you can install, each with what it contains and a plain warning when it runs programs. The logic is in src/main/pluginsCore.ts; words in shared/plugins.ts.

import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../shared/types'
import { RUNS_PROGRAMS_WARNING, inventoryLines, type PluginEntry, type PluginsView, type SessionLoadout } from '../../../shared/plugins'
import { HereMarks, HereSwitch } from './HereSwitch'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import '../plugins.css'

function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

function Loadout({ loadout }: { loadout: SessionLoadout | null }) {
  if (!loadout) return <div className="plugins-loadout muted small">Start a chat in this project to see which plugins, skills and agents it loads.</div>
  const pluginSkills = loadout.skills.filter((s) => s.includes(':')).length
  return (
    <div className="plugins-loadout">
      <div className="row">
        <strong>Last chat here loaded</strong>
        <span className="muted small">{ago(loadout.at)}</span>
      </div>
      <div className="plugins-loadout-counts">
        <span>{plural(loadout.plugins.length, 'plugin')}</span>
        <span>
          {plural(loadout.skills.length, 'skill')}
          {pluginSkills ? ` (${pluginSkills} from plugins)` : ''}
        </span>
        <span>{plural(loadout.agents.length, 'agent')}</span>
        {loadout.outputStyle && <span>Reply style: {loadout.outputStyle}</span>}
      </div>
      {loadout.errors.length > 0 && (
        <ul className="plugins-errors">
          {loadout.errors.map((e, i) => (
            <li key={i}>
              <strong>{e.plugin}</strong>: {e.message || e.type}
            </li>
          ))}
        </ul>
      )}
      {(loadout.skills.length > 0 || loadout.agents.length > 0) && (
        <details className="plugins-names">
          <summary>Show the names</summary>
          {loadout.skills.length > 0 && (
            <div className="plugins-chips" aria-label="Skills">
              {loadout.skills.map((s) => (
                <span key={s} className="plugins-chip">
                  {s}
                </span>
              ))}
            </div>
          )}
          {loadout.agents.length > 0 && (
            <div className="plugins-chips" aria-label="Agents">
              {loadout.agents.map((a) => (
                <span key={a} className="plugins-chip agent">
                  {a}
                </span>
              ))}
            </div>
          )}
        </details>
      )}
    </div>
  )
}

function statusClass(e: PluginEntry): string {
  const s = e.status.state
  if (s === 'loaded') return 'mcp-status ok'
  if (s === 'error' || s === 'changed' || s === 'missing' || s === 'not-loaded') return 'mcp-status bad'
  return 'mcp-status muted'
}

interface CardActions {
  onInstall: (e: PluginEntry) => void
  onSwitch: (e: PluginEntry, on: boolean) => void
  onUninstall: (e: PluginEntry) => void
  onRemove: (e: PluginEntry) => void
}

function PluginCard({ entry, busy, actions }: { entry: PluginEntry; busy: boolean; actions: CardActions }) {
  const lines = inventoryLines(entry.inventory)
  return (
    <div className={`mcp-card plugin-card${entry.runsPrograms ? ' risky' : ''}${entry.installed && !entry.onHere ? ' off' : ''}`}>
      <div className="row shared-mcp-head">
        <strong className="ellipsis" title={entry.path}>
          {entry.name}
        </strong>
        {entry.version && <span className="badge">v{entry.version}</span>}
        {entry.claudeCodeOn && (
          <span className="badge plugin-on" title="Turned on in Claude Code's settings, so every project's chats load it">
            From Claude Code
          </span>
        )}
        {entry.installed && <HereMarks usedAt={entry.usedAt} onlyHere={entry.onlyHere} onlyReason={entry.onlyReason} />}
        <span className="spacer" />
        {entry.installed && entry.canSwitch && <HereSwitch name={entry.name} on={entry.onHere} disabled={busy} onChange={(on) => actions.onSwitch(entry, on)} />}
        {entry.installed && !entry.canSwitch && <span className="muted small">On in every project</span>}
        {!entry.installed && entry.origin === 'folder' && (
          <button className="icon-button small" title="Forget this folder" disabled={busy} onClick={() => actions.onRemove(entry)}>
            ×
          </button>
        )}
      </div>
      {entry.description && <div className="plugin-desc">{entry.description}</div>}
      <div className="plugin-meta muted small">
        <span>{entry.source}</span>
        {entry.author && <span>By {entry.author}</span>}
        <span>Licence: {entry.license ?? 'not stated'}</span>
        {entry.gitCommit && <span title={entry.gitCommit}>Commit {entry.gitCommit.slice(0, 7)}</span>}
      </div>
      {lines.length > 0 ? (
        <div className="plugins-chips">
          {lines.map((l) => (
            <span key={l.text} className={`plugins-chip${l.risky ? ' risky' : ''}`}>
              {l.text}
            </span>
          ))}
        </div>
      ) : (
        <div className="muted small">Nothing found inside it.</div>
      )}
      {entry.runsPrograms && (
        <div className="plugin-warning" role="note">
          <strong>Runs programs on your computer.</strong> {sentence(entry.riskReasons.join('; '))}. They run as you, with your files and sign-ins, outside any safety check.
        </div>
      )}
      {entry.contextNames > 0 && (
        <div className="muted small">
          Adds {plural(entry.contextNames, 'name')} to every message the agent gets, which uses a little more of your plan each turn.
        </div>
      )}
      {entry.problem && <div className="error-line">{entry.problem}</div>}
      {entry.status.text && (
        <div className={statusClass(entry)}>
          {entry.status.text}
          {entry.status.state === 'loaded' && entry.status.skills ? `, ${plural(entry.status.skills, 'skill')} added` : ''}
        </div>
      )}
      <div className="row plugin-controls">
        {!entry.installed && entry.canEnable && (
          <button className="primary" disabled={busy} onClick={() => actions.onInstall(entry)} title="Every project can use it; switch it off in any project that shouldn't">
            Install for every project
          </button>
        )}
        {!entry.installed && !entry.canEnable && entry.cannotEnableReason && <span className="muted small">{entry.cannotEnableReason}</span>}
        {entry.installed && entry.onHere && entry.changed && (
          <button className="primary" disabled={busy} onClick={() => actions.onInstall(entry)} title="Takes a fresh fingerprint of its files and loads it again">
            I’ve looked: turn it on again
          </button>
        )}
        <span className="spacer" />
        {entry.canUninstall ? (
          <button className="small shared-uninstall" disabled={busy} onClick={() => actions.onUninstall(entry)}>
            Uninstall from every project…
          </button>
        ) : (
          entry.installed && entry.uninstallNote && <span className="muted small">{entry.uninstallNote}</span>
        )}
      </div>
    </div>
  )
}

export default function PluginsPanel({ project }: { project: Project }) {
  const [view, setView] = useState<PluginsView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')

  const run = async (work: () => Promise<PluginsView>) => {
    setBusy(true)
    setError('')
    try {
      setView(await work())
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    run(() => api.pluginsView(project.id))
  }, [project.id])

  const riskOk = (entry: PluginEntry, question: string) =>
    !entry.runsPrograms || confirm(`${entry.name}: ${RUNS_PROGRAMS_WARNING}\n\n${entry.riskReasons.map((r) => `• ${r}`).join('\n')}\n\n${question}`)
  const actions: CardActions = {
    onInstall: (entry) => {
      if (!riskOk(entry, entry.installed ? 'Turn it on again?' : 'Install it for every project?')) return
      run(() => api.installPlugin(project.id, entry.key))
    },
    onSwitch: (entry, on) => {
      if (on && !riskOk(entry, 'Switch it on in this project?')) return
      run(() => api.setPluginOn(project.id, entry.key, on))
    },
    onUninstall: (entry) => {
      const folder = entry.origin === 'folder' ? ' Evani.App also forgets its folder; the folder itself stays where it is.' : ''
      if (!confirm(`Uninstall "${entry.name}" from Evani.App?\n\nIt is removed from every project, not just this one. To keep it out of this project only, switch it off here instead.${folder}`)) return
      run(() => api.uninstallPlugin(project.id, entry.key))
    },
    onRemove: (entry) => {
      if (!confirm(`Forget the plugin folder "${entry.name}"? The folder itself stays where it is.`)) return
      run(() => api.removePluginFolder(project.id, entry.key))
    }
  }

  const entries = view?.entries ?? []
  const active = entries.filter((e) => e.installed || e.status.state === 'loaded' || e.status.state === 'error')
  const folders = entries.filter((e) => !active.includes(e) && e.origin === 'folder')
  const rest = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return entries
      .filter((e) => !active.includes(e) && e.origin !== 'folder')
      .filter((e) => !q || `${e.name} ${e.description ?? ''} ${e.source}`.toLowerCase().includes(q))
  }, [view, filter])
  const restTotal = entries.filter((e) => !active.includes(e) && e.origin !== 'folder').length
  const card = (e: PluginEntry) => <PluginCard key={e.key} entry={e} busy={busy} actions={actions} />

  return (
    <section className="plugins-section" aria-label="Plugins">
      <div className="row">
        <h3 className="plugins-title">Plugins</h3>
        <span className="spacer" />
        <button disabled={busy} onClick={() => run(() => api.addPluginFolder(project.id))}>
          Add a plugin folder
        </button>
        <button disabled={busy} onClick={() => run(() => api.pluginsView(project.id))}>
          Refresh
        </button>
      </div>
      <p className="muted small plugins-intro">
        Claude Code plugins add skills, commands, agents and more to chats and workers. Installed once for all of Evani.App, so every project can use them; switch one off to
        keep it out of this project only. If an installed plugin’s files change, it stops loading until you look again. Changes apply to chats started afterwards.
      </p>
      {error && <div className="error-line">{error}</div>}
      <Loadout loadout={view?.loadout ?? null} />
      {!view && !error && <p className="muted">Looking for plugins…</p>}
      {view && active.length === 0 && <p className="muted small">No plugins installed yet.</p>}
      {active.length > 0 && <div className="mcp-list">{active.map(card)}</div>}
      {folders.length > 0 && (
        <>
          <div className="step-detail-title">Your plugin folders</div>
          <div className="mcp-list">{folders.map(card)}</div>
        </>
      )}
      {restTotal > 0 && (
        <details className="plugins-more">
          <summary>Available on this computer ({restTotal})</summary>
          <Dictate>
            <input className="plugins-filter" placeholder="Filter by name or what it does" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </Dictate>
          <div className="mcp-list">{rest.map(card)}</div>
        </details>
      )}
    </section>
  )
}
