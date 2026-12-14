// Premium's stored record (src/shared/entitlement.ts), without Electron, for tests
// (tests/premium.test.mjs, tests/accountPremium.test.mjs). src/main/entitlement.ts gives it
// the real data folder, the window and the browser.
//
// Saved in <userData>/entitlement.json, its own small file (like remote.json), so the
// generic Settings save can't change it and settings.json keeps its old format.
//
// The owner override: the first time this version starts on the PC Evani.App is developed on
// (developerSignal), the record is marked developerOverride: true and kept, so the owner's
// own Mail, Remote and desktop control carry on after the update. It is honoured (and shown)
// only while that check passes, asked again every minute or so: anywhere else it is refused,
// so a copied or hand-edited file gives nothing. Turning it off is remembered (developerOff)
// and never undone by itself.
//
// A promo code (src/shared/promoCode.ts): the signed code itself is stored, and its signature is
// checked again (with the shipped public key) whenever the record is loaded, so the end date in
// it is the only one that counts. A file with a changed or made-up code gives nothing.

import fs from 'node:fs'
import path from 'node:path'
import {
  FREE_RECORD,
  grantEndsAt,
  normaliseRecord,
  premiumView,
  recordFromAccount,
  resolvePremium,
  testSwitchAllowed,
  type AccountEntitlement,
  type EntitlementRecord,
  type PremiumAnswer,
  type PremiumView
} from '../shared/entitlement'
import { checkSignedPromo, type PromoCheck, type PromoVerifier } from '../shared/promoCode'
import { PROMO_EMPTY, PROMO_NOT_READY, promoMessage, promoApplyInputSchema, type PromoOutcome } from '../shared/promoIpc'

// Evani.App's own source folder: package.json and the Rust app's updater script.
export const EVANI_SOURCE_MARKS = [path.join('rust-shell', 'scripts', 'shell-updater.mjs'), 'package.json']
export function isEvaniSourceFolder(folder: unknown, exists: (file: string) => boolean): boolean {
  if (typeof folder !== 'string' || !folder.trim()) return false
  return EVANI_SOURCE_MARKS.every((m) => exists(path.join(folder, m)))
}

// This PC develops Evani.App: the running copy was built from this PC's source (a self-build),
// or one of the projects in Evani.App is its source folder.
export function developerSignal(f: { selfBuilt: boolean; projectFolders: string[]; exists: (file: string) => boolean }): boolean {
  return f.selfBuilt === true || f.projectFolders.some((p) => isEvaniSourceFolder(p, f.exists))
}

const OWNER_CHECK_MS = 60_000

export const OWNER_ONLY_LINE = 'The owner override only works on the PC Evani.App is built on.'
export const TEST_SWITCH_LINE = 'The test switch is only in test copies of Evani.App, and only until payments are switched on.'

export interface EntitlementStoreDeps {
  file: string
  now: () => number
  developer: () => boolean // developerSignal
  env: { testFlag?: string }
  headless: boolean
  packaged: boolean
  // The Evani account this PC is signed in to now (the saved sign-in; undefined: none, or not read yet).
  accountUserId?: () => string | undefined
  // The promo-code signing key's public half (src/shared/promoPublicKey.ts; tests pass their own).
  promoPublicKey?: Uint8Array | null
  log?: (line: string) => void
}

export interface PromoApplyCore {
  outcome: PromoOutcome
  message: string
  endsAt?: number
}

