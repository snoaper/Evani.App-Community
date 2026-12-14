// "Research first" (prior art): before building a new feature, effect,
// algorithm or integration, a research worker looks for what others have
// already done (GitHub as one of its main sources for every topic, always mixed with docs,
// articles, papers, forums, other code hosts and examples) and reports the best few
// findings with links, licences, quality signals and what to borrow. The
// report shows in the chat as a "Prior art" card (PriorArtCard.tsx) and is
// saved in the project's .vibedeck/research/ folder for later work.
//
// This file is the plain logic shared by the main process (src/main/research.ts,
// src/main/researchCore.ts), the UI and the tests (tests/research.test.mjs):
// the report format and its parser, licence classes, the prompt engineer's
// "Research first" default, the go-to sources per topic, the file names and
// what the card's buttons tell the orchestrator. No runtime imports.

import type { StepSize } from './types'

// The research worker's name in every orchestrator's roster (src/main/researchCore.ts).
export const RESEARCHER = 'researcher'

// Where reports are saved, relative to the project folder. Tracked by git like the
// project map (not ignored), so later work and other machines can reuse them.
export const RESEARCH_DIR = '.vibedeck/research'

// ---- Licences ----

// permissive  MIT, BSD, Apache, ISC, Unlicense, CC0, zlib: code may be copied with attribution
// weak        MPL, LGPL, EPL: file-level copyleft; copy only with care (keep it in its own files)
// copyleft    GPL, AGPL, CC BY-SA: copying code would bind the project to that licence
// content     CC BY (assets, articles), CC BY-NC: not for code; ideas only (NC: no commercial use)
// none        no licence: all rights reserved, ideas only
// unknown     not stated or not recognised: treat as "none" until checked
export type LicenceClass = 'permissive' | 'weak' | 'copyleft' | 'content' | 'none' | 'unknown'

export function classifyLicence(raw: string | undefined): LicenceClass {
  const t = (raw ?? '').toLowerCase().replace(/[‐-―]/g, '-').trim()
  if (!t || /^(unknown|n\/?a|\?|not (stated|found|given|checked)|unclear)\b/.test(t)) return 'unknown'
  if (/\b(no licen[cs]e|none|unlicensed|all rights reserved|proprietary|closed[- ]source|not open[- ]source)\b/.test(t)) return 'none'
  if (/\b(agpl|gpl|gnu general public|affero|cc[- ]?by[- ]?sa|share[- ]?alike|copyleft|sspl|osl)\b/.test(t) && !/\blgpl\b|lesser/.test(t)) return 'copyleft'
  if (/\b(lgpl|lesser gpl|lesser general public|mpl|mozilla public|epl|eclipse public|cddl)\b/.test(t)) return 'weak'
  if (/\b(cc[- ]?by[- ]?nc|non[- ]?commercial|cc[- ]?by[- ]?nd)\b/.test(t)) return 'content'
  if (/\b(mit|bsd|apache|isc|unlicense|cc0|public domain|zlib|wtfpl|0bsd|boost|bsl-1\.0)\b/.test(t)) return 'permissive'
  if (/\b(cc[- ]?by|creative commons)\b/.test(t)) return 'content'
  return 'unknown'
}

export const LICENCE_LABEL: Record<LicenceClass, { text: string; title: string }> = {
  permissive: {
    text: 'Free to reuse',
    title: 'Permissive licence: ideas and code can be reused, keeping the copyright notice (attribution).'
  },
  weak: {
    text: 'Reuse with care',
    title: 'File-level copyleft (MPL, LGPL, EPL): borrow ideas freely; copied files keep their licence.'
  },
  copyleft: {
    text: 'Ideas only',
    title: 'Copyleft (GPL, AGPL, CC BY-SA): copying code would put the project under that licence. Borrow the approach, write your own code.'
  },
  content: {
    text: 'Ideas only',
    title: 'A content licence (Creative Commons): not meant for code, and NC means no commercial use. Borrow the ideas only.'
  },
  none: {
    text: 'No licence',
    title: 'No licence: all rights reserved. Learn from it, but write your own code.'
  },
  unknown: {
    text: 'Licence unknown',
    title: 'The licence was not found. Treat it as “ideas only” until someone checks.'
  }
}

// Whether code (not just ideas) may be copied into the project, with attribution.
// Permissive only (MIT, Apache-2.0, BSD, ISC, Unlicense, CC0, zlib): copyleft (GPL, AGPL, and the
// file-level LGPL and MPL), content licences, no licence and unknown are ideas only, unless the
// user explicitly accepts the copyleft terms (then the orchestrator says so in the brief).
export const mayCopyCode = (c: LicenceClass): boolean => c === 'permissive'

// ---- GitHub finds ----
// GitHub is one of the research worker's main sources for every topic (games, code, websites,
// everything): it reads public repos and may clone them read-only into a temp folder, never
// signs in, pushes, opens issues or PRs, or runs gh. Each GitHub find records its repo link,
// what it does, its licence (from the LICENSE file), how alive it is (last commit, stars) and
// how well it fits. A usable one (permissive licence) can be used as it is or adapted and made
// our own, with attribution kept (its licence file and a credit line), if the user is willing.

// How the user wants a GitHub project used: copied in as it is, adapted and made ours, or ideas only.
export type ReuseMode = 'as-is' | 'adapt' | 'ideas'
export const REUSE_MODES: readonly ReuseMode[] = ['as-is', 'adapt', 'ideas']
export const isReuseMode = (v: unknown): v is ReuseMode => v === 'as-is' || v === 'adapt' || v === 'ideas'

// "owner/repo" for a github.com repository address (its pages and files count too), else ''.
export function githubRepoOf(url: string | undefined): string {
  try {
    const u = new URL(String(url ?? ''))
    if (!/^(www\.)?github\.com$/i.test(u.hostname)) return ''
    const [owner, repo] = u.pathname.split('/').filter(Boolean)
    const reserved = /^(search|topics|orgs|marketplace|explore|collections|trending|features|sponsors|settings|login|about|pricing)$/i
    if (!owner || !repo || reserved.test(owner)) return ''
    return `${owner}/${repo.replace(/\.git$/i, '')}`
  } catch {
    return ''
  }
}
export const isGithubFinding = (f: Pick<PriorArtFinding, 'url'>): boolean => !!githubRepoOf(f.url)

