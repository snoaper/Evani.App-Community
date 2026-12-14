// The "Add to Evani.App" consent card for evani://mcp/install links (the link's rules:
// src/shared/mcpInstallLink.ts; the rule: TOOL-28). Electron-free, so tests run it
// (tests/mcpInstallLink.test.mjs); mcpInstallDesk.ts wires it to the window and `claude mcp add`.
//
//   - One card at a time. A link that comes in while a card is open is dismissed (the card counts
//     it: "1 more link was ignored"). A broken, oversized, nested or secret-carrying link gets a
//     "refused" card with a plain reason; nothing is written.
//   - The window asks for the card when it is ready (view), so a link that started Evani.App waits
//     until the main window shows. The first view starts the arming clock: Add does nothing for
//     ARM_MS after the card is first shown (here, not only in the window), so a click meant for
//     something else, or a page racing the user, can't add it.
//   - Don't add (or Close) forgets the card and writes nothing.
//   - Add: the server goes in through the MCP & plugins tab's own path (`claude mcp add --scope user`,
//     "Installed for every project"). A server of the same name already installed for every project
//     is replaced only because the card said so; if adding the new one fails, the old one is put back.
//   - A program that isn't npx, uvx, node, python or docker needs the card's extra tick (trust).

import { addInputFor, parseMcpInstallLink, type McpInstallAddInput, type McpInstallPlan, type McpInstallView } from '../shared/mcpInstallLink'

export const MCP_INSTALL_ARM_MS = 1500

export interface McpInstallDeskDeps {
  userServers: () => Record<string, unknown> // the servers installed for every project now (Claude Code's user scope)
  add: (input: McpInstallAddInput) => Promise<unknown>
  remove: (name: string) => Promise<unknown>
  restore: (name: string, config: unknown) => Promise<unknown> // put a replaced server back (`claude mcp add-json`)
  now: () => number
  newId: () => string
  changed: () => void // tell the window to ask for view() again
  armMs?: number
}

interface Card {
  id: string
  state: McpInstallView['state']
  plan?: McpInstallPlan
  why?: string
  error?: string
  replaces: boolean
  ignored: number
  shownAt: number | null
}

// Claude Code's messages can name files and settings; keep the card short and plain.
const plain = (e: unknown): string => {
  const m = e instanceof Error && e.message ? e.message : String(e || 'Something went wrong.')
  return m.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 300) || 'Something went wrong.'
}

export function createMcpInstallDesk(d: McpInstallDeskDeps) {
  let card: Card | null = null
  const arm = d.armMs ?? MCP_INSTALL_ARM_MS

  const view = (): McpInstallView | null => {
    if (!card) return null
    if (card.state === 'ask' && card.shownAt === null) card.shownAt = d.now()
    const armsInMs = card.state === 'ask' ? Math.max(0, (card.shownAt ?? d.now()) + arm - d.now()) : 0
    return {
      id: card.id,
      state: card.state,
      ...(card.plan ? { plan: card.plan } : {}),
      ...(card.why ? { why: card.why } : {}),
      ...(card.error ? { error: card.error } : {}),
      replaces: card.replaces,
      ignored: card.ignored,
      armsInMs
    }
  }

  return {
    // A link arrived. 'shown': a card for it; 'ignored': another card is open, so it was dismissed.
    offer(raw: unknown): 'shown' | 'ignored' {
      if (card) {
        card.ignored++
        d.changed()
        return 'ignored'
      }
      const r = parseMcpInstallLink(raw)
      if (!r.ok) card = { id: d.newId(), state: 'refused', why: r.why, replaces: false, ignored: 0, shownAt: null }
      else {
        let replaces = false
        try {
          replaces = Object.prototype.hasOwnProperty.call(d.userServers() ?? {}, r.plan.name)
        } catch {
          replaces = false
        }
        card = { id: d.newId(), state: 'ask', plan: r.plan, replaces, ignored: 0, shownAt: null }
      }
      d.changed()
      return 'shown'
    },

    view,

    // add=true on the "ask" card adds the server; anything else closes the card and writes nothing.
    async answer(id: unknown, add: unknown, trust?: unknown): Promise<McpInstallView | null> {
      const c = card
      if (!c || c.id !== id) return null
      if (add !== true || c.state !== 'ask' || !c.plan) {
        if (c.state === 'working') return view() // it is being added: wait for it
        card = null
        d.changed()
        return null
      }
      if (c.shownAt === null || d.now() - c.shownAt < arm) throw new Error('Take a moment to read the card first, then click Add.')
      if (c.plan.needsTrust && trust !== true) throw new Error('Tick “I know this program and trust it” first, or choose Don’t add.')
      const plan = c.plan
      c.state = 'working'
      d.changed()
      let old: unknown
      try {
        // Read again now: the card may have been open a while.
        const servers = d.userServers() ?? {}
        const had = Object.prototype.hasOwnProperty.call(servers, plan.name)
        if (had && !c.replaces) throw new Error(`A server called ${plan.name} was added meanwhile. Close this card and click the button again.`)
        if (had) {
          old = servers[plan.name]
          await d.remove(plan.name)
        }
        try {
          await d.add(addInputFor(plan))
        } catch (e) {
          if (had) await d.restore(plan.name, old).catch(() => null)
          throw e
        }
        if (card === c) c.state = 'added'
      } catch (e) {
        if (card === c) {
          c.state = 'failed'
          c.error = plain(e)
        }
      }
      d.changed()
      return view()
    }
  }
}

export type McpInstallDesk = ReturnType<typeof createMcpInstallDesk>
