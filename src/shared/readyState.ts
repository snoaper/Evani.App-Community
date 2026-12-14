// Where a "ready to check" card stands, and so what it asks of you. A card only
// asks "Looks good?" when there's something you can actually try right now:
//
//   try      something to try now: changed pages before and after, an app's
//            screens, a page in the Browser tab, files to open, or a concrete
//            thing to try the worker named. Looks good / Needs changes.
//   live     Evani.App's own change, already running here: try it now.
//   restart  Evani.App's own change that only runs after Restart & update:
//            "You can try this after the next Restart & update." Restart &
//            update now, or Check after restart (the card waits and comes back
//            once a build with the change is running); Approve without trying
//            stays as a quiet choice.
//   later    you chose Check after restart; it hasn't happened yet.
//   behind   nothing you can see or try: behind-the-scenes work (online-side
//            code that isn't published, checks, notes). OK / Needs changes,
//            never Restart & update (it wouldn't show anything).
//
// Decided from what's already known: the files it changed (whereOfFiles, kept on
// the card when it's raised), whether the card opens something by itself, the
// worker's own "What to check" line, and whether the running Evani.App was
// built after the card (src/shared/updatePending.ts).
// Pure: the window, the main process and tests/readyState.test.mjs use it.

export type ReadyWhere = 'app' | 'server' | 'internal'
export type ReadyStage = 'try' | 'live' | 'restart' | 'later' | 'behind'

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()

// Checks, notes and tools: nothing a person sees.
const INTERNAL_RES: RegExp[] = [
  /^(?:tests?|__tests__|spec|e2e|docs?|scripts|research|\.vibedeck|\.tmp[^/]*|\.github|\.vscode|\.claude)\//,
  /(?:^|\/)[^/]+\.(?:test|spec)\.[a-z]+$/,
  /\.(?:md|markdown|txt)$/,
  /^\.[^/]+$/, // .gitignore, .editorconfig...
  /^(?:tsconfig[^/]*\.json|package-lock\.json)$/
]

// Code that runs online (a server, a website's back end, a collector): not inside the
// desktop app, and not live until it's published.
const SERVER_RE = /^(?:platform|collector|server|servers|backend|api|functions|cloud|infra|deploy|workers?|supabase|netlify|cloudflare)\//

export function whereOfFile(path: string): ReadyWhere {
  const p = norm(path)
  if (SERVER_RE.test(p)) return 'server'
  if (INTERNAL_RES.some((re) => re.test(p))) return 'internal'
  return 'app'
}

// Where a thread's changes are: the app if any file is, else online-side code if any is,
// else checks and notes only. Undefined when there are no files to tell from.
export function whereOfFiles(paths: readonly string[] | null | undefined): ReadyWhere | undefined {
  const kinds = new Set((paths ?? []).filter(Boolean).map(whereOfFile))
  if (kinds.has('app')) return 'app'
  if (kinds.has('server')) return 'server'
  if (kinds.has('internal')) return 'internal'
  return undefined
}

// ---- What to check: never filler ----

// Lines that tell the user nothing to check (the old "nothing to see" wording and its kin).
const GENERIC_RES: RegExp[] = [
  /^here'?s what happened\.?\s*(?:is (?:it|this|that) what you wanted\??)?$/i,
  /^is (?:it|this|that) what you wanted\??$/i,
  /^(?:does it|does this|is it|is this) (?:look )?(?:ok|okay|good|right|fine|correct)\??$/i,
  /^(?:check|review|look over) (?:it|the (?:work|changes|result))\.?$/i,
  /^n\/?a\.?$|^none\.?$|^-$/i
]