// "as it is" / "use as-is" / "adapt" / "ideas only" as the worker wrote it.
export function reuseModeOf(text: string | undefined): ReuseMode | undefined {
  const t = (text ?? '').toLowerCase()
  if (!t.trim()) return undefined
  if (/\bideas?\b|\bborrow\b|\bdon'?t copy\b|\bno code\b/.test(t)) return 'ideas'
  if (/\bas[- ]is\b|\bas it is\b|\bunchanged\b|\bstraight\b|\bdirectly\b|\bdependency\b/.test(t)) return 'as-is'
  if (/\badapt|\bfork\b|\bmake it (our|your) own\b|\bstart from\b/.test(t)) return 'adapt'
  return undefined
}

// ---- Balance: never only GitHub ----
// GitHub is a main source, not the only one: a report also includes non-GitHub findings (docs,
// articles, papers, forums, other code hosts, product examples) whenever they exist. GitHub finds
// are at most half the findings, and at least two findings come from elsewhere, unless the report
// says why the topic has too few other sources ("Other sources:" in its Recommendation). The
// order stays purely on merit: the balance decides what is included, never where it ranks.
export const MIN_OTHER_FINDINGS = 2

export interface ReportBalance {
  github: number
  other: number
  ok: boolean
  problem?: string // plain, for the research worker: what to fix
}

export function balanceOf(report: Pick<PriorArtReport, 'findings' | 'fewOtherSources'>): ReportBalance {
  const github = report.findings.filter(isGithubFinding).length
  const other = report.findings.length - github
  const excused = !!report.fewOtherSources?.trim()
  const problems: string[] = []
  if (github * 2 > report.findings.length && !excused)
    problems.push(`${github} of the ${report.findings.length} findings are on GitHub; GitHub may be at most half of them`)
  if (other < MIN_OTHER_FINDINGS && !excused) problems.push(`only ${other} finding${other === 1 ? '' : 's'} come${other === 1 ? 's' : ''} from outside GitHub; include at least ${MIN_OTHER_FINDINGS}`)
  return {
    github,
    other,
    ok: !problems.length,
    ...(problems.length
      ? {
          problem:
            `The report is too GitHub-heavy: ${problems.join(', and ')}. Add docs, articles, papers, forums, other code hosts or product examples ` +
            '(and drop the weakest GitHub finds), keeping the ranking purely on merit. If this topic truly has too few sources outside GitHub, ' +
            'say why in an "Other sources: <why>" line under ### Recommendation.'
        }
      : {})
  }
}

// ---- The report ----

export type Verdict = 'library' | 'adapt' | 'fresh' | 'unknown'

export interface PriorArtFinding {
  title: string
  url: string
  what: string // what it does
  licence: string // as the worker wrote it ("MIT", "none", "unknown")
  licenceClass: LicenceClass
  signals: string // stars, last update, maintained…
  borrow: string // concretely what to borrow: a technique, approach or file to read
  // GitHub finds (the link is a github.com repo; older reports have none of these):
  lastCommit?: string // how alive it is: the last commit or release ("2026-09-30")
  stars?: string // "4.2k"
  fit?: string // how well it fits this project, one line
  reuse?: ReuseMode // what the worker suggests: use it as it is, adapt it, or ideas only
  // Only on ranked reports (reports from before ranking have none of these, and the card shows no badge):
  rank?: number // 1 = most recommended
  topPick?: boolean // recommended: the one to build on (always the first finding); a report may recommend others that combine well
  whyRank?: string // one plain line on why it sits at this place: impact, risk, effort or licence
}

export interface PriorArtReport {
  topic: string
  findings: PriorArtFinding[] // best first on ranked reports, else in the order they were found
  verdict: Verdict
  recommendation: string
  ranked?: boolean // the worker ordered them and gave reasons
  forUser?: ForUser // the plain-English "For the user" block (reports from before it have none)
  fewOtherSources?: string // "Other sources: …": why the topic has too few findings outside GitHub (balanceOf)
}

// The report's "For the user" block: what the card's "What I need from you" box says.
export interface ForUser {
  researched?: string // one plain sentence: what was looked into and why
  decision: string // one plain sentence: what to pick (or why nothing needs picking)
  noDecision?: boolean // "Decision: None: …": the research was only for information
  options: string[] // one plain line per finding, in the report's numbering (options[0] is option 1)
  why?: string // why the top pick is the best choice, one plain sentence
  whys?: Record<number, string> // "Why option 2: …": the reason for each further recommended option (1-based)
  // What the research was for (ORCH-34), as the researcher copied it from its brief. Reports from before it have none.
  purpose?: ResearchPurpose
  answer?: string // information only: the answer in one plain sentence ("What I found")
  nextRequest?: string // information only: one ready-written request for the direction it recommends
  nextNone?: string // information only: "Next request: None: <why>": nothing worth doing, so no request is offered
}

// ---- What the research is for (see ORCH-34) ----
// 'info': the card is for reading only (no picker, no build from it). 'approach': the card asks which approach
// to build on. Which one the orchestrator states is ORCH-34's; a missing or unclear purpose here is 'info'.
export type ResearchPurpose = 'info' | 'approach'

// The line the orchestrator puts in the researcher's brief, and the researcher copies into its report.
export const RESEARCH_PURPOSE_LINE: Record<ResearchPurpose, string> = {
  info: 'Research purpose: information only',
  approach: 'Research purpose: choose an approach before building'
}

// The purpose a brief or report states ("Research purpose: …" or "Purpose: …"), or undefined when it states none or is unclear.
export function researchPurposeOf(text: string | undefined): ResearchPurpose | undefined {
  const m = /^[\s>*-]*\**\s*(?:research\s+)?purpose\s*\**\s*:\s*\**\s*(.+)$/im.exec(String(text ?? ''))
  if (!m) return undefined
  return purposeWords(m[1])
}

function purposeWords(raw: string): ResearchPurpose | undefined {
  const t = raw.toLowerCase()
  const info = /\b(info(rmation)?( only)?|just (to )?(find out|know|inform)|for reading|find(ing)? out|read[- ]only)\b/.test(t)
  const approach = /\b(approach|before (a |the |any )?build|choose|pick|selection|select)\b/.test(t)
  if (info === approach) return undefined // both or neither: unclear
  return info ? 'info' : 'approach'
}

// The card's purpose (ORCH-34). A request whose "Research first" step waits on the card (or that the report was
// attached to) is building: approach. Otherwise the brief's line wins over the report's, and nothing stated is 'info'.
export function decidePurpose(o: { brief?: ResearchPurpose; report?: ResearchPurpose; gated: boolean }): ResearchPurpose {
  if (o.gated) return 'approach'
  return o.brief ?? o.report ?? 'info'
}

// How a card shows: cards from before the purpose was kept stay as they were (the picker), so only new cards change.
export function cardPurpose(card: { purpose?: ResearchPurpose; parentRequest?: unknown; linked?: readonly unknown[] }): ResearchPurpose {
  if (card.parentRequest || card.linked?.length) return 'approach'
  return card.purpose ?? 'approach'
}
export const isInfoCard = (card: Parameters<typeof cardPurpose>[0]): boolean => cardPurpose(card) === 'info'

// Refused in the main process when anything (a click, a phone, a "needs you" answer, "I'm away") tries to pick on one.
export const INFO_CARD_NO_BUILD =
  'This research was for information only, so nothing can be built from its card. To build something, ask for it in the chat as a new request.'

export const MAX_FINDINGS = 8

// The format the research worker must answer in (its system prompt); parsePriorArt reads it back.
export const PRIOR_ART_FORMAT = [
  'End with your report in exactly this format (Markdown, nothing after it):',
  '',
  '## Prior art: <topic in a few words>',
  '',
  '### 1. <name of the project, post or library>',
  '- Top pick: yes',
  '- Why it ranks here: <one plain line on why it sits at this place: its impact, risk, effort or licence>',
  '- Link: <https://… address>',
  '- What: <what it does, one or two sentences>',
  '- Licence: <SPDX id like MIT, Apache-2.0, GPL-3.0, CC-BY-4.0, or "none" or "unknown">',
  '- Signals: <stars, last update, maintained or not, who made it>',
  '- Borrow: <concretely what to borrow: the technique, approach or the exact files to read>',
  '- Last commit: <GitHub finds only: the date of the last commit or release>',
  '- Stars: <GitHub finds only: the star count>',
  '- Fit: <GitHub finds only: how well it fits this project, one line>',
  '- Reuse: <GitHub finds only: "as it is", "adapt" or "ideas only" (ideas only whenever the licence is not permissive)>',
  '',
  '(3 to 6 findings, ranked from most to least recommended, so number them in that order. #1 always has "Top pick: yes". ' +
    'Mix sources: GitHub finds are at most half of the findings, and at least two findings come from outside GitHub (docs, articles, papers, ' +
    'forums, other code hosts, product examples) whenever such sources exist. Rank purely on merit, never by where a finding comes from. ' +
    'Give "Top pick: yes" to another finding too ONLY when it combines well with #1 (the user could sensibly take both, e.g. a library plus a technique); ' +
    'when the findings are alternatives, only #1 is the top pick. ' +
    'Every finding has its own "Why it ranks here" line and all the other lines.)',
  '',
  '### Recommendation',
  'Verdict: <use a library | adapt an approach | build fresh>',
  '<two or three sentences: which finding to build on and why, and what to watch out for (licence, size, age)>',
  'Other sources: <only when the topic truly has fewer than two good sources outside GitHub: why, in one line>',
  '',
  '### For the user',
  `- Purpose: <"information only" or "choose an approach": copy it from the "Research purpose:" line of your brief; information only when the brief has none>`,
  '- Researched: <one plain sentence: what you looked into and why>',
  '- Answer: <information only: the answer to what was asked, in one plain sentence>',
  '- Next request: <information only: one short request, in plain words, the user could send to build or do what you recommend; ' +
    'if you recommend doing nothing, write "None: <why, in one plain sentence>">',
  '- Decision: <one plain sentence on what the user is asked to pick, ending with "I recommend option 1.", e.g. "Pick how the app should add plugins. I recommend option 1." ' +
    'The user may tick several options, so when two or more combine well say "I recommend options 1 and 2." ' +
    'If there is nothing to decide (the research was only to inform, as information-only research always is), write "None: <why, in one plain sentence>">',
  '- Option 1: <what choosing this would mean for the user, in everyday words>',
  '- Option 2: <…one line per finding, with the same numbers as above>',
  '- Why option 1: <one plain sentence on why it is the best choice>',
  '- Why option 2: <only if option 2 is also a top pick: one plain sentence on why it is worth doing as well>',
  '',
  'The "For the user" block is always last, and it is required. The user is not a software engineer: write it as you would explain it to a ' +
    'friend who has never coded. No code, file or folder names, commands, version numbers, licence names, star counts or jargon ' +
    '(say "a ready-made add-on from Anthropic", not "the SDK plugins option").'
].join('\n')

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
const stripMd = (s: string) =>
  clean(s)
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .replace(/^\[(.*)\]\((.*)\)$/, '$1')
    .replace(/^`(.*)`$/, '$1')

// The first http(s) address in a line ("[name](url)", "<url>" or plain).
export function firstUrl(text: string): string {
  const m = /\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>|(https?:\/\/[^\s<>()"'`]+)/i.exec(text)
  const url = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/[.,;:!?]+$/, '')
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : ''
  } catch {
    return ''
  }
}

export function verdictOf(text: string): Verdict {
  const t = text.toLowerCase()
  if (/\b(build (it )?fresh|from scratch|build our own|write our own|nothing (fits|suitable))\b/.test(t)) return 'fresh'
  if (/\b(use (a|the|an existing)? ?(library|package|dependency)|install|add (it )?as a dependency|use \S+ directly)\b/.test(t)) return 'library'
  if (/\b(adapt|borrow|follow|base (it|ours) on|port)\b/.test(t)) return 'adapt'
  return 'unknown'
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  library: 'Use a library',
  adapt: 'Adapt an approach',
  fresh: 'Build fresh',
  unknown: 'No clear verdict'
}

// Read a report back. Lenient about bullets, bold labels and spelling
// ("License"); null when there's no "Prior art" heading or no finding with a link.
export function parsePriorArt(text: string): PriorArtReport | null {
  const src = (text ?? '').replace(/\r\n/g, '\n')
  const head = /^#{1,3}\s*Prior art\b[:\s–—-]*(.*)$/im.exec(src)
  if (!head) return null
  const body = src.slice(head.index + head[0].length)
  const topic = stripMd(head[1] ?? '').replace(/^[:\s–—-]+/, '')
  // Sections: "### 1. Name" … and "### Recommendation".
  const parts = body.split(/^#{2,4}\s+/m).slice(1)
  const findings: PriorArtFinding[] = []
  const order: number[] = [] // where the worker numbered each finding (its rank), by finding
  let recommendation = ''
  let verdict: Verdict = 'unknown'
  let forUser: ForUser | undefined
  let fewOtherSources = ''
  for (const part of parts) {
    const [first, ...rest] = part.split('\n')
    if (/^\s*\**\s*for the user\b/i.test(first)) {
      forUser = parseForUser(rest) ?? forUser
      continue
    }
    if (findings.length >= MAX_FINDINGS) continue
    const number = /^\s*(\d{1,2})[.)]/.exec(first)
    // "### 1. Name (top pick)" or a star in the heading also marks the top pick.
    const starred = /[★⭐]|\((?:the )?(?:top|best) pick\)|\(recommended\)/i.test(first)
    const title = stripMd(
      first
        .replace(/^\s*\d+[.)]\s*/, '')
        .replace(/[★⭐]|\s*\((?:the )?(?:top|best) pick\)|\s*\(recommended\)/gi, '')
    )
    if (/^recommendation\b/i.test(title)) {
      const lines = rest.map((l) => l.trim()).filter(Boolean)
      const vLine = lines.find((l) => /^[-*]?\s*\**verdict\**\s*:/i.test(l))
      const v = vLine ? vLine.replace(/^[-*]?\s*\**verdict\**\s*:\s*/i, '') : ''
      const oLine = lines.find((l) => /^[-*]?\s*\**other sources\**\s*:/i.test(l))
      const others = oLine ? clean(oLine.replace(/^[-*]?\s*\**other sources\**\s*:\s*\**/i, '')) : ''
      if (others && !/^<|^(n\/?a|none needed|-)$/i.test(others)) fewOtherSources = others.slice(0, 300)
      recommendation = clean(lines.filter((l) => l !== vLine && l !== oLine).join(' '))
      verdict = verdictOf(v || recommendation)
      continue
    }
    const field = (name: RegExp): string => {
      for (const l of rest) {
        const m = new RegExp(`^\\s*[-*]?\\s*\\**(?:${name.source})\\**\\s*:\\**\\s*(.*)$`, 'i').exec(l)
        if (m) return clean(m[1].replace(/\*\*$/, ''))
      }
      return ''
    }
    const link = field(/link|url|repo|source/)
    const url = firstUrl(link) || firstUrl(first) || firstUrl(rest.join('\n'))
    if (!url || !title) continue
    const licence = field(/licen[cs]e/) || 'unknown'
    const pick = field(/top pick|best pick|recommended/)
    const why = field(/why (?:it )?ranks? (?:here|this)|why here|why this rank|rank(?:ing)? reason|ranked here because|reason/)
    const rankLine = /^\d{1,2}/.exec(field(/rank/))
    order.push(rankLine ? Number(rankLine[0]) : number ? Number(number[1]) : findings.length + 1)
    // GitHub finds: how alive it is, how well it fits, and how the worker suggests reusing it.
    const github = !!githubRepoOf(url)
    const lastCommit = github ? field(/last commit|last release|last update(?:d)?|updated/).slice(0, 80) : ''
    const stars = github ? field(/stars?/).slice(0, 40) : ''
    const fit = github ? field(/fit|how well it fits/).slice(0, 300) : ''
    const licenceClass = classifyLicence(licence)
    let reuse = github ? reuseModeOf(field(/reuse|use it/)) : undefined
    if (reuse && reuse !== 'ideas' && !mayCopyCode(licenceClass)) reuse = 'ideas' // the licence decides: ideas only
    findings.push({
      title: title.replace(/\s*\(https?:[^)]*\)\s*$/, '').slice(0, 160),
      url,
      what: field(/what|description|summary/).slice(0, 600),
      licence: licence.slice(0, 80),
      licenceClass,
      signals: field(/signals?|quality|stars/).slice(0, 300),
      borrow: field(/borrow|take|use|learn/).slice(0, 600),
      ...(lastCommit ? { lastCommit } : {}),
      ...(stars ? { stars } : {}),
      ...(fit ? { fit } : {}),
      ...(reuse ? { reuse } : {}),
      // Read the rank fields; ranked() below decides whether this report has any.
      ...(starred || (pick && !/^(no|false|n)\b/i.test(pick)) ? { topPick: true } : {}),
      ...(why ? { whyRank: why.slice(0, 300) } : {})
    })
  }
  if (!findings.length) return null
  const ranked = rankFindings(findings, order)
  return {
    topic: topic.slice(0, 120) || findings[0].title,
    findings: ranked.findings,
    verdict,
    recommendation: recommendation.slice(0, 1200),
    ...(ranked.ranked ? { ranked: true } : {}),
    ...(forUser ? { forUser } : {}),
    ...(fewOtherSources ? { fewOtherSources } : {})
  }
}

