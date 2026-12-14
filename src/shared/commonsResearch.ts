// Evani.commons: research for reference only (see TOOL-41, the owner's rule of 2026-11-27; its words are in
// src/shared/bible/tools.ts COMMONS_RESEARCH_RULE).
//
// Every commons job (a block's author and reviewer in the Workshop, the "Build your own scene" helper) may look things up on
// the web: GitHub first, never only GitHub. What it finds is reference: it learns the technique and writes the block
// itself. Nothing found is put into a block. This file holds the pieces the briefs and the hand-in share:
//
//   RESEARCH_TOOLS           the web tools a commons helper researches with (it inherits them as every worker does; only
//                            the owner's "Allow internet search" switch takes them away: src/shared/webSearch.ts)
//   REFERENCES_FILE          the list an author leaves in its round's work folder: what it learned from
//   readReferences(text)     that list, read strictly (or the plain reason it can't be taken)
//   thirdPartyFileProblem    the cheap gate on a round's changed file names (see TOOL-41); no plagiarism detector.
//
// Pure: no Electron, no file system. tests/commonsFlow/research.test.mjs.

export const RESEARCH_RULE_ID = 'TOOL-41'
// Claude Code's own web tools; a Codex helper uses its own web search, which the same switch governs (codexGuard.ts).
export const RESEARCH_TOOLS = ['WebSearch', 'WebFetch'] as const
export const REFERENCES_FILE = 'references.json'
export const MAX_REFERENCES = 20
export const MAX_REFERENCES_BYTES = 32 * 1024
export const NAME_MAX = 120
const LINK_MAX = 400
export const LEARNED_MAX = 240
// A longer name or "learned" line is shortened, never refused (2 Dec 2026, Evani.Dev columns 152, 154, 162: a learned line
// over 240 characters was refused after the hand-in had been answered "recorded", and the column was blocked "for good"
// over a sentence's length). It ends on a whole word with "…"; up to this many characters are taken in at all.
const LONG_MAX = 2000
export function shortLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.(-]+$/, '')}…`
}

export interface Reference {
  name: string
  link: string
  learned: string
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const plainLine = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !CONTROL.test(v)

// The author's list, strictly: a JSON list of up to MAX_REFERENCES { name, link, learned }, each a plain line, the link a
// web address (http or https). An empty list is a true answer: the round needed nothing looked up.
export function readReferences(text: unknown): { ok: true; list: Reference[] } | { ok: false; why: string } {
  if (typeof text !== 'string') return { ok: false, why: `${REFERENCES_FILE} must be text` }
  if (new TextEncoder().encode(text).length > MAX_REFERENCES_BYTES) return { ok: false, why: `${REFERENCES_FILE} is over ${MAX_REFERENCES_BYTES / 1024} KB: list only the references you learned from` }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    return { ok: false, why: `${REFERENCES_FILE} is not JSON: write a list of { "name", "link", "learned" } ([] when you looked nothing up)` }
  }
  if (!Array.isArray(raw)) return { ok: false, why: `${REFERENCES_FILE} must be a list of { "name", "link", "learned" } ([] when you looked nothing up)` }
  if (raw.length > MAX_REFERENCES) return { ok: false, why: `${REFERENCES_FILE} lists ${raw.length} references: keep the ${MAX_REFERENCES} you learned most from` }
  const list: Reference[] = []
  for (const [i, r] of raw.entries()) {
    const at = `reference ${i + 1} in ${REFERENCES_FILE}`
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return { ok: false, why: `${at} must be { "name", "link", "learned" }` }
    const extra = Object.keys(r).find((k) => k !== 'name' && k !== 'link' && k !== 'learned')
    if (extra !== undefined) return { ok: false, why: `${at} has “${extra.slice(0, 30)}”, which is not one of name, link, learned` }
    const o = r as Record<string, unknown>
    if (!plainLine(o.name, LONG_MAX)) return { ok: false, why: `${at}: name is one plain line of up to ${NAME_MAX} characters` }
    if (!plainLine(o.link, LINK_MAX) || !isWebLink(o.link)) return { ok: false, why: `${at}: link is the page’s web address (http or https)` }
    if (!plainLine(o.learned, LONG_MAX)) return { ok: false, why: `${at}: learned is one plain line of up to ${LEARNED_MAX} characters: what you took from it, in your own words` }
    list.push({ name: shortLine(o.name, NAME_MAX), link: o.link.trim(), learned: shortLine(o.learned, LEARNED_MAX) })
  }
  return { ok: true, list }
}

function isWebLink(s: string): boolean {
  try {
    const u = new URL(s.trim())
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

// A file a block never brings in: someone else's licence, notice or attribution file (a sign that a source was copied
// into it), or a file marked as downloaded from the web (Windows keeps that mark beside a downloaded file; copied into a
// repository it shows as its own file). The engine's own LICENSE at the top of the checkout is never touched by a round
// either, so any of these names in a round's changed files is refused.
const THIRD_PARTY_NAME = /^(?:licen[cs]es?|copying|copyright|notices?|unlicense|third[-_ ]?party(?:[-_ ]?notices?)?|attributions?)(?:[-_.][a-z0-9._-]*)?$/i
const LICENCE_SUFFIX = /\.(?:licen[cs]e|copying)$/i
const DOWNLOAD_MARK = /(?::|\.)zone\.identifier$/i
// A block's own code may well be called notice.rs or licence_screen.ts (a game's notice or licence screen): code is never
// read as a licence file by its name.
const CODE_FILE = /\.(?:rs|wgsl|glsl|hlsl|js|mjs|ts|tsx|json|toml|ron|py|lua)$/i

export function thirdPartyFileProblem(paths: Iterable<string>): string | null {
  for (const p of paths) {
    if (typeof p !== 'string') continue
    const name = p.replace(/\\/g, '/').split('/').pop() ?? ''
    if (DOWNLOAD_MARK.test(name)) return `The round’s commit brings in ${p}, the mark of a file downloaded from the web: a block is written fresh, never made of downloaded files (${RESEARCH_RULE_ID}). Take it out, then call again`
    if ((THIRD_PARTY_NAME.test(name) && !CODE_FILE.test(name)) || LICENCE_SUFFIX.test(name)) return `The round’s commit brings in ${p}, a licence or notice file: a block is the maker’s own work and never carries a source’s code or its licence, whatever the licence (${RESEARCH_RULE_ID}). Write that part yourself, take the file out, then call again`
  }
  return null
}

// ---- Research is a must (see TOOL-41: the owner's rule of 2026-11-27, amended twice on 2026-11-28) ----
//
//   MIN_SOURCES              how many real, distinct sources a round that must research lists: 3, one on GitHub and one not
//   MIN_GAIN                 a round that improved by this many points (of 100) or fewer makes the next one research
//   researchNeedOf(facts)    whether this round must research, and why: the column's first round; the first round of a run
//                            (each start of a run, also on a column that ran before); the round after one that improved by
//                            MIN_GAIN points or fewer, or whose score is not a trusted one; the reviewer asked for it (a
//                            "Research:" line); a column with no research on record. Otherwise the earlier list carries
//                            forward and the author adds what is new.
//   researchProblem(...)     the hand-in's check of an author's list against what its own session really looked up (the
//                            app's record of its web calls, never the helper's word): the plain refusal, or null.
//   researchSummary(list)    what the column's card shows: "Researched: 4 sources" and the list in plain words.

export const MIN_SOURCES = 3
// A line of a review that asks the next round to look for examples again starts with this word.
export const RESEARCH_ASK = 'Research:'
export const RESEARCH_ASK_RE = /^\s*research\s*:/i

export const MIN_GAIN = 10
export type ResearchWhy = 'first' | 'run-first' | 'small-gain' | 'asked' | 'none-on-record'
export const RESEARCH_WHYS: readonly ResearchWhy[] = ['first', 'run-first', 'small-gain', 'asked', 'none-on-record']
export interface ResearchNeed {
  // null: research is welcome but not required this round (the earlier list carries forward).
  must: ResearchWhy | null
  // The column's earlier rounds' lists, joined (each source once, the first time it was listed).
  earlier: Reference[]
  // 'small-gain': how many points the last round gained on the one before it (0 or less: none); null: its score is not a
  // trusted one.
  gain?: number | null
}
// What decides it, from the column's own records: `n` the round's number in its column; `firstOfRun` no earlier round of
// the column was opened since this run started; `earlier` each earlier round's list (as their build proofs kept them);
// `asks` the last review's lines; `gain` the last reviewed round of this run and the round before it (its trusted score
// out of 100, or the run's starting score when it was the run's first round), each null when there is no trusted score.
// Left out: no round of this run was reviewed before this one.
export interface ResearchFacts {
  n: number
  firstOfRun: boolean
  earlier: readonly (readonly Reference[] | null)[]
  asks?: readonly string[]
  gain?: { last: number | null; before: number | null }
}
// What Evani.App's own record of the helper's session says it looked up on the web in this round: how many web calls
// answered (a WebSearch or WebFetch that returned, a Codex web search), and every web address those calls found or opened.
// `exact`: the record names the addresses (a Claude Code session does; a Codex rollout may name none).
export interface WebSeen {
  calls: number
  links: string[]
  exact: boolean
}

// A web address as the checks compare it: the host lower-cased without "www.", the path without its last "/", no "#…".
export function linkKey(link: string): string | null {
  try {
    const u = new URL(link.trim())
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const p = u.pathname.replace(/\/+$/, '')
    return `${host}${p}${u.search}`
  } catch {
    return null
  }
}
const GITHUB_HOST = /^(?:github\.com|gist\.github\.com|[a-z0-9-]+\.github\.io|raw\.githubusercontent\.com)$/
export function isGitHubLink(link: string): boolean {
  try {
    return GITHUB_HOST.test(new URL(link.trim()).hostname.toLowerCase().replace(/^www\./, ''))
  } catch {
    return false
  }
}
// A real page on the web: not this PC, a bare number address or a name kept for examples and tests.
const NOT_REAL_HOST = /(?:^localhost$|\.localhost$|\.local$|\.test$|\.invalid$|\.example$|^example\.(?:com|org|net)$|\.internal$)/
export function isRealWebLink(link: string): boolean {
  try {
    const u = new URL(link.trim())
    const h = u.hostname.toLowerCase().replace(/^www\./, '')
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.startsWith('[') || NOT_REAL_HOST.test(h)) return false
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(h)
  } catch {
    return false
  }
}
// The same page: the same address, or one a page under the other (a repository and a file in it), never a bare site.
function samePage(a: string, b: string): boolean {
  if (a === b) return true
  const under = (deep: string, top: string): boolean => top.includes('/') && deep.startsWith(top) && /^[/?]/.test(deep.slice(top.length))
  return under(a, b) || under(b, a)
}

// The time a round or a run was opened, from its id (a ULID: its first ten letters are the time in ms). null: not such an id.
const ULID_LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function roundOpenedAt(round: unknown): number | null {
  const m = typeof round === 'string' ? /^(?:r|run)_([0-9A-HJKMNP-TV-Z]{10})[0-9A-HJKMNP-TV-Z]{16}$/.exec(round) : null
  if (m === null) return null
  let t = 0
  for (const ch of m[1]) t = t * 32 + ULID_LETTERS.indexOf(ch)
  return Number.isSafeInteger(t) ? t : null
}

// Each source once, the first time it was listed.
export function joinReferences(...lists: (readonly Reference[] | null | undefined)[]): Reference[] {
  const out: Reference[] = []
  const seen = new Set<string>()
  for (const l of lists) {
    for (const r of l ?? []) {
      const k = linkKey(r.link)
      if (k === null || seen.has(k)) continue
      seen.add(k)
      out.push(r)
    }
  }
  return out
}
// Do these sources make enough research: MIN_SOURCES distinct real pages, at least one on GitHub and one not?
export function enoughSources(list: readonly Reference[]): boolean {
  const l = joinReferences(list).filter((r) => isRealWebLink(r.link))
  return l.length >= MIN_SOURCES && l.some((r) => isGitHubLink(r.link)) && l.some((r) => !isGitHubLink(r.link))
}

// Whether this round must research, and why (the first reason that holds, in this order).
export function researchNeedOf(f: ResearchFacts): ResearchNeed {
  const joined = joinReferences(...f.earlier)
  if (f.n <= 1) return { must: 'first', earlier: [] }
  if (f.firstOfRun) return { must: 'run-first', earlier: joined }
  const g = f.gain
  if (g !== undefined) {
    if (g.last === null) return { must: 'small-gain', earlier: joined, gain: null }
    if (g.before !== null && g.last - g.before <= MIN_GAIN) return { must: 'small-gain', earlier: joined, gain: Math.round((g.last - g.before) * 10) / 10 }
  }
  if ((f.asks ?? []).some((a) => typeof a === 'string' && RESEARCH_ASK_RE.test(a))) return { must: 'asked', earlier: joined }
  if (!enoughSources(joined)) return { must: 'none-on-record', earlier: joined }
  return { must: null, earlier: joined }
}
// Why a round must research, in plain words (the brief's and the card's).
export function researchWhyWords(need: Pick<ResearchNeed, 'must' | 'gain'>): string {
  switch (need.must) {
    case 'first': return 'this is the column’s first round'
    case 'run-first': return 'this is the first round of this run'
    case 'small-gain': return need.gain === null || need.gain === undefined ? 'the last round has no trusted score' : need.gain <= 0 ? `the last round did not improve (${need.gain === 0 ? 'no change' : `${Math.abs(need.gain)} points lower`})` : `the last round improved by only ${need.gain} point${need.gain === 1 ? '' : 's'}`
    case 'asked': return `the last review asked for it (its “${RESEARCH_ASK}” line)`
    case 'none-on-record': return 'the column has no research on record yet'
    default: return ''
  }
}
// Points out of 100 of a trusted score (a total, or stars out of 5), or null.
export function pointsOf(score: { total?: unknown; stars?: unknown } | null | undefined): number | null {
  if (!score) return null
  if (typeof score.total === 'number' && Number.isFinite(score.total)) return score.total
  if (typeof score.stars === 'number' && Number.isFinite(score.stars)) return score.stars * 20
  return null
}

const RESEARCH_FIRST = `Research first (${RESEARCH_RULE_ID}): look at strong examples on GitHub and at least one other free source with WebSearch and WebFetch, write what you learned from each in ${REFERENCES_FILE}, then call again`
// The hand-in's research check. `list`: the author's references.json (null: none in the work folder). `seen`: Evani.App's
// own record of the helper's web calls in this round, or why it could not be read (null: there is no such record to read).
// Back: a plain refusal, or null.
export function researchProblem(need: ResearchNeed, list: readonly Reference[] | null, seen: WebSeen | { why: string } | null): string | null {
  const own = list ?? []
  // Every entry a real, distinct page with what was learned (readReferences already holds each to its shape).
  const keys = new Set<string>()
  for (const [i, r] of own.entries()) {
    if (!isRealWebLink(r.link)) return `Reference ${i + 1} in ${REFERENCES_FILE} (${r.link.slice(0, 80)}) is not a real web page’s address: list the pages you really looked at, then call again`
    const k = linkKey(r.link) as string
    if (keys.has(k)) return `${REFERENCES_FILE} lists ${r.link.slice(0, 80)} twice: list each source once, then call again`
    keys.add(k)
    if (r.learned.trim().length < 12) return `Reference ${i + 1} in ${REFERENCES_FILE} says too little of what you learned from it: one line, in your own words, on what you took from it and how it shaped your plan, then call again`
  }
  const earlierKeys = new Set(need.earlier.map((r) => linkKey(r.link)).filter((k): k is string => k !== null))
  const fresh = own.filter((r) => !earlierKeys.has(linkKey(r.link) as string))
  if (need.must !== null) {
    if (list === null) return `No ${REFERENCES_FILE} in the round’s work folder, and this round must research. ${RESEARCH_FIRST}`
    if (own.length === 0) return `${REFERENCES_FILE} is empty, and this round must research. ${RESEARCH_FIRST}`
    if (need.must !== 'first' && fresh.length === 0) return `This round must research (${researchWhyWords(need)}), and ${REFERENCES_FILE} lists nothing new: look for examples again${need.must === 'asked' ? ` that answer the review’s “${RESEARCH_ASK}” line` : ''}, add what you learned (earlier sources that still matter may stay), then call again`
    const real = joinReferences(need.earlier, own).filter((r) => isRealWebLink(r.link))
    if (real.length < MIN_SOURCES) return `${REFERENCES_FILE} lists ${real.length} source${real.length === 1 ? '' : 's'}${need.earlier.length ? ' with the earlier rounds’' : ''}: list at least ${MIN_SOURCES} real, distinct sources you learned from. ${RESEARCH_FIRST}`
    if (!real.some((r) => isGitHubLink(r.link))) return `${REFERENCES_FILE} lists no GitHub source: GitHub is the main place to look. Look at examples there too, add what you learned, then call again`
    if (!real.some((r) => !isGitHubLink(r.link))) return `${REFERENCES_FILE} lists only GitHub: add at least one other free source (documentation, an article, a shader or demo site, a paper or a forum), then call again`
  }
  // Every new source must be one this round really looked up: Evani.App's own record of the session, never its word.
  if (fresh.length === 0) return null
  if (seen === null) return `Evani.App has no record of your session’s web calls, so the research can’t be checked: call again`
  if ('why' in seen) return `Evani.App could not read its own record of your session’s web calls (${seen.why.slice(0, 120)}), so the research can’t be checked: call again`
  if (seen.calls === 0) return `Evani.App’s record of your session shows no web search or page opened in this round, so this list can’t be research you did. ${RESEARCH_FIRST}`
  if (seen.exact) {
    const found = seen.links.map((l) => linkKey(l)).filter((k): k is string => k !== null)
    const unseen = fresh.filter((r) => !found.some((f) => samePage(linkKey(r.link) as string, f)))
    if (unseen.length > 0) return `Your session never found or opened ${unseen.slice(0, 3).map((r) => r.link.slice(0, 80)).join(', ')}${unseen.length > 3 ? ` and ${unseen.length - 3} more` : ''} in this round: list only pages your web searches found or you opened with WebFetch (open it now if you learned from it), then call again`
  } else if (need.must !== null && seen.calls < Math.min(MIN_SOURCES, fresh.length)) {
    return `Evani.App’s record of your session shows ${seen.calls} web search${seen.calls === 1 ? '' : 'es'} in this round for ${fresh.length} new sources: look each up, then call again`
  }
  return null
}

// What the column's card shows of a round's research: the count line, and each source in plain words.
export function researchSummary(list: readonly Reference[] | null | undefined): { line: string; list: Reference[] } | null {
  const l = joinReferences(list ?? [])
  if (l.length === 0) return null
  return { line: `Researched: ${l.length} source${l.length === 1 ? '' : 's'}`, list: l.map((r) => ({ name: r.name, link: r.link, learned: r.learned })) }
}
// The column's wait when it must research and internet search is switched off in Settings (never a silent skip).
export const RESEARCH_OFF_WORDS = (need: Pick<ResearchNeed, 'must' | 'gain'>): string =>
  `Research is needed ${need.must === 'first' ? 'for the first round' : `for this round (${researchWhyWords(need)})`}, and internet search is switched off. Switch on Allow internet search in Settings (Chat & agents): the column then starts by itself`
// The card's line for a round that must research and has handed in none yet.
export const researchNeededWords = (need: Pick<ResearchNeed, 'must' | 'gain'>): string => `Research needed: ${researchWhyWords(need)}`
