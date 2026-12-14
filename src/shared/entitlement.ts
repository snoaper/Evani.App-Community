// Premium: one paid plan that covers three features. Every gate reads the same answer
// (src/main/entitlement.ts isPremium):
//
//   - 'mail':    Email. Connecting and using mail accounts on your own domain (the Mail tab,
//                the mail_* tools, the mail assistant).
//   - 'remote':  Evani Remote. Pairing a phone and using Evani.App from it.
//   - 'desktop': Desktop app control. The mcp__desktop__ tools that use Windows desktop apps
//                in the background (Settings › Computer & browser › Desktop apps, Cua Driver).
//
// Pure: the main process passes in what it knows. Nothing here takes payments or holds card
// details. Premium belongs to the Evani account: "Upgrade to Premium" asks the evani.app
// server for a Stripe Checkout page for the signed-in account (POST /v1/harness/me/premium/
// checkout, platform/server/src/billing.ts) and opens it in the browser; only Stripe's
// webhook to that server grants paid Premium, never this app.
//
// Where Premium can come from (PremiumAnswer.source):
//   - 'account':     a grant on the signed-in Evani account, from the evani.app server
//                    (GET /v1/harness/me/premium, platform/server/src/premium.ts): lifetime
//                    (the owner's) or a Stripe monthly / yearly plan (or its free trial) with
//                    an end date that already includes the server's grace days. Kept in
//                    EntitlementRecord.account so it holds offline until that end, and counted
//                    only while this PC is signed in to that same account (accountUserId);
//   - 'promo':       a promo code (Settings › Evani Plus › Promo code, src/shared/promoCode.ts):
//                    the signed code itself is stored (EntitlementRecord.promo) and its signature
//                    checked again by the main process every time it loads, so the end date
//                    signed into it can't be moved by editing the file; it counts until then;
//   - 'developer':   the owner override: only on the PC Evani.App is built on
//                    (src/main/entitlementCore.ts developerSignal), checked every time, so a
//                    copied or hand-edited file gives nothing anywhere else;
//   - 'placeholder': the test switch, only in an unpackaged test copy and only while payments
//                    aren't switched on (a saved one is ignored once they are);
//   - 'test':        a headless, unpackaged test copy (EVANI_PREMIUM_TEST), never a real window.

//   - 'collab':  Evani.Collaborate (Labs): hosting, joining and working in a shared workspace with
//                other Evani users (the Collaborate tab, the collab_* tools, its network helper).
//                Each person's own Evani.App checks their own Plus.
export type PremiumFeature = 'mail' | 'remote' | 'desktop' | 'collab'
export type PremiumSource = 'none' | 'account' | 'promo' | 'developer' | 'placeholder' | 'test'
export type AccountPlan = 'lifetime' | 'monthly' | 'yearly'
export type PaidPlan = 'monthly' | 'yearly'
const ACCOUNT_PLANS: AccountPlan[] = ['lifetime', 'monthly', 'yearly']
export const PAID_PLANS: PaidPlan[] = ['monthly', 'yearly']

// The signed-in Evani account's grant, as the server last confirmed it (kept for offline use).
export interface AccountGrant {
  userId: string // the Evani account it belongs to: it counts only while signed in to that one
  handle?: string
  email?: string // the account's verified sign-in email, as the server gave it
  plan: AccountPlan
  expiresAt?: number // monthly / yearly: ms since 1970, the paid period's end plus grace; lifetime: none
  periodEnd?: number // monthly / yearly: the paid (or trial) period's end, shown in Settings
  trial?: boolean // a free trial
  cancelled?: boolean // cancelled: ends at periodEnd, doesn't renew
  verifiedAt: number // when the server last said so
}

// What the server last said about paying, for the account signed in when it said it.
export interface BillingInfo {
  userId: string
  trial: boolean // this account may still have its one free trial
  manage: boolean // it has a subscription to manage ("Manage subscription")
}

