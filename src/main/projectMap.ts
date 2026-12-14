// "Create project map" (Threads): one cheap Claude run (Sonnet, low effort,
// read-only tools) looks around the project and writes its map; Evani.App saves
// it to .vibedeck/PROJECT_MAP.md and adds a short reference to CLAUDE.md
// (projectMapCore.ts). Its orchestrator and workers pick it up when they next
// start (orchestrator.ts). See src/shared/projectMap.ts.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { Project } from '../shared/types'
import { MAP_EFFORT, MAP_MODEL, MAP_SYSTEM, MAP_TIMEOUT_MS, MAP_TOOLS, mapPrompt } from '../shared/projectMap'
import { runModel } from './runModel'
import { accountOf } from './accountDirs'
import { recordHelperUsage } from './projectCosts'
import { readProjectMap, saveProjectMap } from './projectMapCore'

const busy = new Set<string>()

// No extended thinking for this quick look around (like the Next steps review).
function runSettings(): string {
  const file = path.join(app.getPath('userData'), 'project-map-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

export interface ProjectMapResult {
  mapPath: string
  words: number
  claudeMdUpdated: boolean
  refreshed: boolean // there was one before
  costUsd?: number
}

export async function createProjectMap(project: Project): Promise<ProjectMapResult> {
  if (busy.has(project.id)) throw new Error('The project map is already being made.')
  busy.add(project.id)
  try {
    const existing = readProjectMap(project.path)
    const args = [
      '-p',
      '--model',
      MAP_MODEL,
      '--effort',
      MAP_EFFORT,
      '--settings',
      runSettings(),
      '--tools',
      ...MAP_TOOLS,
      '--allowedTools',
      ...MAP_TOOLS,
      '--max-turns',
      '40',
      '--no-session-persistence',
      '--output-format',
      'json'
    ]
    // The instructions go on stdin: through cmd.exe (an npm-installed claude) long arguments get mangled.
    // On a ChatGPT sign-in it reads the project in Codex's read-only sandbox, or isn't made (readFallback).
    const raw = await runModel({
      kind: 'Project map',
      args,
      cwd: project.path,
      timeoutMs: MAP_TIMEOUT_MS,
      input: `${MAP_SYSTEM}\n\n${mapPrompt(project.name, existing ?? undefined)}`,
      account: accountOf(project),
      projectId: project.id,
      readFallback: 'refuse'
    })
    const result = JSON.parse(raw)
    recordHelperUsage(project.id, 'project map', result) // the Costs tab counts it (no transcript is left)
    if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
    const saved = saveProjectMap(project.path, String(result.result ?? ''))
    return { ...saved, refreshed: existing !== null, ...(typeof result.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}) }
  } finally {
    busy.delete(project.id)
  }
}
