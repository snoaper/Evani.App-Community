// The phone-only calls the shared card views make on Evani Remote's phone (src/renderer/src/remote/remoteApi.ts): a chat
// card's own buttons (card.act, src/shared/phoneCardActs.ts) and an X post card's pictures. The PC window has no such
// calls (it uses its own buttons' IPC), so these are only reached where onPhone() is true.

import type { EmbedOpen } from '../../shared/chatEmbeds'
import type { CardOp } from '../../shared/phoneCardActs'
import { api } from './util'

type Fn = (...args: unknown[]) => Promise<unknown>
const call = (name: string, ...args: unknown[]): Promise<unknown> => {
  const f = (api as unknown as Record<string, Fn | undefined>)[name]
  return typeof f === 'function' ? f(...args) : Promise.reject(new Error('Not available here.'))
}

export const phoneCardAct = (projectId: string, op: CardOp): Promise<{ ok?: boolean; text?: string }> => call('phoneCardAct', projectId, op) as Promise<{ ok?: boolean; text?: string }>
export const phoneCardPicture = (askId: string, index: number): Promise<EmbedOpen> => call('phoneCardPicture', askId, index) as Promise<EmbedOpen>
// A part of a card's big picture, video or PDF (card.media, src/shared/phoneMedia.ts), through the card it came from.
export const phoneMedia = (via: import('../../shared/phoneMedia').MediaVia & { projectId: string }, part: import('../../shared/phoneMedia').MediaPart): Promise<unknown> => call('phoneMedia', via, part)
// EVANI AI's Disk clean-up card on the phone (src/shared/phoneDisk.ts): which card is open, and a new confirm press.
// (Both at once, not later: the confirm's id must be there before its first delete call goes.)
const now = (name: string, ...args: unknown[]): void => {
  const f = (api as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[name]
  if (typeof f === 'function') f(...args)
}
export const phoneDiskCard = (cardId: string): void => now('phoneDiskCard', cardId)
export const phoneDiskConfirm = (): void => now('diskConfirmStart')
