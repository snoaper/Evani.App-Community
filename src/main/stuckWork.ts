// "Keep the goal moving" wired to the app (src/shared/keepGoalMoving.ts, docs/keep-goal-moving.md):
// registers the one narrow way past the orchestrator's delegation guard (orchestratorExecutionCore.ts
// setStuckWorkCheck). The live Settings switch "Let the orchestrator fix stuck work itself", the
// stuck-thread facts the repair tools use (threadRepair.ts), and the audit log
// (userData/logs/orchestrator-fixes.jsonl, one line per direct step). No model calls.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { setStuckWorkCheck } from './orchestratorExecutionCore'
import { decideStuckWork, auditLine, stuckAuditPath, type StuckWorkAudit } from './stuckWorkCore'
import type { RepairFacts } from './threadRepairCore'
import { stuckWorkOn } from '../shared/keepGoalMoving'
import { findProject, getState } from './store'
import { accountOf, projectsDirFor } from './accountDirs'

const log = (line: string) => console.log(`[stuck work] ${line}`)

// The orchestrator's own memory folder (the same folder its prompt names, orchestrator.ts).
export function orchestratorMemoryDir(project: { path: string; accountId?: string }): string {
  return path.join(projectsDirFor(accountOf(project)), path.resolve(project.path).replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
}

// Appended, never rewritten; best effort (a failed log line never blocks the fix).
export function writeStuckAudit(a: StuckWorkAudit, dataDir = app.getPath('userData')): void {
  try {
    const file = stuckAuditPath(dataDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, auditLine(a))
  } catch (e) {
    log(`could not write the audit line: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// `dataDir`: where the audit log goes (tests: a temp folder); default Evani.App's data folder.
export function setupStuckWork(facts: (projectId: string) => Promise<RepairFacts>, opts: { dataDir?: string } = {}): void {
  setStuckWorkCheck(async (projectId, tool, toolInput, o) => {
    const project = findProject(projectId)
    if (!project) return false
    const d = await decideStuckWork({
      on: stuckWorkOn(getState().settings),
      tool,
      input: toolInput,
      memoryDir: orchestratorMemoryDir(project),
      cwd: o.cwd,
      facts: () => facts(projectId)
    })
    if (!d.allow) return false
    if (o.audit) {
      writeStuckAudit({ at: new Date().toISOString(), projectId, tool: d.tool, threads: d.threads, why: d.why }, opts.dataDir)
      log(`${projectId}: the orchestrator ran ${d.tool} itself (${d.why})`)
    }
    return true
  })
}
