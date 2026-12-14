// MCP & plugins tab. MCP servers are installed once for all of Evani.App and every
// project can use them (src/shared/mcpShared.ts): this list shows each one with this
// project's switch, whether this project has used it, and whether it connects. Adding
// goes through `claude mcp add` (every project by default); uninstalling is separate,
// confirmed, and removes it from every project. Servers' settings stay in Claude Code's config.

import { useEffect, useState } from 'react'
import { needsFix } from '../../../shared/mcpFix'
import { SIGN_IN_STATE_WORDS, type SharedMcpEntry, type SharedMcpView } from '../../../shared/mcpShared'
import type { McpAddInput, McpServer, Project } from '../../../shared/types'
import { api, errorText } from '../util'
import { useChat } from '../chatStore'
import { useChromeStatus } from '../chromeStore'
import { ChromeStatusCard, ChromeTabs } from './Chrome'
import Dictate from './Dictate'
import { HereMarks, HereSwitch } from './HereSwitch'
import PluginsPanel from './PluginsPanel'
import { chatRestartFacts, restartChatNow } from './ConversationMenu'
import { MCP_APPLY_OFFER, MCP_RESTART_OFFER, RESTART_CHAT_TIP, restartChatBlock } from '../../../shared/chatRestart'
import '../plugins.css'

const emptyForm: McpAddInput = { name: '', scope: 'user', transport: 'stdio', commandOrUrl: '', args: '', env: '', headers: '' }

const fixKey = (server: McpServer) => server.name + "|" + server.status

function statusClass(status: string): string {
  if (/^[✓✔√]/u.test(status)) return 'mcp-status ok'
  if (/^[✗✘×]/u.test(status)) return 'mcp-status bad'
  return 'mcp-status warn'
}

const ORIGIN_BADGE: Record<SharedMcpEntry['origin'], string> = {
  user: 'Every project',
  local: 'Every project',
  project: 'This project’s .mcp.json',
  'claude.ai': 'claude.ai',
  'built-in': 'Built in'
}