export const PREMIUM_NAME = 'Premium'
export const UPGRADE_LABEL = 'Upgrade to Premium'
export const COMING_SOON_LINE = 'Premium is coming soon.'
export const PRICE_LINE = '£9.95 a month or £99 a year.'
export const TRIAL_LINE = 'Start with a 7-day free trial.'
// The free trial with no subscription (once per Evani account), and what Premium lets you do.
export const TRIAL_BUTTON = 'Start 7-day free trial, no subscription required'
export const TRIAL_ONCE_LINE = 'You can do this once per Evani account. It ends by itself after 7 days, with nothing to cancel.'
export const PREMIUM_PERKS: string[] = [
  'Domain email: connect email on your own domain, and let the AI set it up, read, sort and answer it',
  'Evani Remote: use your projects and chats from your phone, from anywhere',
  'Desktop app control: let the AI use desktop apps for you in the background, without taking your mouse'
]
export const OR_PLAN_LINE = 'Or choose a plan: £9.95 a month or £99 a year.'
export const TRIAL_STARTED_LINE = 'Your 7-day free trial has started. Premium is on now.'
// On the free trial (no subscription): the plans, to keep Premium after it.
export const KEEP_LINE = 'Keep Premium after your free trial: £9.95 a month or £99 a year.'
export const PLAN_PRICES: Record<PaidPlan, string> = { monthly: '£9.95 a month', yearly: '£99 a year' }
export const PLAN_LABELS: Record<PaidPlan, string> = { monthly: 'Monthly, £9.95', yearly: 'Yearly, £99' }
export const SIGN_IN_LINE = 'Premium goes on your Evani account. Sign in first, then choose a plan.'
export const CHECKOUT_OPENED_LINE = 'The payment page opened in your browser. Premium turns on here by itself once you’ve paid.'
export const MANAGE_LABEL = 'Manage subscription'

// The short line shown in place of each gated feature (the user confirmed the Mail one).
export const PREMIUM_LINES: Record<PremiumFeature, string> = {
  mail: 'Domain email accounts are part of Premium',
  remote: 'Evani Remote is part of Premium',
  desktop: 'Desktop app control is part of Premium',
  collab: 'Collaborate is part of Evani Plus'
}

// One plain sentence under it: what you get.
export const PREMIUM_DETAIL: Record<PremiumFeature, string> = {
  mail: 'Connect email on your own domain and let the AI set it up, read, sort and answer it.',
  remote: 'Use your projects and chats from your phone, from anywhere.',
  desktop: 'Let the AI use desktop apps for you in the background, without taking your mouse.',
  collab: 'Work on one project with other Evani users and their agents, PC to PC, with no cloud copy.'
}

export const PREMIUM_INCLUDES = 'Premium includes domain email, Evani Remote and desktop app control.'

// What a refused tool call or request says (to the user, or to an agent that relays it).
export const premiumRefusal = (feature: PremiumFeature): string => `${PREMIUM_LINES[feature]}. Upgrade in Settings › Premium.`

// What is stored (entitlement.json in Evani.App's data folder). Every field is optional on
// disk, so older or hand-edited files still load (normaliseRecord). Older files' purchase
// fields (plan, source 'purchase', expiresAt, checkoutUrl) are dropped: they never count.
export interface EntitlementRecord {
  developerOverride?: boolean // the owner override is on (honoured only on the PC Evani.App is built on)
  developerOff?: boolean // the owner turned it off on purpose: never switched back on by itself
  placeholder?: boolean // the test switch (unpackaged test copies only, while payments are off)
  account?: AccountGrant // Premium on the Evani account (source 'account')
  paymentsOn?: boolean // the server last said payments are switched on
  billing?: BillingInfo
  // An accepted promo code: the signed code itself (src/shared/promoCode.ts). Only the main
  // process's signature check gives its end date; nothing else here is trusted.
  promo?: PromoRecord
}

export interface PromoRecord {
  proof: string
  appliedAt: number
}

const posNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

