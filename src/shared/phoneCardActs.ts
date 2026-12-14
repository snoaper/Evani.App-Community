// A chat card's button pressed on the paired phone (docs/remote.md, "Every card on the phone"; src/shared/remoteCards.ts).
// The owner, 2026-11-17: "all card ls should ba answerable on the phone no card should push to open on pc".
//
// Each op is one of the PC card's own buttons and runs the PC's own handler for it (src/main/remote.ts cardAct), after the
// PC checks the card is in that project's chat and still waiting. The remote call is `card.act` (send scope: a view-only
// phone is refused before anything runs). Anything that isn't exactly one of these shapes is refused (cleanCardOp).
// Pure: no Electron, no DOM.

export type CardOp =
  | { kind: 'handoff'; cardId: string; action: 'send' | 'dismiss' } // Send to <project> / Dismiss
  | { kind: 'safeguard-fresh' } // Start a new session
  | { kind: 'safeguard-model'; cardId: string; model: string } // Try another model
  | { kind: 'own-model'; action: 'retry' | 'claude' } // Try again / Switch this project to Claude
  | { kind: 'studio'; reviewId: string; status: 'approved' | 'changes' | 'rejected'; comment?: string } // App Studio's decision
  | { kind: 'research-ask'; cardId: string; question: string } // a Prior art card's question box
  | { kind: 'x-sign-in' } // an X sign-in card's "Sign in with the saved login" (the X tab's own button)
  | { kind: 'permission'; itemId: string; choice: PermissionChoice } // a permission row's buttons
  | { kind: 'dismiss'; itemId: string } // Dismiss on any card (src/shared/cardDismiss.ts): Not now for one that asks, else it just closes

export type PermissionChoice = 'allow' | 'decline' | 'folder' | 'freely' | 'once' | 'app-wide'

export const CARD_OP_KINDS = ['handoff', 'safeguard-fresh', 'safeguard-model', 'own-model', 'studio', 'research-ask', 'x-sign-in', 'permission', 'dismiss'] as const

const ID = /^[A-Za-z0-9._:-]{1,120}$/
const MODEL = /^[a-z0-9][a-z0-9.-]{0,39}$/
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const words = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null)

// The op, checked; null: refuse it.
export function cleanCardOp(v: unknown): CardOp | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  switch (o.kind) {
    case 'handoff':
      return isId(o.cardId) && (o.action === 'send' || o.action === 'dismiss') ? { kind: 'handoff', cardId: o.cardId, action: o.action } : null
    case 'safeguard-fresh':
      return { kind: 'safeguard-fresh' }
    case 'safeguard-model':
      return isId(o.cardId) && typeof o.model === 'string' && MODEL.test(o.model) ? { kind: 'safeguard-model', cardId: o.cardId, model: o.model } : null
    case 'own-model':
      return o.action === 'retry' || o.action === 'claude' ? { kind: 'own-model', action: o.action } : null
    case 'studio': {
      if (!isId(o.reviewId) || (o.status !== 'approved' && o.status !== 'changes' && o.status !== 'rejected')) return null
      const comment = o.comment === undefined ? undefined : words(o.comment, 4000)
      if (o.comment !== undefined && comment === null) return null
      if (o.status === 'changes' && !comment) return null // App Studio asks what needs to change
      return { kind: 'studio', reviewId: o.reviewId, status: o.status, ...(comment ? { comment } : {}) }
    }
    case 'research-ask': {
      const q = words(o.question, 4000)
      return isId(o.cardId) && q ? { kind: 'research-ask', cardId: o.cardId, question: q } : null
    }
    case 'x-sign-in':
      return { kind: 'x-sign-in' }
    case 'permission':
      return isId(o.itemId) && (o.choice === 'allow' || o.choice === 'decline' || o.choice === 'folder' || o.choice === 'freely' || o.choice === 'once' || o.choice === 'app-wide') ? { kind: 'permission', itemId: o.itemId, choice: o.choice } : null
    case 'dismiss':
      return isId(o.itemId) ? { kind: 'dismiss', itemId: o.itemId } : null
    default:
      return null
  }
}

// What a phone's mail card sends with its password or token (mail.finish): the card's setup id and the secret, once.
// The secret is checked for shape only (never echoed, never stored here).
export function cleanMailSecret(v: unknown): string | null {
  return typeof v === 'string' && v.trim() && v.length <= 1000 && !/[\r\n\0]/.test(v) ? v : null
}

// A card's picture on the phone (asks.picture): an X post's media by its place (an update card's Before / After open through embed.view).
export type CardPicture = { kind: 'xpost'; index: number }
export function cleanCardPicture(v: unknown): CardPicture | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.kind === 'xpost' && Number.isInteger(o.index) && (o.index as number) >= 0 && (o.index as number) < 4) return { kind: 'xpost', index: o.index as number }
  return null
}