// The "For the user" block's lines: "- Researched: …", "- Decision: …", "- Option 2: …",
// "- Why option 1: …". Null without a decision line.
function parseForUser(lines: string[]): ForUser | undefined {
  let researched = ''
  let decision = ''
  let why = ''
  let purpose: ResearchPurpose | undefined
  let answer = ''
  let nextRequest = ''
  let nextNone = ''
  const whys: Record<number, string> = {}
  const options: string[] = []
  for (const raw of lines) {
    const m = /^\s*(?:[-*]|\d+[.)])?\s*\**\s*([a-z][a-z ]*?\d*)\s*\**\s*:\s*\**\s*(.*)$/i.exec(raw)
    if (!m) continue
    const label = m[1].toLowerCase().replace(/\s+/g, ' ').trim()
    if (/^(research )?purpose$/.test(label)) {
      purpose = purposeWords(m[2]) ?? purpose
      continue
    }
    // The suggested request keeps the researcher's own words (it becomes the owner's message when he uses it), Markdown marks aside.
    if (/^(suggested )?next (request|step)$/.test(label)) {
      const said = clean(m[2].replace(/\*\*/g, '').replace(/^["“](.*)["”]$/, '$1'))
      const none = /^(none|nothing|no request)\b[\s:.,–—-]*/i.exec(said)
      if (none) nextNone = plainWords(said.slice(none[0].length)).slice(0, 300) || 'Nothing more needs doing.'
      else if (said && !/^</.test(said)) nextRequest = said.slice(0, 1000)
      continue
    }
    const text = plainWords(m[2].replace(/\*\*$/, ''))
    if (!text) continue
    if (/^(answer|what i found|found|short answer)$/.test(label)) {
      answer = text.slice(0, 400)
      continue
    }
    const opt = /^option (\d{1,2})$/.exec(label)
    if (opt) {
      const n = Number(opt[1])
      if (n >= 1 && n <= MAX_FINDINGS) options[n - 1] = text.slice(0, 240)
    } else if (/^why\b/.test(label)) {
      // "Why option 2": that option's own reason; plain "Why" (or "Why option 1") is the top pick's.
      const n = /^why (?:option )?(\d{1,2})$/.exec(label)
      if (n && Number(n[1]) >= 2 && Number(n[1]) <= MAX_FINDINGS) whys[Number(n[1])] = text.slice(0, 300)
      else why = text.slice(0, 300)
    } else if (/^(decision|what i need|the decision)$/.test(label)) decision = text.slice(0, 300)
    else if (/^(researched|what i researched|research)$/.test(label)) researched = text.slice(0, 300)
  }
  // An information-only report may leave the decision out: it has nothing to decide.
  if (!decision && (answer || purpose === 'info')) decision = 'None: this research was for information only.'
  if (!decision) return undefined
  const none = /^(none|no decision( needed)?|nothing( to decide)?)\b[\s:.,–—-]*/i.exec(decision)
  const filled = Array.from({ length: options.length }, (_, i) => options[i] ?? '')
  return {
    ...(researched ? { researched } : {}),
    decision: none ? decision.slice(none[0].length).trim() || 'Nothing to decide here.' : decision,
    ...(none ? { noDecision: true } : {}),
    options: filled,
    ...(why ? { why } : {}),
    ...(Object.keys(whys).length ? { whys } : {}),
    ...(purpose ? { purpose } : {}),
    ...(answer ? { answer } : {}),
    ...(nextRequest ? { nextRequest } : {}),
    ...(nextNone && !nextRequest ? { nextNone } : {})
  }
}