function normaliseAccount(raw: unknown): AccountGrant | undefined {
  const o = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!o || typeof o.userId !== 'string' || !o.userId.trim() || !ACCOUNT_PLANS.includes(o.plan as AccountPlan)) return undefined
  const verifiedAt = posNum(o.verifiedAt)
  if (!verifiedAt) return undefined
  const g: AccountGrant = { userId: o.userId.trim().slice(0, 100), plan: o.plan as AccountPlan, verifiedAt }
  if (typeof o.handle === 'string' && o.handle.trim()) g.handle = o.handle.trim().slice(0, 40)
  if (typeof o.email === 'string' && o.email.includes('@')) g.email = o.email.trim().slice(0, 200)
  if (g.plan !== 'lifetime') {
    const expiresAt = posNum(o.expiresAt)
    if (!expiresAt) return undefined // a timed plan with no end isn't valid
    g.expiresAt = expiresAt
    const periodEnd = posNum(o.periodEnd)
    if (periodEnd && periodEnd <= expiresAt) g.periodEnd = periodEnd
    if (o.trial === true) g.trial = true
    if (o.cancelled === true) g.cancelled = true
  }
  return g
}

function normaliseBilling(raw: unknown): BillingInfo | undefined {
  const o = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!o || typeof o.userId !== 'string' || !o.userId.trim()) return undefined
  return { userId: o.userId.trim().slice(0, 100), trial: o.trial === true, manage: o.manage === true }
}

// The account grant counts: it is this signed-in account's, and lifetime or not yet ended
// (offline too: the saved end already includes the server's grace days).
export function accountGrantActive(g: AccountGrant | undefined, accountUserId: string | undefined, now: number): boolean {
  if (!g || !accountUserId || g.userId !== accountUserId) return false
  return g.plan === 'lifetime' || (typeof g.expiresAt === 'number' && g.expiresAt > now)
}

export const FREE_RECORD: EntitlementRecord = {}

export function normaliseRecord(raw: unknown): EntitlementRecord {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const r: EntitlementRecord = {}
  if (o.developerOverride === true) r.developerOverride = true
  if (o.developerOff === true) r.developerOff = true
  if (o.placeholder === true) r.placeholder = true
  if (o.paymentsOn === true) r.paymentsOn = true
  const account = normaliseAccount(o.account)
  if (account) r.account = account
  const billing = normaliseBilling(o.billing)
  if (billing) r.billing = billing
  const promo = (o.promo && typeof o.promo === 'object' ? o.promo : null) as Record<string, unknown> | null
  if (promo && typeof promo.proof === 'string' && promo.proof.trim() && promo.proof.length <= 400) {
    r.promo = { proof: promo.proof.trim(), appliedAt: posNum(promo.appliedAt) ?? 0 }
  }
  return r
}

// The only pages "Upgrade" and "Manage subscription" ever open: Stripe's own, over https.
// Any other address (from a server bug or anything else) is refused.
function stripePage(url: unknown, host: string): boolean {
  if (typeof url !== 'string' || !url.trim() || url.length > 2000) return false
  try {
    const u = new URL(url.trim())
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && u.hostname.toLowerCase() === host
  } catch {
    return false
  }
}
export const checkoutUrlOk = (url: unknown): boolean => stripePage(url, 'checkout.stripe.com')
export const portalUrlOk = (url: unknown): boolean => stripePage(url, 'billing.stripe.com')

export interface PremiumInput {
  record: EntitlementRecord
  now: number
  testFlag?: string // process.env.EVANI_PREMIUM_TEST: '1' on, '0' off
  headless: boolean
  packaged: boolean
  ownerPC: boolean // this PC builds Evani.App (developerSignal), checked now
  accountUserId?: string // the Evani account this PC is signed in to now (from the saved sign-in, no network)
  // The stored promo code's end, from the main process's signature check of record.promo just
  // now (undefined: none, or its signature failed). Never read from the file itself.
  promoEndsAt?: number
}

// The promo code counts until the end signed into it.
export const promoActive = (promoEndsAt: number | undefined, now: number): boolean => typeof promoEndsAt === 'number' && promoEndsAt > now

export interface PremiumAnswer {
  premium: boolean
  source: PremiumSource
}

// The test switch exists only in an unpackaged test copy, and only while payments are off.
export const testSwitchAllowed = (record: EntitlementRecord, packaged: boolean): boolean => packaged === false && record.paymentsOn !== true

