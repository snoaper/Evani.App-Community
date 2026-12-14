// One question per step: asking the user whether an agent may use a tool or run a
// command is Evani.App's own job (its Allow card, from chat.ts canUseTool), never
// an agent's. When an agent asks it through ask_user as well, the user gets the same
// question twice ("Can I use Bash to create the files?", then "Allow Bash?").
//
// So:
//   - every agent is told not to (NO_TOOL_PERMISSION_ASK, in the orchestrator's,
//     the workers' and the research worker's prompts, and in ask_user's description);
//   - ask_user turns such a question away before it becomes a card
//     (isToolPermissionQuestion, askUserTool.ts) and tells the agent to just call
//     the tool. That never hides a real permission prompt (those come from Claude
//     Code, not ask_user) and never allows anything: the step still meets the
//     Allow card when one is needed.
//
// Only plain "may I use this tool / run commands" questions are turned away. A
// question about a step that can't be undone or goes outward (deploying,
// publishing, pushing, deleting, uploading, sending, paying) is a real decision
// and still reaches the user, whatever words it uses.
//
// Pure, so tests/permissionAsk.test.mjs can check it.

// The words: the Evani Bible's ASK-12 and ASK-05 (src/shared/bible/cards.ts). The Allow card's question is built from the
// step's own description (src/shared/plainPermission.ts).
import { NO_TOOL_PERMISSION, STEP_DESCRIPTION } from './bible/cards'
export const NO_TOOL_PERMISSION_ASK = NO_TOOL_PERMISSION
export const STEP_DESCRIPTION_RULE = STEP_DESCRIPTION

// What ask_user answers the agent instead of showing the card.
export const TOOL_PERMISSION_REFUSAL =
  'Not asked: this asks the user whether you may use a tool or run a command, and the user would be asked twice. ' +
  `${NO_TOOL_PERMISSION_ASK} Carry on and call the tool. If the step itself is a real decision (deploying, publishing, ` +
  'pushing, deleting, uploading, sending or paying), ask about that decision in plain words instead.'

// A shell, a terminal or a tool by name.
const TOOL_WORDS =
  /\b(bash|power\s?shell|pwsh|git bash|terminal|shell|command[- ]line|command prompt|cmd(\.exe)?|console|the \w+ tool|(a|this|that|these|those|my|your) tools?|tool calls?|(a|the|this|that|these|those|some|my|shell|terminal) commands?|commands)\b/i

// Asking leave to use or run something (or which one to use).
const PERMISSION_WORDS =
  /\b((can|may|could|shall|should) (i|we)( (please|go ahead and|just))? (use|run|execute|call|try|launch|start|switch to)|(is it )?ok(ay)? (if|for me to|to) (i )?(use|run|execute|call)|(do|would) you mind if i|permission to (use|run|execute|call)|allow (me|it|us|the \w+) to (use|run|execute|call)|(do|would) you (like|want|prefer) (me to )?(use|run|execute)|(which|what) (shell|terminal|tool) (should|shall|do you want me to)|bash or power\s?shell|power\s?shell or bash)\b/i

// A step that can't be undone or goes outward: always the user's decision.
const RISKY_WORDS =
  /\b(deploy\w*|publish\w*|push\w*|release\w*|upload\w*|delet\w*|remov\w*|wip\w*|erase\w*|drop\w*|destroy\w*|overwrit\w*|reset\w*|force|send\w*|email\w*|post(s|ing|ed)?|tweet\w*|pay\w*|spend\w*|purchas\w*|buy\w*|charg\w*|bill\w*|subscri\w*|live|production|prod|go live|sign(s|ing)? up|credential\w*|password\w*|secret\w*|token\w*)\b/i

export function isToolPermissionQuestion(q: { question?: unknown; reason?: unknown }): boolean {
  const question = String(q.question ?? '')
  if (!question.trim()) return false
  const text = `${question} ${String(q.reason ?? '')}`
  if (RISKY_WORDS.test(text)) return false
  return TOOL_WORDS.test(question) && PERMISSION_WORDS.test(question)
}
