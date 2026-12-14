// Which agent tools belong to which project tab, in one table. While a tab is
// hidden in a project (Customize tabs, src/shared/projectTabs.ts), that
// project's orchestrator and workers can't use its tools: a PreToolUse hook
// (orchestrator.ts) refuses them with a plain reason that says how to ask for the
// tab (request_tab). Tools not tied to a tab are never touched.
//
// Tabs with no agent tools today (Files, Git, GitHub, MCP & plugins, Viewer,
// Design, Costs, Browser) are listed with none, so a tool added to one later
// only needs a line here. Threads is always shown, so its tools are never
// refused, but they are listed for completeness. A tab is hidden in a project by
// the project's own choice or by Settings › Tabs' default list (hiddenTabsFor). The custom_tab_*
// tools (customTabTool.ts) make and change custom tabs, so they belong to no one
// tab and stay usable while any tab is hidden; a custom tab's own bridge calls are
// refused while it (or the called tool's tab) is hidden (customTabsCore.ts).
// Pure: no Electron. tests/tabVisibility.test.mjs checks this table against the
// tools each server really has.

import { isTabShown, tabLabel, type ProjectTab } from './projectTabs'
import { catalogTab } from './tabCatalog'
import { isLabsTab } from './collab'

import { REQUEST_TAB_TOOL_NAME } from './bible/names' // words: the Evani Bible
export { REQUEST_TAB_TOOL_NAME }
export const REQUEST_TAB_TOOL_FULL_NAME = `mcp__vibedeck__${REQUEST_TAB_TOOL_NAME}`

const v = (name: string) => `mcp__vibedeck__${name}`

export interface TabToolRule {
  names?: readonly string[] // exact full tool names
  prefixes?: readonly string[] // every tool whose full name starts with one of these
}

export const TAB_TOOLS: Readonly<Record<Exclude<ProjectTab, 'every'>, TabToolRule>> = {
  threads: { names: [v('threads_list_stale'), v('threads_archive'), v('list_threads'), v('get_thread'), v('list_other_pc_threads'), v('get_other_pc_thread'), v('thread_archive'), v('thread_restore'), v('thread_edit'), v('thread_restart'), v('thread_repair'), v('thread_pause'), v('thread_resume')] },
  // The project's email accounts (mailTool.ts) and its inbox (mailAssistTool.ts): all mail_*.
  mail: { prefixes: [v('mail_')] },
  // The Evani library (evaniTool.ts).
  website: {
    names: ['evani_status', 'evani_search', 'evani_list_assets', 'evani_my_items', 'evani_download', 'evani_fork', 'evani_publish_check', 'evani_publish', 'evani_publish_version'].map(v)
  },
  // The live game engine tab (evaniDevStatusTool.ts).
  evanidev: { names: [v('evani_dev_tab_status')] },
  // The Motion tab (motionTool.ts): all motion_*.
  motion: { prefixes: [v('motion_')] },
  // Evani.Live Stream: its AI's tools live in the tab's own session (mcp__live_ai__live_*), none
  // for threads; any later live_* tool for threads closes with the tab.
  live: { prefixes: [v('live_')] },
  files: {},
  git: {},
  github: {},
  mcp: {},
  viewer: {},
  next: { names: [v('next_steps_list'), v('next_steps_update'), v('next_steps_review')] },
  // Evani Workflow: the tab only shows the custom workflows. Its tools stay usable while it is hidden: workflows are a
  // background tool and Evani's own are hidden from people anyway (docs/evani-workflow.md).
  workflows: {},
  // Evani.Map: the tab only shows the map. evani_map stays usable while it is hidden: it is a read-only background
  // tool every helper's start points at (docs/evani-map.md).
  map: {},
  design: {},
  studio: { names: [v('studio_review')] },
  // Evani.Collaborate (Labs; collabTool.ts): all collab_*.
  collab: { prefixes: [v('collab_')] },
  costs: {},
  // Disk clean-up's read-only scan (diskTool.ts); deleting is only ever the user's click.
  disk: { names: [v('disk_scan')] },
  // html_preview, the saved-login tools (passwordTool.ts: sites and usernames, never a password)
  // and the live page's tools (browserTool.ts: all browser_*).
  browser: { names: [v('html_preview'), v('password_status'), v('password_list'), v('password_add')], prefixes: [v('browser_')] },
  // The project's X account (xWebTool.ts: x_*) and the X post drafts server (x-share).
  x: { prefixes: [v('x_'), 'mcp__x-share__'] }
}

