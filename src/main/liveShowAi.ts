// Evani Live › planner's "Draft with AI": a short note in, a title, description, tagline and tags out. The model
// call goes through runModel (the one way Evani.App's helpers run: the owner's Claude plan, or another sign-in he
// set up; never a paid API key from here), with no tools, and one JSON answer that src/shared/liveShow.ts
// parseDraft checks before anything is used.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { runModel } from './runModel'
import { streamResult } from './assetBriefCore'
import { draftPrompt, parseDraft } from '../shared/liveShow'

const MODEL = 'claude-sonnet-5-5'
const TIMEOUT_MS = 120_000
const SYSTEM = 'You write YouTube live stream details for a streamer. Answer with exactly one JSON object and nothing else. Plain words, no hashtags in the title, no links you were not given.'

export async function draftPlanWithAi(o: { projectDir: string; projectId: string; project: string; note: string; when: string; previous: { title: string }[] }): Promise<ReturnType<typeof parseDraft>> {
  const settings = path.join(app.getPath('userData'), 'live-draft-settings.json')
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ alwaysThinkingEnabled: false }))
  const prompt = draftPrompt({ note: o.note, project: o.project, when: o.when, previous: o.previous })
  const out = await runModel({
    kind: 'Stream plan draft',
    args: ['-p', '--safe-mode', '--model', MODEL, '--effort', 'low', '--settings', settings, '--system-prompt', SYSTEM, '--tools', '', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    cwd: o.projectDir,
    timeoutMs: TIMEOUT_MS,
    input: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n',
    projectId: o.projectId
  })
  const result = streamResult(out)
  if (result.is_error) throw new Error(String(result.result || 'The AI reported an error.').slice(0, 300))
  return parseDraft(String(result.result ?? ''))
}
