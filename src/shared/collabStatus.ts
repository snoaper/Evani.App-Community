// Evani.Collaborate (stage 2): what the tab says about the connection, in plain words. Pure, so the
// tests check the wording for each offline state (tests/collabTab.test.mjs); CollaboratePanel.tsx shows
// the lines under its bar.

import type { CollabView } from './collab'

export interface CollabStatusLine {
  level: 'bad' | 'warn'
  text: string
  test: string // the line's data-test, for the tab's checks
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function connectionLines(view: CollabView, nowMs = Date.now()): CollabStatusLine[] {
  const out: CollabStatusLine[] = []
  const c = view.connection
  const w = view.workspace
  if (c.state === 'failed')
    out.push({ level: 'bad', test: 'collab-net-failed', text: `Evani.Collaborate can’t connect on this PC right now${c.why ? `: ${c.why}` : '.'} Everything else in Evani.App works as usual.` })
  else if (c.transport === 'iroh' && c.state === 'ready' && c.relay === 'unreachable')
    out.push({ level: 'warn', test: 'collab-relay-down', text: 'Evani’s relay can’t be reached: new invites can’t be made, and people whose networks block a direct way can’t connect. Direct connections still work.' })
  if (w && w.status === 'active' && !w.amHost && !w.online) {
    const r = w.reconnect
    const next = r ? Math.max(0, Math.round((r.nextAt - nowMs) / 1000)) : null
    out.push({
      level: 'bad',
      test: 'collab-host-offline',
      text: `${w.hostName}’s PC (the host) is offline${w.hostLastSeen ? ` since ${clock(w.hostLastSeen)}` : ''}. Read only until it’s back: no new leases or writes, and leases still held end by themselves.${r ? ` Trying again${next ? ` in ${next} s` : ' now'} (try ${r.attempt})${r.why ? `. Last try: ${r.why}` : ''}` : ''}`
    })
  }
  return out
}

// A person's line in People & roles: online (and how), or since when they're offline.
export function presenceText(m: { online: boolean; lastSeen?: number; path?: string }, ago: (at: number) => string): string {
  if (m.online) return m.path === 'relay' ? 'online · via relay' : m.path === 'direct' ? 'online · direct' : 'online'
  return m.lastSeen ? `offline since ${ago(m.lastSeen)}` : 'offline'
}
