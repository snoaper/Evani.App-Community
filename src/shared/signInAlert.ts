// When a connected account's sign-in is gone, and the bar across the top of the app that asks the
// owner to sign back in (renderer/components/SignInBar.tsx). One rule for every place that shows it:
// the bar, the account cards in Settings › Accounts and the sidebar's usage panel all read it from
// here, and the Claude bundle line reads the same signals (main/usage.ts loginProblem, main/accounts.ts).
//
// What counts (only a real sign-in failure, never a network blip or a usage-endpoint hiccup):
//  - Claude: a real request was refused for its sign-in (the chat's auth error); the usage endpoint
//    refused the same login twice; the saved login is past its expiry and Claude Code's own renewal of
//    it failed while Anthropic could be reached (main/loginRenewalCore.ts); or `claude auth status`
//    finds no login for an account that was signed in here before.
//  - OpenAI, where its status is known: a ChatGPT sign-in Codex reports as signed out, or an API key
//    the provider no longer accepts.
// A login refused once, or one being renewed right now, is "checking": the card says so quietly, the
// bundle skips the account meanwhile, and nothing is fired.
//
// Pure: no DOM, no Electron.

export type SignInKind = 'expired' | 'refused' | 'signed-out' | 'bad-key'

/** A Claude account's sign-in problem (AccountInfo.signIn). `confirmed`: a real failure, shown loudly. */
export interface SignInProblem {
  kind: Exclude<SignInKind, 'bad-key'>
  confirmed: boolean
  since?: number
}

/** The signals main has for one Claude account (never a token or anything from the login itself). */
export interface ClaudeSignInEvidence {
  /** A real request was refused for its sign-in (accounts.ts noteAccountAuthFailure). */
  rejected?: boolean
  /** The login problem the usage meter holds now (main/usage.ts loginProblem), if any. */
  usage?: SignInProblem | null
  /** `claude auth status` finds no login. */
  signedOut?: boolean
  /** It has been signed in here before (its email is known): an Account 1 nobody uses stays quiet. */
  everSignedIn?: boolean
  /** When the rejection was noted. */
  rejectedAt?: number
}

/** One verdict per Claude account from all its signals; null when its sign-in is fine (or not known to be gone). */
export function claudeSignIn(e: ClaudeSignInEvidence): SignInProblem | null {
  if (e.rejected) return { kind: 'refused', confirmed: true, ...(e.rejectedAt ? { since: e.rejectedAt } : {}) }
  if (e.usage?.confirmed) return e.usage
  if (e.signedOut && e.everSignedIn) return { kind: 'signed-out', confirmed: true }
  if (e.usage) return e.usage // checking: shown quietly, never fired
  return null
}

/** What an OpenAI account's known status says about its sign-in (null: fine, or not known). */
export function openAiSignInKind(a: { method?: string; status?: string; state?: string }): SignInKind | null {
  // While a new sign-in runs, `status` is 'signing-in' and the saved state still says what was wrong.
  const known = a.status === 'signing-in' || a.status === 'checking' ? a.state : a.status
  if (known === 'bad-key') return 'bad-key'
  if (known === 'signed-out' && a.method === 'subscription') return 'signed-out'
  return null
}

export interface SignInAlert {
  id: string
  provider: 'claude' | 'openai'
  label: string
  kind: SignInKind
  /** 'sign-in': the existing Reconnect flow; 'key': a new key, typed in Settings › Accounts. */
  action: 'sign-in' | 'key'
  signingIn: boolean
}

type ClaudeLike = { id: string; label: string; status?: string; signIn?: SignInProblem | null }
type OpenAiLike = { id: string; label: string; method?: string; status?: string; state?: string }

/** Every account whose sign-in is gone, Claude first, in account order: one entry per account, never twice. */
export function signInAlerts(claude: readonly ClaudeLike[], openai: readonly OpenAiLike[] = []): SignInAlert[] {
  const out: SignInAlert[] = []
  const seen = new Set<string>()
  for (const a of claude) {
    if (!a.signIn?.confirmed || seen.has(`claude:${a.id}`)) continue
    seen.add(`claude:${a.id}`)
    out.push({ id: a.id, provider: 'claude', label: a.label, kind: a.signIn.kind, action: 'sign-in', signingIn: a.status === 'signing-in' })
  }
  for (const a of openai) {
    const kind = openAiSignInKind(a)
    if (!kind || seen.has(`openai:${a.id}`)) continue
    seen.add(`openai:${a.id}`)
    out.push({ id: a.id, provider: 'openai', label: a.label, kind, action: kind === 'bad-key' ? 'key' : 'sign-in', signingIn: a.status === 'signing-in' })
  }
  return out
}

/** "sign-in expired", in the words the bar, the cards and the bundle line share. */
export function signInWords(kind: SignInKind): string {
  if (kind === 'expired') return 'sign-in expired'
  if (kind === 'refused') return 'sign-in no longer accepted'
  if (kind === 'bad-key') return 'key no longer accepted'
  return 'signed out'
}

/** One account's line on the bar: "Account #2 Claude: sign-in expired. Work skips it until you sign back in." */
export function signInAlertText(a: Pick<SignInAlert, 'label' | 'kind' | 'action'>): string {
  const what = signInWords(a.kind)
  const fix = a.action === 'key' ? 'until you give it a new key' : 'until you sign back in'
  return `${a.label}: ${what.charAt(0).toUpperCase()}${what.slice(1)}. Work skips it ${fix}.`
}

