// Premium (src/shared/entitlement.ts): one answer every gate reads, isPremium().
// Gated: Email (mail.ts, mailAgentCore.ts, the Mail tab), Evani Remote (remote.ts) and
// desktop app control (desktopControl.ts). The stored record and the owner override are in
// entitlementCore.ts.
//
//   premium:state                the view (Settings › Premium and every upgrade prompt)
//   premium:upgrade {plan}       signed in to an Evani account: asks evani.app for a Stripe
//                                Checkout page for it and opens it in the browser, then checks
//                                again every 5 s for 3 minutes and whenever the window comes
//                                back; not signed in: { needsSignIn }; payments off: { comingSoon }
//   premium:manage               the Stripe Customer Portal ("Manage subscription")
//   premium:startTrial           the 7-day free trial with no subscription (once per account):
//                                Premium on the account straight away, no payment page
//   premium:setPlaceholder       the test switch (unpackaged test copies, payments off)
//   premium:setDeveloperOverride the owner override's switch (the owner's PC only)
//   premium:refresh              asks evani.app for the signed-in account's Premium
//   premium:applyPromo {code}   a promo code (Settings › Evani Plus): checked here with the
//                                shipped public key (src/shared/promoCode.ts), stored as the
//                                signed code, and Premium changes at once (premium:changed)
//   premium:changed              sent to the window when the answer changes
//   evani://premium/done         the website's "back to Evani.App" link after paying: check now
//
// No payment is taken here and no card details ever pass through Evani.App: only Stripe's
// webhook to evani.app grants paid Premium (platform/server/src/billing.ts).

import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fromOwnWindow, headless, registeredChannels, untrustedSenders } from './health'
import { getState } from './store'

import { createEntitlementStore, type EntitlementStore } from './entitlementCore'
import { setPremiumLinkHandler } from './evaniLink'
import { checkoutUrlOk, portalUrlOk, premiumRefusal, type AccountEntitlement, type PaidPlan, type PremiumFeature, type PremiumView } from '../shared/entitlement'
import { publicKeyFromBase64, signedPromoVerifier, type PromoVerifier } from '../shared/promoCode'
import { PROMO_PUBLIC_KEY } from '../shared/promoPublicKey'
import { PROMO_CHANNEL, promoApplyResultSchema, type PromoApplyResult } from '../shared/promoIpc'

// The promo-code signing key's public half, shipped with the app (null until it is made).
const promoKey = publicKeyFromBase64(PROMO_PUBLIC_KEY)
// The verifiers a typed code goes through, in order. Today the offline signed check only; a
// later online check for short, single-use codes would join this list and hand back a signed
// proof, with no change to the window or to how Premium is decided.
const promoVerifiers = (): PromoVerifier[] => (promoKey ? [signedPromoVerifier(promoKey)] : [])

let store: EntitlementStore | null = null

// Premium on the Evani account (evaniPlatform.ts wires it in): which account this PC is signed
// in to (the saved sign-in, no network), the server's answer for it (GET /v1/harness/me/premium),
// and its Stripe Checkout and Customer Portal pages.
export interface AccountPremiumSource {
  userId: () => string | undefined
  check: () => Promise<AccountEntitlement | null>
  checkout: (plan: PaidPlan) => Promise<{ url: string; trial: boolean }>
  startTrial: () => Promise<AccountEntitlement>
  portal: () => Promise<string>
}
let accountSource: AccountPremiumSource | null = null
export function setAccountPremium(src: AccountPremiumSource): void {
  accountSource = src
}

// The last answer worked out, so a change of sign-in can tell whether Premium changed with it.
let lastPremium: boolean | null = null

function theStore(): EntitlementStore {
  if (!store) {
    store = createEntitlementStore({
      file: path.join(app.getPath('userData'), 'entitlement.json'),
      now: Date.now,
      developer: () => false,
      // A mail test copy (VIBEDECK_MAIL_TEST) is Premium unless EVANI_PREMIUM_TEST=0 asks for the free view.
      env: {},
      headless,
      packaged: true,
      accountUserId: () => accountSource?.userId(),
      promoPublicKey: promoKey,
      log: (line) => console.log(line)
    })
  }
  return store
}

