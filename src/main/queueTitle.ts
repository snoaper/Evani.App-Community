// A short plain title for a waiting message with no known shape (src/shared/queuedTitle.ts says which have one).
// The small model (Haiku on a Claude account; on a ChatGPT-only PC runModel's small Codex model; no paid API key
// anywhere), no tools, one short call through runModel like the queued-message check next door, logged on the
// Costs tab. Made once per message: the title is stored on it (QueuedMessage.title), so it survives a restart,
// and the same words are never asked twice. While it is being made the list shows the fallback (first words,
// no tags); a failure falls back quietly and never touches the message or its sending.
//
// Test copies (headless) have no Claude: VIBEDECK_QUEUETITLE_STUB (headless only) stands in for the model, a JSON object
// from words in the message to its title, or "fail".

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { QueuedMessage } from '../shared/types'
import { TITLE_SYSTEM, cleanModelTitle, needsModelTitle, titlePrompt } from '../shared/queuedTitle'
import { rewriteArgs } from './askUserCore'
import { findProject, getMessageQueues } from './store'
import { recordHelperUsage } from './projectCosts'
import { headless } from './health'

export const TITLE_TIMEOUT_MS = 20_000
const RETRY_AFTER_MS = 5 * 60_000 // a failed one may be tried again this long after (the next sweep)
const MAX_CACHE = 300
const MAX_AT_ONCE = 2

// Thinking off: the answer is one short line. A file, as in queueCheck.ts.
function settingsFile(): string {
  const file = path.join(app.getPath('userData'), 'queue-title-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

type Ask = (projectId: string, text: string) => Promise<string>

function stubAsk(): Ask | null {
  const raw = headless ? process.env.VIBEDECK_QUEUETITLE_STUB : undefined
  if (!raw) return null
  let replies: Record<string, string> = {}
  try {
    replies = JSON.parse(raw)
  } catch {
    return null
  }
  return async (_projectId, text) => {
    const key = Object.keys(replies).find((k) => text.toLowerCase().includes(k.toLowerCase()))
    const reply = key ? replies[key] : 'fail'
    if (reply === 'fail') throw new Error('The stand-in model failed on purpose.')
    await new Promise((resolve) => setTimeout(resolve, 300))
    return reply
  }
}

const realAsk: Ask | null = headless
  ? null
  : async (projectId, text) => {
      const { runModel } = await import('./runModel')
      const raw = await runModel({ kind: 'Waiting message title', args: rewriteArgs(settingsFile(), TITLE_SYSTEM), cwd: findProject(projectId).path, timeoutMs: TITLE_TIMEOUT_MS, input: titlePrompt(text) })
      const result = JSON.parse(raw)
      recordHelperUsage(projectId, 'waiting message title', result) // the Costs tab counts it
      if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
      return String(result.result ?? '')
    }

const cache = new Map<string, string>() // message words -> title (this run; the stored title outlives it)
const inFlight = new Set<string>() // `${projectId}\n${message id}`
const failedAt = new Map<string, number>() // same key -> when it failed
const waiting: (() => void)[] = []
let running = 0

function turn(): Promise<void> {
  if (running < MAX_AT_ONCE) {
    running++
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(() => (running++, resolve())))
}
function done(): void {
  running--
  waiting.shift()?.()
}

// Ask for this message's title, once. `set` puts it on the waiting message (queue.setTitle).
export function requestTitle(projectId: string, item: QueuedMessage, set: (title: string) => void): void {
  if (!needsModelTitle(item)) return
  const key = `${projectId}\n${item.id}`
  if (inFlight.has(key)) return
  const cached = cache.get(item.text)
  if (cached) return set(cached)
  const failed = failedAt.get(key)
  if (failed !== undefined && Date.now() - failed < RETRY_AFTER_MS) return
  const ask = stubAsk() ?? realAsk
  if (!ask) return // a test copy with no stand-in: the fallback stays
  inFlight.add(key)
  void (async () => {
    await turn()
    try {
      const title = cleanModelTitle(await ask(projectId, item.text))
      if (!title) throw new Error('no usable title')
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
      cache.set(item.text, title)
      failedAt.delete(key)
      set(title)
    } catch (e) {
      failedAt.set(key, Date.now())
      console.warn(`Waiting message title: none made (${(e as Error).message}); the list shows the first words.`)
    } finally {
      done()
      inFlight.delete(key)
    }
  })()
}

// Every waiting message that still has no title (after a restart, or a failed try long enough ago): ask again.
export function sweepTitles(set: (projectId: string, item: QueuedMessage, title: string) => void): void {
  for (const [projectId, q] of Object.entries(getMessageQueues())) {
    for (const item of q?.chat ?? []) requestTitle(projectId, item, (title) => set(projectId, item, title))
  }
}
