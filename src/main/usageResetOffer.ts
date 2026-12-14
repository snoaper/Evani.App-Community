// Wires the out-of-usage card for a free usage reset (usageResetOfferCore.ts)
// to the real usage readings and the needs-you cards. Event-driven: it looks
// only when a usage reading comes in or a request is refused for a used-up
// limit; the reset status itself is a GET at most every 15 minutes per account
// (usage.ts readResetStatus). No model calls.
//
// Never uses a reset: answering "Use reset on <account> →" only opens the usage
// page in a window signed in as that account, where you can use it yourself.
// Started from setupAttention (attention.ts), so nothing runs at import time.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { sourceOf } from '../shared/askUser'
import { askRequests, onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { accountOf } from './accountDirs'
import { accountEmail, accountLabel, openAccountReset } from './accounts'
import { getState } from './store'
import { onRateLimited, onUsage, readResetStatus, setClaudeCodeVersion, setResetLog } from './usage'
import { accountOfResetKey, createResetOffers, resetCardProject, resetKeyPrefix } from './usageResetOfferCore'
import { accountModeOf, autoPickable, usable } from '../shared/accountPolicy'
import { autoPauseOf } from '../shared/shrink'
import { bundleReadingsNow } from './bundleSource'

const LOG_MAX_BYTES = 256 * 1024

// The bundled Claude Code's version, for the reset read's User-Agent (usage.ts).
// Looked for the way Node finds the package: in the app folder's node_modules,
// else a folder or a few up (a build in a folder of its own).
function bundledClaudeCodeVersion(): string | null {
  let dir = app.getAppPath()
  for (let up = 0; up < 5; up++) {
    try {
      const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json')
      const v = JSON.parse(fs.readFileSync(pkg, 'utf8')).claudeCodeVersion
      if (typeof v === 'string') return v
    } catch {
      // Not here: look one folder up.
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// userData/logs/usage-reset.log: one sanitised line when an account's reset answer changes shape.
function logLine(line: string): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'usage-reset.log')
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`)
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Logging must never be the thing that fails.
  }
}

// Another Claude account in the bundle with room for the work, when Evani.App moves work by itself (Automatic):
// then the owner's request runs there and no reset question is needed (ORCH-32).
function roomElsewhere(account: string): boolean {
  if (accountModeOf(getState().settings) !== 'automatic') return false
  const threshold = Math.min(autoPauseOf(getState().settings).percent || 95, 95)
  return bundleReadingsNow().some((a) => a.id !== account && autoPickable(a) && usable(a) && (a.weeklyPercent ?? 0) < threshold)
}

// The project whose chat shows the card (usageResetOfferCore.ts resetCardProject): only the one on screen, on that
// account, whose work can't move. Never the first project on the account (an idle one, 10 Nov 2026).
function projectFor(account: string): string | null {
  const state = getState()
  return resetCardProject({
    account,
    shown: state.selectedProjectId ?? null,
    projects: state.projects.map((p) => ({ id: p.id, account: accountOf(p), ...(p.accountPin ? { pinned: true } : {}) })),
    roomElsewhere: roomElsewhere(account)
  })
}

let started = false

export function setupResetOffers(): void {
  if (started) return
  started = true
  setClaudeCodeVersion(bundledClaudeCodeVersion())
  setResetLog(logLine)

  // "Use reset on <account> →" opens the usage page in a window signed in as that
  // account (usageResetWindow.ts); "Not now" and Dismiss do nothing more.
  onAttentionAnswer('reset', (r) => {
    const account = accountOfResetKey(r.key)
    if (r.state === 'answered' && pickedIndex(r) === 0 && account) {
      try {
        openAccountReset(account)
      } catch {
        // The account was removed meanwhile: nothing to open.
      }
    }
    return 'app'
  })

  const offers = createResetOffers({
    readStatus: (account) => readResetStatus(account),
    label: (account) => accountLabel(account),
    email: (account) => accountEmail(account),
    projectFor,
    known: (account) => askRequests().flatMap((r) => (sourceOf(r) === 'reset' && (r.key ?? '').startsWith(resetKeyPrefix(account)) ? [r.key as string] : [])),
    raise: (item) => raiseAttention(item),
    settle: (account, match, why) => void settleAttention((r) => sourceOf(r) === 'reset' && (r.key ?? '').startsWith(resetKeyPrefix(account)) && match(r.key ?? ''), why),
    now: () => Date.now()
  })
  onUsage((limits, _at, _share, _source, account) => void offers.reading(account, limits).catch(() => {}), { allAccounts: true })
  onRateLimited((account, info) => void offers.limited(account, info).catch(() => {}))
}
