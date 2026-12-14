// Small previews of chat pictures (src/main/chatThumbsCore.ts keeps them, src/renderer/src/chatPreview.ts draws them).

import type { ThreadMediaResult } from './threadMedia'

// About twice the largest chat tile (a posted picture is up to 240 px wide), so previews stay sharp on high-DPI screens.
export const PREVIEW_LONG_SIDE = 480
// A preview bigger than this is not a preview.
export const PREVIEW_MAX_BYTES = 200 * 1024

// One tile the thread view asks for (as ThreadMediaShown has it).
export interface PreviewRequest {
  entry: number
  label: string
  path?: string
  inline?: number
  alsoInline?: number
}

// A picture's answer: `thumb` (a cached preview; `src` is then empty and the full picture loads on click), or the full
// picture with `thumbKey` (the window draws the preview once and hands it back).
export type PreviewResult = ThreadMediaResult & { thumb?: string; thumbKey?: string }