// Text without Markdown or code formatting, for the "What I need from you" box: links keep their
// words, bold and headings lose their marks, and `codeLike_names` become plain words ("code like names").
export function plainWords(text: string): string {
  return clean(
    String(text ?? '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/`([^`]*)`/g, (_m, code: string) =>
        code
          .replace(/["'[\]{}()<>]/g, ' ')
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/[_./\\:=@-]+/g, ' ')
          .toLowerCase()
      )
      .replace(/\*\*|__|`/g, '')
      .replace(/\s+([,.;:!?])/g, '$1')
  )
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// Best first, one top pick, a rank on each. A report with no top pick and no reasons is an
// older (unranked) one: left exactly as written, with no rank, badge or reason.
function rankFindings(list: PriorArtFinding[], order: number[]): { findings: PriorArtFinding[]; ranked: boolean } {
  const ranked = list.some((f) => f.topPick || f.whyRank)
  if (!ranked) return { findings: list, ranked: false }
  const sorted = list
    .map((f, i) => ({ f, i, n: order[i] ?? i + 1 }))
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .map((x) => x.f)
  const pick = sorted.findIndex((f) => f.topPick)
  if (pick > 0) sorted.unshift(...sorted.splice(pick, 1)) // the top pick always leads
  // #1 is always a top pick; any other finding the worker marked too (they combine well) stays one.
  return { findings: sorted.map((f, i) => ({ ...f, rank: i + 1, topPick: i === 0 || !!f.topPick })), ranked: true }
}

// ---- The saved file (.vibedeck/research/<date>-<slug>.md) ----

export function slugOf(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '')
  return slug || 'research'
}

// "2026-10-07-three-js-fire-effects.md", in local time.
export function researchFileName(topic: string, at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${slugOf(topic)}.md`
}

// The file: a small header, then the worker's report as it wrote it.
export function researchMarkdown(report: PriorArtReport, raw: string, meta: { at: Date; task?: string }): string {
  const lines = [`<!-- Saved by Evani.App's research worker on ${meta.at.toISOString()}. Licences as found then: check again before copying any code. -->`, '']
  if (meta.task) lines.push(`Asked: ${clean(meta.task).slice(0, 300)}`, '')
  const at = raw.search(/^#{1,3}\s*Prior art\b/im)
  lines.push((at >= 0 ? raw.slice(at) : raw).trim(), '')
  // Plain lines a later reader (or worker) can scan, even if the report's own format drifts.
  lines.push('---', '', `Verdict: ${VERDICT_LABEL[report.verdict]}`, '')
  if (report.ranked) lines.push('Ranked from most to least recommended; #1 is the top pick.', '')
  for (const f of report.findings) {
    const rank = f.rank ? ` Rank ${f.rank}${f.topPick ? ' (top pick)' : ''}${f.whyRank ? `: ${f.whyRank}` : ''}` : ''
    lines.push(`- ${f.title}: ${f.url} (licence: ${f.licence}, ${LICENCE_LABEL[f.licenceClass].text.toLowerCase()})${rank}`)
  }
  return lines.join('\n') + '\n'
}

// ---- The card in the chat ----

// 'use': one approach (`index`, 0-based) or several that go together (`indexes`, ascending, `index` is the
// first of them). Cards picked before several could be picked have `index` only.
// `modes`: for a GitHub project the card asked about ("Should we use it?"), how the user wants it used,
// by its 0-based place. A ticked GitHub find without one gets the card's recommended way (modeFor).
export type PriorArtChoice = { kind: 'use'; index: number; indexes?: number[]; modes?: Record<number, ReuseMode> } | { kind: 'fresh' }

// The findings a pick uses: none for Build fresh, else every approach picked, in the card's order.
export function choiceIndexes(choice: PriorArtChoice | undefined): number[] {
  if (!choice || choice.kind !== 'use') return []
  const list = Array.isArray(choice.indexes) && choice.indexes.length ? choice.indexes : [choice.index]
  return [...new Set(list.filter((i) => Number.isInteger(i) && i >= 0))].sort((a, b) => a - b)
}

// A pick made of the ticks on the card: one tick is the same pick as before, several list them.
// `modes`: how to use a GitHub project the card asked about; only places that are ticked, with a known way, are kept.
export function useChoice(indexes: readonly number[], modes?: unknown): PriorArtChoice {
  const list = [...new Set(indexes)].filter((i) => Number.isInteger(i) && i >= 0).sort((a, b) => a - b)
  if (!list.length) throw new Error('Tick at least one approach.')
  const kept = cleanModes(modes, list)
  const base: PriorArtChoice = list.length === 1 ? { kind: 'use', index: list[0] } : { kind: 'use', index: list[0], indexes: list }
  return kept ? { ...base, modes: kept } : base
}

// A pick's reuse ways, cleaned: known ways only, for ticked places only (none: undefined).
export function cleanModes(raw: unknown, ticked: readonly number[]): Record<number, ReuseMode> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<number, ReuseMode> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const i = Number(k)
    if (Number.isInteger(i) && ticked.includes(i) && isReuseMode(v)) out[i] = v
  }
  return Object.keys(out).length ? out : undefined
}

// ---- "We found a ready-made project on GitHub that does this. Should we use it?" ----
// When a recommended finding is a GitHub project that is free to use and change (a permissive
// licence), the card asks about it plainly, with four choices. The visible words carry no licence
// names, version numbers or jargon; the licence and link sit in the offer's closed Details.

export type GithubAnswer = ReuseMode | 'skip'

export interface GithubChoice {
  answer: GithubAnswer
  label: string
  consequence: string // one plain line: what happens if the user picks it
}

export interface GithubOffer {
  index: number // the finding's 0-based place on the card
  question: string
  note: string // one plain line on what its licence lets us do
  choices: GithubChoice[]
  recommended: ReuseMode
  why: string
  details: { repo: string; url: string; licence: string; lastCommit?: string; stars?: string; fit?: string }
}

export const GITHUB_QUESTION = 'We found a ready-made project on GitHub that does this. Should we use it?'
export const GITHUB_FREE_NOTE = "It's free to use and change, as long as we keep a note of who made it."

export const GITHUB_CHOICES: readonly GithubChoice[] = [
  { answer: 'as-is', label: 'Use it as it is', consequence: 'We bring it into your project unchanged, with a note crediting who made it.' },
  { answer: 'adapt', label: 'Adapt it and make it our own', consequence: 'We start from it and reshape it to fit your project, still crediting who made it.' },
  { answer: 'ideas', label: 'Just take ideas from it', consequence: 'We learn from how it works, then write all of our own.' },
  { answer: 'skip', label: "Don't use it", consequence: 'We leave this project out and go with your other choices.' }
]

const MODE_WHY: Record<ReuseMode, string> = {
  'as-is': 'It already does what we need, so using it unchanged saves the most work.',
  adapt: 'It does most of what we need, and making it our own lets it fit your project properly.',
  ideas: "It's worth learning from, but it doesn't fit well enough to bring in."
}

// The finding the card asks about: the first recommended one (ranked reports; else the first)
// that is a GitHub repo free to use and change. None: the card asks nothing extra.
export function githubOffer(report: PriorArtReport): GithubOffer | undefined {
  const index = report.findings.findIndex(
    (f, i) => (report.ranked ? i === 0 || !!f.topPick : i === 0) && isGithubFinding(f) && mayCopyCode(f.licenceClass)
  )
  if (index < 0) return undefined
  const f = report.findings[index]
  const recommended: ReuseMode = f.reuse ?? (report.verdict === 'library' ? 'as-is' : report.verdict === 'fresh' ? 'ideas' : 'adapt')
  return {
    index,
    question: GITHUB_QUESTION,
    note: GITHUB_FREE_NOTE,
    choices: [...GITHUB_CHOICES],
    recommended,
    why: MODE_WHY[recommended],
    details: {
      repo: githubRepoOf(f.url),
      url: f.url,
      licence: f.licence,
      ...(f.lastCommit ? { lastCommit: f.lastCommit } : {}),
      ...(f.stars ? { stars: f.stars } : {}),
      ...(f.fit ? { fit: f.fit } : {})
    }
  }
}

// How a picked finding is to be used: the user's answer on the card, else (a phone, "I'm away", an
// older card) the card's recommended way for the GitHub project it asked about. None for other findings.
export function modeFor(report: PriorArtReport, choice: PriorArtChoice, index: number): ReuseMode | undefined {
  if (choice.kind !== 'use' || !choiceIndexes(choice).includes(index)) return undefined
  const f = report.findings[index]
  const asked = choice.modes?.[index]
  if (asked) return mayCopyCode(f?.licenceClass ?? 'unknown') ? asked : 'ideas'
  const offer = githubOffer(report)
  return offer?.index === index ? offer.recommended : undefined
}

// What the implementing worker's brief must say for each way (the orchestrator passes it on).
export function reuseRule(mode: ReuseMode, f: Pick<PriorArtFinding, 'title' | 'url' | 'licence'>): string {
  const credit = `a credit line (${f.title}, ${f.url}, ${f.licence} licence)`
  if (mode === 'as-is')
    return `The user chose to use it as it is: copy it in (or add it as a dependency) unchanged, keep its LICENSE file with it and add ${credit} to the project's credits.`
  if (mode === 'adapt')
    return `The user chose to adapt it and make it our own: start from its code, then reshape it to fit; keep its LICENSE file (its copyright notice) and add ${credit} to the project's credits.`
  return 'The user chose ideas only: learn from how it works and write our own code; copy none of its code.'
}

const MODE_WORDS: Record<ReuseMode, string> = { 'as-is': 'using it as it is', adapt: 'adapting it to make it our own', ideas: 'taking ideas only' }

// "1", "1 and 5", "1, 2 and 5" (1-based, as the card numbers them).
export function numbersPhrase(places: readonly number[]): string {
  const n = places.map((p) => String(p + 1))
  return n.length <= 1 ? (n[0] ?? '') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`
}

// The button that closes an open card without a pick: "OK, close" on a card with nothing to decide.
export const dismissLabel = (noDecision: boolean): string => (noDecision ? 'OK, close' : 'Dismiss')

// The history line of a card you dismissed.
export const DISMISSED_WHY = 'Dismissed by you'

export interface PriorArtCard {
  id: string
  projectId: string
  report: PriorArtReport
  file?: string // the saved report, relative to the project folder (".vibedeck/research/…")
  task?: string // what the research worker was asked (its task title)
  choice?: PriorArtChoice // what you picked (then the buttons are done)
  chosenAt?: number // when you picked (cards picked before this was kept have none)
  // After the pick: the workers the orchestrator started since (agent ids) still running,
  // and when the last of them finished. Shown as "being built" / "It's been built".
  building?: string[]
  builtAt?: number
  questions?: PriorArtQuestion[] // what you asked about the report (never a pick)
  // Closed without a pick because the work it was for already started or finished (or the
  // orchestrator said so): the card stays in the chat as history, with no buttons, and its
  // "needs you" item is settled. The saved report is never touched. Older cards have none.
  closed?: { at: number; why: string }
  // You pressed Dismiss / OK, close: closed as your own choice (the request's research gate counts it
  // as settled, no approach picked, nothing built). `closed.why` is DISMISSED_WHY.
  dismissed?: true
  // What the research was for (ORCH-34, decidePurpose): 'info' shows it for reading only ("What I found"),
  // 'approach' asks for a pick. Cards from before this was kept have none and keep the picker (cardPurpose).
  purpose?: ResearchPurpose
  at: number
}

// ---- The one-line look of a closed card ----
// Cut on a whole word with an ellipsis, never mid-word.
export function cutOnWord(text: string, max: number): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const head = t.slice(0, max)
  const sp = head.lastIndexOf(' ')
  return `${(sp > max * 0.5 ? head.slice(0, sp) : head).replace(/[\s.,;:!?…-]+$/, '')}…`
}

// The stored reason ("Built: <commit subject>", "Started: <task>", "Finished: <task>", or the
// orchestrator's own) as one short line. Older cards were stored cut at a fixed length, possibly
// in the middle of a word: a reason that long is treated as cut, so its last, partial word goes.
const STORED_CUT: Record<string, number> = { Built: 100, Started: 120, Finished: 120 }
export function closedLine(why: string, max = 90): string {
  let t = (why ?? '').replace(/\s+/g, ' ').trim().replace(/^Closed:\s*/i, '')
  const m = /^(Built|Started|Finished):\s*(.*)$/.exec(t)
  if (m && m[2].length >= STORED_CUT[m[1]]) {
    const sp = m[2].lastIndexOf(' ')
    t = `${m[1]}: ${sp > 0 ? m[2].slice(0, sp) : m[2]}…`
  }
  t = t.replace(/[.]+$/, '')
  return t ? cutOnWord(t, max) : 'the work has started'
}

// A card still waiting for a pick: not picked, not closed.
export const cardIsOpen = (c: Pick<PriorArtCard, 'choice' | 'closed'>): boolean => !c.choice && !c.closed

// ---- Linking a worker's task to a report ----
// A task is "for" a report when its text (title and brief) names the report's saved file
// (the full ".vibedeck/research/…md" path or just the file name) or the report's full topic
// title, ignoring case. Strict on purpose: nothing looser (a few shared words) counts, so an
// unrelated task never closes a card. A topic title is only used when it is long enough to be
// specific (two words, 12 letters or more).

const squash = (s: string) => s.toLowerCase().replace(/\\/g, '/').replace(/\s+/g, ' ')

export function taskMentionsReport(text: string, card: { file?: string; report: { topic: string } }): boolean {
  const t = squash(text ?? '')
  if (!t) return false
  const file = squash(card.file ?? '').trim()
  if (file) {
    const name = file.slice(file.lastIndexOf('/') + 1)
    if (t.includes(file) || (name.length >= 8 && t.includes(name))) return true
  }
  const topic = squash(card.report.topic ?? '').replace(/[.:\s]+$/, '').trim()
  if (topic.length >= 12 && topic.includes(' ') && t.includes(topic)) return true
  return mentionsTopicSlug(text, card.report.topic)
}

// The topic as its file's slug, with no length cap ("Codemagic free plan, YAML" -> "codemagic-free-plan-yaml").
const fullSlug = (text: string) =>
  (text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

// The text names the report's topic slug (the part of its file name after the date, as in
// "codemagic-free-plan-yaml-and-api-for-an-electron-m"), or the topic written with other
// punctuation. Only a specific slug counts: three words or more and 16 letters or more. A slug
// the file name cut short may end mid-word; a whole one has to end on a word.
export function mentionsTopicSlug(text: string, topic: string): boolean {
  const whole = fullSlug(topic)
  const slug = slugOf(topic)
  if (slug.length < 16 || slug.split('-').length < 3) return false
  const t = `-${fullSlug(text)}-`
  return whole.length > slug.length ? t.includes(`-${slug}`) : t.includes(`-${slug}-`)
}

const TOPIC_STOP = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'your', 'our', 'new', 'how', 'use', 'using', 'add', 'adds'])
const stem = (w: string) => (w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) : w.length > 4 && w.endsWith('es') ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)

// The distinctive words of a title: lower case, 3+ letters, no filler, lightly stemmed ("monitoring" and "monitor" match).
export function titleWords(text: string): string[] {
  const words = (text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !TOPIC_STOP.has(w)).map(stem)
  return [...new Set(words)]
}

// A commit "is" the report's work when its subject shares at least three distinctive words
// with the report's topic, and at least half of the topic's words. (The one-off clean-up of
// old cards uses it when no task named the report's file.)
export function commitMatchesTopic(subject: string, topic: string): boolean {
  const want = titleWords(topic)
  if (want.length < 3) return false
  const have = new Set(titleWords(subject))
  const shared = want.filter((w) => have.has(w)).length
  return shared >= 3 && shared * 2 >= want.length
}

// ---- The "What I need from you" box at the top of the card ----
// From the report's "For the user" block, or, for reports from before it, built from what
// they have: the option titles and reasons without their code formatting. No model calls.

export interface NeedOption {
  n: number // 1-based, as the card numbers it
  text: string // everyday words
  recommended: boolean
  why?: string // a recommended option's own reason, when the report gives one (the first one's is `WhatINeed.why`)
}

export interface WhatINeed {
  researched: string
  decision: string // what to decide, or that nothing needs deciding
  noDecision: boolean
  options: NeedOption[]
  why?: string // why the recommended option, one plain sentence
  answered?: string // "You chose option 1 (…) on 9 Oct. It's been built."
}

const firstSentence = (s: string) => (/^.*?[.!?](?=\s|$)/.exec(s)?.[0] ?? s).trim()
const endStop = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)
// A sentence plain enough for the box: no code marks, paths, addresses or symbols left after plainWords.
const looksPlain = (raw: string) => !/`|https?:|[\\/]\w|[{}[\]<>=]|\b[a-z]+[A-Z]\w*\b|\w_\w|\.\w{2,4}\b/.test(raw)

export function shortDate(at: number): string {
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

// A card a request's "Research first" step waits on (its parentRequest, or requests the report was
// attached to): it always asks for a pick, even when the report says nothing needs deciding.
export const cardGatesRequest = (card: { parentRequest?: unknown; linked?: readonly unknown[] }): boolean => !!card.parentRequest || !!card.linked?.length

export function whatINeed(card: Pick<PriorArtCard, 'report' | 'task' | 'choice' | 'chosenAt' | 'building' | 'builtAt'> & { parentRequest?: unknown; linked?: readonly unknown[] }): WhatINeed {
  const r = card.report
  const fu = r.forUser
  const topic = plainWords(r.topic).replace(/[.:]+$/, '')
  const top = r.ranked ? 0 : -1 // the first recommended option's index, when the report ranks them
  // The other recommended options (they combine well with the first): their own reasons, in plain words.
  const reasonOf = (i: number): string | undefined => {
    const f = r.findings[i]
    const given = fu?.whys?.[i + 1] || (f?.whyRank && looksPlain(f.whyRank) ? plainWords(f.whyRank) : '')
    return given ? endStop(given.replace(/\bfinding(s?) (?=#?\d)/gi, 'option$1 ').replace(/#(\d)/g, '$1')) : undefined
  }
  const options: NeedOption[] = r.findings.map((f, i) => {
    const recommended = r.ranked ? i === 0 || !!f.topPick : false
    const why = recommended && i > 0 ? reasonOf(i) : undefined
    return {
      n: i + 1,
      text: endStop((fu?.options[i] || plainWords(f.title).replace(/\s*\((?:approach only|top pick)\)\s*$/i, '')).replace(/[.]+$/, '')),
      recommended,
      ...(why ? { why } : {})
    }
  })
  const recommendedPlaces = options.filter((o) => o.recommended).map((o) => o.n - 1)
  let why: string | undefined
  if (top === 0) {
    const f = r.findings[0]
    const fromRec = r.recommendation
      .split(/(?<=[.!?])\s+/)
      .find((s) => looksPlain(s) && s.split(/\s+/).length >= 6)
    why = fu?.why || (f.whyRank && looksPlain(f.whyRank) ? plainWords(f.whyRank) : '') || (fromRec ? plainWords(fromRec) : '') || 'The researcher ranked it best for this project.'
    why = endStop(why.replace(/\bfinding(s?) (?=#?\d)/gi, 'option$1 ').replace(/#(\d)/g, '$1'))
  }
  const researched = endStop(fu?.researched || `I looked into how others already handle “${topic}”, so we can learn from them before we build it`)
  // "Decision: None" on a card a request waits on: the request still needs your go-ahead, so the card
  // asks for it with the recommended option(s) ticked (a "nothing to decide" card there left it stuck).
  const gated = cardGatesRequest(card)
  const noDecision = !!fu?.noDecision && !gated
  const goAhead = fu?.noDecision && gated
    ? `${endStop(fu.decision.charAt(0).toUpperCase() + fu.decision.slice(1))} Your request still waits for your go-ahead: ${recommendedPlaces.length ? 'my recommendation is ticked, so press the button below to carry on' : 'tick the option to carry on with, or press Build fresh'}`
    : ''
  const decision = endStop(
    goAhead ||
    fu?.decision ||
      (top === 0
        ? `Pick which approaches to build on, or build fresh. I recommend ${recommendedPlaces.length > 1 ? 'options' : 'option'} ${numbersPhrase(recommendedPlaces)}`
        : 'Pick which approach to build on, or build fresh')
  )
  return { researched, decision, noDecision, options, ...(why ? { why } : {}), ...(card.choice ? { answered: answeredLine(card, options) } : {}) }
}

// ---- The "What I found" box of an information-only card (ORCH-34) ----
// Read-only: the answer in one sentence, the recommendation, the finds and sources as a reading list with
// their links, and the suggested next request (the owner can edit it and put it into the chat's message box;
// nothing is sent or started from the card). No model calls.

export interface FoundItem {
  n: number // 1-based, as the card numbers it
  title: string
  url: string
  what: string // everyday words; '' when the report has none plain enough
}

export interface WhatIFound {
  researched: string
  answer: string // one plain sentence
  recommendation?: string // the researcher's recommendation in plain words (or its plain part), when there is one
  reading: FoundItem[]
  nextRequest?: string // a ready-written request in plain words, when the research recommends doing something
  nextNone?: string // why nothing is suggested, when it recommends doing nothing
}

export const WHAT_I_FOUND = 'What I found'

export function whatIFound(card: Pick<PriorArtCard, 'report'>): WhatIFound {
  const r = card.report
  const fu = r.forUser
  const topic = plainWords(r.topic).replace(/[.:]+$/, '')
  const sentences = r.recommendation.split(/(?<=[.!?])\s+/).filter((s) => looksPlain(s) && s.split(/\s+/).length >= 4).map(plainWords)
  const noDecisionWhy = fu?.noDecision && fu.decision && !/^(nothing to decide here|this research was for information only)\.?$/i.test(fu.decision) ? fu.decision : ''
  const answer = endStop(fu?.answer || noDecisionWhy || sentences[0] || `Here is what I found about “${topic}”`)
  const rest = sentences.filter((s) => s !== answer && s !== fu?.answer).join(' ')
  const reading = r.findings.map((f, i) => {
    const plain = fu?.options[i] && looksPlain(fu.options[i]) ? fu.options[i] : f.what && looksPlain(f.what) ? plainWords(f.what) : ''
    return { n: i + 1, title: plainWords(f.title) || f.title, url: f.url, what: plain ? endStop(plain.replace(/[.]+$/, '')) : '' }
  })
  return {
    researched: endStop(fu?.researched || `I looked into “${topic}” for you`),
    answer,
    ...(rest ? { recommendation: rest } : {}),
    reading,
    ...(fu?.nextRequest ? { nextRequest: fu.nextRequest } : {}),
    ...(!fu?.nextRequest && fu?.nextNone ? { nextNone: endStop(fu.nextNone) } : {})
  }
}

function answeredLine(card: Pick<PriorArtCard, 'choice' | 'chosenAt' | 'building' | 'builtAt'>, options: NeedOption[]): string {
  const c = card.choice!
  const on = card.chosenAt ? ` on ${shortDate(card.chosenAt)}` : ''
  const places = choiceIndexes(c)
  const said = (i: number) => {
    const words = (options[i]?.text ?? 'a finding').replace(/[.]+$/, '')
    const mode = c.kind === 'use' && c.modes?.[i]
    return mode ? `${words}, ${MODE_WORDS[mode]}` : words
  }
  const what =
    c.kind === 'fresh'
      ? `You chose to build it fresh${on}`
      : places.length > 1
        ? `You chose options ${numbersPhrase(places)} (${places.map(said).join('; ')})${on}`
        : `You chose option ${c.index + 1} (${said(c.index)})${on}`
  const status = card.builtAt
    ? "It's been built."
    : card.building?.length
      ? "It's being built."
      : card.chosenAt
        ? `A worker will build it ${c.kind === 'fresh' ? 'from scratch' : 'this way'} next.`
        : 'It went to the builders.'
  return `${what}. ${status}`
}

// A question or challenge sent from the card. `option` is the 1-based place on the card.
export interface PriorArtQuestion {
  text: string
  option?: number
  at: number
}

export const priorArtItemId = (cardId: string) => `prior-art-${cardId}`

export const PRIOR_ART_HEAD = '[Research first: the user chose]'
// A pick "I'm away" made with the card's top pick (its Recommended option), never the user's own.
export const PRIOR_ART_AWAY_HEAD =
  "[Research first: decided by Evani.App while the user is away, with the report's top pick. This is not the user's own choice; the user may still change it.]"

// What a button tells the orchestrator. `away`: "I'm away" picked it, not the user.
export function priorArtAnswer(card: Pick<PriorArtCard, 'report' | 'file'>, choice: PriorArtChoice, away = false): string {
  const head = away ? PRIOR_ART_AWAY_HEAD : PRIOR_ART_HEAD
  const where = card.file ? ` The full report is saved at ${card.file}.` : ''
  if (choice.kind === 'fresh') {
    return (
      `${head} Build fresh (prior art on "${card.report.topic}").` +
      ` Don't base the work on any of the findings; build our own. General ideas are fine as background, but copy no code from them.${where}`
    )
  }
  const places = choiceIndexes(choice)
  // A GitHub project the card asked about: which project, and exactly how the user wants it used.
  const githubLine = (x: PriorArtFinding, i: number): string => {
    const mode = modeFor(card.report, choice, i)
    if (!mode) return ''
    const asked = choice.kind === 'use' && !!choice.modes?.[i]
    return ` GitHub project ${githubRepoOf(x.url) || x.url}, mode: ${mode}${asked ? '' : " (the card's recommended way; not picked by hand)"}. ${reuseRule(mode, x)}`
  }
  if (places.length > 1) {
    // Several approaches that go together: each one listed on its own, with its own licence rule.
    const found = places.map((i) => card.report.findings[i])
    if (found.some((x) => !x)) throw new Error('That finding is no longer on the card.')
    const lines = found.map((x, n) => {
      const ideasOnly = !mayCopyCode(x.licenceClass) || modeFor(card.report, choice, places[n]) === 'ideas'
      const rule = ideasOnly
        ? `(licence ${x.licence} means ideas only: borrow the approach and write our own code; copy none of its code.)`
        : `(licence ${x.licence} is permissive: borrow the approach; code may be copied only with attribution: keep its licence file and copyright notice and add a credit line saying where it came from.)`
      return `${n + 1}. Option ${places[n] + 1}: ${x.title} (${x.url}).${x.borrow ? ` What to borrow: ${x.borrow}` : ''} ${rule}${githubLine(x, places[n])}`
    })
    return (
      `${head} Use these ${places.length} approaches together (prior art on "${card.report.topic}"). ` +
      `${away ? "These were picked" : "The user ticked exactly these"} and left the other options out:\n${lines.join('\n')}\n` +
      `Put all of them in the implementing worker's brief, each with its link and its own licence rule.${where}`
    )
  }
  const at = places[0] ?? choice.index
  const f = card.report.findings[at]
  if (!f) throw new Error('That finding is no longer on the card.')
  const rule =
    !mayCopyCode(f.licenceClass) || modeFor(card.report, choice, at) === 'ideas'
      ? `Its licence (${f.licence}) means ideas only: borrow the approach and write our own code; copy none of its code.`
      : `Its licence (${f.licence}) is permissive: borrow the approach; code may be copied only with attribution (keep its licence file and copyright notice and add a credit line saying where it came from).`
  return (
    `${head} Use this approach: ${f.title} (${f.url}).` +
    (f.borrow ? ` What to borrow: ${f.borrow}` : '') +
    ` Put this in the implementing worker's brief, with the link. ${rule}${githubLine(f, at)}${where}`
  )
}

// ---- Questions and challenges on the card ----

export const PRIOR_ART_QUESTION_HEAD = '[Research question]'
export const MAX_QUESTION_CHARS = 2000

// True for a message made by priorArtQuestion: a question, never an approval.
export const isPriorArtQuestion = (text: string): boolean => text.trimStart().startsWith(PRIOR_ART_QUESTION_HEAD)

// What a question tells the orchestrator: the report (title and saved file), the option if
// one was named, then the user's words exactly as typed. `option` is 1-based (as the card shows it).
export function priorArtQuestion(card: Pick<PriorArtCard, 'report' | 'file'>, question: string, option?: number): string {
  const q = question.trim()
  if (!q) throw new Error('Type a question first.')
  const f = option ? card.report.findings[option - 1] : undefined
  if (option && !f) throw new Error('That option is no longer on the card.')
  const where = card.file ? ` (${card.file})` : ''
  const about = f ? ` About option #${option} ${f.title}:` : ''
  return `${PRIOR_ART_QUESTION_HEAD} Report: ${card.report.topic}${where}.${about} ${q}`
}

// ---- The prompt engineer's "Research first" toggle ----
// On for new features, effects, algorithms and integrations; off for fixes and tweaks.
// You can flip it on the card; the confirmed brief then tells the orchestrator.

const FIX =
  /\b(fix(es|ed|ing)?|bug(s|gy)?|broken|crash(es|ing)?|error|typo|tweak|adjust|nudge|rename|bump|wording|copy ?edit|padding|margin|spacing|align|colou?r of|revert|undo|regression|doesn'?t work|not working|stopped working|wrong)\b/i
const NEW = /\b(add|build|create|implement|make|new|introduce|integrate|generate|support|design|prototype|port)\b/i
// Things where someone has very likely done it before, and done it well.
const PRIOR_ART_RICH =
  /\b(effects?|shaders?|particles?|fire|smoke|water|fluid|clouds?|fog|explosions?|post[- ]?processing|bloom|procedural|terrain|noise|physics|simulation|ray ?(tracing|marching)|path ?finding|algorithm|integration|integrate|api|sdk|plugin|parser|sync|webgl|webgpu|three(\.?js)?|r3f|animation|visuali[sz]ation|charts?|editor|engine|generator|recogni[sz]ation|speech|ocr|ai|llm|search|recommend\w*|compression|encryption|auth(entication)?|oauth|realtime|multiplayer|netcode|collaborative|crdt)\b/i

// What the prompt engineer decided about research for this request (its own judgement,
// not a rule): shown to the user as the first assumption, so they can disagree.
export interface ResearchDecision {
  needed: boolean
  topic?: string // what it would research, a few words
  why?: string // one plain sentence: what the research would settle
  assumption?: number // where "I'd research … first because …" sits in the assumptions list
}

const RESEARCH_WORDS = /\bresearch/i

// The engineer's answer folded into its assumptions. Research is only worth it for
// something new where what's learnt would change what gets built, so small changes
// (size S) and anything that isn't work never get it. When it is needed, the plain
// sentence "I'd research X first because …" becomes the first assumption (the model's
// own wording if it wrote one). No answer (an older reply): no decision, assumptions as they were.
export function applyResearchDecision(
  raw: { needed?: unknown; topic?: unknown; why?: unknown } | undefined,
  assumptions: string[],
  ctx: { intent: 'work' | 'question' | 'chat'; size?: StepSize },
  maxAssumptions = 5
): { assumptions: string[]; decision?: ResearchDecision } {
  if (!raw || typeof raw.needed !== 'boolean') return { assumptions }
  const text = (v: unknown, max: number) => (typeof v === 'string' ? clean(v).slice(0, max) : '')
  const topic = text(raw.topic, 80).replace(/[.:]+$/, '')
  const why = text(raw.why, 240).replace(/[.]+$/, '')
  if (!raw.needed || ctx.intent !== 'work' || ctx.size === 'S') return { assumptions, decision: { needed: false, ...(why ? { why } : {}) } }
  const reason = why || 'others have probably solved this already, and what they learnt could save rework'
  const own = assumptions.findIndex((a) => /^i'?d research\b/i.test(a.trim()))
  if (own >= 0) return { assumptions, decision: { needed: true, ...(topic ? { topic } : {}), why: reason, assumption: own } }
  const sentence = `I'd research ${topic || 'this'} first because ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`
  const rest = assumptions.filter((a) => !RESEARCH_WORDS.test(a)).slice(0, Math.max(0, maxAssumptions - 1))
  return { assumptions: [sentence, ...rest], decision: { needed: true, ...(topic ? { topic } : {}), why: reason, assumption: 0 } }
}

export function researchDefault(input: {
  original: string
  title?: string
  goal?: string
  size?: StepSize
  intent?: 'work' | 'question' | 'chat'
  decision?: ResearchDecision // the prompt engineer's own call; without it, the word-based guess below
}): boolean {
  if (input.intent && input.intent !== 'work') return false
  if (input.decision) return input.decision.needed
  const text = [input.original, input.title, input.goal].filter(Boolean).join(' \n ')
  const rich = PRIOR_ART_RICH.test(text)
  const fresh = NEW.test(text)
  const fix = FIX.test(input.original) || FIX.test(input.title ?? '')
  if (fix && !(fresh && rich && input.size !== 'S')) return false
  if (rich && (fresh || input.size !== 'S')) return true
  return fresh && (input.size === 'L' || input.size === 'XL')
}

// The toggle's value: yours if you flipped it (or crossed out the "I'd research…" assumption), else the default.
export function researchFirstOf(
  answers: { research?: boolean; assumptions?: Record<number, boolean> } | undefined,
  input: Parameters<typeof researchDefault>[0]
): boolean {
  if (typeof answers?.research === 'boolean') return answers.research
  const at = input.decision?.assumption
  if (at !== undefined && answers?.assumptions?.[at] === false) return false
  return researchDefault(input)
}

// The line the confirmed brief carries. `why`: the engineer's reason, which the user has seen and not crossed out.
export function researchLine(on: boolean, why?: string): string {
  return on
    ? `Research first: yes.${why ? ` Reason: ${clean(why).replace(/\.+$/, '')}.` : ''} Before anyone builds this, hand the topic to the ${RESEARCHER} worker (prior art on GitHub, docs, articles, Reddit, X, Hacker News, blogs, examples; never only GitHub) ` +
        "unless a recent report in .vibedeck/research already covers it; wait for its Prior art card and the user's pick if they make one, " +
        `then put the chosen approach, links and licence rules in the implementing worker's brief. Put "${RESEARCH_PURPOSE_LINE.approach}" in the researcher's brief (ORCH-34).`
    : 'Research first: no. Skip the prior-art research for this one.'
}

// ---- Go-to sources: where the research worker looks first, per topic ----
// Settings > Chat & agents > Research first: a list for every project (unset: the
// defaults below), and a project's own topics added on top (the same topic name
// replaces the general one in that project).

export interface SourceTopic {
  topic: string // "three.js, WebGL and WebGPU"
  match: string[] // words that mean the task is about it ("three", "webgl", "shader")
  sources: string[] // addresses or short notes, checked first and in this order
}

export const DEFAULT_SOURCE_TOPICS: SourceTopic[] = [
  {
    topic: 'three.js, WebGL and WebGPU',
    match: ['three.js', 'threejs', 'three', 'webgl', 'webgpu', 'r3f', 'react-three-fiber', 'shader', 'glsl', 'wgsl', '3d'],
    sources: [
      'https://x.com/threejs (the three.js account, and the accounts it highlights and reposts)',
      'https://threejs.org/examples',
      'https://discourse.threejs.org',
      'https://github.com/mrdoob/three.js',
      'https://github.com/pmndrs'
    ]
  }
]

export const SOURCE_LIMITS = { topics: 30, match: 30, sources: 20, text: 300 }

// A saved list, cleaned up (anything malformed is dropped).
export function cleanSourceTopics(raw: unknown): SourceTopic[] {
  if (!Array.isArray(raw)) return []
  const words = (v: unknown, max: number) =>
    (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : [])
      .filter((x): x is string => typeof x === 'string')
      .map((x) => clean(x).slice(0, SOURCE_LIMITS.text))
      .filter(Boolean)
      .filter((x, i, all) => all.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i)
      .slice(0, max)
  const out: SourceTopic[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue
    const r = row as Partial<Record<keyof SourceTopic, unknown>>
    const topic = typeof r.topic === 'string' ? clean(r.topic).slice(0, 120) : ''
    const sources = words(r.sources, SOURCE_LIMITS.sources)
    if (!topic || !sources.length) continue
    if (out.some((t) => t.topic.toLowerCase() === topic.toLowerCase())) continue
    out.push({
      topic,
      match: words(r.match, SOURCE_LIMITS.match).map((w) => w.toLowerCase()),
      sources
    })
    if (out.length >= SOURCE_LIMITS.topics) break
  }
  return out
}

// The general list (the saved one, else the defaults) with the project's own on top.
export function sourceTopicsFor(general: unknown, project: unknown): SourceTopic[] {
  const base = general === undefined || general === null ? DEFAULT_SOURCE_TOPICS : cleanSourceTopics(general)
  const own = cleanSourceTopics(project)
  const replaced = new Set(own.map((t) => t.topic.toLowerCase()))
  return [...own, ...base.filter((t) => !replaced.has(t.topic.toLowerCase()))]
}

// The topics a piece of text is about (whole-word matches on the topic's words).
export function topicsMatching(topics: SourceTopic[], text: string): SourceTopic[] {
  const t = ` ${text.toLowerCase()} `
  const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return topics.filter((x) => x.match.some((w) => new RegExp(`(^|[^a-z0-9])${esc(w)}($|[^a-z0-9])`).test(t)))
}

// For the research worker's prompt.
export function sourcesPromptNote(topics: SourceTopic[]): string {
  if (!topics.length) return ''
  const lines = topics.map((t) => `- ${t.topic}${t.match.length ? ` (when the task mentions ${t.match.slice(0, 8).join(', ')})` : ''}: ${t.sources.join('; ')}`)
  return `Go-to sources: when the task is about one of these topics, check these first, in order, before searching widely (the user trusts them most):\n${lines.join('\n')}`
}

// What Settings shows (research:sources).
export interface ResearchSourcesView {
  general: SourceTopic[] // the list for every project (the defaults until you change it)
  custom: boolean // whether you changed it
  project?: SourceTopic[] // this project's own topics
  defaults: SourceTopic[]
}
