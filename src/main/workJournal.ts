// Wires the edit journal (workJournalCore.ts) to the orchestrators' hooks:
// before each file write by an orchestrator or one of its threads, how the file
// was; after it, how it is. Kept in Evani.App's data folder (edit-journal/) for
// about a week, so "Stop, then Remove" (stopWork.ts) can put back only the
// stopped work's own changes.

import path from 'node:path'
import { app } from 'electron'
import type { Project } from '../shared/types'
import { createJournal, WRITE_TOOLS, type Journal } from './workJournalCore'

// Made on first use, not when this file loads: modules that only read the journal (a review's
// staleness, promptStagesRuntimeCore.ts) load it too, and loading it must not touch the app.
let made: Journal | undefined
function current(): Journal {
  if (made) return made
  const j = (made = createJournal({ dir: path.join(app.getPath('userData'), 'edit-journal') }))
  // Old entries and backups go now and then.
  setTimeout(() => j.prune(), 5 * 60_000).unref?.()
  setInterval(() => j.prune(), 12 * 3600_000).unref?.()
  return j
}
// What's not written yet goes to disk before Evani.App closes. Only a write leaves anything unwritten,
// so this is set up with the first one.
let quitHooked = false
function hookQuit(): void {
  if (quitHooked) return
  quitHooked = true
  app.on('before-quit', () => made?.flush())
}

export const journal: Journal = {
  before: (e) => { hookQuit(); current().before(e) },
  after: (id) => current().after(id),
  entries: (projectId) => current().entries(projectId),
  blob: (hash) => current().blob(hash),
  keepBlob: (data) => current().keepBlob(data),
  prune: () => current().prune(),
  flush: () => made?.flush()
}

// The hook matcher for the journal's tools.
export const JOURNAL_MATCHER = WRITE_TOOLS.join('|')

// PreToolUse / PostToolUse / PostToolUseFailure of a write, from an orchestrator or a thread.
export function journalHook(project: Project, input: any): object {
  try {
    if (!WRITE_TOOLS.includes(input?.tool_name) || !input?.tool_use_id) return {}
    const event = input.hook_event_name
    if (event === 'PreToolUse') {
      const target = input.tool_input?.file_path || input.tool_input?.notebook_path
      if (typeof target === 'string' && target) {
        journal.before({
          projectId: project.id,
          agentId: input.agent_id || 'orchestrator',
          toolUseId: String(input.tool_use_id),
          file: path.resolve(input.cwd || project.path, target)
        })
      }
    } else if (event === 'PostToolUse' || event === 'PostToolUseFailure') journal.after(String(input.tool_use_id))
  } catch {
    // The journal never gets in the way of the work.
  }
  return {}
}
