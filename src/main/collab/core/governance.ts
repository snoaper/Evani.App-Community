// Evani.Collaborate's workspace log: who is in it, their roles, the agreed goal and the key decisions
// (design §6a, owner's requests of 2026-10-25 and 2026-10-26).
//
// The workspace is an ordered list of signed events. The host (the PC that started the workspace)
// puts them in order: a peer sends its request to the host, the host checks it here (roles are
// enforced on the host, not only in the tab), numbers it and sends it to everyone, and every peer
// checks it here again before applying it. So every PC replays the same events to the same state.
//
//   Goal     agreed by every voter (Owner and Deciders) before work starts; editing the draft before
//            then resets the agreements. After that, a change is a key decision.
//   Key decisions  goal changes, adding or removing people, the voting rule and publishing a version.
//            Proposed by anyone who can propose (an agent's proposal is only a draft: it never counts as
//            its owner's yes), decided by the voters at the time it was proposed, by the workspace's rule:
//            "all" (default: every voter's yes; one no declines it) or "majority" (more than half).
//            An offline voter is waited for: no timeout ever counts as yes.
//
// Pure: no Electron, files or network; the time comes with each event. tests/collabGovernance.test.mjs.

import { can, isRole, isRule, isVoter, type CollabRole, type DecisionRule } from './roles'
import { canonical, isPublicKey, sha256Hex } from './identity'
import { checkRepoUrl, checkBranch } from './repoUrl'

export interface Member {
  key: string
  name: string
  account: string
  role: CollabRole
  addedAt: number
  addedBy: string
}

export interface Signature {
  key: string
  at: number
}

export interface GoalVersion {
  v: number
  text: string
  doneWhen: string[]
  hash: string
  at: number
  agreedBy: Signature[]
  decisionId?: string
}

export interface GoalDraft {
  text: string
  doneWhen: string[]
  hash: string
  by: string
  at: number
  agreements: Signature[]
}

export type DecisionKind = 'goal' | 'add-member' | 'remove-member' | 'set-rule' | 'publish'
export const DECISION_KINDS: readonly DecisionKind[] = ['goal', 'add-member', 'remove-member', 'set-rule', 'publish']

export type DecisionPayload =
  | { text: string; doneWhen: string[] } // goal
  | { key: string; name: string; account: string; role: CollabRole } // add-member
  | { key: string } // remove-member
  | { rule: DecisionRule } // set-rule
  | { tag: string; note: string; publisher?: string } // publish (publisher: who presses Publish; none = the Owner)

export type DecisionState = 'open' | 'passed' | 'declined' | 'withdrawn' | 'void'

export interface Decision {
  id: string
  kind: DecisionKind
  payload: DecisionPayload
  proposedBy: string
  agent?: string // proposed by this person's agent (a draft: no yes is counted for them)
  at: number
  voters: string[] // the voters when it was proposed
  rule: DecisionRule
  votes: Record<string, { yes: boolean; at: number }>
  state: DecisionState
  closedAt?: number
  used?: boolean // a publish decision that was published
}

export interface RepoLink {
  url: string
  branch: string
  linkedBy: string
  at: number
}

export interface PublishRecord {
  tag: string
  commit: string
  by: string
  at: number
  decisionId: string
}

export interface JoinRequest {
  name: string
  account: string
  role: CollabRole
  at: number
  decisionId: string
}

export interface WorkspaceState {
  id: string
  name: string
  host: string
  createdAt: number
  rule: DecisionRule
  members: Record<string, Member>
  goal: GoalVersion | null
  goalHistory: GoalVersion[]
  draft: GoalDraft | null
  decisions: Decision[]
  joinRequests: Record<string, JoinRequest>
  repo: RepoLink | null
  publishes: PublishRecord[]
  seq: number
}

