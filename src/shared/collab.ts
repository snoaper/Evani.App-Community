// Evani.Collaborate (Labs): what the tab shows, shared by the main side (src/main/collab/) and the tab
// (src/renderer/src/components/CollaboratePanel.tsx). Plain data, no code paths.
// docs/collaboration/evani-collaborate-design.md.

import { formatBytes } from './byteSize'

export const COLLAB_TAB_ID = 'collab'

// Settings › Tabs › Labs: early features that stay off the tab bar (and their agent tools closed)
// until someone switches them on. Only Evani.Collaborate for now.
export interface LabsSettings {
  labsTabs?: string[]
}
export const LABS_TABS: readonly { id: string; name: string; description: string }[] = [
  {
    id: COLLAB_TAB_ID,
    name: 'Evani.Collaborate',
    description: 'Work on one project with other Evani users, PC to PC with no cloud copy: a shared folder, a private one, a group chat and your own private chat. Part of Evani Plus. Early test.'
  }
]
export const isLabsTab = (id: string): boolean => LABS_TABS.some((t) => t.id === id)
export const labsOn = (settings: LabsSettings | null | undefined, id: string): boolean => Array.isArray(settings?.labsTabs) && settings!.labsTabs!.includes(id)
export const labsOff = (settings: LabsSettings | null | undefined): string[] => LABS_TABS.filter((t) => !labsOn(settings, t.id)).map((t) => t.id)
export function withLabsTab(list: readonly string[] | undefined, id: string, on: boolean): string[] | undefined {
  const next = (list ?? []).filter((x) => x !== id && isLabsTab(x))
  if (on && isLabsTab(id)) next.push(id)
  return next.length ? next : undefined
}

export type CollabRoleName = 'owner' | 'decider' | 'contributor' | 'viewer'
export type ConsentNeedName = 'ok' | 'new' | 'key-changed' | 'wording-changed'
// How a link runs: on this PC, directly over the internet, or through Evani's relay.
export type CollabLinkPath = 'local' | 'direct' | 'relay' | 'unknown'

// The connection itself (stage 2: iroh in a helper process; stage 1's on-this-PC one for tests).
export interface CollabConnectionView {
  transport: 'loopback' | 'iroh'
  state: 'starting' | 'ready' | 'failed' | 'stopped' | 'off'
  relay: 'connected' | 'unreachable' | 'off'
  why?: string
}

export interface CollabMemberView {
  key: string
  name: string
  account: string
  role: CollabRoleName
  fingerprint: string
  online: boolean
  me: boolean
  host: boolean
  consent: ConsentNeedName
  active: boolean // receiving and sending shared work (both sides agreed)
  lastSeen?: number // when this PC last heard from them (offline people)
  path?: CollabLinkPath // how their link to the host runs
  paused?: boolean // they have paused their link
}

export interface CollabDecisionView {
  id: string
  kind: 'goal' | 'add-member' | 'remove-member' | 'set-rule' | 'publish'
  title: string
  proposedBy: string
  byAgent?: string
  at: number
  state: 'open' | 'passed' | 'declined' | 'withdrawn' | 'void'
  rule: 'all' | 'majority'
  votes: { key: string; name: string; yes: boolean }[]
  waitingFor: string[]
  needed: number
  canVote: boolean
  canWithdraw: boolean
  used?: boolean
  publisher?: string // publish: the person the group named to press Publish (none: the Owner)
  canPublish?: boolean // publish: passed, not used, and this PC's person may press Publish
}

export interface CollabLeaseView {
  holder: string // "Sam's agent builder"
  peer: string
  agent: string
  fence: number
  expiresAt: number
  ttlMs: number
  readRev: number
  mine: boolean
}

export interface CollabFileView {
  path: string
  rev: number
  applied: number
  size: number
  local: 'applied' | 'waiting' | 'rejected' | 'blocked'
  lease: CollabLeaseView | null
  outside?: boolean // changed in the folder outside Evani
}

export interface CollabRevisionView {
  rev: number
  at: number
  author: string
  agent: string
  fence: number
  size: number
  deleted?: boolean
  pinned?: boolean
  restoredFrom?: number
  source?: string
  local?: string
  hasContent: boolean
}

export interface CollabFinding {
  level: 'ok' | 'review' | 'block'
  label: string
}

export interface CollabQuarantineView {
  id: string
  path: string
  rev: number
  from: string
  agent: string
  at: number
  size: number
  verdict: 'clean' | 'review' | 'blocked'
  findings: CollabFinding[]
  state: 'waiting' | 'accepted' | 'auto' | 'rejected' | 'blocked' | 'superseded' | 'consent'
  source: 'peer' | 'repo'
}