/** The button: "Sign back in" (or "Replace key" for an API key). */
export function signInActionLabel(a: Pick<SignInAlert, 'action' | 'signingIn'>): string {
  if (a.signingIn) return 'Signing in…'
  return a.action === 'key' ? 'Replace key' : 'Sign back in'
}

/** The card's quiet line while a login is being checked or renewed (not yet a confirmed failure). */
export function signInCheckingText(p: Pick<SignInProblem, 'kind'>): string {
  return p.kind === 'expired'
    ? 'Renewing its sign-in. Work skips it until that finishes.'
    : 'Checking its sign-in. Work skips it until that finishes.'
}

/** The bundle line's words while a login is only being checked or renewed (claudeBundle.ts). */
export const SIGN_IN_CHECKING = 'sign-in being checked'

/**
 * The Claude bundle line's reason for an account it skips, from the same verdict as its card and the
 * bar (accounts.ts accountSignIn), so the line never says "sign-in expired" while the card says
 * "Signed in". `kind`: the usage meter's failure, used only when there is no verdict.
 */
export function bundleSignInReason(p: SignInProblem | null | undefined, kind?: string): string {
  if (p?.confirmed) return signInWords(p.kind)
  if (p) return SIGN_IN_CHECKING
  if (kind === 'expired' || kind === 'auth') return SIGN_IN_CHECKING
  return 'not signed in'
}

/** The bundle line's words for an account whose `claude auth status` hasn't answered yet. */
export const SIGN_IN_PENDING = 'sign-in still being checked'
/** A usage reading this recent proves the account's login works (the usage endpoint took it). */
export const SIGN_IN_PROOF_MS = 30 * 60_000

/**
 * How the Claude bundle sees one account's sign-in when placing work (main/claudePlacement.ts
 * claudeReadings). "Signed out" only for a real failure: a confirmed verdict (refused, expired and not
 * renewed, no login where there was one), `claude auth status` finding no login, or no login on disk
 * (the usage meter's 'signed-out'). A status check that hasn't answered ('unknown', 'checking': just
 * after Evani.App starts, or Claude Code timed out under load) is never "not signed in": the account
 * is used when its usage was read lately (the usage endpoint took its login), and otherwise it is
 * "still being checked", so work stays queued on Claude with no card. (2026-10-24 21:31 and
 * 2026-10-25 11:33 UTC, a minute after start-up, every account read "not signed in" while signed in.)
 */
export function placementSignIn(o: {
  status: string
  verdict: SignInProblem | null | undefined
  usageKind?: string // the usage meter's last failure (main/usage.ts usageFailureKind)
  usageAt?: number // the last good usage reading
  usageStale?: boolean // that reading is marked untrustworthy for a login problem
  now: number
}): { status: string; signIn?: string } {
  if (o.verdict?.confirmed) return { status: 'signed-out', signIn: bundleSignInReason(o.verdict, o.usageKind) }
  if (o.status === 'signed-in') return { status: 'signed-in' }
  if (o.status === 'unknown' || o.status === 'checking') {
    if (o.usageKind === 'signed-out') return { status: 'signed-out', signIn: 'not signed in' }
    if (o.verdict) return { status: 'checking', signIn: SIGN_IN_CHECKING }
    const proof = typeof o.usageAt === 'number' && !o.usageStale && o.usageKind !== 'auth' && o.usageKind !== 'expired'
      && o.now - o.usageAt >= 0 && o.now - o.usageAt <= SIGN_IN_PROOF_MS
    return proof ? { status: 'signed-in' } : { status: 'checking', signIn: SIGN_IN_PENDING }
  }
  if (o.status === 'signing-in') return { status: o.status, signIn: 'being signed in now' }
  return { status: o.status, signIn: bundleSignInReason(o.verdict, o.usageKind) }
}

/** The heading over an expired account's figures, which are kept but only as "last known". */
export const LAST_KNOWN = 'Last known'

// ---- Once per expiry transition ----

export interface SignInEntry {
  id: string
  label: string
  kind: SignInKind
}

/**
 * Tracks which accounts are signed out, per scope ('claude', 'openai'), so the owner is told once
 * when an account goes from fine to signed out: not again on every poll, not twice for the same
 * account, and again only after it was signed in and then lost its sign-in a second time.
 */
export class SignInWatch {
  private on = new Map<string, SignInKind>()

  /** The full current list for one scope. Returns the entries that just went from fine to signed out. */
  update(scope: string, entries: readonly SignInEntry[]): SignInEntry[] {
    const fired: SignInEntry[] = []
    const now = new Set<string>()
    for (const e of entries) {
      const key = `${scope}:${e.id}`
      if (now.has(key)) continue
      now.add(key)
      if (!this.on.has(key)) fired.push(e)
      this.on.set(key, e.kind)
    }
    for (const key of [...this.on.keys()]) if (key.startsWith(`${scope}:`) && !now.has(key)) this.on.delete(key)
    return fired
  }

  /** Accounts in a scope that are signed out now. */
  current(scope: string): string[] {
    return [...this.on.keys()].filter((k) => k.startsWith(`${scope}:`)).map((k) => k.slice(scope.length + 1))
  }
}

/** A stable key of the confirmed problems, so a change is pushed to the window once, not every poll. */
export function signInKey(list: readonly { id: string; signIn?: SignInProblem | null }[]): string {
  return list.map((a) => (a.signIn ? `${a.id}=${a.signIn.kind}${a.signIn.confirmed ? '!' : '?'}` : '')).filter(Boolean).join('|')
}