export type GovOp =
  | { op: 'create'; id: string; name: string; rule: DecisionRule; me: { name: string; account: string } }
  | { op: 'draft-goal'; text: string; doneWhen: string[] }
  | { op: 'agree-goal'; hash: string }
  | { op: 'propose'; id: string; kind: Exclude<DecisionKind, 'add-member'>; payload: DecisionPayload; agent?: string }
  | { op: 'vote'; id: string; yes: boolean }
  | { op: 'withdraw'; id: string }
  | { op: 'set-role'; key: string; role: CollabRole }
  | { op: 'join-request'; key: string; name: string; account: string; role: CollabRole; decisionId: string }
  | { op: 'link-repo'; url: string; branch: string }
  | { op: 'published'; decisionId: string; tag: string; commit: string }
  | { op: 'leave' }

export type GovEffect =
  | { kind: 'member-added'; key: string }
  | { kind: 'member-removed'; key: string }
  | { kind: 'role-changed'; key: string; role: CollabRole }
  | { kind: 'goal-changed'; v: number }
  | { kind: 'decision-closed'; id: string; state: DecisionState }
  | { kind: 'join-declined'; key: string }
  | { kind: 'repo-linked' }

export type GovResult = { ok: true; state: WorkspaceState; effects: GovEffect[] } | { ok: false; why: string }

export const LIMITS = { name: 80, goal: 2000, doneWhen: 12, doneWhenItem: 300, note: 500, decisions: 500 }

// ---- Small checks ----

const cleanText = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const s = v.replace(/\r\n?/g, '\n').trim()
  return s && s.length <= max ? s : null
}
const cleanList = (v: unknown): string[] | null => {
  if (!Array.isArray(v) || v.length > LIMITS.doneWhen) return null
  const out: string[] = []
  for (const x of v) {
    const s = cleanText(x, LIMITS.doneWhenItem)
    if (!s) return null
    out.push(s)
  }
  return out
}
const ID_RE = /^[a-z0-9-]{6,64}$/
export const TAG_RE = /^v\d{1,6}(\.\d{1,6}){0,2}$/

export const goalHash = (text: string, doneWhen: readonly string[]): string => sha256Hex(canonical({ text, doneWhen }))

export const votersOf = (s: WorkspaceState): string[] =>
  Object.values(s.members)
    .filter((m) => isVoter(m.role))
    .map((m) => m.key)
    .sort()

export const roleOf = (s: WorkspaceState | null, key: string): CollabRole | null => s?.members[key]?.role ?? null

// Who still has to agree the draft goal before the workspace opens.
export const draftWaitingFor = (s: WorkspaceState): string[] => (s.draft ? votersOf(s).filter((k) => !s.draft!.agreements.some((a) => a.key === k)) : [])

// Where a decision stands: how many yes and no, and who hasn't answered.
export function tally(d: Decision): { yes: number; no: number; waiting: string[]; needed: number } {
  const yes = d.voters.filter((k) => d.votes[k]?.yes === true).length
  const no = d.voters.filter((k) => d.votes[k]?.yes === false).length
  const n = d.voters.length
  return { yes, no, waiting: d.voters.filter((k) => !d.votes[k]), needed: d.rule === 'all' ? n : Math.floor(n / 2) + 1 }
}

function outcome(d: Decision): DecisionState {
  const n = d.voters.length
  if (!n) return 'void'
  const { yes, no } = tally(d)
  if (d.rule === 'all') return yes === n ? 'passed' : no > 0 ? 'declined' : 'open'
  return yes * 2 > n ? 'passed' : no * 2 >= n ? 'declined' : 'open'
}

// ---- The reducer ----

