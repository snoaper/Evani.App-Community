// The compulsory custom tab review's model call (tabInstallGateCore.ts reviewTabPackage has the rules):
// each pass is one helper call on the user's own selected provider (runModel: their Claude account, or a
// ChatGPT sign-in when that's what they use), so it counts against their own usage. No tools, no
// session, JSON out (updateSummary.ts does the same). It runs in an empty folder of its own, so no
// project's instructions or files reach the reviewer; the package is in the prompt as untrusted data.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { REVIEW_TIMEOUT_MS } from '../shared/tabGallery'
import { claudeRunsThroughShell } from './claude'
import { runModel } from './runModel'
import { getState } from './store'
import type { TabPackage } from './customTabZipCore'
import { modelReplyAnswer, reviewModelArgs, reviewTabPackage, type GateResult, type ReviewAsk } from './tabInstallGateCore'

function reviewFolder(): string {
  const dir = path.join(app.getPath('userData'), 'custom-tab-review')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// One pass. The gate's own time limit (REVIEW_TIMEOUT_MS) ends it first; this one only stops the helper.
export function tabReviewAsk(projectId: string): ReviewAsk {
  return async ({ prompt, pass, signal }) => {
    const known = !!projectId && getState().projects.some((p) => p.id === projectId)
    const stdout = await runModel({
      kind: `Custom tab check (AI review ${pass} of 2)`,
      args: reviewModelArgs(!claudeRunsThroughShell()),
      cwd: reviewFolder(),
      projectId: known ? projectId : null,
      timeoutMs: REVIEW_TIMEOUT_MS + 30_000,
      input: prompt,
      signal
    })
    return modelReplyAnswer(stdout)
  }
}

// The whole review of one package (static checks, then both AI passes).
export const reviewTabWithModel = (pkg: TabPackage, hash: string, signal: AbortSignal, projectId: string): Promise<GateResult> =>
  reviewTabPackage(pkg, hash, { ask: tabReviewAsk(projectId) }, signal)
