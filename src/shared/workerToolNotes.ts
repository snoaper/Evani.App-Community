// What the worker prompts say about Evani.App's own tools that have no note module of their own:
// ask_user and the Mail tab's tools. The same words for Claude workers (orchestrator.ts) and Codex
// workers (the Evani Bible's renderer), so the two can't drift apart.

import { askRule } from './bible/cards'

// The Mail tab's agent tools (mailAgentCore.ts): orchestrator and workers alike.
import { MAIL_PROMPT_NOTE } from './bible/tools' // words: the Evani Bible
export { MAIL_PROMPT_NOTE }

// When to use ask_user ("needs you" requests, askUserCore.ts): orchestrator and workers alike. The words: the Evani
// Bible's ASK-01 (src/shared/bible/cards.ts). `askTool`: how the agent names the tool (mcp__vibedeck__ask_user for Claude).
export const askPromptNote = askRule
