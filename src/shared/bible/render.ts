// The Evani Bible's core renderer (piece 5 of the one-rulebook work): every prompt carries each of its role's rules as one
// short core line with the rule's id ("… (ASK-01)"); the rule's full words are its detail, which reaches the agent just in
// time (bible/details.ts, through the step hooks) or through rules_read. A rule with no core line is carried in full: the
// owner's own safety guide, the folder rule, the key names, the project goal and other short or per-project words.
//
// Pure (no Electron, no node): the main side passes each rule's rendered words (the same texts the rulebook renders today,
// orchestrator.ts workerRuleTexts and codexSharedTools.ts codexRuleTexts) and the session's fields, so the core lines follow
// exactly the rules a session gets today, switch by switch.
//   - renderCoreRules: a helper's rules (Claude, Codex, a local model): rulebook.ts HELPER_RULES, in order.
//   - renderOrchestratorCore: the orchestrator's rules (ORCHESTRATOR_CORE below), with the project's data where it goes.
// Word budgets per role: tests/bibleBudget.test.mjs.

import { BIBLE, bibleById, type BibleEntry } from './index'
import { HELPER_RULES, has, NEEDS, type Rule, type RuleSession, type RuleTexts } from '../rulebook'
import { SPENDING_MONEY } from './cards'

/** The per-session values a core line can name. */
export interface CoreFields {
  code?: string // the owner-message code (OWN-01)
  folder?: string // the project folder
  budget?: number | string // the computer-use budget, in percent
  runLow?: string // the below-normal command
  project?: string // the project's name
  start?: string // the orchestrator's start tool ("the Agent tool", "run_worker")
  moveAt?: number | string // the bundle's move point, in percent
  tabs?: string // the optional tabs nobody installed (TOOL-19)
  tempSet?: string // a Codex sandbox's temp-folder line, put before every test or build (CODEX-01)
}

export const RULES_LEAD = 'Your rules, one line each with its id: rules_read gives any rule in full; a rule’s detail arrives when a step needs it.'

/** A core line's words, a {placeholder} counted as one. */
export const coreWords = (core: string): number => core.replace(/\{[a-zA-Z]+\}/g, 'X').trim().split(/\s+/).filter(Boolean).length

export function fillCore(core: string, f: CoreFields): string {
  return core.replace(/\{([a-zA-Z]+)\}/g, (m, k: keyof CoreFields) => (f[k] !== undefined && f[k] !== '' ? String(f[k]) : m))
}

/** The line a prompt carries for one rule: its core with the session's values, or its words in full; and its id. */
export function coreLine(e: BibleEntry, f: CoreFields, words?: string): string {
  const body = e.core ? fillCore(e.core, f) : (words ?? e.text ?? e.summary).trim()
  return `${body} (${e.id})`
}

// Tool names as Codex sees them (mcp__evani__) read as Claude's, so a Codex helper's words match the Bible's.
const asClaude = (s: string): string => s.split('mcp__evani__').join('mcp__vibedeck__')

/**
 * The Bible entries a rendered rule's words carry: the rule's own entry (by its rulebook id) and every entry whose words
 * appear inside them, in the order they appear; plus the words no entry covers (per-project lines such as the map's).
 * The own entry is left out when its words are a variant this session doesn't get and another entry covers them
 * (the living plan note instead of the plain one).
 */
export function entriesOf(ruleId: string, words: string): { entries: BibleEntry[]; rest: string; own: BibleEntry[] } {
  const w = asClaude(words)
  const own = BIBLE.filter((e) => e.rulebookId === ruleId)
  const inside = BIBLE.map((e) => ({ e, at: e.text ? w.indexOf(asClaude(e.text)) : -1 })).filter((x) => x.at >= 0 && x.e.text!.trim().length > 20)
  const covered = inside.filter((x) => !inside.some((y) => y !== x && y.at <= x.at && y.at + y.e.text!.length >= x.at + x.e.text!.length))
  const coveredChars = covered.reduce((n, x) => n + x.e.text!.length, 0)
  const ownInside = own.filter((e) => inside.some((x) => x.e === e))
  // The own entry stands for the whole rule when its words are built for the session (a sample text) and nothing covers most of them.
  const ownStands = own.filter((e) => !ownInside.includes(e) && coveredChars < w.length * 0.8)
  const entries = [...ownStands, ...inside.sort((a, b) => a.at - b.at).map((x) => x.e)].filter((e, i, all) => all.indexOf(e) === i)
  if (ownStands.length) return { entries, rest: '', own: ownStands }
  let rest = w
  for (const x of covered) rest = rest.split(asClaude(x.e.text!)).join(' ')
  rest = rest.replace(/\s+/g, ' ').trim()
  return { entries, rest: rest.split(/\s+/).filter(Boolean).length > 5 ? rest : '', own: [] }
}

