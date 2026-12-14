// The prompt-cache TTL for the long-lived sessions Evani.App starts (the
// orchestrators, web chats and EVANI AI's home chat): 1 hour when the session is
// billed per use, where Claude Code's own default is 5 minutes, so a chat that
// sits idle between your messages doesn't pay to re-read everything. Only through
// the environment Evani.App passes to the session; your own Claude settings are
// never changed. The choice itself is in shared/cacheAware.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { billingOf, cacheTtlEnv, type Billing } from '../shared/cacheAware'
import { getState } from './store'

function settingsOf(env: Record<string, string>): unknown {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
  } catch {
    return null
  }
}

// `env`: the session's environment, as it will start (account and keys applied).
export function withCacheTtl(env: Record<string, string>, account: string): Record<string, string> {
  const settings = settingsOf(env)
  const plan = getState().accounts?.find((a) => a.id === account)?.plan
  return { ...env, ...cacheTtlEnv(billingOf({ env, settings, plan }), { env, settings }) }
}

// How a session with this environment is paid for (keep-warm and the cold-send
// note show dollars when billed per use, a share of plan usage on a plan).
export function sessionBilling(env: Record<string, string>, account: string): Billing {
  const plan = getState().accounts?.find((a) => a.id === account)?.plan
  return billingOf({ env, settings: settingsOf(env), plan })
}