export function applyOp(prev: WorkspaceState | null, author: string, op: GovOp, at: number): GovResult {
  if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') return { ok: false, why: 'Not a workspace event.' }
  if (!isPublicKey(author)) return { ok: false, why: 'Unknown author.' }
  if (!Number.isFinite(at)) return { ok: false, why: 'No time.' }
  if (op.op === 'create') return create(prev, author, op, at)
  if (!prev) return { ok: false, why: 'There is no workspace yet.' }
  const s: WorkspaceState = structuredClone(prev)
  const me = s.members[author]
  if (!me) return { ok: false, why: 'Only people in this workspace can do that.' }
  const effects: GovEffect[] = []
  const fail = (why: string): GovResult => ({ ok: false, why })

  switch (op.op) {
    case 'draft-goal': {
      if (!can(me.role, 'propose')) return fail('Your role can’t draft the goal.')
      if (s.goal) return fail('The goal is already agreed. Propose a change instead (a key decision).')
      const text = cleanText(op.text, LIMITS.goal)
      const doneWhen = cleanList(op.doneWhen)
      if (!text || !doneWhen) return fail('The goal needs a short text and at most 12 "done when" points.')
      const hash = goalHash(text, doneWhen)
      // Editing the text resets everyone's agreement; the person who drafted it agrees if they can vote.
      s.draft = { text, doneWhen, hash, by: author, at, agreements: isVoter(me.role) ? [{ key: author, at }] : [] }
      finishDraft(s, at, effects)
      break
    }
    case 'agree-goal': {
      if (!isVoter(me.role)) return fail('Only the Owner and Deciders agree the goal.')
      if (!s.draft) return fail(s.goal ? 'The goal is already agreed.' : 'There is no goal to agree yet.')
      if (op.hash !== s.draft.hash) return fail('The goal changed since you read it. Read it again.')
      if (!s.draft.agreements.some((a) => a.key === author)) s.draft.agreements.push({ key: author, at })
      finishDraft(s, at, effects)
      break
    }
    case 'propose': {
      if (!can(me.role, 'propose')) return fail('Your role can’t propose key decisions.')
      if (typeof op.id !== 'string' || !ID_RE.test(op.id) || s.decisions.some((d) => d.id === op.id)) return fail('That decision id is not usable.')
      if (s.decisions.length >= LIMITS.decisions) return fail('Too many decisions in this workspace.')
      const agent = op.agent === undefined ? undefined : cleanText(op.agent, LIMITS.name)
      if (op.agent !== undefined && !agent) return fail('The agent’s name is not usable.')
      const payload = checkPayload(s, op.kind, op.payload)
      if (typeof payload === 'string') return fail(payload)
      if ((op.kind === 'goal' || op.kind === 'set-rule' || op.kind === 'publish') && s.decisions.some((d) => d.state === 'open' && d.kind === op.kind))
        return fail(`A ${op.kind === 'goal' ? 'goal change' : op.kind === 'publish' ? 'publish' : 'voting rule'} decision is already open. Decide that one first.`)
      if (op.kind === 'remove-member' && s.decisions.some((d) => d.state === 'open' && d.kind === 'remove-member' && (d.payload as { key: string }).key === (payload as { key: string }).key))
        return fail('Removing that person is already proposed.')
      // The person being removed doesn't vote on their own removal.
      const subject = op.kind === 'remove-member' ? (payload as { key: string }).key : null
      const d: Decision = { id: op.id, kind: op.kind, payload, proposedBy: author, at, voters: votersOf(s).filter((k) => k !== subject), rule: s.rule, votes: {}, state: 'open', ...(agent ? { agent } : {}) }
      // A person who proposes agrees with it; an agent's proposal is a draft that counts for no one.
      if (!agent && d.voters.includes(author)) d.votes[author] = { yes: true, at }
      s.decisions.push(d)
      settle(s, d, at, effects)
      break
    }
    case 'vote': {
      const d = s.decisions.find((x) => x.id === op.id)
      if (!d) return fail('There is no such decision.')
      if (d.state !== 'open') return fail('That decision is already closed.')
      if (!d.voters.includes(author)) return fail(isVoter(me.role) ? 'You weren’t a voter when this was proposed.' : 'Your role has no vote.')
      if (d.votes[author]) return fail('You already answered this one.')
      if (typeof op.yes !== 'boolean') return fail('Yes or no.')
      d.votes[author] = { yes: op.yes, at }
      settle(s, d, at, effects)
      break
    }
    case 'withdraw': {
      const d = s.decisions.find((x) => x.id === op.id)
      if (!d || d.state !== 'open') return fail('There is no open decision with that id.')
      if (d.proposedBy !== author && author !== s.host) return fail('Only the person who proposed it (or the Owner) can withdraw it.')
      if (d.kind === 'add-member' && author !== s.host) return fail('Only the Owner can withdraw this.')
      d.state = 'withdrawn'
      d.closedAt = at
      if (d.kind === 'add-member') {
        const key = (d.payload as { key: string }).key
        delete s.joinRequests[key]
        effects.push({ kind: 'join-declined', key })
      }
      effects.push({ kind: 'decision-closed', id: d.id, state: d.state })
      break
    }
    case 'set-role': {
      if (!can(me.role, 'manage-roles')) return fail('Only the Owner changes roles.')
      const m = s.members[op.key]
      if (!m) return fail('That person isn’t in this workspace.')
      if (op.key === s.host) return fail('The Owner stays the Owner in this version.')
      if (!isRole(op.role) || op.role === 'owner') return fail('Pick Decider, Contributor or Viewer.')
      if (m.role !== op.role) {
        m.role = op.role
        effects.push({ kind: 'role-changed', key: op.key, role: op.role })
      }
      break
    }
    case 'join-request': {
      if (author !== s.host) return fail('Only the Owner’s PC lets people join.')
      if (!isPublicKey(op.key) || s.members[op.key] || s.joinRequests[op.key]) return fail('That person is already in or waiting.')
      if (!isRole(op.role) || op.role === 'owner') return fail('Pick Decider, Contributor or Viewer.')
      const name = cleanText(op.name, LIMITS.name)
      const account = cleanText(op.account, LIMITS.name) ?? ''
      if (!name || typeof op.decisionId !== 'string' || !ID_RE.test(op.decisionId) || s.decisions.some((d) => d.id === op.decisionId)) return fail('That join request is not usable.')
      s.joinRequests[op.key] = { name, account, role: op.role, at, decisionId: op.decisionId }
      const d: Decision = {
        id: op.decisionId,
        kind: 'add-member',
        payload: { key: op.key, name, account, role: op.role },
        proposedBy: author,
        at,
        voters: votersOf(s),
        rule: s.rule,
        votes: { [author]: { yes: true, at } }, // the Owner made the invite
        state: 'open'
      }
      s.decisions.push(d)
      settle(s, d, at, effects)
      break
    }
    case 'link-repo': {
      if (!can(me.role, 'link-repo')) return fail('Only the Owner links a repo.')
      const url = checkRepoUrl(op.url)
      if (!url.ok) return fail(url.why)
      const branch = checkBranch(op.branch)
      if (!branch) return fail('That branch name is not usable.')
      s.repo = { url: url.url, branch, linkedBy: author, at }
      effects.push({ kind: 'repo-linked' })
      break
    }
    case 'published': {
      const d = s.decisions.find((x) => x.id === op.decisionId)
      if (!d || d.kind !== 'publish' || d.state !== 'passed' || d.used) return fail('Publishing needs a publish decision the group approved, not used yet.')
      // The Owner, or the person the group named in the decision (stage 2: someone other than the
      // host publishes with their own git sign-in). Checked here: on the host, and again on every PC.
      const named = (d.payload as { publisher?: string }).publisher
      if (!can(me.role, 'publish') && !(named === author && can(me.role, 'write'))) return fail(named ? 'The group named someone else to publish this version.' : 'Your role can’t publish.')
      if ((d.payload as { tag: string }).tag !== op.tag) return fail('That isn’t the version the group approved.')
      if (typeof op.commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(op.commit)) return fail('No commit.')
      d.used = true
      s.publishes.push({ tag: op.tag, commit: op.commit, by: author, at, decisionId: d.id })
      break
    }
    case 'leave': {
      if (author === s.host) return fail('The Owner can’t leave their own workspace in this version.')
      removeMember(s, author, at, effects)
      break
    }
    default:
      return fail('Unknown workspace event.')
  }
  return { ok: true, state: s, effects }
}