// Files on a group chat message (src/main/collab/share/attachments.ts holds them; docs/collaboration/evani-collaborate-design.md).
export const COLLAB_ATTACH = {
  maxBytes: 40 * 1024 * 1024, // one file (the owner's choice, 2026-11-03)
  perMessage: 20, // the same as other Evani chats (attachRule.ts MAX_REFERENCES)
  previewBytes: 20 * 1024 * 1024 // a bigger picture is a chip you open, not a preview in the chat
}
export const attachTooLarge = (name: string, size: number): string => `“${name}” is ${formatBytes(size)}. The limit is ${Math.round(COLLAB_ATTACH.maxBytes / 1024 / 1024)} MB a file, so nothing was sent.`

export interface CollabAttachmentView {
  hash: string
  stem: string // the name without its ending (this part shortens with "…")
  ext: string // its real ending, always in sight
  name: string
  size: number
  type: string // what it really is, in plain words
  image: boolean // the bytes on this PC are a picture that can be shown here (never SVG)
  // ready: on this PC and checked. receiving/waiting: on its way. checking: the virus check. failed/gone/blocked: why says.
  state: 'ready' | 'receiving' | 'waiting' | 'checking' | 'failed' | 'gone' | 'blocked'
  percent?: number
  why?: string
  warn?: string // why opening it needs a yes first
  retry?: boolean
}

export interface CollabRoomView {
  id: string
  seq: number
  at: number
  author: string
  kind: 'person' | 'agent' | 'system'
  agent?: string
  text: string
  mine: boolean
  held: boolean
  flags: string[]
  attachments?: CollabAttachmentView[]
}

export interface CollabPrivateView {
  id: string
  at: number
  from: 'owner' | 'agent'
  agent?: string
  text: string
}

export interface CollabConsentView {
  key: string
  name: string
  account: string
  fingerprint: string
  need: Exclude<ConsentNeedName, 'ok'>
  note: string
  wording: { title: string; shared: string; never: string; agents: string; warning: string; tick: string; footnote: string }
}

// The link's pause (one person's pause and resume; see src/main/collab/core/relink.ts).
export interface CollabLinkView {
  paused: boolean // nothing crosses for this PC now
  pausedByMe: boolean
  by: { key: string; name: string; at: number; me: boolean }[] // whose pause holds this PC's link
  waitingFor: string[] // this person resumed; these people's pauses still hold it
  canPause: boolean
  canResume: boolean // only ever this person's own pause
  checking: boolean // comparing the shared folder after a pause
  owed: boolean // a comparison is still to run when the link is back
}

// The last comparison after a relink, for the tab to say plainly.
export interface CollabRelinkView {
  at: number
  checked: number
  sent: number
  received: number
  deleted: number
  renamed: number
  conflicts: number
  kept: { path: string; why: string }[] // stays on this PC only, and why
  waiting: string[] // waits for a review here
  waitingThere: string[] // waits for a review on the host's PC
  differs: string[] // still not the same (normally empty)
  identical: boolean | null // null: couldn't be checked (an older version on the other side)
  with?: string
}

// A file both sides changed during a pause. Both versions are kept; this is what the person is told.
export interface CollabConflictView {
  id: string
  path: string
  kind: 'both-edited' | 'edited-here-deleted-there' | 'deleted-here-edited-there'
  copy?: string
  other: string
  at: number
  text: string
}

