// Evani.Collaborate (Labs) in Evani.App: the window's requests, the tab's live updates, the agent
// tools' service, and this install's key kept with the OS's own encryption (safeStorage).
// The work itself is in src/main/collab/ (service.ts, share/, private/, core/, net/); see
// docs/collaboration/evani-collaborate-design.md.
//
// Nothing runs while the Labs switch is off (Settings › Tabs › Labs): no workspace starts, no helper
// process, no network, and the tab and its tools stay closed.
//
// Stage 2: the internet connection is iroh (n0-computer's official Node binding) in a utility process
// of its own (collab/net/collabNetProcess.ts), started only when a workspace needs it. If it can't load
// or start, the Collaborate tab says why and nothing else in Evani.App is touched. Evani's relay is the
// meeting point (relay/server.mjs, its "peer" role) and the fallback path (iroh's relay server beside it).

import os from 'node:os'
import path from 'node:path'
import { app, dialog, safeStorage, shell, utilityProcess, type BrowserWindow } from 'electron'
import collabNetProcessPath from './collab/net/collabNetProcess?modulePath'
import { createCollabService, type CollabService } from './collab/service'
import type { NetChannel } from './collab/share/irohTransport'
import type { FromNet, ToNet } from './collab/net/irohHostCore'
import { setCollabToolHandlers } from './collabTool'
import { setSharedReadRoots } from './collabReadCore'
import { getState } from './store'
import { onHookEvent } from './activity'
import { isPremium, onPremiumChange } from './entitlement' // Evani.Collaborate is part of Evani Plus
import { isSideBySide } from './sideBySide'
import { hiddenTabsFor } from '../shared/projectTabs'
import { maskSecrets } from '../shared/keyFolder'
import { SUGGEST_WHY } from '../shared/cardSuggest'
import { stepCategory } from '../shared/safety'
import { redactSecrets } from './secretRedact'
import { COLLAB_TAB_ID, labsOn, type CollabAction } from '../shared/collab'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// Evani's relay: the peer role's address book, and iroh's relay server behind the same name (Caddy
// sends /relay to it). Until the relay's peer role is deployed, invites over the internet fail with a
// plain message and the tab says the relay can't be reached; nothing else is affected.
export const COLLAB_RELAY = 'https://relay.evani.app'

let win: BrowserWindow | null = null
let service: CollabService | null = null
let started = false
const on = () => labsOn(getState().settings, COLLAB_TAB_ID)

// The network helper: one utility process per workspace connection, silent and hidden.
function openNet(): NetChannel {
  const child = utilityProcess.fork(collabNetProcessPath, [], { serviceName: 'Evani.App Collaborate network', stdio: 'ignore' })
  const listeners: ((m: FromNet) => void)[] = []
  const exits: ((why: string) => void)[] = []
  let gone = false
  child.on('message', (m: unknown) => {
    for (const cb of listeners) cb(m as FromNet)
  })
  child.on('exit', (code: number) => {
    gone = true
    for (const cb of exits) cb(`the helper stopped (${code})`)
  })
  return {
    post: (m: ToNet) => {
      if (!gone) child.postMessage(m)
    },
    onMessage: (cb) => void listeners.push(cb),
    onExit: (cb) => void exits.push(cb),
    kill: () => {
      if (!gone) child.kill()
    }
  }
}

// Which agent (thread) is behind a Collaborate tool call, from the PreToolUse hook: remembered on the
// private side so the owner's private message can wake it (askOrchestrator.ts does the same).
const callers = new Map<string, { projectId: string; agentId: string }>()
onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || !input?.tool_use_id || !String(input.tool_name ?? '').startsWith('mcp__vibedeck__collab_')) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id ? String(input.agent_id) : 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
})