function create(prev: WorkspaceState | null, author: string, op: Extract<GovOp, { op: 'create' }>, at: number): GovResult {
  if (prev) return { ok: false, why: 'This workspace already exists.' }
  const name = cleanText(op.name, LIMITS.name)
  const myName = cleanText(op.me?.name, LIMITS.name)
  if (!name || !myName || typeof op.id !== 'string' || !ID_RE.test(op.id)) return { ok: false, why: 'The workspace needs a name.' }
  if (!isRule(op.rule)) return { ok: false, why: 'Pick how key decisions are made.' }
  const account = cleanText(op.me?.account, LIMITS.name) ?? ''
  const state: WorkspaceState = {
    id: op.id,
    name,
    host: author,
    createdAt: at,
    rule: op.rule,
    members: { [author]: { key: author, name: myName, account, role: 'owner', addedAt: at, addedBy: author } },
    goal: null,
    goalHistory: [],
    draft: null,
    decisions: [],
    joinRequests: {},
    repo: null,
    publishes: [],
    seq: 0
  }
  return { ok: true, state, effects: [{ kind: 'member-added', key: author }] }
}

function checkPayload(s: WorkspaceState, kind: unknown, p: any): DecisionPayload | string {
  switch (kind) {
    case 'goal': {
      if (!s.goal) return 'The first goal is agreed with "I agree", not a decision.'
      const text = cleanText(p?.text, LIMITS.goal)
      const doneWhen = cleanList(p?.doneWhen)
      if (!text || !doneWhen) return 'The goal needs a short text and at most 12 "done when" points.'
      if (goalHash(text, doneWhen) === s.goal.hash) return 'That is the goal already.'
      return { text, doneWhen }
    }
    case 'remove-member': {
      if (typeof p?.key !== 'string' || !s.members[p.key]) return 'That person isn’t in this workspace.'
      if (p.key === s.host) return 'The Owner can’t be removed in this version.'
      return { key: p.key }
    }
    case 'set-rule': {
      if (!isRule(p?.rule)) return 'Pick "all" or "majority".'
      if (p.rule === s.rule) return 'That is the rule already.'
      return { rule: p.rule }
    }
    case 'publish': {
      if (!s.repo) return 'Link a repo first.'
      if (typeof p?.tag !== 'string' || !TAG_RE.test(p.tag)) return 'A version looks like v1, v2 or v1.2.'
      if (s.publishes.some((x) => x.tag === p.tag) || s.decisions.some((d) => d.kind === 'publish' && d.state === 'passed' && !d.used && (d.payload as { tag: string }).tag === p.tag))
        return 'That version was used already.'
      const note = typeof p?.note === 'string' ? p.note.trim().slice(0, LIMITS.note) : ''
      if (p?.publisher === undefined || p.publisher === null || p.publisher === '') return { tag: p.tag, note }
      const who = typeof p.publisher === 'string' ? s.members[p.publisher] : undefined
      if (!who) return 'The person to publish isn’t in this workspace.'
      if (!can(who.role, 'write')) return 'A Viewer can’t publish.'
      return { tag: p.tag, note, ...(who.role === 'owner' ? {} : { publisher: who.key }) }
    }
    case 'add-member':
      return 'People join with an invite code from the Owner.'
    default:
      return 'Unknown kind of decision.'
  }
}

