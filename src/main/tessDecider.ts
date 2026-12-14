// EVANI AI decides while you're away (src/shared/tessDecides.ts): the app side. Her
// model and account are the ones she always uses (TESS_MODEL at TESS_EFFORT, on
// the signed-in account with the most room: tess.ts), one call with no tools.
// Loaded by askUserControl.ts when a question needs her (a dynamic import, as
// tess.ts itself reads askUserControl.ts).
//
// Test copies (headless) have no Claude, so she's unavailable there and every
// such question waits; VIBEDECK_TESS_DECIDE_STUB (headless only) stands in for
// her model in scripts/tess-decides-ui-check.mjs: a JSON object from words in the
// question to her reply, "fail" or "timeout".

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AskRequest } from '../shared/askUser'
import type { AutoPlan, AwaySettings } from '../shared/away'
import type { AwayLesson } from '../shared/awayLessons'
import type { TessOutcome } from '../shared/tessDecides'
import { goalOf } from '../shared/projectGoal'
import { createTessDecider } from './tessDecideCore'
import { sdkRunner, TessFailure, type ModelRunner } from './tessAgent'
import { tessAccount } from './tess'
import { homeAvailable } from './tessHome'
import { claudeEnv } from './claude'
import { accountName } from './procOwner'
import { headless } from './health'
import { getState } from './store'
import { safetyGuideFor, safetyLevel } from './safety'

// Test copies only: the stand-in for her model, and the prompts it was given.
const stubPrompts: string[] = []
function stubRunner(): ModelRunner | null {
  const raw = headless ? process.env.VIBEDECK_TESS_DECIDE_STUB : undefined
  if (!raw) return null
  let replies: Record<string, string> = {}
  try {
    replies = JSON.parse(raw)
  } catch {
    return null
  }
  return async (run) => {
    stubPrompts.push(run.prompt)
    const prompt = run.prompt.toLowerCase()
    const key = Object.keys(replies).find((k) => prompt.includes(k.toLowerCase()))
    const reply = key ? replies[key] : 'fail'
    if (reply === 'fail') throw new TessFailure('failed', 'The stand-in for EVANI AI failed on purpose.')
    if (reply === 'timeout') return new Promise(() => {}) // never answers: the time limit decides
    await new Promise((resolve) => setTimeout(resolve, 300))
    return { text: reply, call: { model: 'stub', costUsd: 0 } as never }
  }
}
if (headless && process.env.VIBEDECK_TESS_DECIDE_STUB) (globalThis as any).__vibedeckTessDecide = { prompts: stubPrompts }

function realRunner(): ModelRunner | null {
  if (!homeAvailable()) return null
  const cwd = path.join(app.getPath('userData'), 'tess')
  fs.mkdirSync(cwd, { recursive: true })
  const claudePath = getState().settings.claudePath?.trim() || undefined
  return sdkRunner({ env: claudeEnv(tessAccount()), cwd, ...(claudePath ? { claudePath } : {}), owned: { name: 'EVANI AI · deciding for you', account: accountName(tessAccount()) } })
}

let decider: ReturnType<typeof createTessDecider> | null = null

export function decideWithTess(r: AskRequest, plan: AutoPlan, away: AwaySettings, deps: { list(): readonly AskRequest[]; lessons(): readonly AwayLesson[] }): Promise<TessOutcome> {
  decider ??= createTessDecider({
    runner: () => stubRunner() ?? realRunner(),
    list: deps.list,
    lessons: deps.lessons,
    safety: () => safetyLevel(),
    guideFor: (projectId) => safetyGuideFor(projectId),
    project: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p ? { name: p.name, goal: goalOf(p) } : null
    },
    projectName: (projectId) => getState().projects.find((x) => x.id === projectId)?.name,
    log: (message) => console.warn(message)
  })
  return decider(r, plan, away)
}
