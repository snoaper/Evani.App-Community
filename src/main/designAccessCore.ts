// Claude Design permission, per Claude account: is the account signed in, and can it use
// Claude Design (DesignSync uploads)? Status values only: nothing here ever returns, logs or
// keeps a token, a cookie or any part of a credential file.
//
// What Claude Code accepts for DesignSync (read from Claude Code itself, 2026-10-24):
//   1. the account's own login, when it carries the design scope (`claudeAiOauth.scopes` has
//      user:design:read and there's a refresh token): "design_scoped_login";
//   2. else the separate grant /design-login saves next to the login (`designOauth`): usable
//      while its access token is fresh, or renewable when it has a refresh token and both
//      design scopes; otherwise Claude Code clears it and asks for /design-login again;
//   3. else the plain login, which claude.ai refuses with "needs design-system authorization".
// On Windows and Linux both live in the account's config folder, in .credentials.json; on macOS
// in the Keychain, which this doesn't read (unknown).
//
// Read-only: the file is read once, parsed, reduced to yes/no flags and dropped. It is never
// written, refreshed, copied or moved. designAccess.ts adds each account's sign-in status as the
// app already knows it (accounts.ts) and offers this to workers (designAccessTool.ts) and to the
// Design tab. No Electron here: tests load it with fake account folders.

import fs from 'node:fs'
import path from 'node:path'

import type { AccountDesignAccess, DesignAccessShape, YesNoUnknown } from '../shared/design'
export type { AccountDesignAccess, DesignAccessShape, YesNoUnknown }

export const DESIGN_SCOPES = ['user:design:read', 'user:design:write'] as const

const filled = (v: unknown): boolean => typeof v === 'string' && v.length > 0
const scopesOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [])

// The shape of a parsed credential store, reduced to status values. Only presence, scopes and
// expiry times are looked at; the values themselves never leave this function.
export function designAccessFromStore(store: unknown, now = Date.now()): DesignAccessShape {
  if (!store || typeof store !== 'object' || Array.isArray(store)) return { signedIn: 'unknown', designGrant: 'unknown', reason: 'The saved sign-in could not be read.' }
  const login = (store as Record<string, unknown>).claudeAiOauth as Record<string, unknown> | undefined
  const grant = (store as Record<string, unknown>).designOauth as Record<string, unknown> | undefined
  const signedIn: YesNoUnknown = login && typeof login === 'object' && filled(login.accessToken) ? 'yes' : 'no'

  if (signedIn === 'yes' && filled(login!.refreshToken) && scopesOf(login!.scopes).includes(DESIGN_SCOPES[0])) {
    return { signedIn, designGrant: 'yes', via: 'login-scope', reason: 'The Claude sign-in itself includes Claude Design access.' }
  }
  if (grant && typeof grant === 'object' && filled(grant.accessToken)) {
    const expiresAt = Number(grant.expiresAt)
    const fresh = !Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt > now
    if (fresh) return { signedIn, designGrant: 'yes', via: 'design-login', reason: 'Has the Claude Design permission from /design-login.' }
    const scopes = scopesOf(grant.scopes)
    if (filled(grant.refreshToken) && DESIGN_SCOPES.every((s) => scopes.includes(s))) {
      return { signedIn, designGrant: 'yes', via: 'design-login', reason: 'Has the Claude Design permission from /design-login (Claude renews it when next used).' }
    }
    return { signedIn, designGrant: 'no', reason: 'The Claude Design permission ran out and can’t be renewed: give it again with /design-login.' }
  }
  if (grant && typeof grant === 'object') return { signedIn, designGrant: 'no', reason: 'The Claude Design permission is incomplete: give it again with /design-login.' }
  return {
    signedIn,
    designGrant: 'no',
    reason: signedIn === 'yes' ? 'Signed in, but without the Claude Design permission: give it once with /design-login.' : 'No saved Claude sign-in, and no Claude Design permission.'
  }
}

// One account's config folder. Read once; the raw text is dropped as soon as it's parsed.
export function readDesignAccess(configDir: string, opts: { platform?: NodeJS.Platform; now?: number } = {}): DesignAccessShape {
  const platform = opts.platform ?? process.platform
  if (platform === 'darwin') return { signedIn: 'unknown', designGrant: 'unknown', reason: 'On a Mac the sign-in is kept in the Keychain, which this check doesn’t read.' }
  let store: unknown
  try {
    store = JSON.parse(fs.readFileSync(path.join(configDir, '.credentials.json'), 'utf8'))
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { signedIn: 'no', designGrant: 'no', reason: 'No saved Claude sign-in in this account’s folder.' }
    return { signedIn: 'unknown', designGrant: 'unknown', reason: 'The saved sign-in could not be read just now.' }
  }
  return designAccessFromStore(store, opts.now)
}

