// Full computer access (Settings > General), on unless you turn it off. While on:
//   - every orchestrator and worker starts in Bypass permissions (no prompts),
//     whatever mode a project last used (orchestrator.ts startingMode). Web chats,
//     reachable from claude.ai and the phone, start in Ask permissions instead
//     (webChats.ts); their mode picker can switch one to Bypass;
//   - the folder lock is off: file writes anywhere are allowed (activity.ts);
//   - Claude Code's PowerShell tool is on (claude.ts claudeEnv);
//   - the agents are told they may run PowerShell and Command Prompt commands
//     and work anywhere on the computer, not just in the project folder.
// Claude Code's own safety checks stay (e.g. its block on deleting through
// Command Prompt), and your deny rules still apply. Commands run as you, not
// as administrator: Windows asks before anything that needs admin rights.

import type { Settings } from './types'

export const fullAccessOn = (settings: Pick<Settings, 'fullAccess'>): boolean => settings.fullAccess !== false

import { FULL_ACCESS_NOTE } from './bible/owner' // words: the Evani Bible
export { FULL_ACCESS_NOTE }
