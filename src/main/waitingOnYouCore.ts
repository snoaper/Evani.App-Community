// "Waiting on you": does the orchestrator's final reply ask you something, or say
// it's waiting for your OK? Plain rules, no model calls (zero tokens), so a turn
// that ends by asking always becomes a card, a "needs you" tag and a notification
// (attention.ts raises it through attentionCore.questionItem), even when the
// orchestrator forgot to call ask_user or studio_review.
//
//   findOrchestratorQuestion  the asking line(s) of a reply (only its last few
//                             paragraphs; never code, quotes, quoted words or
//                             questions it answers itself)
//   findWaitingOnYou          the same, as a card: the question in its own words
//                             (with the sentence before it when the question alone
//                             is too short to make sense), plus quick answers
//   quickAnswers              Yes / Not yet for a yes-no question, the two sides of
//                             an "A, or B?" choice, and which one it recommends
//   needsFallback             only when nothing real is already waiting for that
//                             reply (an ask_user card, an App Studio approval, a
//                             permission prompt)
//   NEEDS_YOU_STATES          every state where Evani.App needs you, and the
//                             signal each one gives (tests/needs-you.test.mjs)
//
// Pure: no Electron, no imports beyond types, so tests/needs-you.test.mjs and
// tests/attention.test.mjs load it directly.

import type { AskRequest, AskSource } from '../shared/askUser'

// ---- Reading a reply ----

