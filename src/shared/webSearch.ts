// "Allow internet search" (Settings > Chat & agents): one yes/no for every agent.
// On (the default, also for settings saved before it existed): nothing changes.
// Off: no session can use Claude Code's WebSearch or WebFetch tools.
//   - at session start they are added to the session's disallowedTools (webSearchDisallowed), and
//   - on every step a PreToolUse hook refuses them with a plain reason (webSearchDenial), so a
//     running session follows the switch on its very next step, in any permission mode.
// Only these two tools are blocked; no MCP server the app ships is a plain web search
// (the X tools read the project's own X page), and other MCP servers are the user's own.
// Pure: no Electron. tests/webSearch.test.mjs.

export const WEB_SEARCH_TOOLS = ['WebSearch', 'WebFetch'] as const

export const WEB_SEARCH_OFF_REASON =
  'Internet search is switched off in Settings (Chat & agents > Allow internet search). Tell the user you could not look it up on the web; do not try another way around it.'

export function webSearchOn(settings: { webSearch?: boolean } | undefined | null): boolean {
  return settings?.webSearch !== false
}

// The tools to add to a session's disallowedTools.
export function webSearchDisallowed(settings: { webSearch?: boolean } | undefined | null): string[] {
  return webSearchOn(settings) ? [] : [...WEB_SEARCH_TOOLS]
}

// A PreToolUse hook answer: {} to carry on, or a refusal.
export function webSearchDenial(settings: { webSearch?: boolean } | undefined | null, input: any): object {
  if (input?.hook_event_name !== 'PreToolUse' || webSearchOn(settings)) return {}
  if (!(WEB_SEARCH_TOOLS as readonly string[]).includes(String(input?.tool_name ?? ''))) return {}
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WEB_SEARCH_OFF_REASON } }
}
