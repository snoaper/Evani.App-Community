// Feedback reports, the Electron-free part (feedback.ts wires it up): turning
// what someone typed in the Feedback form into a report that is scrubbed on
// this computer, and the request that sends it. Everything else (the store,
// the queue, the back-off, the collector) is the crash pipeline's own
// (crashQueueCore.ts), so a feedback message is held, retried and sent exactly
// like a crash report.
//
// What is scrubbed and what isn't:
//   - the message goes through the crash scrubber (crashScrubCore.ts): email
//     addresses, your name, folder paths, project names, keys and tokens, mail
//     header lines and long quoted sentences are removed
//   - the contact email the person typed in its own field is kept as typed,
//     but only in that field, and only if they filled it in
//   - a screenshot can't be text-scrubbed. It's only ever attached by the
//     person's own click and shown to them first; it travels beside the report
//
// No Electron here: tests load it directly.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { FEEDBACK_MAX_CHARS, categoryOf, type FeedbackDraft } from '../shared/crashReports'
import { retryable, type CrashReport, type SendResult, type StoredReport } from './crashQueueCore'
import { scrubText, type ScrubContext } from './crashScrubCore'

// An address someone could plausibly be reached on. '' = left blank; null =
// typed, but not an email address.
export function cleanContact(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) return ''
  if (s.length > 200 || !/^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[A-Za-z]{2,}$/.test(s)) return null
  return s
}

export interface FeedbackInput {
  draft: FeedbackDraft
  shot?: { dir: string; bytes: number; width: number; height: number } | null // dir: where the picture is kept as <report id>.png
  time: number
  installId: string
  app: CrashReport['app']
  os: CrashReport['os']
}

export function buildFeedback(input: FeedbackInput, ctx: ScrubContext): { report: CrashReport; local: StoredReport['local'] } {
  const raw = typeof input.draft.message === 'string' ? input.draft.message.replace(/\r\n?/g, '\n').trim() : ''
  if (!raw) throw new Error('Write a message first.')
  const contact = cleanContact(input.draft.contactEmail)
  if (contact === null) throw new Error('That doesn’t look like an email address. Fix it or leave it blank.')
  // Scrub first, then cut, so a key split by the cut can't slip through.
  const message = scrubText(raw, ctx).slice(0, FEEDBACK_MAX_CHARS)
  const id = randomUUID()
  const report: CrashReport = {
    schema: 1,
    id,
    kind: 'feedback',
    time: input.time,
    installId: input.installId,
    app: input.app,
    os: input.os,
    feedback: {
      category: categoryOf(input.draft.category),
      message,
      ...(contact ? { contactEmail: contact } : {}),
      ...(input.shot ? { screenshot: { file: `${id}.png`, bytes: input.shot.bytes, width: input.shot.width, height: input.shot.height } } : {})
    },
    logTail: [], // feedback carries no log lines
    signature: createHash('sha1').update(`feedback|${id}`).digest('hex').slice(0, 16),
    count: 1
  }
  return { report, local: input.shot ? { screenshotPath: path.join(input.shot.dir, `${id}.png`) } : undefined }
}

export const feedbackUrl = (endpoint: string) => `${endpoint.replace(/\/+$/, '')}/feedback`

// The request: the report as JSON when there's no picture; with one,
// multipart/form-data (built by hand, like the crash file's): "report" is the
// JSON and "screenshot" the PNG.
export function feedbackBody(rec: StoredReport, png?: Uint8Array | null, boundary = `----evanifeedback${randomUUID().replace(/-/g, '')}`): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const json = Buffer.from(JSON.stringify(rec.report))
  if (!png) {
    const body = new Uint8Array(new ArrayBuffer(json.length))
    body.set(json)
    return { body, contentType: 'application/json' }
  }
  const all = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="report"; filename="report.json"\r\nContent-Type: application/json\r\n\r\n`),
    json,
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="screenshot"; filename="${rec.report.id}.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from(png),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  const body = new Uint8Array(new ArrayBuffer(all.length))
  body.set(all)
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

// What the collector said, in words for the form.
export function failureWords(status: number): string {
  if (status === 413) return 'it was too big (try without the screenshot)'
  if (status === 429) return 'too many were sent from this computer in the last hour'
  if (status >= 500) return 'the feedback service had a problem'
  return `the feedback service turned it down (${status})`
}

const SEND_TIMEOUT_MS = 60_000

// Sends one saved feedback message (crashReport.ts's sender calls this for kind
// 'feedback'). The picture goes with it when it's still on disk, and is deleted
// once the collector has both.
export async function sendFeedbackOne(rec: StoredReport, endpoint: string, timeoutMs = SEND_TIMEOUT_MS): Promise<SendResult> {
  if (!endpoint) return { ok: false, retry: true, error: 'no feedback address' }
  let png: Buffer | null = null
  const shotPath = rec.local?.screenshotPath
  if (rec.report.feedback?.screenshot && shotPath) {
    try {
      png = fs.readFileSync(shotPath)
    } catch {
      // the picture is gone: the message still goes
    }
  }
  const { body, contentType } = feedbackBody(rec, png)
  const res = await fetch(feedbackUrl(endpoint), {
    method: 'POST',
    headers: { 'Content-Type': contentType, 'X-Install-Id': rec.report.installId, 'User-Agent': `${rec.report.app.name}/${rec.report.app.version}` },
    body,
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) return { ok: false, retry: retryable(res.status), error: failureWords(res.status) }
  if (shotPath) fs.rmSync(shotPath, { force: true })
  return { ok: true }
}