// A line of a reply as plain text: no list marker, heading marks, emphasis or
// inline code marks. Empty for lines that don't count (block quotes, tables).
function plainLine(raw: string): string {
  const line = raw
    .trim()
    .replace(/^([-*+]|\d+[.)])\s+/, '')
    .replace(/^#+\s*/, '')
    .trim()
  if (!line || line.startsWith('>') || line.startsWith('|')) return ''
  return line.replace(/`([^`]*)`/g, '$1').replace(/[*_]+/g, '').trim()
}

// Quoted words don't count: `He asked "Should I deploy?"` isn't a question to you.
const QUOTED = /"[^"\n]{0,300}"|“[^”\n]{0,300}”/g
const withoutQuotes = (s: string) => s.replace(QUOTED, '“…”')

const sentencesOf = (line: string) => line.split(/(?<=[.!?])\s+/).filter(Boolean)

// Its last few paragraphs, outside code blocks.
function tailParagraphs(text: string, count: number): string[][] {
  const paragraphs: string[][] = [[]]
  let fenced = false
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (!raw.trim()) {
      if (paragraphs[paragraphs.length - 1].length) paragraphs.push([])
    } else paragraphs[paragraphs.length - 1].push(raw)
  }
  return paragraphs.filter((p) => p.length).slice(-count)
}

// ---- Does the orchestrator's reply end by asking you something? ----
// Conservative: only the last few paragraphs count, a question has to be put
// to you (you / I / we / should / an "or" choice), a question it answers
// itself straight after is rhetorical, and decision wording has to be
// unmistakable ("Tell me which you'd prefer", "waiting for your OK").

const TAIL_PARAGRAPHS = 3
const ADDRESSED = /\b(you|your|you'd|you're|yours|I|I'll|I'd|I'm|me|we|we'll|us|should|shall)\b|\bor\b/i
const RHETORICAL_NEXT = /^(because\b|short answer\b|the answer\b|answer:|turns out\b|yes[,.:!]|no[,.:!])/i
const DECISION_PATTERNS: RegExp[] = [
  /\bwaiting on your (go|go-ahead|ok|okay|answer|decision|call)\b/i,
  /\bneeds? your (decision|go-ahead|approval|answer|ok|okay|confirmation|input|sign-off|say-so)\b/i,
  /\byour call\b/i,
  /\btell me (which|whether)\b/i,
  /\bwhich (one )?(do|would) you (want|prefer|like)\b/i,
  /\bplease (confirm|decide|choose|pick)\b/i,
  /\bdecisions? (for|from) you\b/i,
  /\bfor you to (decide|choose|confirm|pick)\b/i,
  /\bawaiting your\b/i,
  // "It's waiting for your OK in App Studio", "waiting for you to approve it"
  /\bwaiting (on|for) your (ok|okay|go|go-ahead|approval|answer|decision|call|reply|confirmation|input|sign-off|say-so|word|pick|choice|review)\b/i,
  /\bwaiting (on|for) you to (approve|confirm|decide|choose|pick|answer|reply|ok|okay|say|review|sign off|give)\b/i,
  /\bpending your (approval|ok|okay|go-ahead|review|decision|answer)\b/i,
  // "Once you approve, …", "once you've confirmed"
  /\bonce you('ve| have)? (approve|approved|confirm|confirmed|ok|okay|ok'd|okayed|decide|decided|choose|chosen|pick|picked|give (me )?the go-ahead|say (so|go|yes))\b/i,
  // "Let me know which …" (not the soft "let me know if you want any changes")
  /\blet me know (which|whether)\b/i,
  /\blet me know if (you want me to|you'd like me to|I should|it's ok|it's okay|that's ok|that's okay|you're happy for me to|you're ok with|I can go ahead)\b/i,
  /\blet me know when you('ve| have)? (approved|confirmed|decided|chosen|picked|checked)\b/i,
  /\b(just )?say when\b/i,
  /\bsay the word\b/i,
  /\bgive me the (go-ahead|ok|okay|word|nod)\b/i
]
// Someone else reporting back to the orchestrator, not you being asked: "The worker will also
// check them and tell me whether they're stale" ("tell me" / "let me know" said by a worker or it).
const OTHERS_REPORT = /\b(it|he|she|they|worker|workers|agent|agents|researcher|thread|threads|tess|evani(?: ai)?)(\s+(will|is going to|are going to|should|would|can)\b|'ll\b|’ll\b)[^.?!]*\b(tell me|let me know)\b/i
const isDecision = (s: string) => DECISION_PATTERNS.some((p) => p.test(s) && !(/tell me|let me know/.test(p.source) && OTHERS_REPORT.test(s)))

interface Found {
  text: string // the asking sentence(s), as written
  kind: 'question' | 'waiting'
  lead?: string // the sentence right before it (for a short question)
}

function findAsk(text: string | undefined): Found | undefined {
  if (!text?.trim()) return undefined
  const questions: { text: string; listed: boolean; before?: string }[] = []
  let decision: string | undefined
  for (const paragraph of tailParagraphs(text, TAIL_PARAGRAPHS)) {
    for (const raw of paragraph) {
      const line = plainLine(raw)
      if (!line) continue
      const listed = /^\s*([-*+]|\d+[.)])\s+/.test(raw)
      const parts = sentencesOf(line)
      parts.forEach((sentence, i) => {
        const s = sentence.trim()
        const bare = withoutQuotes(s)
        if (s.length < 12 || !/\?["”')]*$/.test(bare) || /^["“']/.test(s)) return
        if (!ADDRESSED.test(bare)) return
        if (i + 1 < parts.length && RHETORICAL_NEXT.test(parts[i + 1])) return
        questions.push({ text: s, listed, ...(i > 0 ? { before: parts[i - 1].trim() } : {}) })
      })
      const asks = parts.find((s) => isDecision(withoutQuotes(s)))
      if (asks) decision = asks.trim()
    }
  }
  // Questions in a list are usually the choices under the real question.
  const lead = questions.some((q) => !q.listed) ? questions.filter((q) => !q.listed) : questions
  if (lead.length) {
    const last = lead.slice(-2)
    const before = last.length === 1 ? last[0].before : undefined
    return { text: last.map((q) => q.text).join(' '), kind: 'question', ...(before ? { lead: before } : {}) }
  }
  return decision ? { text: decision, kind: 'waiting' } : undefined
}

export const findOrchestratorQuestion = (text: string | undefined): string | undefined => findAsk(text)?.text

// ---- Quick answers ----

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
const capital = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)
const trimEnd = (s: string) => s.replace(/[\s,;:.!?]+$/, '').trim()

// "Shall I publish it now?" -> "publish it now"; your -> my (the answer is in your words).
const ACTION = /^(?:(?:shall|should|can|could|may) (?:i|we)|(?:do|would) you (?:want|like) me to|want me to|(?:is it )?(?:ok|okay|alright|fine) (?:if i|to|for me to)|ready for me to|are you happy for me to)\s+(.+?)\??$/i
const YES_NO = /^(shall|should|can|could|may|do|does|did|would|will|want|is|are|was|ok|okay|ready|happy|good to go|go ahead)\b/i
const OR_CHOICE = /^(?:(?:shall|should|can|could) (?:i|we)|(?:do|would) you (?:want|like) me to|want me to)\s+(.+?),?\s+or\s+(?:(?:should|shall|can|could) (?:i|we)\s+)?(.+?)\??$/i
const NOT_YET = 'Not yet'

const inYourWords = (s: string) =>
  s
    .replace(/\byour\b/gi, 'my')
    .replace(/\byours\b/gi, 'mine')
    .replace(/\byourself\b/gi, 'myself')
    .replace(/\byou\b/gi, 'me')

const RECOMMEND = /\b(?:I(?:'d| would)? (?:strongly )?recommend|I(?:'d| would)? suggest|my recommendation is|I(?:'d| would) go with|the safest (?:option |choice |bet )?is|my pick is)\b[:,]?\s*(.+)$/i
const SAYS_NO = /^(?:no\b|not\b|don'?t\b|do not\b|wait(?:ing)?\b|hold(?:ing)? off\b|skip(?:ping)?\b|leav(?:e|ing) it\b|later\b|against\b)/i
const SAYS_YES = /^(?:yes\b|going ahead\b|go ahead\b|doing (?:it|that|so)\b|we do\b|you do\b|that we\b|publishing\b)/i
const contentWords = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !['that', 'this', 'with', 'then', 'them', 'they', 'your', 'have', 'will', 'would', 'should'].includes(w))
      // A rough stem, so "keeping" matches "keep" and "publishing" matches "publish".
      .map((w) => (w.length > 5 ? w.replace(/(?:ing|ed)$/, '') : w))
  )

// The reply's own recommendation: which option (by its words) and why (after "because").
function recommendation(text: string, options: string[]): { index: number; why?: string } | undefined {
  let clause: string | undefined
  for (const paragraph of tailParagraphs(text, 6))
    for (const raw of paragraph)
      for (const s of sentencesOf(plainLine(raw))) {
        const m = withoutQuotes(s).match(RECOMMEND)
        if (m) clause = m[1]
      }
  if (!clause) return undefined
  const why = clause.match(/\b(?:because|since|as)\s+(.+)$/i)?.[1]
  const whyWords = why ? trimEnd(why) : ''
  const reason = whyWords && words(whyWords) <= 14 ? capital(whyWords) : undefined
  const choice = clause.replace(/\b(?:because|since|as)\s+.+$/i, '').trim()
  let index = -1
  if (options.length === 2 && options[1] === NOT_YET) {
    if (SAYS_NO.test(choice)) index = 1
    else if (SAYS_YES.test(choice)) index = 0
    else {
      const want = contentWords(choice)
      if ([...contentWords(options[0])].some((w) => want.has(w))) index = 0
    }
  } else if (options.length === 2 && options[0] === 'Yes' && options[1] === 'No') {
    if (SAYS_NO.test(choice)) index = 1
    else if (SAYS_YES.test(choice)) index = 0
  } else {
    const want = contentWords(choice)
    const scores = options.map((o) => [...contentWords(o)].filter((w) => want.has(w)).length)
    const best = Math.max(...scores)
    if (best > 0 && scores.filter((x) => x === best).length === 1) index = scores.indexOf(best)
  }
  return index >= 0 ? { index, ...(reason ? { why: reason } : {}) } : undefined
}

export interface QuickAnswers {
  options?: string[]
  recommended?: number
  recommendedWhy?: string
}

// Quick-answer buttons for a card: only when the choices are clear.
export function quickAnswers(found: { text: string; kind: 'question' | 'waiting' }, reply = ''): QuickAnswers {
  const asked = found.text.trim()
  let options: string[] | undefined
  if (found.kind === 'waiting') {
    // "It's waiting for your OK", "say when": go ahead, or not yet.
    if (/\b(ok|okay|go|go-ahead|approval|approve|approved|confirm|confirmation|sign-off|say-so|say when|say the word|give me the)\b/i.test(asked)) options = ['Yes, go ahead', NOT_YET]
  } else {
    // One question only (two in a row are rarely a plain choice).
    const questions = sentencesOf(asked).filter((s) => /\?["”')]*$/.test(s))
    const q = questions.length === 1 ? withoutQuotes(questions[0]).replace(/\s*\((?:recommended|my pick)\)/gi, '') : ''
    const marked = questions.length === 1 ? questions[0].match(/(.{3,80}?)\s*\((?:recommended|my pick)\)/i)?.[1] : undefined
    const or = q.match(OR_CHOICE)
    if (or) {
      const a = trimEnd(or[1].replace(/\s*\([^)]*\)/g, ''))
      const b = trimEnd(or[2].replace(/\s*\([^)]*\)/g, ''))
      if (a && b && words(a) <= 8 && words(b) <= 8 && !/\b(or|and)\b/i.test(b)) options = [capital(inYourWords(a)), capital(inYourWords(b))]
      if (options && marked) {
        const pick = options.findIndex((o) => marked.toLowerCase().includes(o.toLowerCase().split(' ')[0]))
        if (pick >= 0) return { options, recommended: pick }
      }
    } else if (q && !/\bor\b/i.test(q) && YES_NO.test(q)) {
      const action = q.match(ACTION)?.[1]
      const doing = action ? trimEnd(inYourWords(action)) : ''
      options = action ? [doing && words(doing) <= 7 ? `Yes, ${doing}` : 'Yes', NOT_YET] : ['Yes', 'No']
    }
  }
  if (!options) return {}
  const rec = reply ? recommendation(reply, options) : undefined
  return { options, ...(rec ? { recommended: rec.index, ...(rec.why ? { recommendedWhy: rec.why } : {}) } : {}) }
}

// ---- The card ----

export interface WaitingAsk extends QuickAnswers {
  question: string // what the card asks, in the reply's own words
  kind: 'question' | 'waiting'
}

const SHORT_QUESTION_WORDS = 8
const LEAD_MAX_WORDS = 30
const VAGUE = /\b(it|this|that|them|these|those|one)\b/i

export function findWaitingOnYou(text: string | undefined): WaitingAsk | undefined {
  const found = findAsk(text)
  if (!found) return undefined
  // "Shall I publish it now?" alone doesn't say what "it" is: the sentence before it does.
  const lead =
    found.kind === 'question' &&
    found.lead &&
    words(found.text) <= SHORT_QUESTION_WORDS &&
    VAGUE.test(found.text) &&
    !/\?["”')]*$/.test(found.lead) &&
    words(found.lead) <= LEAD_MAX_WORDS
      ? `${found.lead} `
      : ''
  return { question: `${lead}${found.text}`, kind: found.kind, ...quickAnswers(found, text ?? '') }
}

// ---- Only when nothing real is waiting already ----

// What already waits on you for the orchestrator's reply: its own ask_user card,
// a permission prompt, or an App Studio approval it asked for (the "studio" card).
// Then that card is the one, and no fallback is raised on top of it. An ask_user
// card (or prompt) only counts when it came during this turn (since): an older
// one still open is about something else, and the reply's new question needs its
// own card. An App Studio approval counts too when the reply talks about it (App
// Studio, approving, the review): it is the OK the reply means.
export const ALREADY_WAITING: AskSource[] = ['ask', 'permission', 'studio', 'publish', 'research', 'realinput', 'desktop', 'restart', 'tabaccess', 'browsersite', 'modeluse', 'adminjob']

// A reply that points at a card ("confirm it on the card", "the card below") means the real card that
// is still open for the project, however long ago it came up: the same OK, not a new question.
const POINTS_AT_CARD = /\b(on|in|at|from|with|using|see|below|above) (the|that|this|your) (\w+ ){0,2}card\b|\bthe card\b/i
const APPROVAL_CARDS: AskSource[] = [...ALREADY_WAITING, 'evani', 'xpost', 'xlogin', 'mail', 'device', 'resource', 'failed', 'qqloop']

type Waiting = Pick<AskRequest, 'source' | 'projectId' | 'agentId' | 'state'> & { updatedAt?: number; createdAt?: number }

const ABOUT_STUDIO = /\bapp studio\b|\bapprov|\breview\b/i

export function realCardWaiting(list: readonly Waiting[], projectId: string, since = 0, reply = ''): boolean {
  const pointsAtCard = POINTS_AT_CARD.test(reply)
  return list.some((r) => {
    const source = (r.source ?? 'ask') as AskSource
    if (r.state !== 'pending' || r.projectId !== projectId) return false
    // The restart card stays the real ask for as long as it is open, even in a later turn ("still waiting for you").
    if (source === 'restart') return true
    if (pointsAtCard && APPROVAL_CARDS.includes(source)) return true
    if (!ALREADY_WAITING.includes(source)) return false
    const fresh = (r.updatedAt ?? r.createdAt ?? 0) >= since
    if (source === 'studio') return fresh || ABOUT_STUDIO.test(reply)
    // The orchestrator's own (an ask_user or permission of a thread is that thread's), from this turn.
    return r.agentId === 'orchestrator' && fresh
  })
}

// ---- A message that only points at a card that is already open ----
// "I'm waiting for your answer on Evani.App's card about another round." is no new question: the
// card it means is already in front of you, and a second card for it would be left hanging once
// you answered the first. Identity first: an interactive card is open in the project (any card
// that asks you something, not the fallback cards themselves nor heads-ups) and the words name a
// card ("on the card", "Evani.App's card", "card above") or the kind of the open one ("round" for
// the QQloop card, "restart", "approval", "permission"...). Wording alone never counts when
// no card is open.

type Open = Pick<AskRequest, 'source' | 'projectId' | 'state'> & { fyi?: boolean }

// Cards that really wait on an answer. Not: our own fallback cards (a 'question'), the QQloop-style
// heads-ups (fyi), builds (heads-up or failure with its own words) and brief/mail chrome.
const NOT_A_REAL_CARD: AskSource[] = ['question', 'build']
const isOpenCard = (r: Open, projectId: string): boolean =>
  r.projectId === projectId && r.state === 'pending' && !r.fyi && !NOT_A_REAL_CARD.includes((r.source ?? 'ask') as AskSource)

// The words that say "it's waiting on a card/prompt/dialog you can see".
const WAITING_VERB = String.raw`(?:wait(?:ing)?|await(?:ing)?|pending|answer|reply|respond|choose|pick|decide|confirm|approve|allow|click|tap|press|use|select|check)`
const CARD_WORD = String.raw`(?:card|prompt|dialog(?:ue)?|pop-?up|window|question)`
const NAMES_CARD: RegExp[] = [
  new RegExp(String.raw`\b${WAITING_VERB}\b[^.?!]{0,70}\b(?:on|in|at|from|via|with|using|through|to) (?:the|that|this|your|my|its|evani(?:\.app)?(?:'s|’s)|[\w.]+(?:'s|’s)) (?:\w+ ){0,3}${CARD_WORD}\b`, 'i'),
  new RegExp(String.raw`\b(?:answer|reply to|respond to|use|click|tap|choose on|pick on|see) (?:the|that|this|your) (?:\w+ ){0,3}card\b`, 'i'),
  new RegExp(String.raw`\bcard (?:above|below|in the chat)\b|\b(?:above|below) card\b|\bthe card (?:above|below|there)\b`, 'i'),
  new RegExp(String.raw`\b(?:evani(?:\.app)?(?:'s|’s)) (?:\w+ ){0,2}card\b`, 'i')
]
// What kind of card each open one is, in the words a reply uses for it.
const KIND_WORDS: Partial<Record<AskSource, RegExp>> = {
  qqloop: /\b(?:another|next|extra) rounds?\b|\bqq ?loop\b|\bquality (?:review|check)\b|\brounds? (?:done|limit)\b/i,
  restart: /\brestart(?:ing)?\b|\bupdate\b|\bpause all\b|\bclose evani/i,
  permission: /\bpermission\b|\ballow\b|\bapproval\b|\bapprove\b/i,
  studio: /\bapp studio\b|\breview\b|\bchanges\b/i,
  research: /\bprior art\b|\bresearch\b|\bapproach\b/i,
  publish: /\bpublish\b/i,
  realinput: /\bmouse\b|\bkeyboard\b/i,
  desktop: /\bdesktop\b|\bcomputer use\b|\bapp\b/i,
  tabaccess: /\btab\b|\bhidden\b/i,
  browsersite: /\bsite\b|\bwebsite\b|\bbrowser\b/i,
  modeluse: /\bpaid model\b|\bcredits?\b|\bapprov/i,
  device: /\bdevice\b|\bphone\b/i,
  ready: /\bready\b|\bcheck(?:ing)?\b|\blooks? good\b/i
}
const IS_WAITING = /\b(?:waiting|awaiting|pending|needs?|your (?:answer|choice|pick|decision|call|ok|okay|go-ahead|reply))\b/i

export const namesACard = (text: string): boolean => NAMES_CARD.some((p) => p.test(text))

// Does this asking text only point at a card that is open right now in the project?
export function waitsOnOpenCard(text: string, list: readonly Open[], projectId: string): boolean {
  const open = list.filter((r) => isOpenCard(r, projectId))
  if (!open.length) return false
  if (namesACard(text)) return true
  if (!IS_WAITING.test(text)) return false
  return open.some((r) => KIND_WORDS[(r.source ?? 'ask') as AskSource]?.test(text))
}

export function needsFallback(o: {
  reply: string | undefined
  queued: boolean
  list: readonly (Waiting & { fyi?: boolean })[]
  projectId: string
  since?: number
  // Another real ask raised this turn outside the cards (the Restart & update confirm).
  otherAsk?: boolean
}): boolean {
  if (!o.reply || o.queued || o.otherAsk) return false
  if (realCardWaiting(o.list, o.projectId, o.since ?? 0, o.reply)) return false
  const found = findAsk(o.reply)
  if (!found) return false
  // Only "I'm waiting for your answer on the card": the card that is open already is the ask.
  return !waitsOnOpenCard(found.text, o.list, o.projectId)
}

// ---- Waiting cards left over from before ----
// Cards raised earlier for such a message (an older version made them) and whose card has been
// answered or cleared since: they clear themselves. A card counts as the one it pointed at when it
// was open at the moment the waiting card came up. Nothing else is touched: a real question
// (it names no card) and a waiting card whose card is still open both stay.
type Leftover = Pick<AskRequest, 'id' | 'source' | 'projectId' | 'state' | 'createdAt'> & {
  fyi?: boolean
  answeredAt?: number
  updatedAt?: number
  original?: { question?: string }
  question?: string
}

export function leftoverWaitingCards(list: readonly Leftover[]): string[] {
  const stale: string[] = []
  for (const q of list) {
    if (q.state !== 'pending' || (q.source ?? 'ask') !== 'question') continue
    const text = q.original?.question ?? q.question ?? ''
    if (!namesACard(text) && !(IS_WAITING.test(text) && Object.values(KIND_WORDS).some((p) => p?.test(text)))) continue
    const mine = list.filter((r) => r.projectId === q.projectId && r.id !== q.id && !r.fyi && !NOT_A_REAL_CARD.includes((r.source ?? 'ask') as AskSource))
    if (mine.some((r) => r.state === 'pending')) continue
    // The card it pointed at: open when the waiting card appeared, settled since.
    const pointedAt = mine.some((r) => r.createdAt <= q.createdAt && (r.answeredAt ?? r.updatedAt ?? 0) >= q.createdAt - 60_000)
    if (pointedAt) stale.push(q.id)
  }
  return stale
}

// ---- Restart & update (or Pause all and quit) waits for your OK ----
// The chat shows a plain card (Restart now / Later) and the window its confirm dialog; both answer the
// same pending request (restartConfirmCore.ts). While it waits, the reply that says so isn't a question
// card too. The notification below is for when no card could be raised.

export function restartNoticeText(r: { projectName?: string; reason?: string; quit?: boolean }): { title: string; body: string } {
  const who = r.projectName ? `${r.projectName} · ` : ''
  const reason = (r.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
  if (r.quit) return { title: `${who}Pause all and close Evani.App?`, body: reason || 'It waits for your OK before pausing anything.' }
  return { title: `${who}Restart & update Evani.App?`, body: reason ? `${reason} It waits for your OK.` : 'The update waits for your OK before anything restarts.' }
}

// ---- Every state where Evani.App needs you, and its signal ----
// card: where you see it. badge: the project's "needs you" tag in the sidebar
// (every pending item counts, src/renderer/src/askStore.ts). notify: an OS
// notification ('ready' ones share one when several finish together).
// Tested in tests/needs-you.test.mjs: each one's item is raised, pending, shown
// in the chat and notified.

export interface NeedsYouState {
  state: string
  // 'away': the notification when you return from "I'm away" (askUserControl.setAway), not an item.
  source: AskSource | 'away'
  card: string
  badge: boolean // false only for the confirm dialog (in front of everything) and for heads-ups
  notify: 'once' | 'batched'
  // A heads-up: nothing waits on you, so no tag; it is a notification and a card or a line in "While you were away".
  headsUp?: boolean
}

export const NEEDS_YOU_STATES: NeedsYouState[] = [
  { state: 'ask_user question (orchestrator or a thread)', source: 'ask', card: 'chat card with options and a reply box', badge: true, notify: 'once' },
  { state: 'permission prompt (a plain question such as "Go ahead and make the city world 100 × 100 m?", shared/plainPermission.ts)', source: 'permission', card: 'chat card: Allow / Don’t allow', badge: true, notify: 'once' },
  { state: 'plan-mode approval (ExitPlanMode)', source: 'permission', card: 'chat card: Allow / Don’t allow', badge: true, notify: 'once' },
  { state: 'App Studio review waiting for approval', source: 'studio', card: 'chat card: Approve / Request changes, Open in App Studio', badge: true, notify: 'once' },
  { state: 'Artifact publish confirm', source: 'publish', card: 'chat card: Publish / Don’t publish', badge: true, notify: 'once' },
  { state: 'an agent wants your real mouse and keyboard', source: 'realinput', card: 'chat card: Allow for this test / Not now', badge: true, notify: 'once' },
  { state: 'desktop control wants to use another app on this PC (desktop tools)', source: 'desktop', card: 'chat card (and the bar, and the paired phone): This time / Always / Don’t allow', badge: true, notify: 'once' },
  { state: 'an agent asks to use a tab you hid in the project (request_tab)', source: 'tabaccess', card: 'chat card: Show / Keep hidden', badge: true, notify: 'once' },
  { state: 'a helper asks to read and use a website in the Browser tab (browser_* tools)', source: 'browsersite', card: 'chat card: Allow this site / Not now', badge: true, notify: 'once' },
  { state: 'an agent asks to spend Evani credits on a paid model (request_model_use)', source: 'modeluse', card: 'chat card: Approve one choice / No, with the balance and Buy credits', badge: true, notify: 'once' },
  { state: 'a job asks for owner-approved admin work at its start (request_admin_for_job)', source: 'adminjob', card: 'chat card: Yes, for this job / No, carry on without admin, with the code your phone also shows', badge: true, notify: 'once' },
  { state: 'folder lock stopped a write', source: 'blocked', card: 'chat card: Allow folder / Don’t allow', badge: true, notify: 'once' },
  { state: 'thread finished and its report asks you', source: 'report', card: 'chat card with a reply box', badge: true, notify: 'once' },
  { state: 'worker stopped needing a decision', source: 'report', card: 'chat card with a reply box', badge: true, notify: 'once' },
  // ORCH-33 (heldForOwnerCore.ts): never decided while away; shown again after 24 hours while it waits.
  { state: 'finished work held for your yes (a report or reply says so, with no card)', source: 'report', card: 'chat card: Yes, go ahead / Not yet', badge: true, notify: 'once' },
  { state: 'orchestrator reply ends with a question', source: 'question', card: 'chat card with quick answers and a reply box', badge: true, notify: 'once' },
  { state: 'orchestrator says it waits for your OK (no tool call)', source: 'question', card: 'chat card: Yes, go ahead / Not yet', badge: true, notify: 'once' },
  { state: 'missed scheduled run', source: 'schedule', card: 'chat card: Run it now / Skip it', badge: true, notify: 'once' },
  { state: 'thread ready to check', source: 'ready', card: 'chat card: Looks good / Needs changes', badge: true, notify: 'batched' },
  { state: 'X post waiting for approval', source: 'xpost', card: 'chat card with the post', badge: true, notify: 'once' },
  { state: 'X sign-in needed', source: 'xlogin', card: 'chat card: sign in', badge: true, notify: 'once' },
  { state: 'Prior art card waiting for a pick', source: 'research', card: 'the Prior art card in the chat', badge: true, notify: 'once' },
  { state: 'Restart & update (or Pause all and quit) confirm', source: 'restart', card: 'chat card: Restart now / Later (the confirm dialog in the window answers the same request)', badge: true, notify: 'once' },
  { state: 'EVANI AI held a risky question for you (I’m away)', source: 'ask', card: 'chat card marked “EVANI AI didn’t decide this one”', badge: true, notify: 'once' },
  { state: 'decided for you while away (auto-decline)', source: 'permission', card: 'chat card “Decided for you” until seen', badge: true, notify: 'once' },
  // The quiet spots (src/main/attentionSpotsCore.ts, attentionSpots.ts): all plain rules, no model calls.
  { state: 'test device asks to trust this computer (unauthorized)', source: 'device', card: 'chat card: tap Allow on the phone; clears itself', badge: true, notify: 'once' },
  { state: 'test device unplugged or not answering while a project holds it', source: 'device', card: 'chat card: plug it in again; clears itself', badge: true, notify: 'once' },
  { state: 'a project waited over 2 minutes for a test device', source: 'device', card: 'chat card: Yes, take it / Keep waiting', badge: true, notify: 'once' },
  { state: 'plan approved for you while away (ExitPlanMode is a reading step)', source: 'permission', card: '“While you were away” list, counted as a plan approval', badge: false, notify: 'once', headsUp: true },
  { state: 'App Studio build finished', source: 'build', card: 'heads-up card: Open in App Studio', badge: false, notify: 'once', headsUp: true },
  { state: 'a worker ended early and three tries to pick it back up failed', source: 'failed', card: "chat card: Try again / Leave it", badge: true, notify: 'once' },
  { state: 'an account ran out of usage and has a free usage reset (never used by the app)', source: 'reset', card: 'chat card: Open claude.ai / Not now; clears itself when the limit resets', badge: true, notify: 'once' },
  { state: 'Evani’s own jobs use more than the computer-use budget of your RAM, CPU or GPU for over 30 seconds', source: 'resource', card: 'chat card: Yes please, pause to reduce load and restart later (your orchestrator decides which jobs to pause and for how long; they carry on by themselves) / No, leave them running for 30 minutes; nothing is paused without your click; clears itself when the load drops', badge: true, notify: 'once' },
  { state: 'App Studio build failed', source: 'build', card: 'chat card: the reason, Open in App Studio', badge: true, notify: 'once' },
  // QQloop (docs/qqloop.md): every builder run finishes through a review loop. Its rounds run by themselves (shown on the job's QQloop stage in Threads); only these two cards reach you.
  { state: 'a kit review (src/main/kitReview.ts) found a clean card', source: 'qqloop', card: 'heads-up card: the kit card that passed review', badge: false, notify: 'once', headsUp: true },
  { state: 'QQloop review suggests changing something you already saw', source: 'qqloop', card: 'chat card: Yes, make that change / No, keep it as it is', badge: true, notify: 'once' },
  { state: 'confirmed-brief card on a project you are not viewing', source: 'brief', card: 'the brief’s own card in that chat, plus a tag', badge: true, notify: 'once' },
  { state: 'the weekly clean-up: files helpers left unsorted (the first time Evani.App opens each Monday; src/main/fileRegister.ts)', source: 'register', card: 'chat card: Launch clean-up reviewer / Skip; nothing preselected, only your click starts it', badge: true, notify: 'once' },
  { state: 'back from “I’m away” with decisions made for you', source: 'away', card: '“While you were away” summary, opened from its notification', badge: false, notify: 'once', headsUp: true }
]
