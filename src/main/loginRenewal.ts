// The two outside steps of a login renewal check (loginRenewalCore.ts decides what they mean):
//  - renewLogin: a short Claude Code session on the account that never sends a prompt (as the model
//    list does, promptEngineerModels.ts): starting it makes Claude Code renew an out-of-date login
//    with its own saved renewal, and its usage read needs that renewed login. No model turn, no
//    tokens, at below-normal priority, inside Evani.App's own jobs, ended within RENEW_TIMEOUT_MS.
//  - signInServerReachable: one plain request to Anthropic's sign-in server, with no login or token,
//    to tell "the renewal was refused" from "this computer is offline".
// Nothing here reads, logs or sends a login; Claude Code handles its own.
// Not asked of the pause gate (pauseGateCore.ts) on purpose, as the model list isn't
// (promptEngineerModels.ts): it sends no prompt, so no model turn and no tokens, and it ends by itself
// within RENEW_TIMEOUT_MS. A renewal refused by the gate would also read as a refused renewal.

import os from 'node:os'
import { query, type Options } from '@anthropic-ai/claude-agent-sdk'
import { claudeEnv } from './claude'
import { getState } from './store'
import { accountName, ownSession } from './procOwner'

const RENEW_TIMEOUT_MS = 25_000
const REACH_TIMEOUT_MS = 8_000
const SDK_USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
export const SIGN_IN_SERVER = 'https://platform.claude.com/'

export async function renewLogin(account: string): Promise<void> {
  const claudePath = getState().settings.claudePath.trim()
  const prompt = (async function* () {
    await new Promise(() => {})
  })() as AsyncIterable<never>
  const options: Options = {
    cwd: os.homedir(),
    env: claudeEnv(account),
    persistSession: false,
    settingSources: [],
    ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {})
  }
  const owned = ownSession(options, { name: 'Renew a Claude sign-in', account: accountName(account), project: os.homedir(), projectId: '', kind: 'login' }, { belowNormal: true })
  owned.waitingWhen(() => true)
  const q = query({ prompt, options })
  owned.onStop(() => q.close())
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      (async () => {
        const usage = (q as any)[SDK_USAGE]
        if (typeof usage === 'function') await usage.call(q, { skipBehaviors: true })
        else await q.supportedModels()
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Claude Code took too long to start.')), RENEW_TIMEOUT_MS)
      })
    ])
  } finally {
    clearTimeout(timer)
    owned.end()
    q.close()
  }
}

// Any answer at all from the sign-in server (even "not found") means this computer is online.
export async function signInServerReachable(fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetcher(SIGN_IN_SERVER, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(REACH_TIMEOUT_MS) })
    return r.status > 0 && r.status < 500
  } catch {
    return false
  }
}