// The draft goal becomes v1 once every current voter has agreed it.
function finishDraft(s: WorkspaceState, at: number, effects: GovEffect[]): void {
  if (!s.draft || s.goal) return
  const voters = votersOf(s)
  if (!voters.length || voters.some((k) => !s.draft!.agreements.some((a) => a.key === k))) return
  const d = s.draft
  s.goal = { v: 1, text: d.text, doneWhen: d.doneWhen, hash: d.hash, at, agreedBy: d.agreements.filter((a) => voters.includes(a.key)) }
  s.draft = null
  effects.push({ kind: 'goal-changed', v: 1 })
}

// A decision whose answers are in: close it and do what it says.
function settle(s: WorkspaceState, d: Decision, at: number, effects: GovEffect[]): void {
  const next = outcome(d)
  if (next === 'open') return
  d.state = next
  d.closedAt = at
  effects.push({ kind: 'decision-closed', id: d.id, state: next })
  if (next === 'passed') {
    if (d.kind === 'goal' && s.goal) {
      const p = d.payload as { text: string; doneWhen: string[] }
      s.goalHistory.push(s.goal)
      s.goal = { v: s.goal.v + 1, text: p.text, doneWhen: p.doneWhen, hash: goalHash(p.text, p.doneWhen), at, agreedBy: d.voters.filter((k) => d.votes[k]?.yes).map((k) => ({ key: k, at: d.votes[k].at })), decisionId: d.id }
      effects.push({ kind: 'goal-changed', v: s.goal.v })
    } else if (d.kind === 'add-member') {
      const p = d.payload as { key: string; name: string; account: string; role: CollabRole }
      s.members[p.key] = { key: p.key, name: p.name, account: p.account, role: p.role, addedAt: at, addedBy: d.proposedBy }
      delete s.joinRequests[p.key]
      effects.push({ kind: 'member-added', key: p.key })
      finishDraft(s, at, effects)
    } else if (d.kind === 'remove-member') {
      removeMember(s, (d.payload as { key: string }).key, at, effects)
    } else if (d.kind === 'set-rule') {
      s.rule = (d.payload as { rule: DecisionRule }).rule
    }
  } else if (d.kind === 'add-member') {
    const key = (d.payload as { key: string }).key
    delete s.joinRequests[key]
    effects.push({ kind: 'join-declined', key })
  }
}

