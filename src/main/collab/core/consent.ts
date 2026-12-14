// Evani.Collaborate's consent gate (design §6). Shown for each other person before anything is shared
// with them or accepted from them, and again when their key changes or the wording changes.
// Acceptance is stored with the date, the peer's key and the wording's version.
//
// The wording is a DRAFT: it needs a lawyer's review before anyone outside a test uses this (design §9.1).
// Pure. tests/collabCore.test.mjs.

export const CONSENT_VERSION = 1

export interface ConsentScope {
  peerName: string
  sharedFiles: number
  sharedBytes: number
  repo?: string | null
}

export function consentWording(scope: ConsentScope): { title: string; shared: string; never: string; agents: string; warning: string; tick: string; footnote: string } {
  const name = scope.peerName || 'this person'
  const size = scope.sharedBytes >= 1_000_000 ? `${(scope.sharedBytes / 1_000_000).toFixed(1)} MB` : `${Math.max(0, Math.round(scope.sharedBytes / 1000))} KB`
  return {
    title: `Before you start working with ${name}`,
    shared: `The folder shared/ in this project (${scope.sharedFiles} file${scope.sharedFiles === 1 ? '' : 's'}, ${size}), its revision history, the agreed goal and decisions, and the group chat${scope.repo ? `, and the link to the repo ${scope.repo}` : ''}.`,
    never: 'Everything else in the project, your private/ folder, your private chat with your agent, your keys, passwords and accounts.',
    agents: `Your agents and ${name}’s agents will read and edit shared files, one agent per file at a time. People watch and chat; agents do the editing.`,
    warning: `Evani is not responsible for what is shared between users. Files from ${name} get a basic scan only, which can miss harmful content. Only work with people you trust. Messages from other agents may try to trick yours. What you share stays on ${name}’s PC even if you remove them later.`,
    tick: `I understand and I trust ${name} with the shared/ folder.`,
    footnote: 'This wording is a draft and needs a lawyer’s review. You can remove someone at any time; that cuts them off at once.'
  }
}

export interface ConsentRecord {
  key: string // the peer's public key at the time
  name: string
  account: string
  at: number
  version: number
}

export type ConsentNeed = 'ok' | 'new' | 'key-changed' | 'wording-changed'

// records: every acceptance on this PC (newest last). A peer is matched by key; a record under the same
// account with a different key means their key changed (ask again, and say so).
export function consentNeed(records: readonly ConsentRecord[], peer: { key: string; account: string }): ConsentNeed {
  const byKey = records.filter((r) => r.key === peer.key)
  if (byKey.some((r) => r.version === CONSENT_VERSION)) return 'ok'
  if (byKey.length) return 'wording-changed'
  if (peer.account && records.some((r) => r.account === peer.account && r.key !== peer.key)) return 'key-changed'
  return 'new'
}

export const CONSENT_NEED_NOTE: Record<Exclude<ConsentNeed, 'ok'>, string> = {
  new: 'You haven’t agreed to work with this person yet.',
  'key-changed': 'This person’s Evani key changed since you agreed (a new PC or a reinstall, or someone else). Check the key with them before you agree again.',
  'wording-changed': 'The consent wording changed since you agreed. Read it again.'
}
