// What a step still running means for the fast pause before Restart & update (src/main/pause.ts),
// worked out from the step's tool and input alone. Plain logic, no Electron (tests/fastUpdatePause.test.mjs).
//
//   outward   a publish, a deploy, an upload, a push, a payment, a sent message: never cut off
//             half-way and never repeated without a check. The pause waits for it (up to the
//             10-minute backstop; Force update is the last resort), and if it is cut anyway the
//             resume message says to check whether it went out before trying again.
//   git       a git step that changes the repo (merge, commit, rebase, pull, checkout …): short,
//             and killing it can leave a half-merged repo or a stale index.lock, so it is waited
//             for (up to CRITICAL_MS).
//   write     an edit or a file being written: a moment; waited for (up to CRITICAL_MS).
//   heavy     a test run, build, type check, spec check or dev server (the computer queue's own
//             rules, src/shared/computerQueue.ts): stopped straight away by process tree and run
//             again after the restart.
//   (none)    anything else (reading, searching, a short command, a model still replying): the
//             project gets CUT_MS to reach its safe point by itself, then its step is cut off
//             cleanly and run again after the restart.

import { heavyCommand, type HeavyKind } from './computerQueue'

export type StepHold = 'git' | 'write' | 'outward'

export interface StepClass {
  hold?: StepHold
  heavy?: HeavyKind
  // Plain words for the pause window: "finishing a merge", "finishing a publish", "stopping a test run".
  doing: string
}

// A project that hasn't reached its safe point by itself after this is cut off cleanly
// (its step named, to run again after the restart), unless a step above is still finishing.
export const CUT_MS = 20_000
// A git step or a file write still running after this is cut off too (it is a few seconds at most).
export const CRITICAL_MS = 2 * 60_000

const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

const commandOf = (input: unknown): string => {
  const c = (input as { command?: unknown } | null | undefined)?.command
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map(String).join(' ') : ''
}