// Someone leaves or is removed: they stop voting on what is still open, and anything that was only
// waiting for them is settled again.
function removeMember(s: WorkspaceState, key: string, at: number, effects: GovEffect[]): void {
  if (!s.members[key]) return
  delete s.members[key]
  effects.push({ kind: 'member-removed', key })
  for (const d of s.decisions) {
    if (d.state !== 'open') continue
    if (d.kind === 'remove-member' && (d.payload as { key: string }).key === key) {
      d.state = 'void'
      d.closedAt = at
      effects.push({ kind: 'decision-closed', id: d.id, state: 'void' })
      continue
    }
    if (!d.voters.includes(key)) continue
    d.voters = d.voters.filter((k) => k !== key)
    delete d.votes[key]
    settle(s, d, at, effects)
  }
  if (s.draft) {
    s.draft.agreements = s.draft.agreements.filter((a) => a.key !== key)
    finishDraft(s, at, effects)
  }
}

// ---- Words for people ----

export function decisionTitle(d: Decision, nameOf: (key: string) => string): string {
  switch (d.kind) {
    case 'goal':
      return `Change the goal to: “${(d.payload as { text: string }).text}”`
    case 'add-member': {
      const p = d.payload as { name: string; role: CollabRole }
      return `Let ${p.name} join as ${p.role === 'decider' ? 'a Decider' : p.role === 'viewer' ? 'a Viewer' : 'a Contributor'}`
    }
    case 'remove-member':
      return `Remove ${nameOf((d.payload as { key: string }).key)} from the workspace`
    case 'set-rule':
      return (d.payload as { rule: DecisionRule }).rule === 'majority' ? 'Decide key decisions by majority from now on' : 'Every Decider must agree key decisions from now on'
    case 'publish': {
      const p = d.payload as { tag: string; note: string; publisher?: string }
      return `Publish version ${p.tag} to the repo${p.note ? `: ${p.note}` : ''}${p.publisher ? ` (${nameOf(p.publisher)} presses Publish)` : ''}`
    }
  }
}