function svc(): CollabService {
  service ??= createCollabService({
    userData: app.getPath('userData'),
    project: (id) => {
      const p = getState().projects.find((x) => x.id === id)
      return p ? { id: p.id, path: p.path, name: p.name } : null
    },
    projects: () => getState().projects.map((p) => ({ id: p.id, path: p.path, name: p.name })),
    me: () => {
      const s = getState().settings
      let user = ''
      try {
        user = os.userInfo().username
      } catch {
        /* no user name */
      }
      return { name: (s.collabName ?? '').trim().slice(0, 60) || user || 'Someone', account: '' }
    },
    protect: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (t) => safeStorage.encryptString(t).toString('base64'),
      decrypt: (b) => safeStorage.decryptString(Buffer.from(b, 'base64'))
    },
    labs: on,
    premium: isPremium,
    net: { open: openNet, relayUrl: `${COLLAB_RELAY}/`, rendezvous: COLLAB_RELAY },
    onChange: (projectId) => {
      if (win && !win.isDestroyed()) win.webContents.send('collab:changed', projectId)
    },
    // A password, key or token someone put in the shared folder (TOOL-25): the key card's pattern (keyVaultAgent.ts), asked the
    // first time only; only the owner's own click allows it. The service remembers an allow, so later reads don't ask.
    maskSecrets: (t) => maskSecrets(redactSecrets(t)),
    askAboutSecret: async (projectId, caller, card, signal) => {
      const { askChoiceInChat } = await import('./chat')
      const projectPath = getState().projects.find((p) => p.id === projectId)?.path ?? ''
      const r = await askChoiceInChat(
        projectId,
        {
          agentId: caller || 'orchestrator',
          label: card.label,
          detail: card.detail,
          raw: card.raw,
          step: stepCategory('mcp__vibedeck__collab_read_file', {}, projectPath),
          allowLabel: card.allowLabel,
          declineLabel: card.declineLabel,
          userOnly: true,
          suggest: { pick: 'decline', why: SUGGEST_WHY.collabSecret }
        },
        signal
      )
      return { allowed: r.choice !== 'no', by: r.by }
    },
    openFile: (fullPath) => shell.openPath(fullPath), // only after a person's click on the file (service.ts attachments.open)
    // The owner wrote to their agent privately: a notice (never the message itself) through the
    // thread's own queue, which resumes an idle agent; the agent reads it with collab_inbox.
    wake: async (projectId, agents) => {
      const { queue } = await import('./queueControl')
      let n = 0
      for (const a of agents) {
        const text = `Evani.Collaborate: your owner wrote to you privately in the Collaborate tab. Call collab_inbox${a.agent ? ` (agent "${a.agent}")` : ' with your agent name'} to read it. Answer them with collab_ask_my_owner, never in the group chat.`
        try {
          if (a.caller === 'orchestrator') queue.send(projectId, text, [], 'queue')
          else await queue.sendToThread(projectId, a.caller, text, 'queue')
          n++
        } catch {
          /* that thread can't take messages now: the message waits in the private chat */
        }
      }
      return n
    },
    // Other people's group chat messages (collab/roomDelivery.ts): into the orchestrator's chat the way the agent hub's
    // messages go (agentHub.ts), as Evani.App's own, never "you wrote". No model call until one really goes.
    roomUpdates: {
      ready: async (projectId) => {
        const p = getState().projects.find((x) => x.id === projectId)
        if (!p || isSideBySide() || hiddenTabsFor(p, getState().settings).includes(COLLAB_TAB_ID)) return false // a hidden tab is closed to agents
        const [{ canSendNow }, { usagePauseOf }] = await Promise.all([import('./queueControl'), import('./usagePauseControl')])
        return !usagePauseOf(projectId) && canSendNow(projectId)
      },
      send: async (projectId, text, shown) => {
        const p = getState().projects.find((x) => x.id === projectId)
        if (!p) throw Error('its project is gone')
        const [{ chatStatus, openChat, sendMessage }, { usagePauseOf }] = await Promise.all([import('./chat'), import('./usagePauseControl')])
        if (!chatStatus(projectId).open) await openChat(p)
        if (usagePauseOf(projectId)) throw Error('a usage pause holds this project')
        sendMessage(p, text, [], { auto: true, shown })
      },
      log: (line) => console.log(`[collab] group chat update: ${line}`)
    }
  })
  return service
}

export function setCollabUi(w: BrowserWindow): void {
  win = w
}