// Shell commands that send something out of the PC.
const OUTWARD_SHELL: [RegExp, string][] = [
  [/\bgit\b(?:\s+-[Cc]\s+\S+)*(?:\s+--?[\w-]+(?:=\S+)?)*\s+push\b/i, 'pushing to a remote'],
  [/\b(?:wrangler(?:\s+pages)?\s+(?:deploy|publish)|vercel\b(?:\s+--prod|\s+deploy)?|netlify\s+deploy|firebase\s+deploy|fly(?:ctl)?\s+deploy|gcloud\s+.*\bdeploy\b|eas\s+(?:submit|update)|fastlane\b)/i, 'finishing a deploy'],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:.-]*(?:deploy|publish|release|upload)[\w:.-]*/i, 'finishing a publish'],
  [/\b(?:npm|pnpm|yarn|cargo|twine|gem|dotnet\s+nuget)\s+(?:publish|push|upload)\b/i, 'finishing a publish'],
  [/\b(?:aws\s+s3\s+(?:cp|sync|mv)|gsutil\s+(?:cp|rsync|mv)|az\s+storage\s+\S+\s+upload|rsync\b|scp\b|sftp\b|rclone\s+(?:copy|sync|move))/i, 'an upload in flight'],
  [/\bcurl\b.*(?:\s-T\b|--upload-file|\s-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request\s+(?:POST|PUT|PATCH|DELETE)\b|\s--data\b|\s-d\s|\s-F\s|--form\b)/i, 'a request in flight'],
  [/\bInvoke-(?:WebRequest|RestMethod)\b.*-Method\s+['"]?(?:Post|Put|Patch|Delete)\b/i, 'a request in flight'],
  [/\b(?:gh\s+release|codemagic\b|appcenter\b)/i, 'finishing a publish']
]

// Git commands that change the repo (status, log, diff, show, fetch … are safe to cut off).
const GIT_WRITE = /\bgit\b(?:\s+-[Cc]\s+\S+)*(?:\s+--?[\w-]+(?:=\S+)?)*\s+(merge|commit|rebase|cherry-pick|revert|am|pull|stash|checkout|switch|reset|restore|apply|mv|rm|worktree|tag|branch|gc|filter-branch|filter-repo|update-ref|lfs)\b/i
const GIT_DOING: Record<string, string> = { merge: 'finishing a merge', commit: 'finishing a commit', rebase: 'finishing a rebase', pull: 'finishing a pull', 'cherry-pick': 'finishing a cherry-pick' }

// An MCP tool that sends something out (a publish, an upload, an email, a payment …).
const OUTWARD_TOOL: [RegExp, string][] = [
  [/(?:publish|deploy)/i, 'finishing a publish'],
  [/upload/i, 'an upload in flight'],
  [/(?:^|_)(?:mail_send|send_mail|send_email|send)(?:$|_)|(?<!draft)_post$|^post_/i, 'sending a message'],
  [/(?:payment|checkout|purchase|buy_|_buy$|charge)/i, 'a payment in flight']
]

export function classifyStep(toolName: unknown, toolInput: unknown): StepClass {
  const tool = String(toolName ?? '')
  if (SHELL_TOOLS.has(tool)) {
    const cmd = commandOf(toolInput)
    for (const [re, doing] of OUTWARD_SHELL) if (re.test(cmd)) return { hold: 'outward', doing }
    const git = GIT_WRITE.exec(cmd)
    if (git) return { hold: 'git', doing: GIT_DOING[git[1].toLowerCase()] ?? 'finishing a git step' }
    const heavy = heavyCommand(cmd)
    if (heavy) return { heavy: heavy.kind, doing: `stopping ${article(heavy.label.toLowerCase())}` }
    return { doing: 'finishing a command' }
  }
  if (WRITE_TOOLS.has(tool)) return { hold: 'write', doing: 'saving a file' }
  const mcp = /^mcp__[^_]+(?:_[^_]+)*?__(.+)$/.exec(tool)
  if (mcp) {
    const name = mcp[1]
    for (const [re, doing] of OUTWARD_TOOL) if (re.test(name)) return { hold: 'outward', doing }
  }
  return { doing: 'finishing a step' }
}

const article = (s: string) => (/^[aeiou]/.test(s) ? `an ${s}` : `a ${s}`)

// ---- What the pause window lists: who it is still waiting for, and why ----

export type WaitWhy = 'safePoint' | 'git' | 'write' | 'outward' | 'heavy' | 'closing'

export interface PauseWaitRow {
  projectId: string
  name: string // what it is: "Evani.Dev main chat", or "Evani.Dev · Ocean pass 2" for a helper inside that chat
  who?: string // "main chat" or the helper's task (the row's kind; the name already carries it)
  why: WaitWhy
  doing: string // "finishing a merge"
  eta: string // "a few seconds"
  // Stop now (redo after restart) is offered: never for a publish, upload or git step half-way.
  canStopNow: boolean
  stopping?: boolean // Stop now was pressed: it stops as soon as its git step or file write is done
}

// The row's "how long" in plain words. `left`: ms until the project is cut off by itself.
export function waitEta(why: WaitWhy, left: number): string {
  switch (why) {
    case 'outward':
      return 'can’t be cut off half-way'
    case 'git':
    case 'write':
    case 'heavy':
    case 'closing':
      return 'a few seconds'
    default:
      return left > 12_000 ? `up to ${Math.ceil(left / 1000)} s` : 'a few seconds'
  }
}

// What a row is waiting on, named: the project's main chat, or a helper running inside that chat (its task). A
// project alone ("Evani.Dev") said nothing about which thread or job it was (owner's report, 2026-11-02).
export const MAIN_CHAT = 'main chat'
export function waitName(project: string, who: string | undefined): string {
  const w = (who ?? '').trim()
  if (!w || w === MAIN_CHAT) return `${project} ${MAIN_CHAT}`
  return `${project} · ${w}`
}

// What it is doing and what happens to it next, in plain words: "pausing, picks up after the restart".
export function waitDoing(why: WaitWhy, doing: string): string {
  switch (why) {
    case 'safePoint':
      return doing === 'stopping at a safe point' ? 'pausing, picks up after the restart' : `${doing}, then pauses; picks up after the restart`
    case 'heavy':
      return `${doing}; runs again after the restart`
    case 'git':
    case 'write':
    case 'outward':
      return `${doing}, then pauses`
    case 'closing':
      return `${doing}; picks up after the restart`
  }
}

// One line per row, as the window and the phone show it: "TopGun Tom · finishing a merge · a few seconds".
export const waitLine = (r: Pick<PauseWaitRow, 'name' | 'doing' | 'eta'>): string => `${r.name} · ${r.doing} · ${r.eta}`

// Said in the resume message for a step cut off part-way, by what it was.
export function cutStepAdvice(hold: StepHold | undefined, heavy: boolean): string {
  if (hold === 'outward') return 'it sends something out (a publish, upload, push or message): check whether it already went out (the live page, the release, the remote) before running it again, and never repeat it without that check'
  if (hold === 'git') return 'it was a git step: run git status first and finish or abort any merge, rebase or cherry-pick left in progress before going on'
  if (heavy) return 'it was stopped for the update: run it again'
  return 'check whether it took effect, then run it again if needed'
}