// What the app itself knows about an account's sign-in (accounts.ts: `claude auth status`, and
// any refused request) wins over the file: a refused login is signed out even if a file is there.
export type AppSignInStatus = 'signed-in' | 'signed-out' | 'unknown' | 'checking' | 'signing-in' | undefined

export function withAppStatus(shape: DesignAccessShape, status: AppSignInStatus): DesignAccessShape {
  if (status === 'signed-in') {
    if (shape.signedIn === 'yes') return shape
    // Signed in some other way (e.g. a token in the environment): the file says nothing about design.
    return { ...shape, signedIn: 'yes', ...(shape.designGrant === 'yes' ? {} : { designGrant: 'unknown', reason: 'Signed in, but its saved sign-in isn’t in its folder, so the Claude Design permission can’t be seen.' }) }
  }
  if (status === 'signed-out' && shape.signedIn !== 'no') {
    return { ...shape, signedIn: 'no', reason: `Claude reports this account as signed out. ${shape.reason}` }
  }
  return shape
}

export interface AccountRow {
  id: string
  label: string
  isDefault?: boolean
  status?: AppSignInStatus
  configDir: string
}

export function accountsDesignAccess(rows: AccountRow[], opts: { projectAccount?: string; platform?: NodeJS.Platform; now?: number; read?: (dir: string) => DesignAccessShape } = {}): AccountDesignAccess[] {
  const read = opts.read ?? ((dir: string) => readDesignAccess(dir, opts))
  return rows.map((r) => {
    let shape: DesignAccessShape
    try {
      shape = read(r.configDir)
    } catch {
      shape = { signedIn: 'unknown', designGrant: 'unknown', reason: 'The check failed for this account.' }
    }
    return {
      id: r.id,
      account: r.label,
      isDefault: !!r.isDefault,
      ...(opts.projectAccount !== undefined ? { isProjectAccount: r.id === opts.projectAccount } : {}),
      ...withAppStatus(shape, r.status)
    }
  })
}

// ---- The tool's text, for workers and the orchestrator ----

export const DESIGN_ACCESS_TOOL_NAME = 'design_access_status'
export const DESIGN_ACCESS_TOOL_FULL_NAME = `mcp__vibedeck__${DESIGN_ACCESS_TOOL_NAME}`
export const DESIGN_ACCESS_DESCRIPTION =
  'Read-only status of every Claude account in Evani.App: whether it is signed in and whether it holds the Claude Design permission (what DesignSync / design uploads need; created once per account by /design-login). ' +
  'Use it when a design sync or upload says it is not signed in or "needs design-system authorization", or before choosing which account does design work. ' +
  'Returns status values only (yes / no / unknown and a reason), never a credential. It changes nothing: giving the permission is the user\'s own step in a visible window (the Design tab has a button per account).'

const word = (v: YesNoUnknown) => (v === 'yes' ? 'yes' : v === 'no' ? 'no' : 'unknown')

export function formatDesignAccess(list: AccountDesignAccess[]): string {
  if (!list.length) return 'No Claude accounts are set up in Evani.App.'
  const lines = list.map((a) => {
    const tags = [a.isDefault ? 'main account' : '', a.isProjectAccount ? 'this project’s account' : ''].filter(Boolean).join(', ')
    return `- ${a.account}${tags ? ` (${tags})` : ''}: signed in: ${word(a.signedIn)} · Claude Design permission: ${word(a.designGrant)}${a.via ? ` (${a.via === 'login-scope' ? 'from the sign-in itself' : 'from /design-login'})` : ''}. ${a.reason}`
  })
  const missing = list.filter((a) => a.designGrant !== 'yes')
  const tail = missing.length
    ? `\nAn account without the permission gets it once from the Design tab (a button per account opens a visible Claude Code window with /design-login, which opens the browser). Only the user can do that step; it can't run in a worker.`
    : ''
  return `Claude accounts and Claude Design permission (status only, no credentials):\n${lines.join('\n')}${tail}`
}
