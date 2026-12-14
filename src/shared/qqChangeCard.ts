// The words of a review's "change to something you've already seen" card (qqLoop.ts qqUserCard): the headline names the
// change itself (what, from what, to what), and the body says what was approved before and what the review proposes.
//
// The owner, 26 Nov 2026, about a card that read "The review suggests a change to something you've already seen: The four
// changes are passed to Evani.App and built: Submit only stands out once a round is reviewed; each card shows the target
// next to…": "The context is missing here, but what has changed, what is a specific difference, and the lead title should
// contain that." The card used to be a fixed lead plus the reviewer's whole "expected" text, cut short. Now:
//   - The reviewer is asked for the change itself (`ask`: thing, before, after, items, pass_on; bible/stages.ts).
//   - Without it (an older reviewer, a saved card), the change is worked out from the finding's other words: a list
//     ("lead: a; b; c") becomes items, a "pass … to …" go-ahead names what goes where, what it saw stands as before.
//   - The headline is never cut mid-sentence: too long, it falls back to a shorter whole clause, or to plain words that
//     point at the body. When before and after can't be told apart, it says so and never makes a difference up.
// Pure: no Electron, no files. Tests: tests/qqChangeCard.test.mjs.

// A reviewer's structured change (code review's needs_user findings; optional, all plain words).
export interface QQChangeItem {
  before?: string // how it is now, as the owner saw or approved it
  after: string // what it would become
}
export interface QQChangeAsk {
  thing?: string // what would change, in a few words ("the menu colour")
  before?: string // how it is now, as the owner saw or approved it
  after?: string // what the review wants instead
  items?: QQChangeItem[] // several changes: each one, before → after
  pass_on?: { what: string; to: string } // the review only wants a go-ahead to pass work on
}

// What a finding gives (a QQIssue, or a saved card's lead finding with its reason).
export interface QQChangeSource {
  problem?: string
  expected?: string
  delivered?: string
  gap?: string
  user_reason?: string
  visual?: boolean
  human?: { title?: string; change?: string; derived?: boolean }
  ask?: QQChangeAsk
}

export interface QQChangeWords {
  headline: string // the card's question: names the change, ends with "?", never cut mid-sentence
  body: string // one or two plain sentences: what was approved before, what the review proposes
  impact: string // what each choice does
  items: QQChangeItem[] // the changes it lists (one for a single change)
  known: boolean // false: what it was before can't be told apart from what it would become
  passOn?: { what: string; to: string }
}

export const QQ_HEADLINE_MAX = 160 // the card shows up to 200 before it cuts; keep well inside
const SHORT_SIDE = 60 // "from A to B" only when A and B are this short

