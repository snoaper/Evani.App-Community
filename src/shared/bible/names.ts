// Names and numbers the Bible's words quote (tool names, labels, limits). Not rules: the rule files import them from here so
// they need nothing outside the Bible, and the modules that own them re-export them.

// ---- from src/shared/askOrchestrator.ts ----

export const ASK_ORCHESTRATOR_TOOL = 'ask_orchestrator'

export const ASK_ORCHESTRATOR_FULL_NAME = `mcp__vibedeck__${ASK_ORCHESTRATOR_TOOL}`

// ---- from src/shared/tabTools.ts ----

export const REQUEST_TAB_TOOL_NAME = 'request_tab'

// ---- from src/shared/jobFreeze.ts ----

export const PAUSE_TOOL_NAME = 'pause_jobs'

export const PAUSE_TOOL_FULL_NAME = `mcp__vibedeck__${PAUSE_TOOL_NAME}`

// ---- from src/shared/workerReport.ts ----

export const REPORT_WORDS = 150

export const DETAILED_REPORT_WORDS = 500

// ---- from src/shared/conceptReview.ts ----

export const CONCEPT_LABEL = 'Concept review'

// ---- from src/shared/qqLoop.ts ----

export const QQ_LABEL = 'QQloop'

export const QQ_TOOL = 'request_review'

// ---- from src/shared/evaniDevGames.ts ----

export const SHOW_GAME_TOOL_NAME = 'evani_dev_show_game'

// ---- from src/shared/milestones.ts ----

export const PLAN_MIN = 2

export const PLAN_MAX = 7

// ---- from src/shared/accountPolicy.ts ----

export const SWITCH_AT = 95

// ---- from src/shared/replyDetail.ts ----

export const REPLY_STYLE_TAG = 'evani-reply-style'

// ---- from src/shared/resourceBudget.ts ----

export const RESOURCE_TOOL_NAME = 'resource_check'

export const RESOURCE_TOOL_FULL_NAME = `mcp__vibedeck__${RESOURCE_TOOL_NAME}`

export const BELOW_NORMAL_WINDOWS = `cmd /c 'start "" /belownormal /b /wait <command>'`

// ---- from src/shared/projectGoal.ts ----

export const GOAL_TAG = 'evani-project-goal'

// ---- from src/shared/qqLoop.ts ----

export const QQ_MAX_ISSUES = 8 // top issues only

// ---- from src/shared/keepGoalMoving.ts ----

export const STUCK_WORK_TOOLS = ['thread_edit', 'thread_repair', 'thread_restart', 'thread_archive', 'thread_restore'] as const

// ---- from src/shared/projectMap.ts ----

export const MAP_MAX_WORDS = 400

// ---- How long an ask waits (the ask tools and the Codex notes) ----

export const ASK_WAIT_LIMITS = 'up to 5 minutes, at most 3 waits per request'

// ---- The thread tools the orchestrator may use itself (the direct rule and the local tool set) ----

export const DIRECT_THREAD_TOOLS = ['thread_archive', 'thread_restore', 'thread_edit', 'thread_restart', 'thread_repair', 'thread_pause', 'thread_resume', 'job_resume'] as const

// ---- quick_check's fixed menu (orchestratorDirectCore.ts; the direct rule lists it) ----

export type QuickCheckId = 'git status' | 'git log' | 'git diff --stat' | 'git branch' | 'git worktree list' | 'test files' | 'npm scripts'
export const QUICK_CHECKS: readonly QuickCheckId[] = ['git status', 'git log', 'git diff --stat', 'git branch', 'git worktree list', 'test files', 'npm scripts']
