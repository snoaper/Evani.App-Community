// Paid Evani model use: an agent asks before it spends the user's Evani credits (request_model_use),
// the user approves one option or says no on a card, and only that click makes a one-use grant
// (src/main/modelUseCore.ts has the rules; src/main/modelUse.ts wires them into the app).
// Shared with the window, which shows the card (ModelUseCard.tsx). No Electron, no Node.

// One option on the card, as the agent gave it (the estimate is the agent's, never recalculated).
export interface ModelUseOptionView {
  modelId: string
  label: string // the model's name from the Evani model list
  kind: 'media' | 'language'
  estimateCredits: number
  quality: string // what this choice means for the result
  attempts: string // how many tries it may take
  listPrice?: string // the model list's own price, in plain words (shown for reference)
  settings?: ModelUseSettings // the media request's settings the agent named (they change Evani.App's own quote)
}

// A media option's settings, as the agent plans to send them (all optional).
export interface ModelUseSettings {
  seconds?: number
  resolution?: string
  width?: number
  height?: number
  reference_video_seconds?: number
}

// What the card shows (AskRequest.modelUse). The options' order is the card's buttons' order;
// the last button is always the No.
export interface ModelUseCard {
  purpose: string
  task: string // the thread that asked
  options: ModelUseOptionView[]
  balance: number | null // available credits when it asked (the card reads it again live)
  recommended?: number // the agent's suggestion, as a place in options
}

export const MODEL_USE_DENY = "No, don't use a paid model"

// The card's buttons: one Approve per option, then the No (labels stay within ask_user's 80 characters).
export function modelUseButtons(card: Pick<ModelUseCard, 'options'>): string[] {
  return [
    ...card.options.map((o, i) => {
      const cost = `${creditText(o.estimateCredits)} credits`
      const name = o.label.length > 40 ? `${o.label.slice(0, 39).trimEnd()}…` : o.label
      return `Approve ${i + 1}: ${name}, about ${cost}`
    }),
    MODEL_USE_DENY
  ]
}

export function creditText(n: number): string {
  if (!Number.isFinite(n)) return '?'
  return n.toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

// Approve stays off while the balance is unknown or below the option's estimate.
export function modelUseApproveBlock(option: Pick<ModelUseOptionView, 'estimateCredits'> | undefined, balance: number | null | undefined): string | null {
  if (!option) return null
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return 'Your Evani credit balance can’t be read right now, so this can’t be approved yet. Try again in a moment.'
  if (balance < option.estimateCredits) return `You have ${creditText(balance)} credits and this choice is estimated at ${creditText(option.estimateCredits)}. Buy credits first, then approve.`
  return null
}