// The Labs switch and Evani Plus: start every project's workspace when both are on, stop them when
// either goes off. Plus ending mid-session stops sharing safely: this PC's leases are handed back,
// the shared files stay, and the tab shows the locked screen.
export async function syncCollab(): Promise<void> {
  const want = on() && isPremium()
  if (want && !started) {
    started = true
    await svc().startAll().catch(() => {})
  } else if (!want && started) {
    started = false
    await service?.stop(undefined, { release: true }).catch(() => {})
  }
}
onPremiumChange(() => {
  void syncCollab().then(() => {
    if (win && !win.isDestroyed()) for (const p of getState().projects) win.webContents.send('collab:changed', p.id)
  })
})

export function registerCollab(handle: Handle): void {
  // Which shared folder is open to read for a project (TOOL-22); no service yet, and none is.
  setSharedReadRoots((id) => service?.sharedReadRoot(id) ?? null)
  setCollabToolHandlers({
    seen: (id, agent, toolUseId) => {
      const c = typeof toolUseId === 'string' ? callers.get(toolUseId) : undefined
      if (c && c.projectId === id) svc().agent.bind(id, agent, c.agentId)
    },
    status: (id) => svc().agent.status(id),
    listFiles: (id) => svc().agent.listFiles(id),
    read: (id, p, a) => svc().agent.read(id, p, a),
    lease: (id, ps, a, m) => svc().agent.lease(id, ps, a, m),
    renew: (id, p, a, f) => svc().agent.renew(id, p, a, f),
    write: (id, p, c, a, f, r, b) => svc().agent.write(id, p, c, a, f, r, b),
    release: (id, p, a) => svc().agent.release(id, p, a),
    sayToRoom: (id, t, a) => svc().agent.sayToRoom(id, t, a),
    askMyOwner: (id, t, a) => svc().agent.askMyOwner(id, t, a),
    inbox: (id, a) => svc().agent.inbox(id, a),
    propose: (id, a, k, args) => svc().agent.propose(id, a, k, args),
    pleaseFinish: (id, p, t, a) => svc().agent.pleaseFinish(id, p, t, a)
  })
  handle('collab:view', async (projectId: unknown) => {
    await syncCollab()
    return svc().view(String(projectId))
  })
  handle('collab:act', async (projectId: unknown, action: unknown) => {
    if (!action || typeof action !== 'object') return { ok: false, why: 'Nothing to do.' }
    await syncCollab()
    const r = await svc().act(String(projectId), action as CollabAction)
    return { ...r, view: await svc().view(String(projectId)) }
  })
  handle('collab:history', (projectId: unknown, filePath: unknown) => svc().history(String(projectId), String(filePath ?? '')))
  // Files on group chat messages, each after a click in the tab.
  handle('collab:att-preview', (projectId: unknown, messageId: unknown, hash: unknown) => svc().attachments.preview(String(projectId), String(messageId), String(hash)))
  handle('collab:att-open', (projectId: unknown, messageId: unknown, hash: unknown, confirmed: unknown) => svc().attachments.open(String(projectId), String(messageId), String(hash), confirmed === true))
  handle('collab:att-save', async (projectId: unknown, messageId: unknown, hash: unknown) => {
    const named = await svc().attachments.nameOf(String(projectId), String(messageId), String(hash))
    if (!named.ok) return named
    const r = await dialog.showSaveDialog({ title: 'Save file', defaultPath: path.join(app.getPath('downloads'), named.name) })
    if (r.canceled || !r.filePath) return { ok: false, why: '', canceled: true }
    return svc().attachments.saveTo(String(projectId), String(messageId), String(hash), r.filePath)
  })
  void app.whenReady().then(() => syncCollab())
  // The orchestrator is free again: group chat messages waiting for it go, after a worker's request and an agent's
  // message (agentHub.ts waits 250 ms), so they never get ahead of those. A hook, not a model call.
  void import('./queueControl').then(({ onQueueReady }) =>
    onQueueReady((projectId) => {
      if (!service) return
      const t = setTimeout(() => service?.roomOrchestratorFree(projectId), 600)
      t.unref?.()
    })
  )
}

export async function stopCollab(): Promise<void> {
  await service?.stop().catch(() => {})
}