export const isPremium = (): boolean => (lastPremium = theStore().isPremium())
export const premiumState = (): PremiumView => theStore().view()

// For a request a free user can't make: a plain error naming the plan.
export function requirePremium(feature: PremiumFeature): void {
  if (!isPremium()) throw new Error(premiumRefusal(feature))
}

const listeners = new Set<(premium: boolean) => void>()
export function onPremiumChange(fn: (premium: boolean) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function changed(before: boolean): PremiumView {
  const v = theStore().view()
  lastPremium = v.premium
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('premium:changed', v)
  if (v.premium !== before)
    for (const fn of listeners) {
      try {
        fn(v.premium)
      } catch (e) {
        console.error(`[premium] a listener failed: ${(e as Error).message}`)
      }
    }
  scheduleEndCheck()
  return v
}

// Offline: the saved grant counts until its end (the server's grace days included); right then
// the app asks again, and if the server says free, Premium stops (it stops anyway if offline).
let endTimer: ReturnType<typeof setTimeout> | null = null
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000 // setTimeout's limit is about 24.8 days
function scheduleEndCheck(): void {
  if (endTimer) clearTimeout(endTimer)
  endTimer = null
  const end = theStore().grantEndsAt()
  if (!end) return
  const wait = Math.min(Math.max(end - Date.now() + 1000, 1000), MAX_TIMER_MS)
  endTimer = setTimeout(() => {
    endTimer = null
    void refreshPremium().catch(() => null)
  }, wait)
  endTimer.unref?.()
}

let refreshing: Promise<PremiumView> | null = null
export function refreshPremium(): Promise<PremiumView> {
  // One check at a time (the after-checkout poll, focus and the link can all ask at once).
  if (refreshing) return refreshing
  refreshing = (async () => {
    const before = lastPremium ?? isPremium()
    // Offline or a server problem: null, and the saved account grant stays as it was.
    const account = await (accountSource?.check() ?? Promise.resolve(null)).catch((e) => {
      console.warn(`[premium] couldn't ask evani.app about the account: ${(e as Error).message}`)
      return null
    })
    theStore().applyAccount(account)
    return changed(before)
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

// The Evani sign-in changed (signed in, out, or the saved sign-in was just read at start):
// the saved grant for the account now signed in counts at once, then the server is asked.
export async function accountPremiumChanged(): Promise<PremiumView> {
  changed(lastPremium ?? false)
  return refreshPremium()
}

// ---- After opening a payment or subscription page: check again until it shows ----

const WATCH_EVERY_MS = 5_000
const WATCH_FOR_MS = 3 * 60_000
const FOCUS_FOR_MS = 30 * 60_000 // a window coming back checks again for this long after
const FOCUS_GAP_MS = 5_000
let watchTimer: ReturnType<typeof setInterval> | null = null
let watchUntil = 0
let focusUntil = 0
let lastFocusCheck = 0
const focusHooked = new WeakSet<BrowserWindow>()

function onFocus(): void {
  const now = Date.now()
  if (now > focusUntil || now - lastFocusCheck < FOCUS_GAP_MS) return
  lastFocusCheck = now
  void refreshPremium().catch(() => null)
}

function watchAfterOpening(stopWhenPremium: boolean): void {
  const now = Date.now()
  watchUntil = now + WATCH_FOR_MS
  focusUntil = now + FOCUS_FOR_MS
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || focusHooked.has(w)) continue
    focusHooked.add(w)
    w.on('focus', onFocus)
  }
  if (watchTimer) clearInterval(watchTimer)
  watchTimer = setInterval(() => {
    if (Date.now() > watchUntil) {
      if (watchTimer) clearInterval(watchTimer)
      watchTimer = null
      return
    }
    void refreshPremium()
      .then((v) => {
        if (stopWhenPremium && v.premium && v.source === 'account' && watchTimer) {
          clearInterval(watchTimer)
          watchTimer = null
        }
      })
      .catch(() => null)
  }, WATCH_EVERY_MS)
  watchTimer.unref?.()
}

export interface UpgradeResult {
  opened: boolean
  comingSoon: boolean
  needsSignIn?: boolean
  trial?: boolean
}

async function upgrade(plan: unknown): Promise<UpgradeResult> {
  // Premium belongs to the Evani account: sign in first.
  if (!accountSource?.userId()) return { opened: false, comingSoon: false, needsSignIn: true }
  if (!theStore().paymentsOn()) await refreshPremium().catch(() => null) // maybe switched on since
  if (!theStore().paymentsOn()) return { opened: false, comingSoon: true }
  // Switched on just now: the window shows the plans (premium:changed) to choose from.
  if (plan !== 'monthly' && plan !== 'yearly') return { opened: false, comingSoon: false }
  const { url, trial } = await accountSource.checkout(plan)
  if (!checkoutUrlOk(url)) throw new Error('The payment page’s address didn’t look right, so it wasn’t opened.')
  if (headless) return { opened: false, comingSoon: false, trial } // a test copy never opens web pages
  await shell.openExternal(url)
  watchAfterOpening(true)
  return { opened: true, comingSoon: false, trial }
}

// The free trial with no subscription: evani.app grants it to the signed-in account (once),
// and its answer is applied at once.
async function startTrial(): Promise<{ started: boolean; comingSoon: boolean; needsSignIn?: boolean }> {
  if (!accountSource?.userId()) return { started: false, comingSoon: false, needsSignIn: true }
  if (!theStore().paymentsOn()) await refreshPremium().catch(() => null)
  if (!theStore().paymentsOn()) return { started: false, comingSoon: true }
  const before = lastPremium ?? isPremium()
  const answer = await accountSource.startTrial()
  theStore().applyAccount(answer)
  const v = changed(before)
  return { started: v.premium && v.source === 'account', comingSoon: false }
}

async function manage(): Promise<{ opened: boolean }> {
  if (!accountSource?.userId()) throw new Error('Sign in to your Evani account first.')
  const url = await accountSource.portal()
  if (!portalUrlOk(url)) throw new Error('The subscription page’s address didn’t look right, so it wasn’t opened.')
  if (headless) return { opened: false }
  await shell.openExternal(url)
  watchAfterOpening(false)
  return { opened: true }
}

// A promo code typed in Settings › Evani Plus: only this process checks it and decides.
async function applyPromo(code: unknown): Promise<PromoApplyResult> {
  const before = lastPremium ?? isPremium()
  const r = await theStore().applyPromo(code, promoVerifiers())
  const view = r.outcome === 'accepted' ? changed(before) : premiumState()
  return promoApplyResultSchema.parse({ ...r, view })
}

function handle(channel: string, fn: (...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (untrustedSenders.has(event.sender) || !fromOwnWindow(event.sender)) throw new Error('Not allowed.')
    return fn(...args)
  })
  registeredChannels.add(channel)
}

export function registerEntitlement(): void {
  handle('premium:state', () => premiumState())
  handle('premium:upgrade', (plan) => upgrade(plan))
  handle('premium:manage', () => manage())
  handle('premium:startTrial', () => startTrial())
  handle('premium:refresh', () => refreshPremium())
  handle(PROMO_CHANNEL, (code) => applyPromo(code))
  handle('premium:setPlaceholder', (on) => {
    const before = isPremium()
    theStore().setPlaceholder(on === true)
    return changed(before)
  })
  handle('premium:setDeveloperOverride', (on) => {
    const before = isPremium()
    theStore().setDeveloperOverride(on === true)
    return changed(before)
  })
  // The website's "Back to Evani.App" after paying (evani://premium/done): check straight away,
  // and keep checking a little while (Stripe's webhook can arrive a moment after the page).
  setPremiumLinkHandler(() => {
    void refreshPremium().catch(() => null)
    watchAfterOpening(true)
  })
  app.on('browser-window-focus', onFocus)
}
