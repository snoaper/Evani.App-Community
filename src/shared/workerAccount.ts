// Which usage account each worker runs on.
//
// A worker's account is decided when it starts, in this order:
//   1. manual     a trusted confirmed-job selection or the user's saved thread choice;
//                 "Usage account" text in a brief is never authorization: inside the Claude
//                 bundle it is only where placement tries first (work moves freely in the
//                 bundle anyway), and it never moves work to another provider
//   2. project    the OpenAI account the project's workers run on ("Run this project on"
//                 in the chat header: the chat stays on Claude, its workers run there as
//                 Codex agents; src/shared/projectAccounts.ts). Never moved automatically.
//   3. pinned     the project's "Keep this project on …" account
//   4. automatic  the account the project is assigned now (Automatic accounts move it;
//                 in Manual it's where you put the project)
//   5. default    Account 1
// A choice that points at an account that was removed or is signed out falls back to the
// next step, and the chat says so in one plain line (fallbackNotice).
//
// A worker on the same account as its orchestrator runs inside the orchestrator's session,
// as every worker always has. A worker you put on another account runs in a session of its
// own, with only that account's sign-in folder (src/main/workerAccount.ts). A running worker
// keeps its account; a new choice applies from its next start (a retry, a carry-on, a switch).
//
// Pure: no Electron, no files. The renderer and tests/workerAccount.test.mjs load it.

export type WorkerAccountSource = 'manual' | 'project' | 'pinned' | 'automatic' | 'default'

export const DEFAULT_ACCOUNT_ID = 'default'

export interface WorkerAccountOption {
  id: string
  label?: string
  status?: string // 'signed-in' | 'signed-out' | 'signing-in' | 'checking' | 'unknown'
  isDefault?: boolean
  provider?: string // 'claude' | 'openai' | 'own' when known ("Claude 2" matches Claude accounts only)
  email?: string // the account's sign-in email, when known: a brief may name the account by it ("user@example.com", "chris")
}

export interface WorkerAccountInput {
  choice?: string | null // the manual choice (an account id)
  project?: string | null // the account the project's workers run on (Project.workerAccount)
  pin?: string | null // the project's pin
  assigned?: string | null // the project's account now
  accounts: readonly WorkerAccountOption[]
}

export interface WorkerAccountResolution {
  account: string
  source: WorkerAccountSource
  // The manual choice (or the project's workers account, `forProject`) couldn't be used:
  // which one, and why (plain, no full stop).
  fellBack?: { choice: string; why: string; forProject?: boolean }
}

export const accountName = (accounts: readonly WorkerAccountOption[], id: string | null | undefined): string => {
  const a = accounts.find((x) => x.id === id)
  if (a?.label) return a.label
  return id === DEFAULT_ACCOUNT_ID || a?.isDefault ? 'Account 1' : 'that account'
}

// Can a worker be started on it? It exists, and isn't known to be signed out (or still signing in).
export function canUseAccount(accounts: readonly WorkerAccountOption[], id: string | null | undefined): boolean {
  const a = id ? accounts.find((x) => x.id === id) : undefined
  return !!a && a.status !== 'signed-out' && a.status !== 'signing-in'
}

function whyNot(accounts: readonly WorkerAccountOption[], id: string): string {
  const a = accounts.find((x) => x.id === id)
  if (!a) return 'that account was removed from Evani.App'
  if (a.status === 'signing-in') return `${accountName(accounts, id)} is still signing in`
  return `${accountName(accounts, id)} is signed out`
}

export function resolveWorkerAccount(i: WorkerAccountInput): WorkerAccountResolution {
  const has = (id: string | null | undefined): id is string => !!id && i.accounts.some((a) => a.id === id)
  let fellBack: WorkerAccountResolution['fellBack']
  if (i.choice) {
    if (canUseAccount(i.accounts, i.choice)) return { account: i.choice, source: 'manual' }
    fellBack = { choice: i.choice, why: whyNot(i.accounts, i.choice) }
  }
  const rest = (r: Omit<WorkerAccountResolution, 'fellBack'>): WorkerAccountResolution => (fellBack ? { ...r, fellBack } : r)
  if (i.project) {
    if (canUseAccount(i.accounts, i.project)) return rest({ account: i.project, source: 'project' })
    fellBack ??= { choice: i.project, why: whyNot(i.accounts, i.project), forProject: true }
  }
  if (has(i.pin)) return rest({ account: i.pin, source: 'pinned' })
  if (has(i.assigned)) return rest({ account: i.assigned, source: 'automatic' })
  const first = i.accounts.find((a) => a.isDefault)?.id ?? DEFAULT_ACCOUNT_ID
  return rest({ account: first, source: 'default' })
}

