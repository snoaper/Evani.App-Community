// Project goal: an optional, plain-language statement of what a project is for
// and what "done" looks like (e.g. "A fast multiplayer street-racing web game
// that 12 players can join in a 3-minute race; launch on itch.io by December").
// Never required. Kept on the project in settings.json (Project.goal).
//
// Where Claude sees it, only when one is set, always short (clipGoal):
//   - the orchestrator's system prompt at start (orchestrator.ts, goalPromptNote), and
//     when it changes mid-run, a one-off note with your next message
//     (chat.ts sendMessage, needsGoalNote / goalUpdateBlock), as its own block:
//       <evani-project-goal>[Project goal updated] …</evani-project-goal>
//     The chat never shows that block (history and transcripts skip it).
//   - the Next steps review (nextsteps.ts, nextStepsGoalLines): rank toward it;
//   - the prompt engineer's context (promptEngineerCore.ts buildPrompt);
//   - EVANI AI's project list (tessTools.ts tessPrompt).
// Plain logic shared by main, the UI and the tests (tests/projectGoal.test.mjs).

export const GOAL_MAX_CHARS = 1000 // what you can type
export const GOAL_PROMPT_CHARS = 900 // what goes into a prompt (about 225 tokens at most)
export const GOAL_TESS_CHARS = 160 // per project in EVANI AI's window state (every project is listed)

// Plain words for the editor.
export const GOAL_HELPER =
  'Optional. In a sentence or two: what this project is for and what "done" looks like. ' +
  'The agent uses it to plan and to rank next steps. You can change or clear it any time.'
export const GOAL_PLACEHOLDER =
  'e.g. A fast multiplayer street-racing web game that 12 players can join for a 3-minute race. Launch on itch.io by December.'

// A goal as saved: text, line endings tidied, trimmed, at most GOAL_MAX_CHARS. Anything else is ''.
export function normalizeGoal(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, GOAL_MAX_CHARS).trim()
}

// A project's goal, or '' when it has none.
export function goalOf(project: { goal?: unknown } | null | undefined): string {
  return normalizeGoal(project?.goal)
}

// Settings saved before goals existed have none; a broken or empty one is dropped.
// Changes the projects in place; returns whether anything changed.
export function migrateProjectGoals(projects: { goal?: unknown }[] | undefined): boolean {
  let changed = false
  for (const p of projects ?? []) {
    if (!('goal' in p)) continue
    const goal = normalizeGoal(p.goal)
    if (goal) {
      if (goal !== p.goal) {
        p.goal = goal
        changed = true
      }
    } else {
      delete p.goal
      changed = true
    }
  }
  return changed
}

// At most `max` characters on one line, cut at a word with "…".
export function clipGoal(goal: string, max = GOAL_PROMPT_CHARS): string {
  const flat = normalizeGoal(goal).replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ')
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

// Angle brackets would let a goal close our tags; they're swapped for look-alikes.
const safe = (s: string) => s.replace(/</g, '‹').replace(/>/g, '›')

// ---- The orchestrator ----

import { GOAL_TAG } from './bible/names' // words: the Evani Bible
import { goalNoteText } from './bible/orchestration' // words: the Evani Bible
export { GOAL_TAG }
// Its name before the rename (docs/rename-to-evani.md): still read in older conversations.
export const LEGACY_GOAL_TAG = 'vibedeck-project-goal'
const GOAL_TAGS = [GOAL_TAG, LEGACY_GOAL_TAG]

// The section of the orchestrator's system prompt (read at chat start); '' without a goal.
export function goalPromptNote(goal: string | undefined): string {
  const g = clipGoal(goal ?? '')
  if (!g) return ''
  return (
    goalNoteText(safe(g))
  )
}

// The one-off note added to the next message after the goal changes mid-run.
export function goalUpdateBlock(goal: string | undefined): string {
  const g = clipGoal(goal ?? '')
  const text = g
    ? `[Project goal updated] ${safe(g)}`
    : '[Project goal updated] The user cleared the project goal; there is no goal now.'
  return `<${GOAL_TAG}>${text}</${GOAL_TAG}>`
}

// Whether the next message carries that note: when the goal differs from the one the
// orchestrator last saw (in its system prompt at start, or the last note). Sent once per change.
export function needsGoalNote(lastSeen: string | undefined, now: string | undefined): boolean {
  return normalizeGoal(lastSeen) !== normalizeGoal(now)
}

// What one message to the orchestrator carries: the note when the goal changed since it
// last saw one (then it has seen this goal), else null. `tracker` is the chat's record.
export function takeGoalNote(tracker: { goalSeen?: string }, goal: string | undefined): string | null {
  if (!needsGoalNote(tracker.goalSeen, goal)) return null
  tracker.goalSeen = normalizeGoal(goal)
  return goalUpdateBlock(goal)
}

export function isGoalNoteBlock(text: string): boolean {
  const t = text.trimStart()
  return GOAL_TAGS.some((tag) => t.startsWith(`<${tag}>`))
}

const GOAL_RE = new RegExp(`\\s*<(${GOAL_TAGS.join('|')})>[\\s\\S]*?</\\1>\\s*`, 'g')

// Text without the goal note (e.g. a message read back from history).
export function stripGoalNote(text: string): string {
  return GOAL_TAGS.some((tag) => text.includes(`<${tag}>`)) ? text.replace(GOAL_RE, '\n').trim() : text
}

// ---- Next steps review ----

// Lines for the review's prompt; none without a goal.
export function nextStepsGoalLines(goal: string | undefined): string[] {
  const g = clipGoal(goal ?? '')
  if (!g) return []
  return [`Project goal (from the user): ${g}`, 'Rank steps that move the project toward this goal first; steps unrelated to it go lower.']
}

// ---- The orchestrator's project_goal tool (read only; src/main/projectGoalTool.ts) ----

export const GOAL_TOOL_NAME = 'project_goal'
export const GOAL_TOOL_FULL_NAME = `mcp__vibedeck__${GOAL_TOOL_NAME}`
export const GOAL_TOOL_DESCRIPTION =
  "Read this project's goal: the user's own short statement of what the project is for and what success looks like (optional; " +
  'they set it in the Threads tab). Read only: you can never set or change it. If there is none, or it looks out of date, you may ' +
  'suggest one to the user with ask_user, in plain words; only the user adds it.'

// What the tool returns.
export function goalToolText(goal: string | undefined): string {
  const g = normalizeGoal(goal)
  return g
    ? `Project goal (set by the user):\n${g}`
    : 'This project has no goal set. You may suggest one to the user with ask_user (one or two plain sentences: what the project is for and what "done" looks like); never set it yourself.'
}
