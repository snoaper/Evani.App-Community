// OpenAI pictures: the signed-in subscription first (the Evani Bible, TOOL-24). Pure, so tests drive it
// (tests/openAiPictures.test.mjs). The main side tells it which ChatGPT sign-in a project would use
// (generateImageDesk.ts registerGenerateImage: its label and whether it is paused, never a token), and:
//   - openAiPictureSource   which source pays for an OpenAI picture: the subscription when one is signed in, else
//                           the paid keys (only as the owner's own pick on a card), else none;
//   - keyListSubscriptionLine  key_list's first line when a subscription is signed in (keyFolderGate.ts);
//   - openAiKeyCardGuard    ask_user's check: a card about paying for OpenAI with API keys that never mentions the
//                           signed-in subscription is sent back (askUserTool.ts). With no subscription, cards go
//                           through as before.

export interface OpenAiSubscription {
  label: string // the account's name in Settings › Accounts, e.g. "Account #3 OpenAI"
  paused?: boolean // out of allowance or paused: it can't make pictures right now
}

let subscriptionOf: (projectId: string) => OpenAiSubscription | null = () => null
export function setOpenAiSubscriptionSource(fn: ((projectId: string) => OpenAiSubscription | null) | null): void {
  subscriptionOf = fn ?? (() => null)
}
/** The ChatGPT sign-in this project's pictures would use, or null (none signed in, or it couldn't be read). */
export function openAiSubscriptionFor(projectId: string): OpenAiSubscription | null {
  try {
    return subscriptionOf(projectId)
  } catch {
    return null
  }
}

/** A key name that is an OpenAI API key ("OpenAI (openai.txt)", "OPENAI_API_KEY in .env", "Nesty AI OpenAI key"). */
export function isOpenAiKeyName(name: unknown): boolean {
  return /open[\s_-]?ai/i.test(String(name ?? ''))
}

export type OpenAiPictureSource =
  | { kind: 'subscription'; label: string }
  | { kind: 'subscription-paused'; label: string; keys: string[] } // say so plainly; offer another way first
  | { kind: 'keys'; keys: string[] } // no subscription: the keys, as the owner's pick on a card (as before)
  | { kind: 'none' }

/** Which source pays for an OpenAI picture, subscription first. Keys are listed for a card, never used on their own. */
export function openAiPictureSource(sub: OpenAiSubscription | null, keyNames: readonly string[]): OpenAiPictureSource {
  const keys = keyNames.filter(isOpenAiKeyName)
  if (sub && !sub.paused) return { kind: 'subscription', label: sub.label }
  if (sub) return { kind: 'subscription-paused', label: sub.label, keys }
  return keys.length ? { kind: 'keys', keys } : { kind: 'none' }
}

/** key_list's first line when a ChatGPT subscription is signed in (null: none, so the list is as before). */
export function keyListSubscriptionLine(sub: OpenAiSubscription | null, keyNames: readonly string[]): string | null {
  if (!sub) return null
  const keys = keyNames.filter(isOpenAiKeyName)
  const paid = keys.length ? ` The OpenAI keys listed below are paid API billing: use one only when the owner picks it on a card.` : ''
  if (sub.paused)
    return `OpenAI subscription (listed first): "${sub.label}", a signed-in ChatGPT plan, is out of allowance or paused right now, so it can't make OpenAI pictures until it has room. Say that plainly on any card and offer another way first (Evani Cloud pictures, or waiting).${paid} (TOOL-24)`
  return `OpenAI subscription (listed first): "${sub.label}", a signed-in ChatGPT plan. For OpenAI pictures call generate_image: it runs on this subscription, reads no key and charges none.${paid} (TOOL-24)`
}

// ---- ask_user: a card that offers only paid OpenAI keys while a subscription is signed in ----

const OPENAI_WORDS = /\bopen[\s_-]?ai\b|\bchat\s?gpt\b|\bgpt[\s-]?image\b|\bdall[\s·-]?e\b/i
const KEY_WORDS = /\bapi[\s-]?keys?\b|\bkeys?\b|\bbill(ed|ing)?\b|\bpays?\b|\bpaid\b|\bcharged?\b/i
// The card names the subscription (as the source, or as why it can't be used).
const SUBSCRIPTION_WORDS = /\bsubscription\b|\bchat\s?gpt\s+(sign[\s-]?in|log[\s-]?in|account|plan)\b|\bsigned[\s-]in\b|\blogged[\s-]in\b|\b(your|the)\s+(chat\s?gpt\s+)?plan\b|\ballowance\b/i

export interface CardWords {
  question?: unknown
  reason?: unknown
  options?: unknown
  option_descriptions?: unknown
}

const words = (v: unknown): string => (Array.isArray(v) ? v.map((x) => String(x ?? '')).join(' \n ') : String(v ?? ''))

/** A card about paying for OpenAI with API keys that never mentions the subscription. */
export function paidOpenAiKeyCard(q: CardWords): boolean {
  const all = [q.question, q.reason, q.options, q.option_descriptions].map(words).join(' \n ')
  if (!OPENAI_WORDS.test(all) || SUBSCRIPTION_WORDS.test(all)) return false
  const options = Array.isArray(q.options) ? q.options.map((x) => String(x ?? '')) : []
  // An option that is an OpenAI key ("Nesty AI OpenAI key"), or a question about which key or account pays.
  const keyOption = options.some((o) => isOpenAiKeyName(o) && /\bkey\b|\bapi\b/i.test(o))
  const payQuestion = KEY_WORDS.test(words(q.question)) && /\b(key|api|account|bill|pay)/i.test(words(q.question))
  return keyOption || payQuestion
}

export const openAiKeyCardRefusal = (sub: OpenAiSubscription): string =>
  sub.paused
    ? `Not shown: an OpenAI subscription ("${sub.label}", a ChatGPT sign-in) is signed in but out of allowance right now. Say so plainly on the card, offer another way first (Evani Cloud pictures, or waiting for the allowance), and a paid OpenAI key only as one choice the owner can pick (TOOL-24).`
    : `Not shown: an OpenAI subscription ("${sub.label}", a ChatGPT sign-in) is signed in, so OpenAI pictures don't need a paid key. Make them with generate_image (it runs on that subscription; the first use in a project shows its own Allow card). If a card is still needed, offer the subscription first and recommend it; a paid key only as one choice the owner can pick (TOOL-24).`

/** ask_user's OpenAI check: the refusal, or null to let it through (no subscription signed in: always through). */
export function openAiKeyCardGuard(projectId: string, q: CardWords): string | null {
  if (!paidOpenAiKeyCard(q)) return null
  const sub = openAiSubscriptionFor(projectId)
  return sub ? openAiKeyCardRefusal(sub) : null
}