export default function McpPanel({ project }: { project: Project }) {
  const [view, setView] = useState<SharedMcpView | null>(null)
  const [servers, setServers] = useState<McpServer[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [output, setOutput] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [form, setForm] = useState<McpAddInput>(emptyForm)
  const [busy, setBusy] = useState(false)
  // Servers already sent to the orchestrator, per failure (name + status): a changed status re-arms the button.
  const [fixSent, setFixSent] = useState<Set<string>>(new Set())
  const [fixBusy, setFixBusy] = useState('')
  const [signing, setSigning] = useState('')
  const [signNote, setSignNote] = useState<Record<string, string>>({})
  // Claude in Chrome isn't in `claude mcp list`: Claude Code adds it when a chat starts with --chrome.
  const chrome = useChromeStatus(project.id, project.chrome)
  const chat = useChat(project.id)
  // A server added or switched while the chat runs: one line offers "Restart chat" (src/shared/chatRestart.ts).
  const [changed, setChanged] = useState<'' | 'added' | 'changed'>('')
  const [restarting, setRestarting] = useState(false)

  // The list straight from the config (quick), then `claude mcp list` for whether each connects (slow).
  const load = async () => {
    setError('')
    try {
      setView(await api.mcpSharedView(project.id))
    } catch (e) {
      setError(errorText(e))
    }
    setChecking(true)
    try {
      setServers(await api.listMcp(project.id))
      setView(await api.mcpSharedView(project.id))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    setView(null)
    setServers(null)
    setChanged('')
    void load()
  }, [project.id])

  const act = async (work: () => Promise<SharedMcpView>, kind: 'added' | 'changed' = 'changed') => {
    setBusy(true)
    setError('')
    try {
      setView(await work())
      setChanged((was) => (was === 'added' ? was : kind))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const uninstall = (entry: SharedMcpEntry) => {
    const text =
      entry.uninstall === 'all'
        ? `Uninstall "${entry.name}" from Evani.App?\n\nIt is removed from every project, not just this one. To keep it out of this project only, switch it off here instead.`
        : `Remove "${entry.name}" from this project? No other project has it.`
    if (!confirm(text)) return
    void act(() => api.uninstallMcp(project.id, entry.name))
  }

  const add = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      setOutput(await api.addMcp(project.id, form))
      setForm(emptyForm)
      setShowAdd(false)
      setChanged('added')
      await load()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const restartBlock = restarting ? 'Restarting…' : restartChatBlock(chatRestartFacts(chat, project))
  // Both engines take the project's MCP servers at startup.
  const offerRestart = !!changed && !!chat?.connected
  const restart = async () => {
    setRestarting(true)
    setError('')
    try {
      await restartChatNow(project.id)
      setChanged('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRestarting(false)
    }
  }

  const askFix = async (server: McpServer) => {
    const key = fixKey(server)
    setFixBusy(key)
    setError('')
    try {
      await api.askFixMcp(project.id, server)
      setFixSent((prev) => new Set(prev).add(key))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setFixBusy('')
    }
  }

  // Sign a server in on usage accounts (TOOL-37): Claude Code's own sign-in, one account after the other; the
  // browser opens its sign-in page each time. `signing`: "<server>|<account or *>" while it runs.
  const signIn = async (name: string, accounts?: string[]) => {
    setSigning(`${name}|${accounts?.length === 1 ? accounts[0] : '*'}`)
    setSignNote((n) => ({ ...n, [name]: 'Finish signing in in your browser. If you have several accounts to sign in, it opens again for the next one.' }))
    setError('')
    try {
      const r = await api.signInMcp(project.id, name, accounts)
      setView(r.view)
      const bad = r.results.filter((x) => !x.ok)
      const ok = r.results.filter((x) => x.ok).map((x) => x.label)
      setSignNote((n) => ({
        ...n,
        [name]: [ok.length ? `Signed in on ${ok.join(', ')}.` : '', ...bad.map((x) => `${x.label}: not signed in (${x.why}).`)].filter(Boolean).join(' ') || 'Nothing needed signing in.'
      }))
    } catch (e) {
      setError(errorText(e))
      setSignNote((n) => ({ ...n, [name]: '' }))
    } finally {
      setSigning('')
    }
  }

  const signInBlock = (e: SharedMcpEntry) => {
    const accounts = e.accounts ?? []
    if (!accounts.length) return null
    const toSign = accounts.filter((a) => a.state !== 'signed-in')
    const running = signing.startsWith(`${e.name}|`)
    return (
      <div className="mcp-signin" data-testid="mcp-signin">
        {e.needsSignIn && <div className="mcp-status warn">⚠ {e.needsSignIn}</div>}
        <div className="mcp-signin-accounts">
          {accounts.map((a) => (
            <div key={a.id} className={`mcp-signin-acct ${a.state}`} data-account={a.id}>
              <span className="mcp-signin-name ellipsis" title={a.label}>
                {a.label}
              </span>
              <span className="mcp-signin-state ellipsis" title={SIGN_IN_STATE_WORDS[a.state]}>
                {a.signingIn || signing === `${e.name}|${a.id}` ? 'Signing in…' : SIGN_IN_STATE_WORDS[a.state]}
              </span>
              {a.state !== 'signed-in' && (
                <button className="small" disabled={!!signing} title={`Opens ${e.name}'s sign-in page in your browser for ${a.label}`} onClick={() => void signIn(e.name, [a.id])}>
                  Sign in
                </button>
              )}
            </div>
          ))}
        </div>
        {toSign.length > 1 && (
          <div className="row mcp-signin-all">
            <button className="small primary" disabled={!!signing} title="Opens the sign-in page once per account, one after the other" onClick={() => void signIn(e.name, toSign.map((a) => a.id))}>
              {running && signing.endsWith('|*') ? 'Signing in…' : 'Sign in on all accounts'}
            </button>
          </div>
        )}
        {signNote[e.name] && <div className="muted small mcp-signin-note">{signNote[e.name]}</div>}
      </div>
    )
  }

  const set = (key: keyof McpAddInput, value: string) => setForm((f) => ({ ...f, [key]: value }))
  const isStdio = form.transport === 'stdio'
  const entries = view?.entries ?? []

  const card = (e: SharedMcpEntry) => {
    const checked = e.statusFrom === 'check' ? servers?.find((s) => s.name === e.name) : undefined
    return (
      <div key={e.name} className={`mcp-card shared-mcp${e.onHere ? '' : ' off'}`} data-name={e.name}>
        <div className="row shared-mcp-head">
          <strong className="ellipsis">{e.name}</strong>
          {!(e.onlyHere && e.origin === 'local') && <span className="badge">{ORIGIN_BADGE[e.origin]}</span>}
          <HereMarks usedAt={e.usedAt} onlyHere={e.onlyHere} onlyReason={e.onlyReason} />
          <span className="spacer" />
          {e.canSwitch ? <HereSwitch name={e.name} on={e.onHere} disabled={busy} onChange={(on) => void act(() => api.setMcpOn(project.id, e.name, on), on ? 'added' : 'changed')} /> : <span className="muted small">Always on</span>}
        </div>
        <div className="muted small">
          {e.source}
          {e.onlyHere && e.onlyReason ? `. ${e.onlyReason}.` : ''}
        </div>
        {e.startNote && <div className="muted small shared-mcp-start">{e.startNote}.</div>}
        {e.status && (
          <div className={statusClass(e.status)}>
            {e.status}
            {e.statusFrom === 'last-chat' ? ' (in the last chat here)' : ''}
          </div>
        )}
        {e.target && (
          <div className="mcp-target" title={e.target}>
            {e.target}
          </div>
        )}
        {signInBlock(e)}
        {checked && needsFix(checked.status) && (
          <div className="row mcp-fix">
            {fixSent.has(fixKey(checked)) ? (
              <span className="muted small mcp-fix-sent">Sent to the orchestrator</span>
            ) : (
              <button disabled={fixBusy === fixKey(checked)} title="Sends the orchestrator this server's name, error and settings (secrets hidden) and asks it to fix the connection" onClick={() => askFix(checked)}>
                {fixBusy === fixKey(checked) ? 'Sending…' : 'Ask the agent to fix'}
              </button>
            )}
          </div>
        )}
        <div className="row shared-mcp-foot">
          {e.uninstall ? (
            <button className="small shared-uninstall" disabled={busy} onClick={() => uninstall(e)}>
              {e.uninstall === 'all' ? 'Uninstall from every project…' : 'Remove from this project…'}
            </button>
          ) : (
            e.uninstallNote && <span className="muted small">{e.uninstallNote}</span>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="mcp-panel">
      <section className="mcp-shared-section" aria-label="MCP servers">
        <div className="row">
          <h3 className="plugins-title">MCP servers</h3>
          <span className="spacer" />
          <button className="primary" onClick={() => setShowAdd(!showAdd)}>
            {showAdd ? 'Cancel' : 'Add server'}
          </button>
          <button disabled={checking} onClick={() => void load()}>
            {checking ? 'Checking…' : 'Check connections'}
          </button>
        </div>
        <p className="muted small plugins-intro">
          Installed once for all of Evani.App: every project can use them. Switch one off to keep it out of this project only; uninstalling removes it from every project.
          Changes apply to chats started afterwards.
        </p>
        {offerRestart && (
          <p className="muted small mcp-restart-offer" data-test="mcp-restart-offer">
            <span className="mcp-restart-why" title="The chat started before this change.">The chat started before this change.</span>{' '}
            <button className="text-button" disabled={!!restartBlock} title={restartBlock ?? RESTART_CHAT_TIP} onClick={() => void restart()}>
              {restarting ? 'Restarting…' : changed === 'added' ? MCP_RESTART_OFFER : MCP_APPLY_OFFER}
            </button>
          </p>
        )}

        {showAdd && (
          <form className="mcp-form" onSubmit={add}>
            <label>
              Name
              <Dictate>
                <input required value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="my-server" />
              </Dictate>
            </label>
            <div className="row">
              <label>
                For
                <select value={form.scope} onChange={(e) => set('scope', e.target.value)}>
                  <option value="user">Every project (recommended)</option>
                  <option value="local">Only this project</option>
                  <option value="project">This project’s .mcp.json (travels with its files)</option>
                </select>
              </label>
              <label>
                Transport
                <select value={form.transport} onChange={(e) => set('transport', e.target.value)}>
                  <option value="stdio">stdio (command)</option>
                  <option value="http">http (URL)</option>
                  <option value="sse">sse (URL)</option>
                </select>
              </label>
            </div>
            <label>
              {isStdio ? 'Command' : 'URL'}
              <Dictate>
                <input required value={form.commandOrUrl} onChange={(e) => set('commandOrUrl', e.target.value)} placeholder={isStdio ? 'npx' : 'https://example.com/mcp'} />
              </Dictate>
            </label>
            {isStdio ? (
              <>
                <label>
                  Arguments
                  <Dictate>
                    <input value={form.args} onChange={(e) => set('args', e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem C:\path" />
                  </Dictate>
                </label>
                <label>
                  Environment variables (one KEY=value per line)
                  <Dictate>
                    <textarea rows={2} value={form.env} onChange={(e) => set('env', e.target.value)} />
                  </Dictate>
                </label>
              </>
            ) : (
              <label>
                Headers (one "Name: value" per line)
                <Dictate>
                  <textarea rows={2} value={form.headers} onChange={(e) => set('headers', e.target.value)} />
                </Dictate>
              </label>
            )}
            <button className="primary" type="submit" disabled={busy}>
              {busy ? 'Adding…' : 'Add with claude mcp add'}
            </button>
          </form>
        )}

        {error && <div className="error-line">{error}</div>}
        {output && <pre className="info-line">{output.trim()}</pre>}
        {!view && !error && <p className="muted">Reading the installed servers…</p>}
        {view && entries.length === 0 && <p className="muted">No MCP servers installed.</p>}
        {checking && view && <p className="muted small">Checking whether each server connects (a few seconds)…</p>}
        <div className="mcp-list">{entries.map(card)}</div>
      </section>

      <div className="mcp-card chrome-mcp">
        <div className="row">
          <strong>Claude in Chrome</strong>
          <span className="badge" title="Added by Claude Code when the chat starts with Chrome on">built in</span>
        </div>
        <ChromeStatusCard project={project} status={chrome} busy={!!chat?.busy} />
        <div className="step-detail-title">Tabs Claude has used, and whose they are</div>
        <ChromeTabs projectId={project.id} />
      </div>

      <PluginsPanel project={project} />
    </div>
  )
}