export function resolvePremium(i: PremiumInput): PremiumAnswer {
  // A headless, unpackaged test copy: on unless the check asks for the free view ('0').
  if (i.headless === true && i.packaged === false && i.testFlag !== undefined && i.testFlag !== '') {
    return i.testFlag === '0' ? { premium: false, source: 'none' } : { premium: true, source: 'test' }
  }
  const r = i.record
  // The account's own grant first, so Settings names it even on the PC Evani.App is built on.
  if (accountGrantActive(r.account, i.accountUserId, i.now)) return { premium: true, source: 'account' }
  if (promoActive(i.promoEndsAt, i.now)) return { premium: true, source: 'promo' }
  if (r.developerOverride === true && i.ownerPC === true) return { premium: true, source: 'developer' }
  if (r.placeholder === true && testSwitchAllowed(r, i.packaged)) return { premium: true, source: 'placeholder' }
  return { premium: false, source: 'none' }
}

// What the window gets (Settings › Premium and every upgrade prompt).
export interface PremiumView {
  premium: boolean
  source: PremiumSource
  expiresAt?: number // when the saved grant stops counting (the period's end plus grace)
  periodEnd?: number // the paid or trial period's end, as shown
  trial?: boolean
  cancelled?: boolean // the subscription won't renew: Premium (or the trial) ends at periodEnd
  developerOverride: boolean // the owner override is on (and honoured: this is the owner's PC)
  ownerPC: boolean // show the owner override at all
  placeholder: boolean
  testSwitch: boolean // show the test switch (unpackaged test copies, payments off)
  checkoutReady: boolean // payments are switched on: Upgrade opens a real checkout page
  signedIn: boolean // signed in to an Evani account here
  trialAvailable: boolean // this account may still have its free trial
  canManage: boolean // "Manage subscription" (a Stripe subscription on this account)
  // source 'account': which plan, and the account it's on (its email, else its @handle)
  account?: { plan: AccountPlan; lifetime: boolean; label: string }
  // A stored promo code whose signature checks out: when it ends, and whether it still counts
  // (shown in Settings › Evani Plus › Promo code, also once it has ended).
  promo?: { endsAt: number; active: boolean }
}

export const FREE_VIEW: PremiumView = {
  premium: false,
  source: 'none',
  developerOverride: false,
  ownerPC: false,
  placeholder: false,
  testSwitch: false,
  checkoutReady: false,
  signedIn: false,
  trialAvailable: false,
  canManage: false
}

const accountLabel = (g: AccountGrant): string => g.email || (g.handle ? `@${g.handle}` : 'your Evani account')

export function premiumView(
  record: EntitlementRecord,
  answer: PremiumAnswer,
  f: { ownerPC: boolean; packaged: boolean; accountUserId?: string; promoEndsAt?: number; now?: number }
): PremiumView {
  const g = answer.source === 'account' ? record.account : undefined
  const b = f.accountUserId && record.billing?.userId === f.accountUserId ? record.billing : undefined
  const timed = !!g && g.plan !== 'lifetime'
  return {
    premium: answer.premium,
    source: answer.source,
    ...(timed && g!.expiresAt ? { expiresAt: g!.expiresAt } : {}),
    ...(timed && (g!.periodEnd ?? g!.expiresAt) ? { periodEnd: g!.periodEnd ?? g!.expiresAt } : {}),
    ...(timed && g!.trial ? { trial: true } : {}),
    ...(timed && g!.cancelled ? { cancelled: true } : {}),
    developerOverride: f.ownerPC && record.developerOverride === true,
    ownerPC: f.ownerPC,
    placeholder: record.placeholder === true && testSwitchAllowed(record, f.packaged),
    testSwitch: testSwitchAllowed(record, f.packaged),
    checkoutReady: record.paymentsOn === true,
    signedIn: !!f.accountUserId,
    trialAvailable: record.paymentsOn === true && (b ? b.trial : true),
    canManage: record.paymentsOn === true && !!b?.manage,
    ...(g ? { account: { plan: g.plan, lifetime: g.plan === 'lifetime', label: accountLabel(g) } } : {}),
    ...(answer.source === 'promo' && f.promoEndsAt ? { expiresAt: f.promoEndsAt, periodEnd: f.promoEndsAt } : {}),
    ...(f.promoEndsAt ? { promo: { endsAt: f.promoEndsAt, active: promoActive(f.promoEndsAt, f.now ?? Date.now()) } } : {})
  }
}

