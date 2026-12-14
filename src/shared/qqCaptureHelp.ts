// No usable pictures for QQloop visual review: the order of who is asked is QQ-15 (the Bible has the rule and the owner's
// words). Here: its counts and waits, how a view's pictures are taken, and the words of the orchestrator's notice.
// qqVisual.ts qqVisualNoPacket keeps the count with the review (it survives a restart); qqLoopControl.ts sends the notice;
// qqAutoReviewCore.ts waits on timers, never by asking a model. Pure: no files, no Electron.

import { qqGroupViewNames } from './qqViewNames'

export const QQ_CAPTURE_HELP_TRIES = 2
// How long an automatic picture request may go unanswered (the same pictures come back unchanged on Evani.App's own re-run)
// before the orchestrator is asked: a helper that has ended may need a moment to be picked up again.
export const QQ_CAPTURE_ANSWER_MS = 10 * 60_000
// How long the orchestrator's fix gets before the next try (or, after the last, the owner's card).
export const QQ_CAPTURE_HELP_WAIT_MS = 30 * 60_000

// How a view's pictures are taken, from what it shows.
export type QQCaptureMethod = 'video-frames' | 'hidden-browser' | 'picture-file' | 'app-screen'
const VIDEO = /\.(mp4|webm|mov|mkv|m4v|gif)$/i
const PAGE = /\.html?$/i
const PICTURE = /\.(png|jpe?g|webp|bmp|tiff?|svg)$/i

export function qqCaptureMethodOf(o: { files?: readonly string[]; url?: string; video?: boolean }): QQCaptureMethod {
  const files = o.files ?? []
  if (o.video || files.some((f) => VIDEO.test(f))) return 'video-frames'
  if (o.url || files.some((f) => PAGE.test(f))) return 'hidden-browser'
  if (files.length && files.every((f) => PICTURE.test(f))) return 'picture-file'
  return 'app-screen'
}

export const QQ_CAPTURE_METHOD_WORDS: Record<QQCaptureMethod, string> = {
  'video-frames': 'frames taken from the video (ffmpeg, at the moments that matter, e.g. each caption)',
  'hidden-browser': "Evani.App's hidden, muted browser (html_preview with save, or the view's url and width in visual-review.json)",
  'picture-file': 'the picture file itself',
  'app-screen': "a headless, muted test instance's own screen capture"
}

// What went wrong, as the review saved it: the reason, the detail for the helper, the pictures to take again (stale), the
// views no picture of came (missing), and whether none were handed in at all.
export interface QQCaptureHelp {
  n: number // which ask of the orchestrator this is (1-based)
  of: number
  why: string
  detail?: string
  retake?: string[]
  missing?: string[]
  noPictures?: boolean
  methods?: { view: string; method: QQCaptureMethod }[]
  asked: number // Evani.App's own automatic asks of the helper before this
  unanswered?: boolean // the same pictures came back unchanged: nobody took the request up
  backup?: string // what Evani.App's own backup capture tried and why it got nothing usable (QQ-17)
}

// The orchestrator's notice: everything it needs to fix it without the owner. `work`: the task or request it belongs to;
// `holder`: the run that holds the work now (none: it handed over, or nobody known has it).
export function qqCaptureHelpText(h: QQCaptureHelp, ctx: { work: string; holder?: string; ended?: boolean; job?: string }): string {
  const named = (xs: readonly string[]) => xs.map((x) => `"${x}"`).join(', ')
  const methods = h.methods?.length ? [...new Set(h.methods.map((m) => m.method))] : []
  const left = h.of - h.n
  return [
    `[Evani.App: QQloop visual review needs your help with its pictures (${h.n} of ${h.of})] The visual review of "${ctx.work.slice(0, 120)}" couldn't get usable pictures, so it hasn't passed. This is yours to fix, not the owner's (QQ-15): don't ask him.`,
    `What failed: ${h.why}`,
    ...(h.detail ? [`Detail: ${h.detail}`] : []),
    ...(h.retake?.length ? [`Pictures to take again: ${named(h.retake)}.`] : []),
    ...(h.missing?.length ? [`Views with no picture: ${qqGroupViewNames(h.missing)}.`] : []),
    ...(h.noPictures ? ['No visual-review.json was handed in at all.'] : []),
    ...(h.backup ? [`Evani.App's own backup capture (QQ-17) got nothing usable either: ${h.backup}. A project can declare its own capture command for it in .vibedeck/visual-capture.json.`] : []),
    `Tried so far: ${h.asked ? `Evani.App asked the helper ${h.asked === 1 ? 'once' : `${h.asked} times`} by itself` : 'no automatic request to the helper'}${h.unanswered ? ', and the same pictures came back unchanged (nobody took the request up)' : ''}${methods.length ? `; capture ${methods.length === 1 ? 'method' : 'methods'}: ${methods.map((m) => QQ_CAPTURE_METHOD_WORDS[m]).join('; ')}` : ''}.`,
    `Who holds the work: ${ctx.holder ? `${ctx.holder}${ctx.ended ? " (its run has ended; Evani.App's requests to it may not be picked up)" : ''}` : 'nobody known (its helper handed over or ended)'}${ctx.job ? `; job ${ctx.job}` : ''}.`,
    'What to do: 1. Start one fresh helper for this same job (name its job or task id, so its pictures count for this request), told to take the pictures named above again from the finished work, the way that fits it: ' +
      'a video: frames with ffmpeg at the moments that matter (each caption), or give the view "video" and "at" (seconds) in visual-review.json so Evani.App takes the frame itself; ' +
      'a page: html_preview with save, or the view\'s "url" and "width"; a picture file: the file itself; an app screen: a headless, muted test instance. ' +
      'It lists the visual-review.json under captures and calls request_review. 2. The review then runs again by itself, with no owner action. ' +
      'If pictures of the finished work already exist, give that visual-review.json to the helper instead of retaking them.',
    `If it still can't be fixed, the owner gets one plain card ${left > 0 ? `after ${left} more ${left === 1 ? 'try' : 'tries'} of yours` : 'next'}; nothing else reaches him.`
  ].join('\n')
}

// The plain reason on the owner's one card, once the orchestrator's tries ran out (the technical one stays under Details).
export function qqCaptureOwnerReason(helped: number): string {
  return helped
    ? `Evani.App asked the helper by itself, then asked the orchestrator ${helped === 1 ? 'once' : `${helped} times`} to retake them with a fresh helper, and still no usable pictures came. A review with no pictures has nothing to look at, so it isn’t counted and the work hasn’t passed.`
    : 'Evani.App already asked it to try again by itself and it still came back without usable pictures. A review with no pictures has nothing to look at, so it isn’t counted and the work hasn’t passed.'
}
