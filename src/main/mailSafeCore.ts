// Puts the safety pieces together for one opened email (no Electron):
//   - the HTML is rebuilt from the allow-list (mailHtmlCore.ts) with every
//     picture pointed at our own picture address (mailImageCore.ts), tracking
//     pictures swapped for a blank one, and tracking tags cut from links;
//   - the scam score (src/shared/mailScamCore.ts) is worked out;
//   - the answer is cached by message so the list can show a marker later.
// The reading pane shows the result in a sandboxed frame with no scripts and a
// strict content policy (default-src 'none'; img-src data: mailimg:; style-src
// 'unsafe-inline').

import type { ScamSummary } from '../shared/mailScamCore'
import { BLANK_PIXEL, cleanTrackingParams, trackerVerdict, type CidImage, type ImageProxy } from './mailImageCore'
import { mailFrameDocument, sanitizeMailHtml, textFrameBody } from './mailHtmlCore'
import type { ParsedMessage } from './mailMimeCore'
import { scoreParsedMessage } from './mailScamInput'

export interface SafeBody {
  html: string // the whole page for the frame
  trackersRemoved: number
  pictures: number // pictures from the internet shown through the proxy
  scam: ScamSummary
}

const SHOWABLE = /^image\/(png|jpe?g|gif|webp|bmp)$/

export function safeMessageBody(parsed: ParsedMessage, linkBase: string, images: ImageProxy): SafeBody {
  const cid = new Map<string, CidImage>()
  for (const att of parsed.attachments) {
    if (att.contentId && SHOWABLE.test(att.contentType) && att.size < 3 * 1024 * 1024) cid.set(att.contentId, { type: att.contentType, data: att.data })
  }
  const cidUrl = images.addMessage(cid)
  let trackers = 0
  let pictures = 0
  let html: string
  if (parsed.html) {
    const s = sanitizeMailHtml(parsed.html, {
      linkBase,
      cidUrl,
      picture: (attrs, url) => {
        if (trackerVerdict(attrs, url).tracker) {
          trackers++
          return BLANK_PIXEL
        }
        pictures++
        return images.urlFor(url)
      },
      cssUrl: (url) => {
        pictures++
        return images.urlFor(url)
      },
      link: cleanTrackingParams
    })
    html = mailFrameDocument(s.html, true)
  } else html = mailFrameDocument(textFrameBody(parsed.text), true)
  const r = scoreParsedMessage(parsed)
  return { html, trackersRemoved: trackers, pictures, scam: { score: r.score, level: r.level, reasons: r.reasons } }
}
