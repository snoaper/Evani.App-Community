// ASK-22 (src/shared/cardChange.ts), the main-process side without Electron: an update or deploy approval's Before and
// After, kept as one embed of the chat's own viewer (chatEmbedsCore.ts makeEmbed, the store show_in_chat uses), so the
// card shows them side by side in the chat thread, expandable, for as long as the chat is kept.
//
//   - A side with a picture: the picture file (or a page address) is the item; its line is the item's caption.
//   - A side with only a line: a short note holding that line is the item (written to a temp folder, copied into the
//     store by makeEmbed like any file, then the temp folder is removed).
//
// Anything that can't be kept (a missing picture, a page the chat may not show) refuses the card with plain words for the
// asker: the owner never gets a before/after that doesn't open. Tests: tests/cardChange.test.mjs (real folders).

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CHANGE_WORDS, sideNote, sideTitle, type CardChange, type ChangeSide } from '../shared/cardChange'
import { embedUrlOf } from '../shared/chatEmbeds'
import { makeEmbed, type EmbedRequestItem } from './chatEmbedsCore'

export type ChangeKept = { ok: true; change: CardChange } | { ok: false; message: string }

const isAddress = (s: string): boolean => /^https?:\/\//i.test(s)

// The Before and After of `change` kept in the chat's embed store (`base`), as one two-item embed.
export async function keepCardChange(
  base: string,
  project: { id: string; path: string },
  change: CardChange,
  o: { keysFolders: readonly string[]; now?: number; tmpRoot?: string }
): Promise<ChangeKept> {
  const tmp = path.join(o.tmpRoot ?? os.tmpdir(), `evani-card-change-${crypto.randomBytes(5).toString('hex')}`)
  try {
    const items: EmbedRequestItem[] = []
    for (const which of ['before', 'after'] as const) {
      const side: ChangeSide = change[which]
      const title = sideTitle(which, side)
      if (side.picture) {
        if (isAddress(side.picture)) {
          if (!embedUrlOf(side.picture)) return { ok: false, message: `The ${which} picture's page can't be shown in the chat: give a screenshot file, an https page, or a page on this computer.` }
          items.push({ url: side.picture, title })
        } else items.push({ path: side.picture, title })
        continue
      }
      await fs.promises.mkdir(tmp, { recursive: true })
      const file = path.join(tmp, `${which}.md`)
      await fs.promises.writeFile(file, sideNote(which, side), 'utf8')
      items.push({ path: file, title })
    }
    const made = await makeEmbed(base, project, { title: `${CHANGE_WORDS.viewerTitle}: ${change.summary}`, items }, { keysFolders: o.keysFolders, now: o.now })
    if (!made.ok) return { ok: false, message: `The before and after couldn't be kept for the card: ${made.message}` }
    return { ok: true, change: { ...change, embed: made.embed } }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}