export interface RenderedCore {
  text: string
  ids: string[] // the Bible ids carried, in order
  rules: string[] // the rulebook rules given
  left: { id: string; why: string }[]
}

/** A helper's rules as core lines, for one session (the same rules, in the same order, as rulebook.ts renderRules). */
export function renderCoreRules(session: RuleSession, texts: RuleTexts, fields: CoreFields, o: { scope?: 'worker' | 'every-agent'; rules?: readonly Rule[]; lead?: boolean } = {}): RenderedCore {
  const lines: string[] = []
  const ids: string[] = []
  const rules: string[] = []
  const left: { id: string; why: string }[] = []
  for (const r of o.rules ?? HELPER_RULES) {
    if (!r.roles.includes(session.role)) continue
    if (o.scope === 'every-agent' && r.scope !== 'every-agent') continue
    const missing = (r.needs ?? []).filter((n) => !has(session, n))
    if (missing.length) { left.push({ id: r.id, why: missing.map((n) => NEEDS[n] ?? n).join(', ') }); continue }
    const words = texts[r.variant?.(session) ?? r.id]?.trim()
    if (!words) continue
    rules.push(r.id)
    const { entries, rest, own } = entriesOf(r.id, words)
    if (!entries.length) { lines.push(words); continue }
    // A rule carried in full: its own words, once (the entries inside them are part of them).
    const whole = own.find((e) => !e.core)
    if (whole) { if (!ids.includes(whole.id)) { ids.push(whole.id); lines.push(coreLine(whole, fields, words)) } continue }
    for (const e of entries) {
      if (ids.includes(e.id)) continue
      ids.push(e.id)
      // A rule carried in full keeps the session's own words (its sample text is only for rules_read).
      lines.push(coreLine(e, fields, e.core ? undefined : own.includes(e) ? words : e.text))
    }
    if (rest) lines.push(rest)
  }
  const body = lines.join('\n')
  return { text: o.lead === false || !body ? body : `${RULES_LEAD}\n${body}`, ids, rules, left }
}

// ---- The orchestrator ----

/** What the orchestrator's prompt depends on: the switches and the project's data (each data line is carried in full). */
export interface OrchestratorData {
  primary?: boolean // the project chat can carry out an ordinary owner request
  chat?: string // a chat in Chats: its note (ORCH-26)
  goal?: string // the project goal's lines (WORK-09)
  roster: string // the worker roster's lines (names and what each is for): data
  openAiWorkers?: string // the OpenAI worker models line: data
  map?: boolean // the project has a map (REP-06)
  direct?: boolean // the orchestrator's direct abilities are on (ORCH-02, else ORCH-01)
  collab?: boolean // Evani.Collaborate's Labs switch is on (ORCH-27)
  keepGoal?: boolean // keep the goal moving is on (ORCH-16)
  plans?: boolean // living job plans (ORCH-18)
  rightSize?: boolean // the right-size add-in (ORCH-13)
  autoAccounts?: boolean // automatic accounts (ORCH-14)
  gpu?: string // the graphics-card line (SAFE-04)
  gpuBounded?: boolean // use the graphics card with bounded load (SAFE-17; off when the owner chose Never)
  otherProjects?: string // the other projects a message could belong to, by name (data after ORCH-25)
  optionalTabs?: string // the optional tabs nobody installed, by name and tab id (TOOL-19's {tabs})
  localTools?: string // the local tools line (TOOL-10)
  cloudFirst?: boolean // Evani Cloud first (TOOL-11)
  openAiPictures?: boolean // a ChatGPT subscription is signed in: OpenAI pictures through it first (TOOL-24)
  replyStyle?: string // the owner's reply style (WORK-10)
  keys?: string // the project's key names (SAFE-09)
  folder: string // the folder rule's words (OWN-04)
  selfUpdate?: string // this project is Evani.App itself (REPO-15)
  chrome?: boolean // Claude in Chrome is on (SAFE-06)
  desktop?: boolean // desktop apps are on (SAFE-07)
  guide?: string // the owner's safety guide, word for word (OWN-03)
  publishFree?: boolean // on Bypass with the owner's "ask before publishing something live" off (ASK-25)
  engineLines?: string // the lines only this engine's orchestrator has (ORCH-09), in full
  discovery?: boolean // its tools are found by search (TOOL-02)
}

