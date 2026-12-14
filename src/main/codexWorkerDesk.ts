// Late links for OpenAI (Codex) workers between modules that must not import each other at start
// (a new import cycle changes the main bundle's load order: tests/startupSidecar.test.mjs).
// No runtime imports (types only): each side fills its part when it loads; callers use it at run time.
//   addinHooks.ts    switchStep, switchEnd: a Codex job's model switch (shared/workerSwitch.ts)
//   workerAccount.ts openAiWorkersNote: the orchestrator's OpenAI worker models line (orchestrator.ts)

import type { Project } from '../shared/types'

export const codexWorkerDesk: {
  switchStep?: (project: Project, agentId: string, input: any) => object
  switchEnd?: (project: Project, agentId: string, last: string, brief: string | null, end: () => void) => boolean
  openAiWorkersNote?: (project: Project) => string
} = {}
