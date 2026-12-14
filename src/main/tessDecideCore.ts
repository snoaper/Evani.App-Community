// EVANI AI decides one question while you're away (src/shared/tessDecides.ts): one
// bounded call on her model, no tools, with a time limit. Whatever goes wrong
// (no EVANI AI, an error, out of time, an answer that isn't one of the options, not
// sure, past your safety level or guide) comes back as { held }, and the
// question waits for you. No Electron here, so tests/tessDecides.test.mjs runs
// it with the model stubbed; src/main/tessDecider.ts gives it the real one.

import type { AskRequest } from '../shared/askUser'
import type { AutoPlan, AwaySettings } from '../shared/away'
import type { AwayLesson } from '../shared/awayLessons'
import type { SafetyLevel } from '../shared/safety'
import { TESS_DECIDE_SYSTEM, TESS_DECIDE_TIMEOUT_MS, tessDecideSystem, decideInput, parseTessDecision, tessDecidePrompt, tessHeldBy, type TessOutcome } from '../shared/tessDecides'
import type { ModelRunner } from './tessAgent'

export interface TessDecideDeps {
  // Her model, or null when she isn't available (no signed-in Claude, a test copy...).
  runner(): ModelRunner | null
  list(): readonly AskRequest[] // every request, for your decision style
  lessons(): readonly AwayLesson[]
  safety(): SafetyLevel
  guideFor(projectId: string): string // your safety guide's own words ('' = none)
  project(projectId: string): { name: string; goal?: string } | null
  projectName?(projectId: string): string | undefined
  timeoutMs?: number
  log?(message: string): void
}

const failText = (e: unknown) => {
  const reason = (e as { reason?: string })?.reason
  if (reason === 'timeout') return 'EVANI AI ran out of time'
  if (reason === 'login') return 'EVANI AI needs a signed-in Claude account'
  return `EVANI AI ran into a problem: ${String((e as Error)?.message ?? e).slice(0, 120)}`
}

export function createTessDecider(d: TessDecideDeps) {
  return async function decide(r: AskRequest, plan: AutoPlan, away: AwaySettings): Promise<TessOutcome> {
    const runner = d.runner()
    if (!runner) return { held: "EVANI AI isn't available" }
    const project = d.project(r.projectId)
    if (!project) return { held: 'its project is gone' }
    const safety = d.safety()
    const guide = d.guideFor(r.projectId)
    const input = decideInput(r, plan, {
      projectName: project.name,
      ...(project.goal ? { goal: project.goal } : {}),
      safety,
      guide,
      lessons: d.lessons(),
      list: d.list(),
      projectNameOf: d.projectName,
      waitedMinutes: away.waitMinutes
    })
    const timeoutMs = d.timeoutMs ?? TESS_DECIDE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // Her runner has its own limit; this one holds even if it doesn't.
      const outcome = await Promise.race([
        runner({
          system: plan.undoable ? tessDecideSystem(true) : TESS_DECIDE_SYSTEM,
          prompt: tessDecidePrompt(input),
          tools: [],
          handle: async () => ({ text: 'There are no tools here.', isError: true }),
          timeoutMs
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('No answer in time.'), { reason: 'timeout' })), timeoutMs + 2_000)
        })
      ])
      const decision = parseTessDecision(outcome.text, input.options, input.freeAnswer)
      if (!decision) return { held: "EVANI AI's answer wasn't one of the choices" }
      const held = tessHeldBy(decision, r, { level: away.level, safety, guide })
      if (held) return { held }
      return { decision, ...(outcome.call?.model ? { model: outcome.call.model } : {}), ...(typeof outcome.call?.costUsd === 'number' ? { costUsd: outcome.call.costUsd } : {}) }
    } catch (e) {
      d.log?.(`EVANI AI couldn't decide: ${(e as Error)?.message ?? e}`)
      return { held: failText(e) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