// The line in the chat when a chosen account couldn't be used.
export function fallbackNotice(accounts: readonly WorkerAccountOption[], r: WorkerAccountResolution, task?: string): string | null {
  if (!r.fellBack) return null
  const what = task ? `the worker "${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'this worker'
  const how = r.source === 'pinned' ? 'the account this project is kept on' : r.source === 'automatic' ? 'the account picked automatically' : r.source === 'project' ? 'the project’s workers account' : 'the default account'
  if (r.fellBack.forProject)
    return `${accountName(accounts, r.fellBack.choice)} can't run this project's workers right now (${r.fellBack.why}), so ${what} runs on ${accountName(accounts, r.account)}, ${how}. Sign it in again under Settings › Accounts, or choose another account in the chat header.`
  return `The account you chose for ${what} can't be used (${r.fellBack.why}), so it runs on ${accountName(accounts, r.account)}, ${how}. Choose another account on the worker in Threads if you like.`
}

// ---- A choice written in a worker's brief ----
// "Usage account: Account 2 (id a2, chosen by the user)", like "Worker: … (chosen by the user)".
// The prompt engineer card writes the id; an orchestrator writing it from the user's words
// often can't know the id ("Usage account: S2C (chosen by the user)"), so the name counts too:
// the account's label, its badge ("S2C" for "Account #2 Claude", accountShortLabel), or
// "Account N" for the Nth account in Settings > Accounts.

const CHOICE_LINE = /Usage account:\s*([^\n(]+?)\s*\((?:id\s+([A-Za-z0-9_-]+),\s*)?chosen by the user\b/i

export const accountChoiceLine = (label: string, id: string): string => `Usage account: ${label} (id ${id}, chosen by the user)`

// An account's short badge ("A2" for "Account 2", initials otherwise: "S2C" for "Account #2 Claude").
// The renderer's account badges use it, so the name the user sees on a badge also names the account.
export function accountShortLabel(label: string): string {
  const n = label.match(/^Account\s+(\d+)\b/i)
  if (n) return `A${n[1]}`
  // Initials of the words only: brackets, an email in brackets and punctuation
  // never make a letter ("Work (me@x.com)" is WOR, not "W(").
  const wordsOf = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  let words = wordsOf(label.replace(/\([^)]*\)?|\[[^\]]*\]?/g, ' '))
  if (!words.length) words = wordsOf(label)
  if (!words.length) return label.trim().slice(0, 3).toUpperCase()
  return (words.length > 1 ? words.map((w) => [...w][0]).join('') : words[0]).slice(0, 3).toUpperCase()
}

