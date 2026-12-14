// Ladder with Links: the stage rules, in one place. Every item climbs its own
// ladder (Draft, Listed, Trusted, Featured), branches declare one parent with a
// kind ("style of", "variant of"), and biomes that list an item under "uses"
// link to it. The server computes the stage when an item is read (stages are
// never stored, so a rule change applies everywhere at once). No Node imports:
// the site's kinds.js and the app's bundle use it too.

import { kindWithA, type ItemKind } from './catalog.ts'

// ---- The constants (change them here only) ----

export const LADDER = {
  trustedMinBiomes: 5, // distinct listed playgrounds that list it under "uses"...
  trustedMinOwners: 3, // ...made by at least this many different people (not the item's author)
  trustedMinAgeDays: 30, // and the item is at least this old
  quietDays: 365, // no update, "stable" mark or new user for this long: "needs a check-up"
  graceDays: 90, // and this much longer: it drops one stage until one of those happens
  usedInTop: 5, // playgrounds shown on the item page
  childrenTop: 3 // branches of each kind shown on the parent's page before "see all"
} as const

const DAY_MS = 24 * 60 * 60 * 1000

// ---- Stages ----

export type Stage = 'draft' | 'listed' | 'trusted' | 'featured'
export const STAGE_ORDER: readonly Stage[] = ['draft', 'listed', 'trusted', 'featured']

export const STAGES: Record<Stage, { label: string; mark: string; about: string }> = {
  draft: { label: 'Draft', mark: '', about: 'Not in the library yet: private, unpublished, waiting for its first check, or (an engine or Code Pack asset) not yet shown working in a published playground.' },
  listed: { label: 'Listed', mark: '', about: 'In the library for everyone.' },
  trusted: {
    label: 'Trusted',
    mark: '✓',
    about: `Used in ${LADDER.trustedMinBiomes} or more public playgrounds by ${LADDER.trustedMinOwners} or more other people, at least ${LADDER.trustedMinAgeDays} days old, and kept up.`
  },
  featured: { label: 'Featured', mark: '★', about: 'Picked by the Evani team.' }
}
export const CHECKUP_TEXT = 'Needs a check-up'
export const CHECKUP_ABOUT = `No update, “stable” mark or new user for over a year. After ${LADDER.graceDays} more days it drops a stage, until one of those happens.`

// ---- Branches ----

export type BranchKind = 'style' | 'variant'
export const BRANCH_KINDS: readonly BranchKind[] = ['style', 'variant']
export const BRANCH_NAMES: Record<BranchKind, { label: string; labels: string; of: string; about: string }> = {
  style: { label: 'Style', labels: 'Styles', of: 'style of', about: 'The same idea in another look (Realistic Castle, Cartoon Castle).' },
  variant: { label: 'Variant', labels: 'Variants', of: 'variant of', about: 'A version of a style with its own twist (Realistic Desert Castle).' }
}
export const BRANCH_MAX_DEPTH = 10

export function parseBranchKind(v: unknown): BranchKind | null {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return t === 'style' || t === 'styles' ? 'style' : t === 'variant' || t === 'variants' ? 'variant' : null
}

// What the server knows about a would-be parent, and the branch's own facts.
export interface BranchParent {
  id: string
  kind: ItemKind
  creatorId: string
  visible: boolean // listed, or the same owner's
  allowsFork: boolean // its licence lets other people build on it
  ancestors: string[] // its own parent, grandparent... (nearest first)
}

// Why a branch can't hang under that parent, or null when it can.
export function branchProblem(child: { id?: string; kind: ItemKind; creatorId: string }, parent: BranchParent | null, kind: unknown): string | null {
  if (!parseBranchKind(kind)) return 'Say whether it’s a style or a variant of its parent.'
  if (!parent || !parent.visible) return 'The parent item isn’t in the library (or isn’t yours), so it can’t be a branch of it.'
  if (child.id && parent.id === child.id) return 'An item can’t be a branch of itself.'
  if (child.id && parent.ancestors.includes(child.id)) return 'That would make a loop: the parent is already a branch of this item.'
  if (parent.ancestors.length >= BRANCH_MAX_DEPTH) return `Branches go at most ${BRANCH_MAX_DEPTH} deep.`
  if (parent.kind !== child.kind) return `A branch is the same kind as its parent (the parent is ${kindWord(parent.kind)}).`
  if (parent.creatorId !== child.creatorId && !parent.allowsFork) return 'The parent’s licence doesn’t let other people build on it.'
  return null
}
const kindWord = (k: ItemKind): string => kindWithA(k)

