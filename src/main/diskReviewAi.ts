// Disk clean-up's "Review with AI" in the app (the rules: src/shared/diskReviewAi.ts). One window call:
//   disk:reviewAi  one one-off question to the AI about the Keep, Not Evani’s or Needs your OK items of every project's
//                  list (or one project's): what they are, why each is kept, which could go. Read-only, as Evani.Map's
//                  "What is this?" (evaniMapWhat.ts): the cheapest switched-on Claude model (Haiku first, the shared
//                  ladder REPO-30), no tools at all, in a folder of Evani.App's own (so nothing of a project is read into
//                  it), only in the owner's Claude bundle (SAFE-14). It deletes, ticks and keeps nothing.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { runModel } from './runModel'
import { recordHelperUsage } from './projectCosts'
import { cleanReviewAsk, createReviewDesk, type ReviewAnswer, type ReviewSource } from '../shared/diskReviewAi'
import { reviewSources, type ReviewList } from './diskReviewAiCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// The model's own folder: nothing of a project is read into the question but the facts it is given.
function quietFolder(): string {
  const dir = path.join(app.getPath('userData'), 'disk-review-ai')
  fs.mkdirSync(dir, { recursive: true })
  const settings = path.join(dir, 'settings.json')
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ alwaysThinkingEnabled: false }))
  return dir
}

// `lists`: every project's list the clean-up holds now (diskClean.ts), with the project's name.
export function registerDiskReviewAi(handle: Handle, lists: () => ReviewList[]): void {
  let costProject = ''
  const desk = createReviewDesk({
    gather: (ask) => {
      const all = lists()
      const mine = ask.projectId ? all.filter((l) => l.projectId === ask.projectId) : all
      costProject = ask.projectId ?? mine[0]?.projectId ?? ''
      const items: ReviewSource[] = reviewSources(mine, ask.group, Date.now())
      const stamp = mine.map((l) => `${l.projectId}:${l.scan.id}:${l.scan.items.length}`).join('|')
      const scope = ask.projectId ? 'in one project' : `in ${mine.length === 1 ? 'one project' : `${mine.length} projects`}`
      return { items, stamp, scope }
    },
    ask: async (q) => {
      const dir = quietFolder()
      const raw = await runModel({
        kind: 'Disk review with AI',
        projectId: costProject,
        cwd: dir,
        timeoutMs: 120_000,
        input: q.prompt,
        claudeOnly: true,
        args: ['-p', '--safe-mode', '--model', 'haiku', '--settings', path.join(dir, 'settings.json'), '--system-prompt', q.system, '--tools', '', '--no-session-persistence', '--output-format', 'json']
      })
      const result = JSON.parse(raw)
      if (costProject) recordHelperUsage(costProject, 'disk review with AI', result) // the Costs tab counts it
      if (result.is_error) throw new Error('The AI could not answer just now. Try again in a moment.')
      return String(result.result ?? '')
    }
  })
  handle('disk:reviewAi', async (raw: unknown, again?: boolean): Promise<ReviewAnswer> => {
    const ask = cleanReviewAsk(raw)
    if (!ask) return { ok: false, error: 'Evani.App didn’t understand which group to review.' }
    return desk.review(ask, { again: again === true })
  })
}
