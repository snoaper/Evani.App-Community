// Burn mode's block (src/shared/burnBlock.ts): while a project burns, its
// orchestrator and every worker are refused git commit, push, tag, merge,
// rebase and the like, publish and deploy commands, anything outward (sending
// data to other sites, email, payments, deleting data, clicking on real
// websites in Chrome), questions to the user (they assume and note it instead)
// and restarting Evani.App. Every orchestrator gets this as a PreToolUse hook
// (orchestrator.ts); it only acts while the project burns (burn.ts turns it on
// and off), so it works in any permission mode, bypass included. Each refusal
// is reported (burn.ts logs it in the run).
// No Electron imports, so tests/burn.test.mjs runs it in Node.

import { burnDenyReason, burnToolBlock, type BurnBlock, type BurnToolContext } from '../shared/burnBlock'

type BlockedListener = (projectId: string, agent: string, block: BurnBlock, detail: string) => void

// The detail logged with a refusal: the command, the question, or the page.
function detailOf(block: BurnBlock, input: any): string {
  const given = input?.tool_input ?? {}
  const text = block.kind === 'ask' ? given.question : (given.command ?? given.url ?? '')
  return String(text ?? '').slice(0, 500)
}

export function createBurnGate(context: BurnToolContext = {}) {
  const burning = new Set<string>()
  const listeners: BlockedListener[] = []
  let chromeUrl = context.chromeUrl

  return {
    set(projectId: string, on: boolean): void {
      if (on) burning.add(projectId)
      else burning.delete(projectId)
    },
    isOn: (projectId: string): boolean => burning.has(projectId),
    onBlocked(listener: BlockedListener): void {
      listeners.push(listener)
    },
    // Where a Chrome call acts (src/main/chrome.ts knows the tabs): local pages are fine.
    setChromeUrl(fn: BurnToolContext['chromeUrl']): void {
      chromeUrl = fn
    },
    // A hook event from a project's orchestrator or one of its workers: {} or a PreToolUse "deny".
    hook(projectId: string, input: any): object {
      if (!burning.has(projectId) || input?.hook_event_name !== 'PreToolUse') return {}
      const block = burnToolBlock(String(input?.tool_name ?? ''), input?.tool_input, { chromeUrl })
      if (!block) return {}
      const detail = detailOf(block, input)
      for (const listener of listeners) {
        try {
          listener(projectId, input?.agent_id || 'orchestrator', block, detail)
        } catch {
          // A listener's problem mustn't change the answer.
        }
      }
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: burnDenyReason(block) } }
    }
  }
}

export type BurnGate = ReturnType<typeof createBurnGate>

// The one Evani.App uses.
export const burnGate = createBurnGate()