const squash = (t: unknown): string => (typeof t === 'string' ? t.replace(/`+/g, '').replace(/\s+/g, ' ').trim() : '')
const norm = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const bare = (t: string): string => t.replace(/[\s.;:,]+$/, '').replace(/^[\s\-•*]+/, '').trim()
// Lower-case a lead word ("The four changes" → "the four changes"), never an acronym or a name with capitals inside.
const lowerLead = (t: string): string => (/^[A-Z][a-z]/.test(t) && !/^[A-Z][a-z]+[A-Z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t)
const upperLead = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t)

// No file names, paths, code or version numbers in the owner's words (ASK-03): a bracketed aside holding one goes, a
// bare one is dropped. Plain words are left as they are.
// A path needs a file name with an extension at its end ("and/or" stays); a hash needs a digit; a version three parts.
const CODE_TOKEN = /(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:[\w.-]+[\\/])+[\w-]+\.\w{1,5}\b|\b[\w-]+\.(?:tsx?|mjs|cjs|jsx?|json|css|rs|md|html?|py|toml|ya?ml)\b|\b[a-z]+[A-Z]\w*\(\)|\bv?\d+\.\d+(?:\.\d+)+\b|\b(?=[0-9a-f]*\d)[0-9a-f]{9,40}\b/g
export function qqPlainBits(text: string | undefined): string {
  let t = squash(text)
  t = t.replace(/\s*\(([^()]*)\)/g, (all, inner: string) => (new RegExp(CODE_TOKEN.source).test(inner) ? '' : all))
  t = t.replace(/\b(?:tab|version|build|commit)\s+(?=v?\d+\.\d+\.\d|(?=[0-9a-f]*\d)[0-9a-f]{9,})/gi, '')
  t = t.replace(CODE_TOKEN, '')
  return t.replace(/\s+([,.;:])/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[,;:\s]+/, '').trim()
}

const NUMBER_WORDS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const HAS_COUNT = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|both|all)\b/i

// "lead: a; b; c" (or lines starting with -, • or 1.) → its items, with the lead apart. One item or none: no list.
export function qqSplitItems(text: string): { lead: string; items: string[] } {
  const raw = String(text ?? '')
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const bullets = lines.filter((l) => /^(?:[-•*]|\d+[.)])\s+/.test(l))
  if (bullets.length >= 2) {
    const lead = bare(squash(lines.filter((l) => !bullets.includes(l)).join(' ')))
    return { lead, items: bullets.map((l) => bare(squash(l.replace(/^(?:[-•*]|\d+[.)])\s+/, '')))).filter(Boolean) }
  }
  const t = squash(raw)
  const colon = t.indexOf(': ')
  if (colon > 0) {
    const parts = t.slice(colon + 2).split(/;\s+/).map(bare).filter(Boolean)
    if (parts.length >= 2) return { lead: bare(t.slice(0, colon)), items: parts }
  }
  const parts = t.split(/;\s+/).map(bare).filter(Boolean)
  if (parts.length >= 3) return { lead: '', items: parts }
  return { lead: bare(t), items: [] }
}

// "… pass these screen changes to Evani.App …" / "The four changes are passed to Evani.App …": what goes where.
// A dot ends it only as a sentence end ("Evani.App" is one name).
const STOP = String.raw`(?=[,;:]|[.!?](?:\s|$)|\s+(?:so|and|before|for|because|which|once|then|but|if)\b|$)`
const PASS_ACTIVE = new RegExp(String.raw`\bpass(?:es|ing)?\s+(?!on\b|the review\b|review\b|it\b)(.{3,80}?)\s+(?:on\s+)?(?:over\s+)?to\s+(.{2,60}?)${STOP}`, 'i')
const PASS_PASSIVE = new RegExp(String.raw`^(.{3,80}?)\s+(?:are|is|get|gets|be|being|were|was)\s+passed\s+(?:on\s+)?(?:over\s+)?to\s+(.{2,60}?)${STOP}`, 'i')
export function qqPassOn(...texts: (string | undefined)[]): { what: string; to: string } | undefined {
  for (const raw of texts) {
    const t = squash(raw)
    if (!t) continue
    const m = PASS_ACTIVE.exec(t) ?? PASS_PASSIVE.exec(t)
    if (!m) continue
    const what = bare(m[1]).replace(/^(?:all|just)\s+/i, '')
    const to = bare(m[2])
    // "pass the test", "passed to the next round": a check, not a hand-over.
    if (!what || !to || /^(?:the\s+)?(?:test|tests|check|checks|review|round)s?$/i.test(what) || /^(?:the\s+)?next\b/i.test(to)) continue
    return { what, to }
  }
  return undefined
}

// The first whole sentence, then the first whole clause, that fits; '' when none does (the caller words it otherwise).
export function qqWholePart(text: string, max: number): string {
  const t = bare(squash(text))
  if (!t) return ''
  if (t.length <= max) return t
  const sentence = bare(t.split(/(?<=[.!?])\s+/)[0] ?? '')
  if (sentence.length <= max && sentence.length >= 20) return sentence
  const clause = bare(t.split(/\s*(?:[:;]\s+|\s—\s|\s–\s)/)[0] ?? '')
  if (clause.length <= max && clause.length >= 20) return clause
  return ''
}

const fits = (s: string): boolean => s.length <= QQ_HEADLINE_MAX
const ask = (s: string): string => `${bare(s).replace(/[?.!]+$/, '')}?`
// "The four changes …": the count the review itself gave (a list cut short must not be counted as the whole).
const countIn = (t: string): number | undefined => {
  const m = /\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\b/i.exec(t)
  if (!m) return undefined
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS.indexOf(m[1].toLowerCase())
  return n >= 2 ? n : undefined
}
const withCount = (what: string, n: number): string =>
  n >= 2 && n <= 10 && !HAS_COUNT.test(what) ? what.replace(/^(these|the|those|its|their)\s+/i, `$1 ${NUMBER_WORDS[n]} `) : what

function cleanAsk(a: QQChangeAsk | undefined): QQChangeAsk {
  if (!a || typeof a !== 'object') return {}
  const items = Array.isArray(a.items)
    ? a.items
        .map((x) => ({ before: bare(qqPlainBits(squash(x?.before))), after: bare(qqPlainBits(squash(x?.after))) }))
        .filter((x) => x.after)
        .map((x) => (x.before ? x : { after: x.after }))
        .slice(0, 12)
    : []
  const pass = a.pass_on && squash(a.pass_on.what) && squash(a.pass_on.to) ? { what: bare(qqPlainBits(a.pass_on.what)), to: bare(qqPlainBits(a.pass_on.to)) } : undefined
  return {
    ...(squash(a.thing) ? { thing: bare(qqPlainBits(a.thing)) } : {}),
    ...(squash(a.before) ? { before: bare(qqPlainBits(a.before)) } : {}),
    ...(squash(a.after) ? { after: bare(qqPlainBits(a.after)) } : {}),
    ...(items.length ? { items } : {}),
    ...(pass?.what && pass.to ? { pass_on: pass } : {})
  }
}

const differs = (before: string | undefined, after: string | undefined): boolean => !!before && !!after && norm(before) !== norm(after)

// A change that already reads as an instruction ("Switch the menu to green") is its own question.
const IMPERATIVE = /^(?:switch|change|add|remove|show|hide|use|make|move|rename|replace|put|keep|drop|turn|set|give|let|split|merge|send|shorten|swap|restore|delete|stop|start|open|close|raise|lower|crop|zoom|reword|rewrite|label|mark|list|link|group|sort|limit|allow|block|ask|say|name)\b/i

const SHOULD = /^(.{3,80}?)\s+should\s+(?!not\b|never\b)(?:now\s+|also\s+)?(?:be\s+)?(.{3,})$/i

// The card's words for one finding the owner decides.
export function qqChangeWords(i: QQChangeSource): QQChangeWords {
  const a = cleanAsk(i.ask)
  const h = i.human && !i.human.derived ? i.human : undefined
  const expected = squash(i.expected)
  const split = qqSplitItems(i.expected ?? '')
  // What it would become: the reviewer's own change first, then the visual review's plain change, then its expected text.
  const after = a.after || bare(qqPlainBits(squash(h?.change))) || bare(qqPlainBits(split.items.length ? split.lead : expected))
  // How it is now: only what the reviewer said it is (never its "problem" for code review: that's what's wrong, not what
  // was approved). A Visual review's problem is what it saw, so it stands as before there.
  const before = a.before || bare(qqPlainBits(squash(i.delivered))) || (i.visual ? bare(qqPlainBits(squash(i.problem))) : '')
  // What would change: only the reviewer's own words for it (a finding's title names the problem, not the thing).
  const thing = a.thing ?? ''
  let items: QQChangeItem[] = a.items?.length ? a.items : split.items.length && !a.after ? split.items.map((x) => ({ after: bare(qqPlainBits(x)) })).filter((x) => x.after) : []
  // A list cut short (its last item ends in "…"): the cut item goes, and the card says the rest was cut off.
  const cut = !a.items?.length && items.length > 0 && /…$/.test(items[items.length - 1].after)
  if (cut) items = items.slice(0, -1)
  const count = countIn(split.lead) ?? (cut ? undefined : items.length)
  const found = a.pass_on ?? qqPassOn(i.user_reason, i.expected, i.gap, i.problem)
  const passOn = found && bare(qqPlainBits(found.what)) && bare(qqPlainBits(found.to)) ? { what: bare(qqPlainBits(found.what)), to: bare(qqPlainBits(found.to)) } : undefined
  const several = items.length >= 2 || (cut && items.length >= 1)
  const known = passOn ? true : several ? items.some((x) => differs(x.before, x.after)) : differs(before, after)

  // ---- The headline: the change itself, whole ----
  let headline = ''
  if (passOn) {
    const what = lowerLead(withCount(passOn.what, count ?? 0))
    headline = ask(`Pass ${what} on to ${passOn.to}`)
    if (!fits(headline)) headline = ask(`Pass ${lowerLead(qqWholePart(what, 70) || 'this work')} on to ${qqWholePart(passOn.to, 40) || 'the next step'}`)
  } else {
    const main = several ? items[0] : { before: known ? before : undefined, after }
    const more = several ? `, and ${items.length - 1} more change${items.length - 1 === 1 ? '' : 's'}` : ''
    const mainKnown = differs(main.before, main.after)
    const tries: string[] = []
    if (thing && mainKnown && main.before!.length <= SHORT_SIDE && main.after.length <= SHORT_SIDE) tries.push(`Change ${lowerLead(thing)} from ${lowerLead(main.before!)} to ${lowerLead(main.after)}${more}`)
    const whole = qqWholePart(main.after, QQ_HEADLINE_MAX - 30)
    if (whole && IMPERATIVE.test(whole)) tries.push(`${upperLead(whole)}${more}`)
    // "The button should be green" → "Make the button green"; "Both cubes should show their sides" → "Make both cubes show …".
    const should = whole && !thing ? SHOULD.exec(whole) : null
    if (should) tries.push(`Make ${lowerLead(should[1])} ${should[2]}${more}`)
    if (thing && main.after.length <= SHORT_SIDE && !IMPERATIVE.test(main.after)) tries.push(`Change ${lowerLead(thing)} to ${lowerLead(main.after)}${more}`)
    if (whole) tries.push(thing ? `Change ${lowerLead(thing)}: ${lowerLead(whole)}${more}` : `Make this change: ${lowerLead(whole)}${more}`)
    if (several && split.lead && qqWholePart(split.lead, 90)) tries.push(`Make ${NUMBER_WORDS[items.length] || items.length} changes: ${lowerLead(qqWholePart(split.lead, 90))}`)
    const place = thing ? lowerLead(qqWholePart(thing, 60) || 'what you already saw') : 'what you already saw'
    headline = ask(tries.find((t) => fits(ask(t))) ?? (main.after ? `Make the review's change to ${place}` : `Make a change the review didn't describe to ${place}`))
  }

  // ---- The body: what was approved before, what the review proposes ----
  // Each change as before → after; when the review gave no before for any of them, just what each becomes (the card says so).
  const anyBefore = items.some((x) => x.before)
  const list = (xs: QQChangeItem[]): string =>
    xs.map((x) => (anyBefore ? `${x.before ? bare(x.before) : '(before not said)'} → ${bare(x.after)}` : `→ ${bare(x.after)}`)).join('; ') + (cut ? "; and more (the review's list was cut off)" : '')
  const problem = bare(qqPlainBits(squash(i.problem)))
  let body: string
  if (passOn) {
    const what = lowerLead(withCount(passOn.what, count ?? 0))
    body = several
      ? `The review wants your go-ahead to pass ${what} on to ${passOn.to}: ${list(items)}.`
      : `The review wants your go-ahead to pass ${what} on to ${passOn.to}.`
    if (several && !anyBefore) body += " It didn't say how each one looks now, so the difference can't be shown."
  } else if (several) {
    const n = count ?? items.length
    body = `The review proposes ${cut && !countIn(split.lead) ? 'several' : NUMBER_WORDS[n] || n} changes to what you approved${anyBefore ? ', before → after' : ''}: ${list(items)}.`
    if (!known) body += " It didn't say how any of them look now, so the difference can't be shown."
  } else if (!after) {
    body = `The review asks to change something you already saw, but didn't say what it would become, so the difference can't be shown.${problem ? ` It found: ${problem}.` : ''}`
  } else if (known) {
    body = `You approved: ${bare(before)}. The review proposes instead: ${bare(after)}.`
  } else {
    // Never a made-up "before": what it found is shown as found, and the card says the difference isn't known.
    body = `The review proposes: ${bare(after)}.${problem && norm(problem) !== norm(after) ? ` It found: ${problem}.` : ''} It didn't say exactly what you approved, so the difference can't be shown.`
  }
  const impact = passOn
    ? several
      ? 'Yes passes them on; No keeps them where they are. The rest of the work carries on.'
      : 'Yes passes it on; No keeps it where it is. The rest of the work carries on.'
    : 'Yes makes the change; No keeps what you approved. The rest of the work carries on.'
  return { headline, body: upperLead(body), impact, items: several ? items : [{ ...(known && before ? { before } : {}), after }], known, ...(passOn ? { passOn } : {}) }
}

// ---- Cards saved before this change ----

// Cards raised before 26 Nov 2026 opened with these words, then a quote of the review cut short (qqLoop.ts qqAskChange
// still reads them for their folded line).
export const QQ_ASK_LEAD = "The review suggests a change to something you've already seen: "
const OLD_TAIL = /\.?\s*Make that change\?\s*$/

// What a saved card holds that the re-word reads (askUser.ts AskRequest, kept structural so this file stays pure).
export interface QQSavedAsk {
  original: { question: string; reason: string; impact: string; details?: string }
  reviewDetail?: {
    kind?: string
    findings?: { problem?: string; expected?: string; delivered?: string; gap?: string; human?: { title?: string; change?: string; derived?: true } }[]
  }
}

// A saved suggested-change card in the old words: its new words, made the same way as a fresh card's (its first saved
// finding is the one it asked about; without one, the change its old question named). null for any other card. Only
// the words change: the options, the recommendation and the answer still to come stay as they are.
export function qqRewordSavedAsk(r: QQSavedAsk): { question: string; reason: string; impact: string } | null {
  const q = squash(r.original?.question)
  if (!q.startsWith(QQ_ASK_LEAD.trim())) return null
  const lead = r.reviewDetail?.findings?.[0]
  const reason = squash(r.original.reason)
  // Its old reason was the reviewer's user_reason, or "It found: …" made from the problem.
  const userReason = reason && !/^It found:/i.test(reason) ? reason : undefined
  const quoted = q.slice(QQ_ASK_LEAD.trim().length).replace(OLD_TAIL, '').trim()
  const src: QQChangeSource = lead
    ? {
        problem: lead.problem,
        expected: lead.expected || quoted,
        ...(lead.delivered ? { delivered: lead.delivered } : {}),
        ...(lead.gap ? { gap: lead.gap } : {}),
        ...(lead.human ? { human: lead.human } : {}),
        ...(r.reviewDetail?.kind === 'visual' ? { visual: true } : {}),
        ...(userReason ? { user_reason: userReason } : {})
      }
    : { expected: quoted, ...(userReason ? { user_reason: userReason } : {}), ...(/^It found:/i.test(reason) ? { problem: reason.replace(/^It found:\s*/i, '') } : {}) }
  const w = qqChangeWords(src)
  return { question: w.headline, reason: w.body, impact: w.impact }
}
