// Reading one picture of a review card's full view (src/shared/qqReviewDetail.ts). The page only says "picture n of
// card x"; the file read is the one this card's own saved list names, so no path ever comes from the page.
// Electron-free: tests/qqReviewDetail.test.mjs runs it against real files.

import fs from 'node:fs'
import path from 'node:path'
import type { QQReviewDetail } from '../shared/qqReviewDetail'

export const REVIEW_PICTURE_MAX_BYTES = 12 * 1024 * 1024
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

// ok: the picture as a data: URL. missing: the file isn't there (it "wasn't captured": the card says so, never "no
// longer available", REPO-17). unreadable: there, but not a picture the view can show.
export type ReviewPictureResult = { state: 'ok'; src: string } | { state: 'missing' } | { state: 'unreadable'; why: string }

export function readReviewPicture(detail: Pick<QQReviewDetail, 'pictures'> | undefined, index: number): ReviewPictureResult | null {
  const p = detail?.pictures[index]
  if (!p || !Number.isInteger(index)) return null
  const mime = MIME[path.extname(p.file).toLowerCase()]
  if (!mime) return { state: 'unreadable', why: 'not a picture file' }
  let size: number
  try { size = fs.statSync(p.file).size } catch { return { state: 'missing' } }
  if (size > REVIEW_PICTURE_MAX_BYTES) return { state: 'unreadable', why: 'too large to show here' }
  try { return { state: 'ok', src: `data:${mime};base64,${fs.readFileSync(p.file).toString('base64')}` } } catch { return { state: 'missing' } }
}