type OrchItem = { id: string; when?: (d: OrchestratorData) => boolean; full?: (d: OrchestratorData) => string | undefined }

// Keep safety and ownership in every session. Specialist instructions remain
// available through rules_read and are added to relevant messages below.
const specialistRules: [RegExp, string[]][] = [
  [/\b(mail|email|inbox|domain|smtp|imap)\b/i, ['TOOL-04', 'TOOL-16']],
  [/\b(game|games|scene|voxel|playground|evani\.dev|3d|library|commons|tms|mesh)\b/i, ['TOOL-05', 'TOOL-07', 'TOOL-48', 'TOOL-31', 'TOOL-32', 'TOOL-33', 'TOOL-43']],
  [/\b(motion|film|video|animation|image|picture|render)\b/i, ['TOOL-17', 'TOOL-34']],
  [/\b(custom tab|tabs?|plugin|add-in)\b/i, ['TOOL-08', 'TOOL-09']],
  [/\b(research|approach|prior art|new feature)\b/i, ['ORCH-15', 'ORCH-34', 'WORK-07']],
  [/\b(workflow|recipe|repeatable)\b/i, ['WORK-24']],
  [/\b(threads?|stalled|stuck|blocked|restart|recover|repair|archive)\b/i, ['ORCH-05', 'ORCH-19', 'ORCH-21', 'ORCH-06', 'ORCH-29', 'ORCH-37']]
]
const deferred = new Set(specialistRules.flatMap(([, ids]) => ids))
export function projectRuleNote(text: string): string {
  const ids = specialistRules.flatMap(([match, rules]) => match.test(text) ? rules : [])
  const words = ids.map(id => bibleById(id)).flatMap(e => e?.core ? [coreLine(e, {})] : [])
  return words.length ? '<evani-work-route>' + words.join('\n') + '</evani-work-route>' : ''
}

