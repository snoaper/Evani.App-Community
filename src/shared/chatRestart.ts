// "Restart chat" (the chat header's ⋯ menu, ConversationMenu.tsx; the MCP & plugins tab's one-line offer, McpPanel.tsx):
// the orchestrator's Claude Code or Codex session starts again on the same conversation, so it picks up the MCP
// servers and plugins as they are now (orchestrator.ts orchestratorOptions re-reads them at every start; nothing here
// changes which servers start: mcpSharedCore.ts startsHere decides). It never cuts a turn off: while the orchestrator
// is working, starting, tidying, stopping, or has a worker or command running inside its own session, it waits.
// Workers in a session of their own (the helper host, another account) keep running through it.
// Electron-free: the window and the main process share it; chat.ts restartChatForAddons runs it.

export interface ChatRestartFacts {
  connected: boolean // its session is running
  busy: boolean // mid-turn
  starting?: boolean // still starting up
  compacting?: boolean // tidying the conversation
  stopping?: boolean // a Stop is under way
  inChatTasks?: number // workers or background commands running inside the orchestrator's own session
  openai?: boolean // Codex picks up the project's shared MCP servers.
  web?: boolean // a claude.ai web chat (it has its own restart)
}

export const RESTART_CHAT_LABEL = 'Restart chat'
export const RESTART_CHAT_TIP =
  'Starts the orchestrator again on the same conversation, so it picks up add-ons (MCP servers and plugins) added or switched since it started. Workers in their own sessions keep running.'
export const RESTARTED_LINE = 'Chat restarted: it carries on with the same conversation and now uses the current add-ons (MCP servers and plugins).'
export const MCP_RESTART_OFFER = 'Restart the chat to use it' // after a server is added or switched on
export const MCP_APPLY_OFFER = 'Restart the chat to apply it' // after one is switched off or uninstalled

/** Why the chat can't restart right now, in plain words; null when it can. */
export function restartChatBlock(f: ChatRestartFacts | null | undefined): string | null {
  if (!f) return 'The chat isn’t running; it picks up the current add-ons when it next starts.'
  if (f.web) return 'A web chat restarts from its own controls.'
  if (f.stopping) return 'The chat is stopping; try again in a moment.'
  if (f.starting) return 'The chat is still starting; it will already use the current add-ons.'
  if (!f.connected) return 'The chat isn’t running; it picks up the current add-ons when it next starts.'
  if (f.busy) return 'The orchestrator is working; restart once this turn has finished, so nothing is cut off.'
  if (f.compacting) return 'The conversation is being tidied; try again once it has finished.'
  if (f.inChatTasks && f.inChatTasks > 0)
    return `${f.inChatTasks === 1 ? 'A worker or command is' : `${f.inChatTasks} workers or commands are`} running inside the chat’s own session; restart once ${f.inChatTasks === 1 ? 'it has' : 'they have'} finished, so nothing is cut off.`
  return null
}

export interface ChatRestartDeps<T> {
  facts: () => ChatRestartFacts | null // read just before restarting
  restart: () => Promise<T> // stop the session and start it again on the same conversation (chat.ts restartChat)
  notice: (text: string) => void // the plain line in the chat
}

/** Checks again, restarts, then says so in the chat. Throws the plain reason when it can't restart now. */
export async function runChatRestart<T>(deps: ChatRestartDeps<T>): Promise<T> {
  const facts = deps.facts()
  const why = restartChatBlock(facts)
  if (why) throw new Error(why)
  const out = await deps.restart()
  deps.notice(facts?.openai ? 'Restarting Codex on the same conversation with the current project connectors.' : RESTARTED_LINE)
  return out
}