// What an account badge says. Automatic accounts treat every account of a provider
// as one pool and switch between them behind the scenes, so the badge says only
// "Claude" or "OpenAI"; a specific account shows only when it was chosen (a pin,
// a choice for a worker or thread) or in Manual. `full`: the whole label, not the short badge.
export function accountBadgeText(o: { automatic: boolean; provider?: 'claude' | 'openai'; label: string; chosen?: boolean; full?: boolean }): string {
  if (o.automatic && !o.chosen) return o.provider === 'openai' ? 'OpenAI' : 'Claude'
  return o.full ? o.label : accountShortLabel(o.label)
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const isFirst = (a: WorkerAccountOption) => !!a.isDefault || a.id === DEFAULT_ACCOUNT_ID

// The account a name means, or undefined (unknown, or more than one fits). Case and
// punctuation don't matter. In order: its id, its label, "Account N" (the Nth account as
// Settings > Accounts lists them, Account 1 first), "Claude N" (the one Claude account whose
// name carries that number: "Claude 2" is "Account #2 Claude"), its badge ("S2C", "A2").
export function matchAccountName(name: string | null | undefined, accounts: readonly WorkerAccountOption[]): string | undefined {
  const raw = String(name ?? '')
    .trim()
    .replace(/^["'“‘]+|["'”’.,;:]+$/g, '')
    .trim()
  const key = squash(raw)
  if (!key) return undefined
  const only = (list: readonly WorkerAccountOption[]) => (list.length === 1 ? list[0].id : undefined)
  const byId = accounts.find((a) => a.id.toLowerCase() === raw.toLowerCase())
  if (byId) return byId.id
  const labelOf = (a: WorkerAccountOption) => a.label || (isFirst(a) ? 'Account 1' : '')
  const byLabel = only(accounts.filter((a) => squash(labelOf(a)) === key))
  if (byLabel) return byLabel
  const nth = /^(?:account|acct|acc)\s*(?:no\.?|number)?\s*#?\s*(\d{1,2})$/i.exec(raw) ?? /^#\s*(\d{1,2})$/.exec(raw)
  if (nth) {
    const ordered = [...accounts.filter(isFirst), ...accounts.filter((a) => !isFirst(a))]
    const a = ordered[Number(nth[1]) - 1]
    if (a) return a.id
  }
  // "Claude 2", "#2 Claude", "OpenAI 3", "#3 OpenAI", "ChatGPT 3": the one account of that provider whose name carries
  // that number. "OpenAI" alone: the only OpenAI account, when there is just one.
  const wordFirst = /^(claude|openai|chatgpt|codex)\s*(?:account|acct|acc)?\s*(?:no\.?|number)?\s*#?\s*(\d{1,2})$/i.exec(raw)
  const numberFirst = wordFirst ? null : /^#?\s*(\d{1,2})\s*(claude|openai|chatgpt|codex)$/i.exec(raw)
  const nick = wordFirst ? { word: wordFirst[1], n: Number(wordFirst[2]) } : numberFirst ? { word: numberFirst[2], n: Number(numberFirst[1]) } : null
  if (nick) {
    const n = nick.n
    const provider = /^claude$/i.test(nick.word) ? 'claude' : 'openai'
    const mine = accounts.filter((a) => (a.provider ?? 'claude') === provider)
    const numbers = (a: WorkerAccountOption) => (labelOf(a).match(/\d+/g) ?? []).map(Number)
    const numbered = mine.filter((a) => numbers(a).includes(n))
    if (numbered.length) return only(numbered)
    // No account of that provider has a number in its name at all: the Nth one, Account 1 first.
    if (!mine.some((a) => numbers(a).length)) return [...mine.filter(isFirst), ...mine.filter((a) => !isFirst(a))][n - 1]?.id
    return undefined
  }
  if (/^(?:openai|chatgpt|codex)(?:\s*(?:account|acct|acc))?$/i.test(raw)) return only(accounts.filter((a) => a.provider === 'openai'))
  const badge = only(accounts.filter((a) => labelOf(a) && squash(accountShortLabel(labelOf(a))) === key))
  if (badge) return badge
  return byEmail(raw, accounts)
}

// An account named by its sign-in email: the whole address, or a clear part of it ("the chris account" for
// user@example.com), only when exactly one account fits. In order: the whole address; the part before the @;
// a word of it at least 3 letters long that starts that part ("chris" for ExampleUser1@…). Ambiguous: none.
function byEmail(raw: string, accounts: readonly WorkerAccountOption[]): string | undefined {
  const withEmail = accounts.filter((a) => typeof a.email === 'string' && a.email.includes('@'))
  if (!withEmail.length) return undefined
  const only = (list: readonly WorkerAccountOption[]) => (list.length === 1 ? list[0].id : undefined)
  const text = raw.toLowerCase().trim()
  const whole = withEmail.filter((a) => a.email!.toLowerCase() === text)
  if (whole.length) return only(whole)
  // "the chris account", "chris's account", "account chris": the name inside.
  const name = text
    .replace(/^(?:the|my|his|her)\s+/, '')
    .replace(/(?:'s|’s)?\s+(?:claude\s+)?(?:account|acct|login|sign-?in)$/, '')
    .replace(/^(?:account|acct)\s+/, '')
    .trim()
  // Words that name no one ("Claude", "any", "automatic") never match a part of an address.
  if (!/^[\p{L}\p{N}._%+-]{3,64}$/u.test(name) || /^(?:claude|anthropic|openai|codex|any|auto|automatic|default|main|first|best|free|bundle)$/.test(name)) return undefined
  const local = (a: WorkerAccountOption) => a.email!.toLowerCase().split('@')[0]
  const exact = withEmail.filter((a) => local(a) === name)
  if (exact.length) return only(exact)
  return only(withEmail.filter((a) => local(a).startsWith(name)))
}

export interface AccountChoiceRead {
  id?: string // the account it names
  named?: string // the name as written, when there is a line (with or without a match)
}

// What a brief's "Usage account: … (chosen by the user)" line names: the id when it's one
// of the accounts, else the name (matchAccountName). A line naming no account has `named`
// and no `id`: it's ignored, and the chat says so (unknownAccountNotice).
export function readAccountChoice(prompt: string | null | undefined, accounts: readonly WorkerAccountOption[]): AccountChoiceRead {
  const m = CHOICE_LINE.exec(String(prompt ?? ''))
  if (!m) return {}
  const named = m[1].trim()
  if (m[2] && accounts.some((a) => a.id === m[2])) return { id: m[2], named }
  const id = matchAccountName(named, accounts)
  return id ? { id, named } : { named }
}

// A "Usage account: …" line in any other words ("Usage account: #3 Claude (it has the most room now)"): only where
// placement tries first inside the Claude bundle, never a choice of the user's (decideWorkerStart doesn't read it) and
// never authorization. A name no account has is ignored.
const START_LINE = /^[ \t]*Usage account:[ \t]*([^\n(]+?)[ \t]*(?:\(.*)?$/im
export function readStartAccount(prompt: string | null | undefined, accounts: readonly WorkerAccountOption[]): string | undefined {
  return readStartLine(prompt, accounts).id
}
// The same line, with the name as written: a name no account has comes back as `named` without `id`, so the chat can
// say so (unknownAccountNotice). "any", "automatic", "default" and the like name no account on purpose: nothing to say.
const NO_ACCOUNT_MEANT = /^(?:any|anything|auto|automatic(?:ally)?|default|none|n\/a|-|whichever|the roomiest|most room)$/i
export function readStartLine(prompt: string | null | undefined, accounts: readonly WorkerAccountOption[]): AccountChoiceRead {
  const m = START_LINE.exec(String(prompt ?? ''))
  if (!m) return {}
  const named = m[1].trim()
  if (!named || NO_ACCOUNT_MEANT.test(named.replace(/["'“”‘’.]/g, '').trim())) return {}
  const id = matchAccountName(named, accounts)
  return id ? { id, named } : { named }
}

// ---- The owner's own words naming an account ----
// A brief's "Usage account" line is the orchestrator's words, never authorization by itself. It becomes the owner's
// own choice (binding, OWN-08: the work stays there until Claude itself refuses) only when his own message for this
// work names that same account as where to run it: "use #3 Claude", "do it on 3C", "run it on Account #2 Claude",
// "Claude 2 please". A question, "don't use 3C", or "move it off/from 3C" never counts.
// "ask the chris account to send it", "have Account 1 do it", "let #2 Claude send it" count too (ASK-27, the owner,
// 2026-11-20: Holy Hell still asked him on a card after he had written "so ask the chris account to send it").
const RUN_CUE = /\b(?:use|using|on|onto|run|runs|running|start|put|switch|move|keep|stay|via|with|try|go|ask|have|get|let|tell)\b/i
const NOT_THERE = /\b(?:not|don'?t|do not|never|avoid|without|from|off|instead of|rather than|except|but not)\s*(?:use\s+|using\s+|on\s+|run\s+|ask\s+(?:the\s+)?)?[#"'“‘(\s]*$/i
// The account names a sentence uses, each with where it starts.
function accountMentions(sentence: string, accounts: readonly WorkerAccountOption[]): { id: string; at: number }[] {
  const out: { id: string; at: number }[] = []
  const add = (phrase: string, at: number) => {
    const id = matchAccountName(phrase, accounts)
    if (id) out.push({ id, at })
  }
  for (const m of sentence.matchAll(/#\s*\d{1,2}\s*claude\b|\bclaude\s*(?:account\s*)?#?\s*\d{1,2}\b|\b(?:account|acct)\s*#?\s*\d{1,2}\b/gi)) add(m[0].replace(/^#\s*(\d+)\s*claude$/i, 'Claude $1'), m.index ?? 0)
  // Badges ("S2C", "3C", "A2"): a word with a digit, or written in capitals as on the badge.
  for (const m of sentence.matchAll(/\b[\p{L}\p{N}]{2,4}\b/gu)) if (/\d/.test(m[0]) || m[0] === m[0].toUpperCase() && /\p{L}/u.test(m[0])) add(m[0], m.index ?? 0)
  // A full name ("Account #2 Claude"), case and punctuation aside.
  const flat = sentence.toLowerCase()
  for (const a of accounts) {
    const label = a.label || (isFirst(a) ? 'Account 1' : '')
    if (squash(label).length < 3) continue
    const words = label.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\p{L}\\p{N}]*'), 'u')
    const hit = re.exec(flat)
    if (hit) out.push({ id: a.id, at: hit.index })
  }
  return out
}
export function ownerWordsNameAccount(words: string | null | undefined, id: string | null | undefined, accounts: readonly WorkerAccountOption[]): boolean {
  if (!id || !words) return false
  const sentences = String(words).split(/\n+|(?<=[.!?;])\s+/).map((s) => s.trim()).filter(Boolean)
  return sentences.some((s) => {
    if (/\?\s*$/.test(s) || !RUN_CUE.test(s)) return false
    return accountMentions(s, accounts).some((m) => m.id === id && !NOT_THERE.test(s.slice(Math.max(0, m.at - 30), m.at)))
  })
}

// ---- The owner's own answer on an agent's card naming an account ----
// "Shall the ChimpVibe steps run on Account 1?" answered "Yes, use Account 1" (or a bare "Yes") is the owner's own choice
// of Account 1, as binding as his message (OWN-08). Only his own answer counts (the caller passes answeredByOwner cards
// only: never an away answer, EVANI AI or an automatic one), and the card is read strictly:
//   - his answer names one account as where to run it ("Yes, use Account 1", "Move it to Account 1"): that account;
//   - a bare yes ("Yes", "Yes please", "OK"): the one account the question names as where to run it ("from Account 3" and
//     "not on Account 2" don't count); a question naming two such accounts is unclear, so nothing;
//   - a No ("No, wait for the sign-in button"), a question back, or anything else: nothing.
// The question is an agent's words: on its own it never chooses; only his yes to it does.
const ANSWER_NO = /^\s*(?:no|nope|nah|don'?t|do not|not now|not yet|never|cancel|stop|wait|leave it)\b/i
const ANSWER_YES = /^\s*(?:yes|yep|yeah|yup|ok|okay|sure|go ahead|do it|please do|sounds good|fine|agreed|correct|right)\b/i
function namedWhere(words: string, accounts: readonly WorkerAccountOption[]): string[] {
  const ids = new Set<string>()
  for (const s of String(words).split(/\n+|(?<=[.!?;])\s+/).map((x) => x.trim()).filter(Boolean))
    for (const m of accountMentions(s, accounts)) if (!NOT_THERE.test(s.slice(Math.max(0, m.at - 30), m.at))) ids.add(m.id)
  return [...ids]
}
export function cardAnswerAccount(card: { question?: string | null; answer?: string | null }, accounts: readonly WorkerAccountOption[]): string | undefined {
  const answer = String(card.answer ?? '').trim()
  if (!answer || ANSWER_NO.test(answer) || /\?\s*$/.test(answer)) return undefined
  const inAnswer = accounts.filter((a) => ownerWordsNameAccount(answer, a.id, accounts)).map((a) => a.id)
  if (inAnswer.length) return inAnswer.length === 1 ? inAnswer[0] : undefined
  // His answer names an account in other words ("Account 1 please"): only that one, never the question's.
  const mentioned = namedWhere(answer, accounts)
  if (mentioned.length) return mentioned.length === 1 && !/\b(?:not|don'?t|never)\b/i.test(answer) ? mentioned[0] : undefined
  if (!ANSWER_YES.test(answer) || /\b(?:but|except|instead|not)\b/i.test(answer)) return undefined
  const asked = namedWhere(String(card.question ?? ''), accounts)
  return asked.length === 1 ? asked[0] : undefined
}

export interface OwnerAccountAnswer {
  question: string
  answer: string
  at: number // when he answered
}
// How long his card answer keeps choosing that account for new starts of the work it names.
export const OWNER_ACCOUNT_ANSWER_MS = 24 * 3600_000
// A card answer that names no work ("Shall I start the helpers on Account 1?" "Yes"): only for the work in hand then,
// which a card can't name, so for this long only.
export const OWNER_ACCOUNT_GENERIC_MS = 2 * 3600_000
export type OwnerAccountBy = 'message' | 'card'

// ---- Which work an owner's account choice is for (OWN-08; Holy Hell, 2026-11-20) ----
// "Run the ChimpVibe steps on Account 1" chooses Account 1 for the ChimpVibe steps, never for every start in the project.
// The words of his choice that name work (choiceWorkWords: "chimpvibe") must be in the start's description; a choice that
// names no work ("run it on Account 1", "use Account 1") is for the work in hand. Only the start's description counts, never
// its whole brief: a long brief names everything (paths, criteria, other work), and a wrong match would pin unrelated work.
const CHOICE_FILLER = new Set(
  (
    'a an the this that these those it its them they their there here then than all any every each other others rest ' +
    'run runs running ran start starts started starting use uses using used put keep keeps stay move moved moving switch go goes do does doing done ' +
    'have has had let ask asked tell get try please pls now again also just only still from for with without onto into on to of in at by as and or so if but not ' +
    'step steps work works job jobs task tasks thing things stuff part parts worker workers helper helpers agent agents session sessions thread threads ' +
    'account accounts acct claude bundle usage limit limits room week weekly model models instead rather yes yeah yep ok okay sure fine ahead ' +
    'should shall will would could can may might want need needs wait waiting full free left reset resets used up ' +
    'i me my mine you your we our us he she him his her what which who when where why how is are was were be been being ' +
    'new next first last more same one two three four five six seven eight nine ten opus sonnet haiku fable high medium low xhigh effort'
  ).split(/\s+/)
)
const stem = (w: string): string => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)
function wordsOf(text: string): string[] {
  return (String(text ?? '').toLowerCase().match(/\p{L}[\p{L}\p{N}]*/gu) ?? []).map(stem)
}
export function choiceWorkWords(text: string | null | undefined, accounts: readonly WorkerAccountOption[]): string[] {
  const names = new Set<string>()
  for (const a of accounts) {
    for (const w of wordsOf(a.label || '')) names.add(w)
    if (a.email) for (const w of wordsOf(a.email.split('@')[0])) names.add(w)
  }
  return [...new Set(wordsOf(String(text ?? '')).filter((w) => w.length >= 3 && !CHOICE_FILLER.has(w) && !names.has(w)))]
}
// Does an owner's choice in these words cover a start with this description? `work` unset: the caller can't say (yes).
export function choiceCoversWork(choiceText: string | null | undefined, work: string | null | undefined, accounts: readonly WorkerAccountOption[]): boolean {
  if (work == null) return true
  const named = choiceWorkWords(choiceText, accounts)
  if (!named.length) return true
  const has = new Set(wordsOf(work))
  return named.some((w) => has.has(w))
}
// The account his request for the work in hand chooses for this start: the last of its sentences that names one account as
// where to run work this start is (choiceCoversWork). Undefined: none does.
function requestChoice(words: string | null | undefined, accounts: readonly WorkerAccountOption[], work: string | null | undefined): string | undefined {
  let chosen: string | undefined
  for (const s of String(words ?? '').split(/\n+|(?<=[.!?;])\s+/).map((x) => x.trim()).filter(Boolean)) {
    const ids = accounts.filter((a) => ownerWordsNameAccount(s, a.id, accounts)).map((a) => a.id)
    if (ids.length === 1 && choiceCoversWork(s, work, accounts)) chosen = ids[0]
  }
  return chosen
}
// Is a card answer for this start's work? The question's sentences that name where to run it, with his answer, name the
// work; a card naming none counts for OWNER_ACCOUNT_GENERIC_MS only.
function answerCovers(a: OwnerAccountAnswer, accounts: readonly WorkerAccountOption[], work: string | null | undefined, now: number): boolean {
  if (work == null) return true
  const where = String(a.question ?? '').split(/\n+|(?<=[.!?;])\s+/).filter((s) => accountMentions(s, accounts).length)
  const text = [...where, a.answer].join(' ')
  if (!choiceWorkWords(text, accounts).length) return now - a.at <= OWNER_ACCOUNT_GENERIC_MS
  return choiceCoversWork(text, work, accounts)
}
// Is `id` the Claude account the owner himself chose for this start? His own typed request for the work in hand naming it
// for this work ("use Account 1"; his latest word for it, so it comes first), else his newest recent answer on an agent's
// card that chose an account for this work, when that is this one (a later answer choosing another account wins). `work`:
// the start's description, so a choice naming other work ("Run the ChimpVibe steps on Account 1") never covers it.
// Undefined: his own words don't back it, so a brief's line naming it only sets where the worker starts (it moves inside
// the bundle at the 95% line as usual), and a line naming another account is where it starts.
export function ownerChoseAccount(o: { id: string | null | undefined; ownerRequest?: string | null; ownerAnswers: readonly OwnerAccountAnswer[]; accounts: readonly WorkerAccountOption[]; now: number; work?: string | null }): OwnerAccountBy | undefined {
  if (!o.id) return undefined
  const said = requestChoice(o.ownerRequest, o.accounts, o.work)
  if (said) return said === o.id ? 'message' : undefined
  const newest = o.ownerAnswers
    .filter((a) => o.now - a.at <= OWNER_ACCOUNT_ANSWER_MS && a.at <= o.now + 60_000)
    .map((a) => ({ at: a.at, id: cardAnswerAccount(a, o.accounts), covers: answerCovers(a, o.accounts, o.work, o.now) }))
    .filter((a) => a.id && a.covers)
    .sort((a, b) => b.at - a.at)[0]
  return newest?.id === o.id ? 'card' : undefined
}

// The account a brief names (by id, else by its name), or undefined.
export function parseAccountChoice(prompt: string | null | undefined, accounts: readonly WorkerAccountOption[]): string | undefined {
  return readAccountChoice(prompt, accounts).id
}

// The line in the chat when a brief names an account Evani.App doesn't have.
export function unknownAccountNotice(named: string, accounts: readonly WorkerAccountOption[], ranOn: string, task?: string): string {
  const what = task ? `the worker "${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'a worker'
  const list = accounts.map((a) => accountName(accounts, a.id)).join(', ')
  return `The brief for ${what} asks for the usage account "${named.slice(0, 60)}", which isn't one of your accounts (${list}), so it runs on ${accountName(accounts, ranOn)} as usual. Choose an account on the worker in Threads if you like.`
}

// The line in the chat when a brief names an account outside the Claude bundle (OpenAI, a model of
// your own): it is not used, because leaving the bundle needs the owner's Yes on a card first.
export function outsideBundleNotice(named: string, ranOnLabel: string, task?: string): string {
  const what = task ? `the worker "${task.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'a worker'
  return `The brief for ${what} asks for "${named.slice(0, 60)}", which is outside your Claude bundle. Moving work there needs your Yes on a card first, so it runs on ${ranOnLabel} in your Claude bundle.`
}

// The account a new job starts on when nobody chooses one: the pin, else the project's
// account now (automatic accounts), else Account 1. The prompt engineer card preselects it.
export function recommendedAccount(i: { project?: string | null; pin?: string | null; assigned?: string | null; accounts: readonly WorkerAccountOption[] }): WorkerAccountResolution {
  return resolveWorkerAccount({ project: i.project, pin: i.pin, assigned: i.assigned, accounts: i.accounts })
}

// The prompt engineer card's Account dropdown on Confirm & start: the line for the confirmed
// brief when you picked an account other than the recommended one. Null when left as
// recommended (or the account is gone): the job runs exactly as it would have before.
export function briefAccountLine(chosen: string | null | undefined, i: { project?: string | null; pin?: string | null; assigned?: string | null; accounts: readonly WorkerAccountOption[] }): string | null {
  if (!chosen || !i.accounts.some((x) => x.id === chosen)) return null
  if (chosen === recommendedAccount(i).account) return null
  return accountChoiceLine(accountName(i.accounts, chosen), chosen)
}

// ---- One worker about to start ----

export interface WorkerStartInput {
  prompt: string
  trustedChoice?: string // main-process UI/job metadata, never parsed from prompt
  // The run it carries on (a retry, a handover, a switch), when it carries one on.
  previous?: { accountChoice?: string; accountChoiceProvenance?: 'user' | 'job' } | null
  project?: string | null // the account the project's workers run on (Project.workerAccount)
  pin?: string | null
  assigned: string // the project's account now: the orchestrator's session runs on it
  accounts: readonly WorkerAccountOption[]
}

export interface WorkerStartDecision extends WorkerAccountResolution {
  choice?: string // the manual choice it carries (kept on the new run, even when it fell back)
  choiceProvenance?: 'user' | 'job'
  unknownName?: string // its brief names an account Evani.App doesn't have (ignored: unknownAccountNotice)
  // It needs a session of its own: you chose an account that isn't the orchestrator's.
  ownSession: boolean
}

export function decideWorkerStart(i: WorkerStartInput): WorkerStartDecision {
  const threadOverride = i.previous?.accountChoiceProvenance === 'user'
  // A UI choice of Automatic is also explicit: no accountChoice plus user provenance
  // suppresses the same job's older account default until another task starts.
  const choice = threadOverride ? i.previous?.accountChoice : i.trustedChoice ?? (i.previous?.accountChoiceProvenance === 'job' ? i.previous.accountChoice : undefined)
  const r = resolveWorkerAccount({ choice, project: i.project, pin: i.pin, assigned: i.assigned, accounts: i.accounts })
  // Only a choice (the worker's own, or the project's workers account) ever takes a worker out
  // of its orchestrator's session: with none, workers run exactly as before (the pin and
  // automatic assignment move the whole project).
  return {
    ...r,
    ...(choice ? { choice } : {}),
    ...(threadOverride || choice ? { choiceProvenance: threadOverride ? 'user' as const : i.trustedChoice ? 'job' as const : i.previous?.accountChoiceProvenance } : {}),
    ownSession: (r.source === 'manual' || r.source === 'project') && r.account !== i.assigned
  }
}

// ---- A Claude worker asked for by an orchestrator on OpenAI ----
// An OpenAI orchestrator's own account is where its chat runs, never a worker's by itself (2026-12-05, "Ivy & Soot": its
// run_worker("sonnet-high") became gpt-6.2-astra on "#3 OpenAI", paid from OpenAI credits). A Claude worker name it asks
// for starts in the owner's Claude bundle (placement, or a wait for its reset with a plain notice), the same routing a
// Claude orchestrator gets (ORCH-12, SAFE-14). It stays on OpenAI as a Codex worker only when the start says so itself:
// an OpenAI model id (model: gpt-…), or a "Usage account" line naming that same OpenAI account. The owner's own pick for
// the worker (Threads, a confirmed job: 'manual') and the project's OpenAI workers account ('project') are his choice and
// stay as they are. `onOpenAi`: the decided account is an OpenAI one; `openAiModel`: the start names an OpenAI model.
export function claudeWorkerFromOpenAiChat(o: { account: string; source: WorkerAccountSource; onOpenAi: boolean; openAiModel: boolean; namedAccount?: string }): boolean {
  if (!o.onOpenAi || o.openAiModel) return false
  if (o.source === 'manual' || o.source === 'project') return false
  return o.namedAccount !== o.account
}

// Where such a worker starts in the Claude bundle (placement still moves it to the account with room): the Claude account
// its brief names, else the default Claude account, else the first; never a pay-per-use API-key account.
export function claudeHomeOf(accounts: readonly WorkerAccountOption[], preferred?: string, paidKeys: readonly string[] = []): string {
  const claude = accounts.filter((a) => (a.provider ?? 'claude') === 'claude' && !paidKeys.includes(a.id))
  if (preferred && claude.some((a) => a.id === preferred)) return preferred
  return (claude.find((a) => a.isDefault) ?? claude.find((a) => a.id === DEFAULT_ACCOUNT_ID) ?? claude[0])?.id ?? DEFAULT_ACCOUNT_ID
}

// The line the start (or its hold) says to the orchestrator, so it knows how to ask for each kind next time.
export const claudeFromOpenAiChatLine = (worker: string, openAiLabel: string): string =>
  `${worker} is a Claude worker, so it runs in the owner's Claude bundle, not on ${openAiLabel}. To start a Codex worker on OpenAI instead, call run_worker with model set to one of the OpenAI model ids your instructions list.`

// ---- Setting it on a thread ----

export interface ChoiceRun {
  id: string
  continues?: string
  accountChoice?: string
  accountChoiceProvenance?: 'user' | 'job'
}

// Every run of the thread `runId` is in (following `continues` both ways).
export function threadRunIds(runs: readonly ChoiceRun[], runId: string): string[] {
  const ids = new Set<string>([runId])
  let grew = true
  while (grew) {
    grew = false
    for (const r of runs) {
      if (!r.continues) continue
      if (ids.has(r.id) !== ids.has(r.continues)) {
        ids.add(r.id)
        ids.add(r.continues)
        grew = true
      }
    }
  }
  return runs.filter((r) => ids.has(r.id)).map((r) => r.id)
}

// Put the choice on every worker of the thread (null: back to automatic). Returns the runs changed.
export function setThreadChoice<R extends ChoiceRun>(runs: R[], runId: string, choice: string | null): R[] {
  const ids = new Set(threadRunIds(runs, runId))
  const changed: R[] = []
  for (const r of runs) {
    if (!ids.has(r.id)) continue
    if (choice ? r.accountChoice === choice && r.accountChoiceProvenance === 'user' : r.accountChoice === undefined && r.accountChoiceProvenance === 'user') continue
    if (choice) { r.accountChoice = choice; r.accountChoiceProvenance = 'user' }
    else { delete r.accountChoice; r.accountChoiceProvenance = 'user' }
    changed.push(r)
  }
  return changed
}

// ---- What the worker's account control shows ----

export interface WorkerAccountView {
  label: string // the account it runs on (running) or will start on
  source: WorkerAccountSource
  sourceText: string // "Automatic", "Chosen by you", "Kept with the project", "Default"
  note: string // one plain sentence under the menu
  pendingLabel?: string // running on one account with another chosen for its next start
}

const SOURCE_TEXT: Record<WorkerAccountSource, string> = {
  manual: 'Chosen by you',
  project: 'The project’s workers account',
  pinned: 'Kept with the project',
  automatic: 'Automatic',
  default: 'Automatic'
}

export function workerAccountView(o: {
  running: boolean
  ranOn?: string // the account it runs on now (or last ran on)
  choice?: string
  project?: string
  pin?: string
  assigned?: string
  accounts: readonly WorkerAccountOption[]
}): WorkerAccountView {
  const next = resolveWorkerAccount({ choice: o.choice, project: o.project, pin: o.pin, assigned: o.assigned, accounts: o.accounts })
  const name = (id: string | undefined) => accountName(o.accounts, id ?? DEFAULT_ACCOUNT_ID)
  const broken = next.fellBack ? ` The account you chose can't be used (${next.fellBack.why}), so it would start on ${name(next.account)}.` : ''
  if (o.running) {
    const now = o.ranOn ?? next.account
    const pending = next.account !== now ? name(next.account) : undefined
    return {
      label: name(now),
      source: next.source,
      sourceText: SOURCE_TEXT[next.source],
      note: pending
        ? `It keeps ${name(now)} until it restarts; from its next start it uses ${pending}.${broken}`
        : `A running worker keeps its account until it restarts; a new choice applies from its next start.${broken}`,
      ...(pending ? { pendingLabel: pending } : {})
    }
  }
  return {
    label: name(next.account),
    source: next.source,
    sourceText: SOURCE_TEXT[next.source],
    note: `It uses this account the next time it starts (a retry, a carry-on or a switch).${broken}`
  }
}