// The orchestrator's rules in the order its prompt has carried them; `full`: the words come from the project's data.
export const ORCHESTRATOR_CORE: readonly OrchItem[] = [
  { id: 'ORCH-26', when: (d) => !!d.chat, full: (d) => d.chat },
  { id: 'ORCH-10', when: d => !d.primary },
  { id: 'ORCH-40', when: d => !!d.primary, full: () => bibleById('ORCH-40')?.text },
  { id: 'WORK-25' },
  { id: 'WORK-26' },
  { id: 'WORK-27' },
  { id: 'WORK-29' },
  { id: 'ASK-02' },
  // ASK-27 with what counts as spending money, word for word: the owner's rule of 2026-11-20 decides every card.
  { id: 'ASK-27', full: () => `${bibleById('ASK-27')?.core ?? ''} ${SPENDING_MONEY}` },
  { id: 'ASK-03' },
  { id: 'DEL-01' },
  { id: 'WORK-09', when: (d) => !!d.goal, full: (d) => d.goal },
  { id: 'ORCH-11' },
  { id: 'ORCH-12' },
  { id: 'ORCH-13', when: (d) => !d.primary && !!d.rightSize },
  { id: 'ORCH-14', when: (d) => !!d.autoAccounts },
  { id: 'ORCH-15' },
  { id: 'ORCH-34' },
  { id: 'ORCH-39' },
  { id: 'SAFE-14' },
  { id: 'REP-02' },
  { id: 'REP-07' },
  { id: 'REP-06', when: (d) => !!d.map },
  { id: 'ORCH-08' },
  { id: 'ORCH-33' },
  { id: 'OWN-01' },
  { id: 'ORCH-02', when: (d) => !d.primary && !!d.direct },
  { id: 'ORCH-01', when: (d) => !d.primary && !d.direct },
  { id: 'ORCH-27', when: (d) => !!d.collab },
  { id: 'ORCH-03', when: d => !d.primary },
  { id: 'ORCH-16', when: (d) => !!d.keepGoal },
  { id: 'OWN-02' },
  { id: 'RULES-01' },
  { id: 'ORCH-04', when: d => !d.primary },
  { id: 'ORCH-18', when: (d) => !!d.plans },
  { id: 'ORCH-17' },
  { id: 'MERGE-02' },
  { id: 'ASK-01' },
  { id: 'ASK-12' },
  { id: 'ASK-05' },
  { id: 'ASK-07' },
  { id: 'ASK-13' },
  { id: 'ASK-17' },
  { id: 'ASK-19' },
  { id: 'ASK-21' },
  { id: 'ASK-22' },
  { id: 'ASK-25', when: (d) => !!d.publishFree },
  { id: 'SAFE-03' },
  { id: 'ORCH-07' },
  { id: 'SAFE-04', when: (d) => !!d.gpu, full: (d) => d.gpu },
  { id: 'SAFE-17', when: (d) => !!d.gpuBounded },
  { id: 'ORCH-25' },
  { id: 'ORCH-35' },
  { id: 'ORCH-24' },
  { id: 'TOOL-01' },
  { id: 'TOOL-03' },
  { id: 'TOOL-04' },
  { id: 'TOOL-16' },
  { id: 'TOOL-05' },
  { id: 'TOOL-15' },
  { id: 'ORCH-05' },
  { id: 'ORCH-19' },
  { id: 'ORCH-20' },
  { id: 'ORCH-21' },
  { id: 'ORCH-06' },
  { id: 'ORCH-29' },
  { id: 'ORCH-30' },
  { id: 'ORCH-36' },
  { id: 'ORCH-37' },
  { id: 'ORCH-38' },
  { id: 'ORCH-23' },
  { id: 'WORK-07' },
  { id: 'WORK-21' },
  { id: 'WORK-23' },
  { id: 'WORK-24' },
  { id: 'SAFE-02' },
  { id: 'SAFE-29' },
  { id: 'OWN-05' },
  { id: 'OWN-06' },
  { id: 'ASK-09' },
  { id: 'ASK-10' },
  { id: 'ASK-15' },
  { id: 'ASK-11' },
  { id: 'TOOL-19', when: (d) => !!d.optionalTabs },
  { id: 'TOOL-07' },
  { id: 'TOOL-48' },
  { id: 'TOOL-31' },
  { id: 'TOOL-32' },
  { id: 'TOOL-33' },
  { id: 'TOOL-34' },
  { id: 'TOOL-43' },
  { id: 'TOOL-17' },
  { id: 'TOOL-18' },
  { id: 'TOOL-21' },
  { id: 'TOOL-10', when: (d) => !!d.localTools, full: (d) => d.localTools },
  { id: 'TOOL-08' },
  { id: 'TOOL-09' },
  { id: 'SAFE-05' },
  { id: 'QQ-02' },
  { id: 'QQ-04' },
  { id: 'CONC-01' },
  { id: 'TOOL-11', when: (d) => !!d.cloudFirst },
  { id: 'TOOL-24', when: (d) => !!d.openAiPictures },
  { id: 'TOOL-25' },
  { id: 'WORK-10', when: (d) => !!d.replyStyle, full: (d) => d.replyStyle },
  { id: 'SAFE-09', when: (d) => !!d.keys, full: (d) => d.keys },
  { id: 'OWN-04', full: (d) => d.folder },
  { id: 'REPO-15', when: (d) => !!d.selfUpdate, full: (d) => d.selfUpdate },
  { id: 'REPO-16', when: (d) => !!d.selfUpdate },
  { id: 'REPO-31', when: (d) => !!d.selfUpdate },
  { id: 'REPO-32', when: (d) => !!d.selfUpdate },
  { id: 'REPO-33', when: (d) => !!d.selfUpdate },
  { id: 'REPO-42', when: (d) => !!d.selfUpdate },
  { id: 'OWN-12', when: (d) => !!d.selfUpdate },
  { id: 'SAFE-06', when: (d) => !!d.chrome },
  { id: 'SAFE-07', when: (d) => !!d.desktop },
  { id: 'ORCH-09', when: (d) => !!d.engineLines, full: (d) => d.engineLines },
  { id: 'TOOL-02', when: (d) => !!d.discovery },
  { id: 'OWN-03', when: (d) => !!d.guide, full: (d) => d.guide }
]