// ---- "uses" entries ----

export const ITEM_ID_RE = /^i_[A-Za-z0-9_-]{12}$/

export type UseRef = { by: 'id'; id: string } | { by: 'handle'; handle: string; slug: string } | { by: 'name'; name: string }

// A biome's "uses" entry: an item id, a library link (…/items/<id>), "@handle/slug", or a plain name.
export function parseUseRef(entry: string): UseRef | null {
  const s = String(entry ?? '').trim()
  if (!s) return null
  if (ITEM_ID_RE.test(s)) return { by: 'id', id: s }
  const link = /\/items\/(i_[A-Za-z0-9_-]{12})(?:[/?#]|$)/.exec(s)
  if (link) return { by: 'id', id: link[1] }
  const h = /^@([A-Za-z0-9_-]{1,40})\/([A-Za-z0-9-]{1,100})$/.exec(s)
  if (h) return { by: 'handle', handle: h[1].toLowerCase(), slug: h[2].toLowerCase() }
  return { by: 'name', name: s }
}

// "Stone Castle Kit" -> "stone-castle-kit" (the slug in "@handle/slug").
export const slugify = (title: string): string =>
  String(title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

// ---- Computing the stage ----

export interface StageItem {
  listed: boolean
  creatorId: string
  createdAt: string
  lastVersionAt?: string
  stableAt?: string
  featured?: { at: string }
}

// One biome that lists the item under "uses" (from the links the server keeps).
export interface UseLink {
  from: string // the playground's id
  ownerId: string // the playground's creator
  listed: boolean // whether that playground is in the library now
  createdAt: string // when it first listed the item
}

export interface StageResult {
  stage: Stage
  checkup: boolean // quiet for a year: "needs a check-up"
  slipped: boolean // and past the grace period: one stage lower than it would be
  activeAt: string // the last update, "stable" mark or new user
  progress: { biomes: number; owners: number; ageDays: number; needBiomes: number; needOwners: number; needAgeDays: number }
}

const ms = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : 0
}

export function computeStage(item: StageItem, uses: UseLink[], now: number): StageResult {
  // Real use only: public biomes by other people; the author's own count zero, each owner once.
  const real = uses.filter((u) => u.listed && u.ownerId && u.ownerId !== item.creatorId)
  const biomes = new Set(real.map((u) => u.from)).size
  const firstUse = new Map<string, number>()
  for (const u of real) {
    const t = ms(u.createdAt)
    if (!firstUse.has(u.ownerId) || t < firstUse.get(u.ownerId)!) firstUse.set(u.ownerId, t)
  }
  const owners = firstUse.size
  const ageDays = Math.max(0, Math.floor((now - ms(item.createdAt)) / DAY_MS))

  // Kept up: the latest update, "stable" mark, or a new person using it.
  const activeAt = Math.max(ms(item.lastVersionAt) || ms(item.createdAt), ms(item.stableAt), ...firstUse.values())
  const quietDays = (now - activeAt) / DAY_MS
  const checkup = item.listed && quietDays > LADDER.quietDays
  const slipped = item.listed && quietDays > LADDER.quietDays + LADDER.graceDays

  const earnsTrust = biomes >= LADDER.trustedMinBiomes && owners >= LADDER.trustedMinOwners && ageDays >= LADDER.trustedMinAgeDays
  let stage: Stage = !item.listed ? 'draft' : item.featured ? 'featured' : earnsTrust ? 'trusted' : 'listed'
  // Past the grace period it drops one stage (never below Listed). Trusted needs it kept up.
  if (slipped && stage === 'featured') stage = earnsTrust ? 'trusted' : 'listed'
  else if (slipped && stage === 'trusted') stage = 'listed'

  return {
    stage,
    checkup,
    slipped,
    activeAt: new Date(activeAt || now).toISOString(),
    progress: { biomes, owners, ageDays, needBiomes: LADDER.trustedMinBiomes, needOwners: LADDER.trustedMinOwners, needAgeDays: LADDER.trustedMinAgeDays }
  }
}

export const parseStage = (v: unknown): Stage | null => (typeof v === 'string' && (STAGE_ORDER as readonly string[]).includes(v.trim().toLowerCase()) ? (v.trim().toLowerCase() as Stage) : null)