// The tab a tool belongs to, or null when it isn't tied to one. Exact names win
// over prefixes (evani_dev_tab_status is Evani.dev's, not the library's).
export function tabOfTool(toolName: string): ProjectTab | null {
  const name = String(toolName ?? '')
  if (!name || name === REQUEST_TAB_TOOL_FULL_NAME) return null
  const rules = Object.entries(TAB_TOOLS) as [ProjectTab, TabToolRule][]
  for (const [tab, rule] of rules) if (rule.names?.includes(name)) return tab
  for (const [tab, rule] of rules) if (rule.prefixes?.some((p) => name.startsWith(p))) return tab
  return null
}

// What a refused step is told.
export function tabHiddenReason(tab: string): string {
  const label = tabLabel(tab)
  return (
    `The ${label} tab is hidden in this project, so this step was not run and its tools are closed to you. ` +
    `If you really need it, call request_tab with tab "${tab}" and ${TAB_ASK_WHY}: the user gets a card asking to show the ${label} tab, ` +
    `and its tools work again once they choose Show. Otherwise carry on without it. Don't try another way around it.`
  )
}

// What a refused step is told when its tab is an optional tab nobody installed (src/shared/tabCatalog.ts).
export function tabNotInstalledReason(tab: string): string {
  const label = catalogTab(tab)?.name ?? tabLabel(tab)
  return (
    `The ${label} tab isn't installed, so this step was not run and its tools are closed to you. ` +
    `If you really need it, call request_tab with tab "${tab}" and ${TAB_ASK_WHY}: the user gets a card offering to install the ${label} tab, ` +
    `and its tools work once they choose Install. If they choose Not now, carry on without it. Don't try another way around it.`
  )
}

// What a refused step is told when its tab is a Labs tab switched off on this PC (src/shared/collab.ts).
export function tabLabsOffReason(tab: string): string {
  const label = catalogTab(tab)?.name ?? tabLabel(tab)
  return `${label} is an early Labs feature that is switched off on this PC, so this step was not run and its tools are closed to you. Only the owner can switch it on (Settings › Tabs › Labs). Carry on without it; don't ask for it with request_tab.`
}

// The PreToolUse hook's answer for a project whose hidden list is `hiddenTabs`: {} to carry on, or a refusal.
// `notInstalled`: the optional tabs not installed (in the hidden list too), refused with the install wording;
// `labsOff`: Labs tabs switched off (also in the hidden list), refused with the Labs wording.
export function tabToolDenial(hiddenTabs: readonly string[] | undefined, input: any, notInstalled: readonly string[] = [], labsOff: readonly string[] = []): object {
  if (input?.hook_event_name !== 'PreToolUse' || !hiddenTabs?.length) return {}
  const tab = tabOfTool(String(input?.tool_name ?? ''))
  if (!tab || isTabShown(hiddenTabs, tab)) return {}
  const reason = isLabsTab(tab) && labsOff.includes(tab) ? tabLabsOffReason(tab) : notInstalled.includes(tab) ? tabNotInstalledReason(tab) : tabHiddenReason(tab)
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

// The one line every orchestrator and worker gets.
import { TAB_ACCESS_PROMPT_NOTE } from './bible/cards' // words: the Evani Bible
import { TAB_ASK_WHY } from './bible/cards' // words: the Evani Bible
export { TAB_ACCESS_PROMPT_NOTE }
