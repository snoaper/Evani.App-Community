// Only unambiguous greetings/status small-talk. "Yes", "continue", "go ahead"
// and any greeting followed by a task are deliberately excluded.
export function greetingOnly(text: string): boolean {
  return /^(?:(?:hi|hello|hey|yo|good\s+(?:morning|afternoon|evening))(?:\s+evani)?[\s!.,?]*)(?:(?:how\s+are\s+you|what['’]?s\s+(?:up|going\s+on)|are\s+you\s+there)[\s!.,?]*)?$/i.test(text.trim())
}

export const GREETING_NO_WORK = 'The current user request is only a greeting. Reply conversationally; do not start workers, resume stopped work or treat the project goal as a new task. Wait for an explicit work or resume request.'

// Lifecycle instructions refer to existing work; they are not new task briefs.
// Deliberately excludes named targets such as "restart the server".
export function continuationOnly(text: string): boolean {
  return /^(?:(?:you\s+(?:might\s+be\s+able\s+to|can)|please)\s+)?(?:restart|resume|continue|carry\s+on|pick\s+it\s+back\s+up)(?:\s+(?:it|the\s+task|this\s+task))?(?:\s+now)?[\s.!]*$/i.test(text.trim())
}