export interface CollabWorkspaceView {
  id: string
  name: string
  amHost: boolean
  hostName: string
  online: boolean // this PC can reach the host (always true on the host)
  hostPath: CollabLinkPath | null // how this PC's link to the host runs (members)
  reconnect: { attempt: number; nextAt: number; why?: string } | null // the host is unreachable: trying again
  hostLastSeen?: number
  myRole: CollabRoleName | null
  rule: 'all' | 'majority'
  status: 'active' | 'waiting' | 'removed' | 'declined' | 'left'
  removedSure?: boolean // status 'removed': certain (older versions also wrote it when someone left by themselves)
  open: boolean // consent and goal done: work can happen
  link: CollabLinkView
  relink: CollabRelinkView | null
  conflicts: CollabConflictView[]
  members: CollabMemberView[]
  joinRequests: { key: string; name: string; account: string; fingerprint: string; role: CollabRoleName; decisionId: string }[]
  consents: CollabConsentView[] // people still to agree to work with (the gate)
  goal: { v: number; text: string; doneWhen: string[]; agreedBy: string[]; at: number } | null
  draft: { text: string; doneWhen: string[]; hash: string; by: string; agreedBy: string[]; waitingFor: string[]; iAgreed: boolean } | null
  decisions: CollabDecisionView[]
  files: CollabFileView[]
  quarantine: CollabQuarantineView[]
  room: CollabRoomView[]
  sending?: { name: string; percent: number }[] // files on their way to the host (nothing is posted until all have arrived)
  invites: { code: string; expiresAt: number; role: CollabRoleName }[]
  repo: {
    url: string
    branch: string
    ready: boolean
    lastPublish: { tag: string; at: number; by?: string } | null
    // A pull waiting for people: files to review, and files that changed both here and in the repo
    // and couldn't be merged by themselves (each needs "keep ours" or "take the repo's").
    pendingPull: { kind: 'start' | 'pull'; files: number; waiting: number; merged: number; conflicts: { path: string; choice: 'ours' | 'theirs' | null; why: string }[] } | null
  } | null
  can: { write: boolean; chat: boolean; propose: boolean; vote: boolean; manageRoles: boolean; invite: boolean; publish: boolean; linkRepo: boolean }
  log: { at: number; ok: boolean; text: string }[]
  sharedBytes: number
}

export interface CollabView {
  projectId: string
  labs: boolean
  premium: boolean // Evani Plus on this PC: without it, the locked screen and nothing started
  me: { key: string; fingerprint: string; fingerprintFull: string; name: string; account: string }
  transport: 'loopback' | 'iroh'
  connection: CollabConnectionView
  workspace: CollabWorkspaceView | null
  privateChat: CollabPrivateView[]
  privateFolder: { exists: boolean; files: { path: string; size: number }[] }
  sharedFolder: { files: number; bytes: number; links: string[] }
  notes: string[]
}

// Every action the tab can ask for (one call: collabAct).
export type CollabAction =
  | { kind: 'create'; name: string; rule: 'all' | 'majority' }
  | { kind: 'invite'; role: Exclude<CollabRoleName, 'owner'> }
  | { kind: 'join'; code: string }
  | { kind: 'consent'; key: string }
  | { kind: 'draft-goal'; text: string; doneWhen: string[] }
  | { kind: 'agree-goal'; hash: string }
  | { kind: 'propose'; decision: 'goal'; text: string; doneWhen: string[] }
  | { kind: 'propose'; decision: 'remove-member'; key: string }
  | { kind: 'propose'; decision: 'set-rule'; rule: 'all' | 'majority' }
  | { kind: 'propose'; decision: 'publish'; tag: string; note: string; publisher?: string }
  | { kind: 'vote'; id: string; yes: boolean }
  | { kind: 'withdraw'; id: string }
  | { kind: 'set-role'; key: string; role: Exclude<CollabRoleName, 'owner'> }
  | { kind: 'revoke'; key: string }
  | { kind: 'accept'; id: string }
  | { kind: 'reject'; id: string }
  | { kind: 'say'; text: string; files?: { path: string }[]; pasted?: { name: string; data: string }[] }
  | { kind: 'attachment-retry'; hash: string }
  | { kind: 'release-message'; id: string }
  | { kind: 'private-say'; text: string }
  | { kind: 'please-finish'; path: string }
  | { kind: 'restore'; path: string; rev: number }
  | { kind: 'pin'; path: string; rev: number; on: boolean }
  | { kind: 'link-repo'; url: string; branch: string }
  | { kind: 'start-from-repo' }
  | { kind: 'pull' }
  | { kind: 'accept-pull' }
  | { kind: 'resolve'; path: string; choice: 'ours' | 'theirs' }
  | { kind: 'publish'; id: string }
  | { kind: 'leave' }
  | { kind: 'pause-link' }
  | { kind: 'resume-link' }
  | { kind: 'rejoin'; code: string }
  | { kind: 'conflict-sorted'; id: string }
  | { kind: 'relink-seen' }

// Opening, saving and showing a file on a group chat message (each needs a person's click).
export type CollabAttachmentResult = { ok: true } | { ok: false; why: string; needsConfirm?: boolean; canceled?: boolean }
export type CollabPreviewResult = { ok: true; mediaType: string; data: string } | { ok: false; why: string }

export type CollabActResult = { ok: true; message?: string; code?: string; view?: CollabView } | { ok: false; why: string; view?: CollabView }
