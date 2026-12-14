// The facts "Review with AI" sends, gathered from the clean-up's own lists (src/shared/diskReviewAi.ts has the rules).
// Electron-free (tests/diskReviewAi.test.mjs). Only names, sizes, ages, kinds and the check's reason: never a file's
// contents, and nothing is read from disk here.

import { groupOfItem } from '../shared/diskCategories'
import { ageText, bytesText, classInfo, type DiskItem, type DiskScan } from '../shared/diskRetention'
import { categoryInfo } from '../shared/diskCategories'
import { adviceText } from '../shared/diskView'
import { acrossId } from '../shared/diskPicks'
import type { ReviewGroup, ReviewSource } from '../shared/diskReviewAi'

export interface ReviewList {
  projectId: string
  name: string
  scan: Pick<DiskScan, 'id' | 'items'>
}

const kindText = (i: DiskItem): string => (i.category ? categoryInfo(i.category).label : classInfo(i.cls).label)

/** The items of one group in these lists, keyed as the all-projects list keys them (acrossId). */
export function reviewSources(lists: readonly ReviewList[], group: ReviewGroup, now: number): ReviewSource[] {
  const out: ReviewSource[] = []
  for (const l of lists)
    for (const i of l.scan.items) {
      if (groupOfItem(i) !== group) continue
      out.push({
        key: acrossId(l.projectId, i.id),
        project: l.name,
        name: i.id,
        bytes: i.bytes,
        sizeText: bytesText(i.bytes),
        unchangedFor: i.newest ? ageText(now - i.newest) : 'unknown',
        kind: kindText(i),
        reason: adviceText(i, now) || i.why || ''
      })
    }
  return out
}
