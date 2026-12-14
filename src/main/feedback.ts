// Feedback: the Feedback button's form (FeedbackDialog.tsx) wired to the crash
// pipeline (crashReport.ts). A feedback message is a report of kind 'feedback':
// scrubbed on this computer (feedbackCore.ts), kept in the same folder and
// queue, retried with the same back-off, sent to the same collector (its
// /feedback route). Nothing is built or sent until the person presses Send, and
// that press is the consent for that one message, even with Send crash
// reports off.
//
// The screenshot is never taken silently: only when the person clicks "Attach
// a screenshot". It's held in memory, shown to them, and written beside the
// report only when they press Send. Removing it forgets it.
//
// With no collector address yet, the message is kept on this computer ("local")
// and goes once an address is set; "Save to file" writes a copy.
//
// Channels (all from Evani.App's own window only): feedback:status,
// feedback:capture, feedback:dropShot, feedback:preview, feedback:submit,
// feedback:save, feedback:retry.

import { app, BrowserWindow, dialog, powerMonitor, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { headless } from './health'
import type { CrashStore, ReportInput } from './crashQueueCore'
import type { ScrubContext } from './crashScrubCore'
import { buildFeedback } from './feedbackCore'
import { FEEDBACK_SHOT_MAX_BYTES, categoryOf, type FeedbackDraft, type FeedbackPreview, type FeedbackResult, type FeedbackShot, type FeedbackView } from '../shared/crashReports'

const SHOT_MAX_WIDTH = 1600
const PREVIEW_WIDTH = 560

export interface FeedbackDeps {
  root: () => string // <userData>/crash-reports
  store: () => CrashStore | null
  installId: () => string
  app: () => ReportInput['app']
  os: () => ReportInput['os']
  scrubContext: () => ScrubContext
  endpoint: () => string
  sendNow: () => Promise<void> // one round of sending, started now and waited for
  handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => void
}

// The picture the person chose to attach, until they send, remove it or close the form.
interface Held {
  token: string
  png: Buffer
  width: number
  height: number
}
let held: Held | null = null

const draftOf = (v: unknown): FeedbackDraft => {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  return {
    category: categoryOf(o.category),
    message: typeof o.message === 'string' ? o.message.slice(0, 20_000) : '',
    ...(typeof o.contactEmail === 'string' && o.contactEmail.trim() ? { contactEmail: o.contactEmail.slice(0, 400) } : {}),
    ...(typeof o.screenshotToken === 'string' && o.screenshotToken ? { screenshotToken: o.screenshotToken } : {})
  }
}

export function registerFeedback(d: FeedbackDeps): void {
  const shotsDir = () => path.join(d.root(), 'feedback-shots')
  const waiting = () => (d.store()?.list() ?? []).filter((r) => r.report.kind === 'feedback' && r.status === 'queued').length

  const view = (): FeedbackView => ({ endpointSet: !!d.endpoint(), waiting: waiting() })

  d.handle('feedback:status', () => view())

  // The person's own click: take a picture of this window, as it looks now.
  d.handle('feedback:capture', async (event): Promise<FeedbackShot> => {
    let image = await event.sender.capturePage()
    if (image.isEmpty()) throw new Error('Couldn’t take a picture of the window just now. Try again.')
    let size = image.getSize()
    if (size.width > SHOT_MAX_WIDTH) {
      image = image.resize({ width: SHOT_MAX_WIDTH, quality: 'best' })
      size = image.getSize()
    }
    let png = image.toPNG()
    while (png.length > FEEDBACK_SHOT_MAX_BYTES && size.width > 500) {
      image = image.resize({ width: Math.round(size.width * 0.75), quality: 'best' })
      size = image.getSize()
      png = image.toPNG()
    }
    if (png.length > FEEDBACK_SHOT_MAX_BYTES) throw new Error('The picture is too big to attach.')
    const preview = size.width > PREVIEW_WIDTH ? image.resize({ width: PREVIEW_WIDTH, quality: 'good' }) : image
    held = { token: randomUUID(), png, width: size.width, height: size.height }
    return { token: held.token, preview: `data:image/jpeg;base64,${preview.toJPEG(82).toString('base64')}`, bytes: png.length, width: size.width, height: size.height }
  })

  d.handle('feedback:dropShot', () => {
    held = null
    return true
  })

  const shotFor = (draft: FeedbackDraft): Held | null => {
    if (!draft.screenshotToken) return null
    if (held?.token !== draft.screenshotToken) throw new Error('The screenshot is no longer attached. Attach it again.')
    return held
  }

  // Exactly what Send would send, so "See what's sent" tells the truth.
  d.handle('feedback:preview', (_e, raw: unknown): FeedbackPreview => {
    const draft = draftOf(raw)
    const base = { endpointSet: !!d.endpoint() }
    if (!draft.message.trim()) return { ...base, json: 'Write a message and what will be sent shows up here.' }
    try {
      const shot = shotFor(draft)
      const { report } = buildFeedback(
        { draft, shot: shot ? { dir: shotsDir(), bytes: shot.png.length, width: shot.width, height: shot.height } : null, time: Date.now(), installId: d.installId(), app: d.app(), os: d.os() },
        d.scrubContext()
      )
      const text = JSON.stringify({ ...report, logTail: undefined }, null, 1)
      return { ...base, json: shot ? `${text}\n\n(The picture shown in the form goes with it as a separate file, ${Math.round(shot.png.length / 1024)} KB.)` : text }
    } catch (e) {
      return { ...base, json: (e as Error).message }
    }
  })

  // Send: the press is the consent. Saved first (so nothing is lost), then tried now.
  d.handle('feedback:submit', async (_e, raw: unknown): Promise<FeedbackResult> => {
    const store = d.store()
    if (!store) throw new Error('Feedback can’t be saved right now. Restart Evani.App and try again.')
    const draft = draftOf(raw)
    const shot = shotFor(draft)
    const { report, local } = buildFeedback(
      { draft, shot: shot ? { dir: shotsDir(), bytes: shot.png.length, width: shot.width, height: shot.height } : null, time: Date.now(), installId: d.installId(), app: d.app(), os: d.os() },
      d.scrubContext()
    )
    if (shot && local?.screenshotPath) {
      fs.mkdirSync(path.dirname(local.screenshotPath), { recursive: true })
      fs.writeFileSync(local.screenshotPath, shot.png)
    }
    store.add({ report, status: 'queued', attempts: 0, ...(local ? { local } : {}) })
    held = null
    if (!d.endpoint()) return { id: report.id, outcome: 'local' }
    await d.sendNow()
    const cur = store.get(report.id)
    if (cur?.status === 'sent') return { id: report.id, outcome: 'sent' }
    if (cur?.status === 'rejected') return { id: report.id, outcome: 'failed', detail: cur.lastError }
    return { id: report.id, outcome: 'held', detail: cur?.lastError }
  })

  // A copy of one saved message (and its picture) in a file the person picks.
  d.handle('feedback:save', async (event, id: unknown, target?: unknown): Promise<string | null> => {
    const rec = typeof id === 'string' ? d.store()?.get(id) : undefined
    if (!rec || rec.report.kind !== 'feedback') throw new Error('That feedback isn’t saved here any more.')
    let file = typeof target === 'string' && headless ? target : ''
    if (!file) {
      if (headless) return null // no dialogs in a test instance
      const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined
      const stamp = new Date(rec.report.time).toISOString().slice(0, 19).replace(/[:T]/g, '-')
      const options = { title: 'Save feedback', defaultPath: path.join(app.getPath('downloads'), `evani-feedback-${stamp}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] }
      const r = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
      if (r.canceled || !r.filePath) return null
      file = r.filePath
    }
    fs.writeFileSync(file, JSON.stringify({ product: rec.report.app.name, saved: new Date().toISOString(), status: rec.status, ...rec.report }, null, 1))
    const shot = rec.local?.screenshotPath
    if (shot && fs.existsSync(shot)) fs.copyFileSync(shot, file.replace(/\.json$/i, '') + '.png')
    return file
  })

  // Back online (or awake again): feedback that was waiting goes now, not at the end of its back-off.
  const retryNow = () => {
    const store = d.store()
    if (!store || !d.endpoint()) return false
    let any = false
    for (const r of store.list().filter((x) => x.report.kind === 'feedback' && x.status === 'queued')) {
      store.update(r.report.id, (cur) => (cur.status === 'queued' ? { ...cur, nextTryAt: undefined } : cur))
      any = true
    }
    if (any) void d.sendNow().catch(() => {})
    return any
  }
  d.handle('feedback:retry', () => retryNow())
  void app.whenReady().then(() => {
    try {
      powerMonitor.on('resume', () => setTimeout(retryNow, 5000).unref?.())
    } catch {
      // no power events here: the back-off timer and the window's online event still retry
    }
  })
}
