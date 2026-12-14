// Evani.Collaborate roles (owner's request, 2026-10-26): set by the person who starts the workspace.
//
//   Owner        everything, plus managing roles and inviting people (the workspace's host PC)
//   Decider      votes on key decisions, works in the shared folder, chats
//   Contributor  works in the shared folder and chats, can propose a key decision, has no vote
//   Viewer       reads only
//
// Checked on the host's PC for every request (governance.ts, node.ts), not only in the tab, and again
// by every peer when an event arrives. Pure. tests/collabGovernance.test.mjs.

export type CollabRole = 'owner' | 'decider' | 'contributor' | 'viewer'
export const ROLES: readonly CollabRole[] = ['owner', 'decider', 'contributor', 'viewer']
export const isRole = (v: unknown): v is CollabRole => typeof v === 'string' && (ROLES as readonly string[]).includes(v)

export type CollabAction =
  | 'read' // see shared files, the group chat, the goal and decisions
  | 'chat' // post in the group chat
  | 'write' // take a write lease and change shared files (through an agent or a restore)
  | 'propose' // propose a key decision or draft the goal
  | 'vote' // agree or decline a key decision, agree the goal
  | 'manage-roles' // change someone's role
  | 'invite' // make invite codes
  | 'publish' // press Publish after the group approved a publish decision
  | 'link-repo' // link the workspace to a git repo, start from it, pull from it

const TABLE: Record<CollabRole, readonly CollabAction[]> = {
  owner: ['read', 'chat', 'write', 'propose', 'vote', 'manage-roles', 'invite', 'publish', 'link-repo'],
  decider: ['read', 'chat', 'write', 'propose', 'vote'],
  contributor: ['read', 'chat', 'write', 'propose'],
  viewer: ['read']
}

export const can = (role: CollabRole | null | undefined, action: CollabAction): boolean => !!role && TABLE[role].includes(action)
export const isVoter = (role: CollabRole | null | undefined): boolean => can(role, 'vote')

export const ROLE_LABEL: Record<CollabRole, string> = { owner: 'Owner', decider: 'Decider', contributor: 'Contributor', viewer: 'Viewer' }
export const ROLE_HELP: Record<CollabRole, string> = {
  owner: 'Everything, plus roles, invites and publishing.',
  decider: 'Votes on key decisions and works in the shared folder.',
  contributor: 'Works in the shared folder and chats; can propose, can’t vote.',
  viewer: 'Reads only.'
}

export type DecisionRule = 'all' | 'majority'
export const isRule = (v: unknown): v is DecisionRule => v === 'all' || v === 'majority'
export const RULE_LABEL: Record<DecisionRule, string> = { all: 'every Decider must agree', majority: 'more than half of the Deciders must agree' }
