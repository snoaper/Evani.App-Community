// The research worker ("Research first", src/shared/research.ts) as each
// orchestrator gets it (orchestrator.ts): its agent definition with the
// project's go-to sources, and the Bash rule its PreToolUse hook enforces.
// Light on imports (no chat or queue), so orchestrator.ts can use it without
// import cycles; the cards and saved reports are research.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import type { Worker } from '../shared/workers'
import { sourceTopicsFor } from '../shared/research'
import { getState } from './store'
import { RESEARCH_SAVE_TOOL, researchBashHook, researchSaveHook, researcherAgent } from './researchCore'
import { onResearchNoteStep } from './workflowTool'

// Where the research worker may clone repositories: a temp folder outside every project.
export function cloneDir(): string {
  return path.join(os.tmpdir(), 'vibedeck-research')
}

// The same folder by every name it may be written as (Windows' short 8.3 temp path and the long one).
export function cloneRoots(): string[] {
  const dir = cloneDir()
  const roots = [dir]
  try {
    fs.mkdirSync(dir, { recursive: true })
    roots.push(fs.realpathSync.native(dir))
  } catch {
    // The short name is still there.
  }
  return [...new Set(roots)]
}

export function researchAgents(project: Project, roster: Worker[]): Record<string, AgentDefinition> {
  const roots = cloneRoots()
  const shown = (roots[roots.length - 1] ?? cloneDir()).replace(/\\/g, '/')
  return researcherAgent(roster, {
    cloneDir: shown,
    sources: sourceTopicsFor(getState().settings.researchSources, project.researchSources)
  })
}

// For the orchestrator's PreToolUse hooks (Bash and research_save): refuses the research worker's other
// commands, and research_save to anyone but the research worker (or a helper on the "Research prior art" workflow's
// note step in this project: workflowCore.ts onResearchNoteStep).
export function researchBashGuard(input: unknown, projectId?: string): object {
  if ((input as { tool_name?: string } | null)?.tool_name === RESEARCH_SAVE_TOOL) return researchSaveHook(input, (agent) => onResearchNoteStep(projectId, agent))
  return researchBashHook(input, cloneRoots())
}
