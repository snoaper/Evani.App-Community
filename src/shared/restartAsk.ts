// The "Restart Evani.App?" card in the chat: the plain words, and what each button does.
//
// When the orchestrator asks to Restart & update (restart_and_update), or to Pause all and
// close (pause_and_quit), one card appears in that project's chat. Restart & update never pauses or waits for helpers
// (REPO-16): its card is Restart now / Later, unless the update is a disruptive one (src/shared/disruptiveUpdate.ts). It says what it is and
// what confirming does, and its buttons confirm or decline the real thing (the same pending
// request the confirm window answers; src/main/restartConfirmCore.ts).
// Plain data, no imports: the main process and the tests use it.

// 'finish': Restart & update once the running jobs have finished (the pause's 'idle' mode: it builds and test-starts the
// new version first, then nothing new starts while the jobs already running finish, then it swaps). Offered only on a
// disruptive update (src/shared/disruptiveUpdate.ts), where it is the Recommended choice; a normal Restart & update never
// waits for work (REPO-16): Restart now is its Recommended choice, and the one "I'm away" picks (src/shared/away.ts).
export type RestartChoice = 'finish' | 'now' | 'later'

export const RESTART_LATER = 'Later'
export const RESTART_WHEN_DONE = 'Restart when jobs finish'
export const RESTART_NOW = 'Restart now'

// One sentence (the card allows two in all): the truth about what waits.
const CARD_IMPACT =
  "Helpers keep working through the update and nothing waits for them; only brief waits remain: saves and merges into this project's folder wait while it builds, every step waits for the few seconds Evani.App is closed, and the main chat (with its helpers) picks up afterwards."
// A disruptive update (the one-off exception): running work pauses this time.
const CARD_IMPACT_DISRUPTIVE =
  'This one-off update needs running work to pause: helpers stop at a safe point (or finish first, if you choose) and pick up after the restart.'

export interface RestartWords {
  question: string // what the card asks
  reason: string // what it is and what confirming does, in one sentence
  impact: string // what happens meanwhile
  options: string[] // [confirm, decline]; Restart & update: [now, Later]; a disruptive one: [when jobs finish, now, Later]
  recommended?: number // the Recommended option's place (Restart & update: now; a disruptive one: when jobs finish; a window update: Update now)
  recommendedWhy?: string
}

export interface RestartKind {
  quit?: boolean // Pause all and close, instead of Restart & update
  live?: boolean // only the window changed: it can update without pausing
  disruptive?: boolean // a one-off update that needs work to pause (src/shared/disruptiveUpdate.ts)
}

// Restart & update, a window-only update, or Pause all and close.
export function restartWords(kind: RestartKind): RestartWords {
  if (kind.quit) {
    return {
      question: 'Pause all work and close Evani.App?',
      reason: 'Running jobs stop at a safe point, then Evani.App closes so you can shut down the PC.',
      impact: 'Paused work carries on the next time you start it.',
      options: ['Pause and close', RESTART_LATER]
    }
  }
  if (kind.live) {
    return {
      question: "Update Evani.App's window to bring in the latest changes?",
      reason: 'The window reloads by itself in about a minute.',
      impact: 'Nothing stops: your chats and workers keep running.',
      options: ['Update now', RESTART_LATER],
      recommended: 0,
      recommendedWhy: 'nothing stops, and the window comes back by itself'
    }
  }
  if (kind.disruptive) {
    return {
      question: 'Restart Evani.App to bring in the latest changes? This update needs work to pause.',
      reason: 'It builds and checks the new version first, then closes for about 2 minutes, updates itself and reopens.',
      impact: CARD_IMPACT_DISRUPTIVE,
      options: [RESTART_WHEN_DONE, RESTART_NOW, RESTART_LATER],
      recommended: 0,
      recommendedWhy: 'this update has to pause work, so running jobs finish first and nothing is cut off'
    }
  }
  return {
    question: 'Restart Evani.App to bring in the latest changes?',
    reason: 'It builds and checks the new version first, then closes for about 2 minutes, updates itself and reopens.',
    impact: CARD_IMPACT,
    options: [RESTART_NOW, RESTART_LATER],
    recommended: 0,
    recommendedWhy: 'your helpers keep working through it, so there is nothing to wait for'
  }
}

// What a card's option means: a disruptive update's three, or confirm / decline for every other kind.
export function restartChoiceOf(kind: RestartKind, option: number): RestartChoice {
  if (kind.quit || kind.live || !kind.disruptive) return option === 0 ? 'now' : 'later'
  return option === 0 ? 'finish' : option === 1 ? 'now' : 'later'
}

// The card's heading: what it is, whoever asked.
export const restartTitle = (kind: RestartKind): string =>
  kind.quit ? 'Pause all and close' : kind.live ? 'Update the window' : 'Restart & update'

// One line for "What's new": the tool's own reason, trimmed to a single plain line.
export function whatsNewLine(reason: string | undefined, max = 160): string | undefined {
  const t = (reason ?? '').replace(/`+/g, '').replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}

// What the orchestrator is told, so it acts on the answer. Short, and from Evani.App.
export function restartAnswerNote(kind: RestartKind, choice: RestartChoice): string {
  if (kind.quit) {
    return choice === 'now'
      ? '[From Evani.App] The user chose Pause and close on the card. Evani.App is pausing all work and closing; this conversation resumes the next time it starts.'
      : '[From Evani.App] The user chose Later on the pause-and-close card. Nothing was paused or closed. Carry on with your work.'
  }
  if (kind.live) {
    return choice === 'now'
      ? "[From Evani.App] The user chose Update now on the card. Evani.App is updating its window without pausing anything, so carry on with your work."
      : '[From Evani.App] The user chose Later on the update card. Nothing was updated. Carry on with your work and ask again when the changes are ready.'
  }
  if (choice === 'finish')
    return '[From Evani.App] Restart when jobs finish was chosen on the card (this one-off update needs work to pause). Evani.App builds and checks the new version, then waits for the running jobs, helpers included, to finish (nothing new starts meanwhile) and restarts. This conversation resumes afterwards, so there is nothing more to do now.'
  if (choice === 'now' && kind.disruptive)
    return '[From Evani.App] The user chose Restart now on the card. Evani.App is restarting; this one-off update needs work to pause, so every job, helpers included, stops at a safe point and picks up afterwards. This conversation resumes afterwards, so there is nothing more to do now.'
  return choice === 'now'
    ? '[From Evani.App] The user chose Restart now on the card. Evani.App is restarting straight away. Helpers keep working through the update (nothing pauses or waits for them); saves and merges into this folder wait while it builds, every step waits the few seconds the app is closed, and this conversation (with any helpers inside it) picks up afterwards, so there is nothing more to do now.'
    : '[From Evani.App] The user chose Later on the restart card. Nothing was restarted. Carry on with your work and ask again when the changes are ready.'
}

// The card's one-line state once it is answered (the chat shows it under the card).
// `phone`: from Evani Remote's phone (its own confirm sheet, docs/remote.md "Restart & update").
export const restartResolvedWhy = (via: 'card' | 'dialog' | 'phone', choice: RestartChoice): string =>
  via === 'phone'
    ? choice !== 'later'
      ? 'Chosen on your phone: go ahead.'
      : 'Chosen on your phone: Later.'
    : choice === 'finish'
      ? 'Restart when jobs finish: it goes ahead once the running jobs are done.'
      : choice === 'now'
      ? via === 'dialog'
        ? 'You started it from the confirm window.'
        : 'You chose to go ahead.'
      : via === 'dialog'
        ? 'You chose Later in the confirm window.'
        : 'You chose Later.'