const day = (ms: number): string => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })

// How Premium shows in Settings › Premium, in plain words.
export function premiumStatusLine(v: PremiumView): string {
  if (!v.premium) return 'Free plan.'
  if (v.source === 'account' && v.account) {
    const on = `on your Evani account ${v.account.label}`
    if (v.account.lifetime) return `Premium: lifetime, ${on}.`
    const until = v.periodEnd ?? v.expiresAt
    const plan = v.account.plan === 'yearly' ? 'yearly' : 'monthly'
    // After a trial or a cancel: what comes next (the plan's price, or Free).
    const then = v.cancelled ? 'then Free' : `then ${PLAN_PRICES[plan]}`
    if (v.trial) return until ? `Free trial until ${day(until)}, ${then}, ${on}.` : `Free trial, ${on}.`
    if (!until) return `Premium (${plan}), ${on}.`
    return v.cancelled ? `Premium (${plan}) until ${day(until)}, then Free, ${on}.` : `Premium (${plan}), renews on ${day(until)}, ${on}.`
  }
  if (v.source === 'promo') {
    const until = v.promo?.endsAt ?? v.expiresAt
    return until ? `Premium is on: promo code, until ${day(until)}.` : 'Premium is on: promo code.'
  }
  if (v.source === 'developer') return 'Premium is on: owner override on this PC.'
  if (v.source === 'placeholder') return 'Premium is on for testing (payments aren’t switched on yet).'
  if (v.source === 'test') return 'Premium is on (test copy).'
  return 'Premium is on.'
}

// What GET /v1/harness/me/premium answers (platform/server/src/premium.ts AccountEntitlement).
export interface AccountEntitlement {
  plan: 'premium' | 'free'
  grant?: { plan: AccountPlan; lifetime?: boolean; expiresAt?: number; periodEnd?: number; trial?: boolean; cancelled?: boolean }
  account: { userId: string; handle?: string; email?: string }
  // Missing from an older server: payments off.
  billing?: { payments: boolean; trial: boolean; manage: boolean }
}

// The server's answer for the signed-in account, into the stored record. null (offline, a
// server problem): nothing changes, so a confirmed grant keeps working until its end. An
// answer for another account than the one signed in now is ignored. 'free' clears the grant.
export function recordFromAccount(prev: EntitlementRecord, e: AccountEntitlement | null, accountUserId: string | undefined, now: number): EntitlementRecord {
  if (!e || !accountUserId || e.account?.userId !== accountUserId) return prev
  const next: EntitlementRecord = { ...prev }
  // Payments switched on or off is the server's to say; a saved test switch stops counting once on.
  if (e.billing?.payments === true) next.paymentsOn = true
  else delete next.paymentsOn
  next.billing = { userId: accountUserId, trial: e.billing?.trial === true, manage: e.billing?.manage === true }
  if (e.plan !== 'premium' || !e.grant) {
    // Free for this account: forget its grant (another account's stays for when it signs back in).
    if (prev.account?.userId === accountUserId) delete next.account
    return next
  }
  const g = normaliseAccount({
    userId: accountUserId,
    handle: e.account.handle,
    email: e.account.email,
    plan: e.grant.plan,
    expiresAt: e.grant.expiresAt,
    periodEnd: e.grant.periodEnd,
    trial: e.grant.trial,
    cancelled: e.grant.cancelled,
    verifiedAt: now
  })
  if (g) next.account = g
  else if (prev.account?.userId === accountUserId) delete next.account
  return next
}

// When the saved grant for this account stops counting (so the app can ask the server again
// right then); undefined for none or lifetime.
export function grantEndsAt(record: EntitlementRecord, accountUserId: string | undefined, now: number): number | undefined {
  const g = record.account
  if (!accountGrantActive(g, accountUserId, now) || g!.plan === 'lifetime') return undefined
  return g!.expiresAt
}