export function createEntitlementStore(d: EntitlementStoreDeps) {
  let record: EntitlementRecord | null = null
  let owner: { at: number; is: boolean } | null = null

  // This PC builds Evani.App, asked again at most once a minute (it reads a few files).
  function ownerPC(): boolean {
    const now = d.now()
    if (owner && now - owner.at < OWNER_CHECK_MS && now >= owner.at) return owner.is
    let is = false
    try {
      is = d.developer() === true
    } catch {
      is = false
    }
    owner = { at: now, is }
    return is
  }

  function read(): EntitlementRecord {
    try {
      return normaliseRecord(JSON.parse(fs.readFileSync(d.file, 'utf8')))
    } catch {
      return { ...FREE_RECORD }
    }
  }

  function save(r: EntitlementRecord): void {
    try {
      fs.mkdirSync(path.dirname(d.file), { recursive: true })
      const tmp = `${d.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(r, null, 1))
      fs.renameSync(tmp, d.file)
    } catch (e) {
      d.log?.(`[premium] couldn't save: ${(e as Error).message}`)
    }
  }

  function load(): EntitlementRecord {
    if (record) return record
    let r = read()
    // The owner override, switched on once on the PC Evani.App is built on.
    if (!r.developerOverride && !r.developerOff && ownerPC()) {
      r = { ...r, developerOverride: true }
      save(r)
      d.log?.('[premium] owner override on: this PC develops Evani.App')
    }
    return (record = r)
  }

  const accountUserId = (): string | undefined => {
    try {
      return d.accountUserId?.() || undefined
    } catch {
      return undefined
    }
  }
  // The stored promo code, its signature checked with the shipped public key (once per code:
  // the check is a few milliseconds and every gate asks). Undefined: none, or it doesn't check out.
  let promoChecked: { proof: string; ok: { id: string; expiresAt: number } | null } | null = null
  function verifiedPromo(): { id: string; expiresAt: number } | undefined {
    const proof = load().promo?.proof
    if (!proof) return undefined
    if (promoChecked?.proof !== proof) {
      const s = checkSignedPromo(proof, d.promoPublicKey ?? null)
      promoChecked = { proof, ok: s.status === 'signed' ? { id: s.id, expiresAt: s.expiresAt } : null }
      if (!promoChecked.ok) d.log?.('[premium] the saved promo code doesn’t check out: it gives nothing')
    }
    return promoChecked.ok ?? undefined
  }
  const promoEndsAt = (): number | undefined => verifiedPromo()?.expiresAt

  const answer = (): PremiumAnswer =>
    resolvePremium({
      record: load(),
      now: d.now(),
      testFlag: d.env.testFlag,
      headless: d.headless,
      packaged: d.packaged,
      ownerPC: ownerPC(),
      accountUserId: accountUserId(),
      promoEndsAt: promoEndsAt()
    })

  function update(patch: (r: EntitlementRecord) => EntitlementRecord): PremiumView {
    record = normaliseRecord(patch({ ...load() }))
    save(record)
    return view()
  }

  const view = (): PremiumView =>
    premiumView(load(), answer(), { ownerPC: ownerPC(), packaged: d.packaged, accountUserId: accountUserId(), promoEndsAt: promoEndsAt(), now: d.now() })

  // A typed or pasted code: the first verifier that knows this kind of code checks it; a
  // good one is stored as its signed proof (checked again on every load). Nothing is stored for a
  // bad, changed or ended code, and a code that ends no later than the active one changes nothing.
  async function applyPromo(raw: unknown, verifiers: PromoVerifier[]): Promise<PromoApplyCore> {
    const parsed = promoApplyInputSchema.safeParse(raw)
    if (!parsed.success) return { outcome: 'invalid', message: promoMessage('invalid') }
    const code = parsed.data.trim()
    if (!code) return { outcome: 'invalid', message: PROMO_EMPTY }
    if (!verifiers.length) return { outcome: 'invalid', message: PROMO_NOT_READY }
    const v = verifiers.find((x) => {
      try {
        return x.handles(code)
      } catch {
        return false
      }
    })
    if (!v) return { outcome: 'invalid', message: promoMessage('invalid') }
    const now = d.now()
    const r: PromoCheck = await Promise.resolve()
      .then(() => v.verify(code, now))
      .catch((e): PromoCheck => {
        d.log?.(`[premium] the promo check failed: ${(e as Error).message}`)
        return { ok: false, outcome: 'invalid' }
      })
    if (!r.ok) return { outcome: r.outcome, message: promoMessage(r.outcome, r.expiresAt), ...(r.expiresAt ? { endsAt: r.expiresAt } : {}) }
    // The proof must check out offline here too, or it would give nothing after a restart.
    const again = checkSignedPromo(r.proof, d.promoPublicKey ?? null)
    if (again.status !== 'signed' || again.expiresAt <= now) return { outcome: 'tampered', message: promoMessage('tampered') }
    const current = verifiedPromo()
    if (current && current.expiresAt > now && current.expiresAt >= again.expiresAt) {
      return { outcome: 'already-active', message: promoMessage('already-active', current.expiresAt, { sameCode: current.id === again.id }), endsAt: current.expiresAt }
    }
    update((rec) => ({ ...rec, promo: { proof: again.proof, appliedAt: now } }))
    d.log?.(`[premium] promo code ${again.id} accepted, until ${new Date(again.expiresAt).toISOString()}`)
    return { outcome: 'accepted', message: promoMessage('accepted', again.expiresAt), endsAt: again.expiresAt }
  }

  return {
    record: load,
    isPremium: (): boolean => answer().premium,
    answer,
    view,
    ownerPC,
    paymentsOn: (): boolean => load().paymentsOn === true,
    // When the saved account grant or the promo code stops counting, whichever is first (the app
    // asks the server again then, and the window hears the new answer).
    grantEndsAt: (): number | undefined => {
      const now = d.now()
      const ends = [grantEndsAt(load(), accountUserId(), now), promoEndsAt()].filter((t): t is number => typeof t === 'number' && t > now)
      return ends.length ? Math.min(...ends) : undefined
    },
    promoEndsAt,
    applyPromo,
    setDeveloperOverride: (on: boolean): PremiumView => {
      if (on && !ownerPC()) throw new Error(OWNER_ONLY_LINE)
      return update((r) => {
        if (on) {
          delete r.developerOff
          return { ...r, developerOverride: true }
        }
        delete r.developerOverride
        return { ...r, developerOff: true }
      })
    },
    // The test switch: unpackaged test copies only, and only while payments aren't switched on.
    setPlaceholder: (on: boolean): PremiumView => {
      if (on && !testSwitchAllowed(load(), d.packaged)) throw new Error(TEST_SWITCH_LINE)
      return update((r) => {
        if (on) return { ...r, placeholder: true }
        delete r.placeholder
        return r
      })
    },
    // The signed-in account's Premium from the server (GET /v1/harness/me/premium). null: offline
    // or a server problem, nothing changes (the saved grant counts until its end).
    applyAccount: (e: AccountEntitlement | null): PremiumView => {
      if (!e) return view()
      const next = normaliseRecord(recordFromAccount(load(), e, accountUserId(), d.now()))
      if (JSON.stringify(next) === JSON.stringify(load())) return view()
      return update(() => next)
    },
    reload: (): void => {
      record = null
      owner = null
      promoChecked = null
    }
  }
}

export type EntitlementStore = ReturnType<typeof createEntitlementStore>