export const isGenericCheck = (text: string | null | undefined): boolean => {
  const t = String(text ?? '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  return !t || GENERIC_RES.some((re) => re.test(t))
}

// The worker's own "Nothing to try yet: …" (workerReport.ts asks for it when there's nothing
// to see), as written, or ''.
const NOTHING_RE = /^(?:there'?s |there is )?nothing (?:to (?:try|see|check|look at)|(?:you|for you to) (?:can )?(?:see|try))\b/i
export const nothingToTry = (check: string | null | undefined): string => {
  const t = String(check ?? '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
  return NOTHING_RE.test(t) ? t : ''
}

// A report that says nothing changed for the user ("Nothing new for you", a resumed worker
// reporting again): nothing to try or compare.
const NOTHING_NEW_RE = /^(?:there'?s |there is )?(?:nothing (?:new|has changed|changed|different)|no (?:new )?changes?)\b/i
export const saysNothingNew = (changed: string | null | undefined): boolean => NOTHING_NEW_RE.test(String(changed ?? '').replace(/[’‘]/g, "'").trim())

// ---- The stage ----

export interface ReadyStageInput {
  vibedeck?: boolean // the project is Evani.App itself
  where?: ReadyWhere // where its changes are (undefined: older cards, or no files known)
  preview: boolean // the card opens something to look at (compare, a page, files to open)
  check: string // the card's "What to check" line, after the guard ('' when none)
  updatePending?: boolean | null // Restart & update has something to install (null: not known yet)
  runningBuiltAt?: number // when the running Evani.App was built (ms; 0/undefined: not known)
  createdAt: number // when the card was raised (the work was finished by then)
  later?: boolean // you chose Check after restart
  nothingNew?: boolean // its report says nothing changed for you (saysNothingNew)
}

// Is the change in the Evani.App that's running? Nothing to install, or a build made after the card.
export const runningHasIt = (i: Pick<ReadyStageInput, 'updatePending' | 'runningBuiltAt' | 'createdAt'>): boolean =>
  i.updatePending === false || (!!i.runningBuiltAt && i.runningBuiltAt > i.createdAt)

export function readyStage(i: ReadyStageInput): ReadyStage {
  // Nothing new, or online-side code that isn't live: nothing to compare or try, whatever
  // the card could open (a page of a site that isn't published isn't what people see).
  if (i.nothingNew || i.where === 'server') return 'behind'
  if (i.preview) return 'try'
  if (nothingToTry(i.check)) return 'behind'
  if (i.vibedeck) {
    // Older cards don't know their files: they're Evani.App's own code, as before.
    if ((i.where ?? 'app') !== 'app') return 'behind'
    if (runningHasIt(i)) return 'live'
    return i.later ? 'later' : 'restart'
  }
  return i.check && !isGenericCheck(i.check) ? 'try' : 'behind'
}

// ---- What the card says for it ----

export const READY_NOTES = {
  live: "It's running in Evani.App now, so you can try it.",
  restart: 'You can try this after the next Restart & update.',
  later: 'It comes back here after the next Restart & update, ready to try.',
  server: 'Nothing to try yet: this is behind-the-scenes work on the online side. It goes live once that part is published.',
  internal: "Nothing to try: this is behind-the-scenes work that doesn't change anything you see.",
  behind: "Nothing to try on this card: it's behind-the-scenes work.",
  nothingNew: 'Nothing new to try: it reported no changes for you.'
} as const

export interface ReadyStageView {
  stage: ReadyStage
  label: string // after the thread's name in the card's header
  note: string // the one plain sentence on what you can do now ('' when the lines say it)
  showCheck: boolean // the "What to check" row
}

export function readyStageView(i: ReadyStageInput): ReadyStageView {
  const stage = readyStage(i)
  switch (stage) {
    case 'try':
      return { stage, label: 'ready to check', note: '', showCheck: !!i.check && !isGenericCheck(i.check) }
    case 'live':
      return { stage, label: 'ready to try', note: READY_NOTES.live, showCheck: !!i.check && !isGenericCheck(i.check) }
    case 'restart':
    case 'later':
      return { stage, label: 'try after restart', note: READY_NOTES[stage], showCheck: !!i.check && !isGenericCheck(i.check) }
    case 'behind': {
      const own = nothingToTry(i.check) || (i.nothingNew ? READY_NOTES.nothingNew : '')
      const where = i.where ?? (i.vibedeck ? 'app' : undefined)
      const note = own || (where === 'server' ? READY_NOTES.server : where === 'internal' ? READY_NOTES.internal : READY_NOTES.behind)
      return { stage, label: 'done', note, showCheck: false }
    }
  }
}

// A line that only repeats what the note says (or talks about Restart & update, which the
// note and buttons already cover) is left out.
export function withoutRepeats(line: string, note: string): string {
  const t = line.trim()
  if (!t) return ''
  if (/restart\s*&\s*update/i.test(t)) return ''
  // Older cards' filler ("Nothing else is waiting on this; it's ready when you are.").
  if (/^nothing (?:else )?is waiting on (?:this|it)\b/i.test(t)) return ''
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return note && squash(note) === squash(t) ? '' : t
}
