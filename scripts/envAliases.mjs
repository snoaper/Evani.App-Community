// EVANI_* environment variables: the new names for Evani.App's VIBEDECK_* settings
// (docs/rename-to-evani.md). Each name below can be given either way, e.g.
// EVANI_HEADLESS=1 or VIBEDECK_HEADLESS=1. The code reads the old names, so at
// start (src/main/health.ts, scripts/updater.mjs, scripts/bootstrap-update.mjs)
// each EVANI_<NAME> is copied to VIBEDECK_<NAME> (the new name wins when both are
// set) and then removed, so child processes see exactly one value, under the old
// name, as before. Other EVANI_* variables (EVANI_SHELL_*, EVANI_CRASH_ENDPOINT, ...)
// are their own settings and are left alone.
//
// No imports and no Electron: main, the scripts and the tests all use it.

export const NEW_PREFIX = 'EVANI_'
export const OLD_PREFIX = 'VIBEDECK_'

// Every VIBEDECK_* variable the app and its scripts read (tests/envAliases.test.mjs
// checks this list against the code).
export const ALIASED_NAMES = Object.freeze([
  'ACCOUNT_DOWNLOADS_DIR',
  'ACCOUNT_WEB_URL',
  'ASSISTANT_HOME',
  'BROWSER_HOST_DEBUG_PORT',
  'CAL_TEST_IMPORT',
  'CHAT_TEST',
  'CLOUD_ALLOWED_EFFORTS',
  'CLOUD_DEFAULT_EFFORT',
  'CLOUD_EFFORT_POLICY',
  'CLOUD_PROXY',
  'DATA_MOVE_TEST',
  'EVANIDEV_TEST',
  'FAKE_DEVICES',
  'FAKE_QUEST_ADB',
  'FAKE_QUEST_USB',
  'FLAG_TEST',
  'FREEZE_WATCH',
  'HAIKU_55',
  'HANDOVER_TRIES',
  'HEADLESS',
  'HEADLESS_MAX_MS',
  'HEALTH_FILE',
  'HOST_TOKEN',
  'LAUNCH_ARGS',
  'LOCAL_TOOLS',
  'MAIL_TEST',
  'MAIL_TEST_CLOUDFLARE',
  'MAIL_TEST_FILES',
  'MAIL_TEST_GRAPH',
  'MAIL_TEST_OAUTH',
  'MAIL_TEST_PST',
  'MAIL_TEST_SAVE',
  'MAIL_TEST_SAVED_KEY',
  'MODELS_TEST',
  'MODEL_PROVIDER',
  'MODEL_WAIT_MS',
  'NO_WINDOWS_TASK',
  'PARENT_PID',
  'PREFLIGHT_FAKE',
  'PROCOWN_DIR',
  'PROCOWN_TEST',
  'PROFILE',
  'PROJECT',
  'PROJECT_ID',
  'PROVIDER_TEST',
  'PROVIDER_TEST_ANTHROPIC',
  'PROVIDER_TEST_CODEX',
  'PROVIDER_TEST_CODEX_LATEST',
  'PROVIDER_TEST_OPENAI',
  'QUEUECHECK_STUB',
  'QUEUECHECK_TEST',
  'QUEUETITLE_STUB',
  'REMOTE_USAGE_TEST',
  'RESET_PAGE_URL',
  'RESET_TEST',
  'RESOURCE_TEST',
  'RESUME_FAST',
  'RESUME_SESSIONS',
  'RESUME_STARTUP',
  'SITE_TEST',
  'STALL_QUICK_MS',
  'STALL_STACK_MS',
  'STARTUP_NOTICE_FAKE',
  'STARTUP_NOTICE_TEST',
  'SYNC_FS_GUARD',
  'TESS_DECIDE_STUB',
  'TEST_BROWSER',
  'TEST_CLAUDE',
  'TEST_GITHUB_API',
  'TEST_GITHUB_GIT',
  'TEST_GITHUB_LOGIN',
  'USAGE_STORE_TEST',
  'WORK_JOB',
  'X_API_BASE',
  'X_AUTH_URL',
  'X_BASE_URL',
  'X_DIR',
  'X_FAST',
  'X_TEST',
  'X_WEB_DIR'
])

// Copies each EVANI_<NAME> in `env` to VIBEDECK_<NAME>, then removes the EVANI_ one.
// Returns the names it moved. Safe to call more than once.
// One exception to "the new name wins": a test copy is headless when either
// name says so (HEADLESS=1), so a stray value can never put it on screen.
export function applyEnvAliases(env = process.env) {
  const moved = []
  for (const name of ALIASED_NAMES) {
    const value = env[NEW_PREFIX + name]
    if (value === undefined) continue
    const keepOld = name === 'HEADLESS' && env[OLD_PREFIX + name] === '1'
    if (!keepOld) env[OLD_PREFIX + name] = value
    delete env[NEW_PREFIX + name]
    moved.push(name)
  }
  return moved
}