/** The orchestrator's rules as core lines, with the roster and the other project data where they belong. */
export function renderOrchestratorCore(d: OrchestratorData, fields: CoreFields, o: { lead?: boolean } = {}): { text: string; ids: string[] } {
  const lines: string[] = []
  const ids: string[] = []
  for (const item of ORCHESTRATOR_CORE) {
    if (item.when && !item.when(d)) continue
    if (d.primary && deferred.has(item.id)) continue
    const e = bibleById(item.id)
    if (!e) continue
    const full = item.full?.(d)?.trim()
    ids.push(e.id)
    if (item.id === 'ORCH-40') lines.push(`Project: ${fields.project} in ${fields.folder}.`)
    const line = full ? `${full} (${e.id})` : coreLine(e, { ...fields, tabs: d.optionalTabs })
    lines.push(d.primary && (item.id === 'ORCH-11' || item.id === 'ORCH-18') ? 'Only when delegating — ' + line : line)
    if (item.id === 'ORCH-25' && d.otherProjects?.trim()) lines.push(`Other Evani.App projects: ${d.otherProjects.trim()}.`)
    if (item.id === 'ORCH-12') {
      if (d.roster.trim()) lines.push(d.roster.trim())
      if (d.openAiWorkers?.trim()) lines.push(d.openAiWorkers.trim())
    }
  }
  const body = lines.join('\n')
  return { text: o.lead === false ? body : `${RULES_LEAD}\n${body}`, ids }
}

// ---- The QQloop reviewer ----

/**
 * The standing rules the QQloop reviewer is given with its own instructions (QQ-03, carried in full): the owner's last word
 * and fix-don't-ask as core lines, the folder rule and the owner's safety guide in full.
 */
export function reviewerRules(fields: CoreFields, folder: string, guide: string): string[] {
  const line = (id: string): string => { const e = bibleById(id); return e ? coreLine(e, fields) : '' }
  return [`${line('OWN-01')} ${line('OWN-05')} ${folder.trim()} (OWN-04)`, guide.trim() ? `${guide.trim()} (OWN-03)` : ''].filter((x) => x.trim())
}

/** Every entry that carries a core line, with problems for the Bible's own checks (15–25 words, placeholders known). */
export function coreProblems(list: readonly BibleEntry[] = BIBLE): string[] {
  const known = new Set(['code', 'folder', 'budget', 'runLow', 'project', 'start', 'moveAt', 'tabs', 'tempSet'])
  const out: string[] = []
  for (const e of list) {
    if (!e.core) continue
    const n = coreWords(e.core)
    if (n < 15 || n > 25) out.push(`${e.id}: its core line has ${n} words (15–25)`)
    for (const m of e.core.matchAll(/\{([a-zA-Z]+)\}/g)) if (!known.has(m[1])) out.push(`${e.id}: unknown placeholder {${m[1]}}`)
  }
  for (const item of ORCHESTRATOR_CORE) {
    const e = bibleById(item.id)
    if (!e) out.push(`ORCHESTRATOR_CORE: ${item.id} is not a rule`)
    else if (!e.core && !item.full && !e.text) out.push(`${item.id}: no core line and no words`)
  }
  return out
}
