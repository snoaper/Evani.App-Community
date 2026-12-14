// rules_read, on each project's in-process `vibedeck` MCP server (orchestrator.ts projectVibedeckTools): a rule of the Evani
// Bible in full, by its id or its section (src/shared/bible/lookup.ts). The one definition every engine gets: Claude sessions
// on the server, Codex helpers through their tools endpoint (codexSharedTools.ts serves projectVibedeckTools), and a model of
// the owner's own through its smaller set (localToolSet.ts LOCAL_TOOL_CORE). Read only: it never needs a card.
// `words`: the rules' words for this project, made when called (orchestrator.ts projectBibleWords), so they are always
// today's.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { RULES_READ_DESCRIPTION, RULES_READ_TOOL_NAME, rulesReadAnswer, type BibleWords } from '../shared/bible/lookup'

export function rulesReadTools(words: () => BibleWords): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      RULES_READ_TOOL_NAME,
      RULES_READ_DESCRIPTION,
      {
        id: z.string().optional().describe('A rule id as your instructions show it, e.g. ASK-01'),
        section: z.string().optional().describe('A topic id, e.g. cards or merging: every rule in it')
      },
      async (args) => {
        let w: BibleWords = {}
        try {
          w = words()
        } catch {
          // The words could not be made right now: each rule's summary still answers.
        }
        const a = rulesReadAnswer(args ?? {}, w)
        return { content: [{ type: 'text' as const, text: a.text }], ...(a.isError ? { isError: true } : {}) }
      }
    )
  ]
}
