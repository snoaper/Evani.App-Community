// "Make a banner with AI": the Electron side (the flow and its rules: liveBannerAiCore.ts).
//
//   - the model call goes through runModel (the one way Evani.App's helpers run), so it works on a
//     Claude account, on a ChatGPT sign-in (Codex, read-only, words only) or on a model of the user's
//     own; the big material (schema, examples, sources) rides on stdin, never the command line;
//   - the preview is renderBannerPreview: the same page and drawing as the stream, sample numbers;
//   - the model gets no tools, no pictures and no way to reach the network from here: it writes one
//     JSON answer, and the checks in the core decide what happens to it.

import { app } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bannerJsonSchema } from '../shared/liveBanner'
import { bannerStore, renderBannerPreview } from './liveBanner'
import { bannerAiArgs, bannerAiInput, createBannerAi, type BannerAi } from './liveBannerAiCore'
import { streamResult } from './assetBriefCore'
import { runModel } from './runModel'
import { projectForFolder } from './claude'
import evaniStrip from './live-banner/evani-strip.json?raw'
import launchpadStrip from './live-banner/examples/evani-launchpad-strip.json?raw'
import lowerThird from './live-banner/examples/lower-third-card.json?raw'
import sideColumn from './live-banner/examples/side-stats-column.json?raw'
import chatHangman from './live-banner/examples/chat-hangman.json?raw'
import chatPoll from './live-banner/examples/chat-poll.json?raw'
import chatTrivia from './live-banner/examples/chat-trivia.json?raw'
import { trialBanner } from './liveBannerBrain'

export const BANNER_AI_MODEL = 'claude-sonnet-5-5'
const EFFORT = 'medium'
const TIMEOUT_MS = 180_000

let ai: BannerAi | null = null
let progress: (projectDir: string, step: { attempt: number; of: number; words: string }) => void = () => undefined // set by liveStream.ts
export function onBannerAiStep(fn: typeof progress): void {
  progress = fn
}

// The Evani strip first (the Evani style: wordmark, blue, white pills), then three other shapes.
export const bannerAiExamples = (): unknown[] => [evaniStrip, launchpadStrip, lowerThird, sideColumn].map((t) => JSON.parse(t))
// Banners that play with live chat (each passes its own trial): hangman, a viewer poll, trivia (the smallest last).
export const bannerAiChatExamples = (): unknown[] => [chatHangman, chatPoll, chatTrivia].map((t) => JSON.parse(t))

export function bannerAi(): BannerAi {
  if (ai) return ai
  const settings = path.join(app.getPath('userData'), 'banner-ai-settings.json')
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ alwaysThinkingEnabled: false }))
  ai = createBannerAi({
    ask: async (req) => {
      const projectId = projectForFolder(req.projectDir)
      const out = await runModel({
        kind: 'Banner design',
        args: bannerAiArgs(BANNER_AI_MODEL, settings, EFFORT),
        cwd: req.projectDir,
        timeoutMs: TIMEOUT_MS,
        input: bannerAiInput(req.prompt),
        projectId,
        ...(req.signal ? { signal: req.signal } : {})
      })
      const result = streamResult(out)
      if (result.is_error) throw new Error(String(result.result || 'The AI reported an error.').slice(0, 300))
      return String(result.result ?? '')
    },
    render: async (template, o) => {
      const r = await renderBannerPreview({ template, dir: o.dir, width: o.width, height: o.height, sample: true, ...(o.options ? { options: o.options } : {}) })
      return { ok: r.ok, png: r.png, errors: r.errors, warnings: r.warnings, overflows: r.overflows }
    },
    // an interactive banner's code, tried with stand-in chat in a hidden brain window (it never posts)
    trial: async (template) => {
      const r = await trialBanner(template)
      return { ok: r.ok, problems: r.problems, drives: r.drives }
    },
    store: bannerStore(),
    examples: bannerAiExamples(),
    chatExamples: bannerAiChatExamples(),
    schemaText: JSON.stringify(bannerJsonSchema()),
    tmpdir: () => os.tmpdir(),
    newId: () => crypto.randomBytes(8).toString('hex'),
    now: () => Date.now(),
    onStep: (s) => progress(s.projectDir, s)
  })
  return ai
}
