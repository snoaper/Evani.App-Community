// The promo-code channel between the window and the main process (Settings › Evani Plus › Promo
// code). The window only sends what was typed and shows what comes back: the main process checks
// the code (src/shared/promoCode.ts), stores it and decides Premium (src/main/entitlement.ts
// premium:applyPromo). zod checks both directions.

import { z } from 'zod'
import type { PremiumView } from './entitlement'
import { PROMO_MAX_INPUT } from './promoCode'

export const PROMO_CHANNEL = 'premium:applyPromo'

export const promoApplyInputSchema = z.string().max(PROMO_MAX_INPUT)

export const PROMO_OUTCOMES = ['accepted', 'already-active', 'invalid', 'tampered', 'expired'] as const
export type PromoOutcome = (typeof PROMO_OUTCOMES)[number]

export const promoApplyResultSchema = z.object({
  outcome: z.enum(PROMO_OUTCOMES),
  message: z.string().min(1).max(400),
  endsAt: z.number().positive().optional(),
  view: z.custom<PremiumView>((v) => !!v && typeof v === 'object' && typeof (v as PremiumView).premium === 'boolean')
})
export type PromoApplyResult = z.infer<typeof promoApplyResultSchema>

const day = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
export const promoDay = day

// What each outcome says, in plain words.
export const PROMO_NOT_READY = 'Promo codes can’t be used in this version of Evani.App yet.'
export const PROMO_EMPTY = 'Type or paste your promo code first.'
export function promoMessage(outcome: PromoOutcome, endsAt?: number, o: { sameCode?: boolean } = {}): string {
  switch (outcome) {
    case 'accepted':
      return endsAt ? `Promo code accepted. Evani Plus is on until ${day(endsAt)}.` : 'Promo code accepted. Evani Plus is on.'
    case 'already-active':
      if (o.sameCode) return endsAt ? `This promo code is already active, until ${day(endsAt)}.` : 'This promo code is already active.'
      return endsAt ? `Evani Plus is already on from a promo code until ${day(endsAt)}, which is as long as this code or longer.` : 'Evani Plus is already on from a promo code.'
    case 'expired':
      return endsAt ? `This promo code ended on ${day(endsAt)}, so it can’t be used.` : 'This promo code has ended, so it can’t be used.'
    case 'tampered':
      return 'This code has been changed or mistyped, so it can’t be used. Copy it again exactly as you got it.'
    case 'invalid':
    default:
      return 'That isn’t a promo code. Check you copied all of it, starting with EVANI.'
  }
}

// The promo part of Settings › Evani Plus, from the Premium view.
export function promoStatusLine(v: PremiumView | null): { on: boolean; text: string } | null {
  const p = v?.promo
  if (!p) return null
  if (p.active) {
    // Another source (the account, the owner override) may be the one Settings › Your plan names.
    return { on: true, text: `Evani Plus is on. Source: Promo code. Ends ${day(p.endsAt)}.` }
  }
  return { on: false, text: `Your promo code ended on ${day(p.endsAt)}. Evani Plus from it is off.` }
}
