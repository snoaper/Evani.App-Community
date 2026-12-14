// Saved website logins (Settings > Passwords; the vault logic is in
// main/passwordVaultCore.ts, the Electron side in main/passwordVault.ts):
//
//   - A login belongs to one exact origin: scheme + host + port. A look-alike
//     host, another port or http instead of https is another site.
//   - The Browser tab offers to save a login you submit; nothing is saved
//     without your Save.
//   - Agents can see which logins you have (site and username) and add new
//     ones. They cannot read, fill or use a saved password: the fill rules
//     below exist behind PASSWORD_FILL_ENABLED, which is off, and nothing an
//     agent can reach calls them.
//
// No Electron imports: shared by main, the window and the tests.

export const PASSWORD_TOOL_NAMES = {
  status: 'password_status',
  list: 'password_list',
  add: 'password_add'
} as const
export const PASSWORD_TOOL_FULL_NAMES = Object.values(PASSWORD_TOOL_NAMES).map((name) => `mcp__vibedeck__${name}`)

export const PASSWORD_AI_LINE = 'AI can see which logins you have and add new ones. It cannot use them yet.'

// On now that the window's side exists (Settings > Passwords, PasswordsPanel.tsx,
// and the Browser tab's "Save this login?" banner, PasswordSavePrompt.tsx). Off:
// agents get no password tools (passwordTool.ts) and a login submitted in the
// Browser tab isn't held for an offer (passwordVault.ts onBrowserLogin). The
// vault and its IPC stay registered either way. This never lets AI use a
// password: that is PASSWORD_FILL_ENABLED below, which stays off.
export const PASSWORDS_UI_READY = true

export const PASSWORD_LIMITS = {
  usernameChars: 500,
  passwordChars: 1000,
  noteChars: 500,
  entries: 2000
} as const

// How long a "Save this login?" offer stays up in the Browser tab.
export const OFFER_TTL_MS = 10 * 60_000

// ---- Origins ----

// The origin a login belongs to: "https://example.com", "http://localhost:3000".
// Only http and https; a bare host ("example.com") means https. Lower case,
// the default port dropped, any user:password@ dropped. Anything else: null.
export function originOf(input: unknown): string | null {
  if (typeof input !== 'string') return null
  let text = input.trim()
  if (!text || text.length > 2048) return null
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`
  else if (/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(text) && !/^https?:/i.test(text)) text = `https://${text}` // "host:port"
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname) return null
  return `${url.protocol}//${url.host}`.toLowerCase()
}

export function sameOrigin(a: unknown, b: unknown): boolean {
  const x = originOf(a)
  return !!x && x === originOf(b)
}

// The site as people read it: "example.com", "localhost:3000", "http://old.example.com".
export function siteLabel(origin: string): string {
  return origin.startsWith('https://') ? origin.slice('https://'.length) : origin
}

// ---- What the window sees ----

export type PasswordAddedBy = 'you' | 'agent'

export interface PasswordEntryView {
  id: string
  origin: string
  username: string
  note: string
  addedBy: PasswordAddedBy
  projectName?: string // which project's agent added it
  createdAt: number
  updatedAt: number
}

export interface PasswordVaultView {
  available: boolean
  problem?: string
  entries: PasswordEntryView[]
  neverSites: string[] // origins you said "Never for this site" to
  offerToSave: boolean
}

export interface PasswordInput {
  site: string
  username: string
  password: string
  note?: string
}

export interface PasswordOffer {
  offerId: string
  projectId: string
  origin: string
  username: string
  update: boolean // a login for this site and username is saved already: Save updates its password
}

export type PasswordOfferAnswer = 'save' | 'notNow' | 'never'

// ---- Using a saved password (off) ----
// The rules a fill would follow when it is turned on: only on the login's
// exact origin, and only after you said yes for that site. Off for now (your
// decision): nothing calls this, and no agent tool can reach it.

export const PASSWORD_FILL_ENABLED = false as const

export type FillDecision = 'off' | 'wrong-origin' | 'ask' | 'allow'

export function fillDecision(input: {
  enabled: boolean
  entryOrigin: string
  pageUrl: string
  approvedOrigins: readonly string[]
}): FillDecision {
  if (!input.enabled) return 'off'
  const page = originOf(input.pageUrl)
  const entry = originOf(input.entryOrigin)
  if (!page || !entry || page !== entry) return 'wrong-origin'
  return input.approvedOrigins.includes(entry) ? 'allow' : 'ask'
}
