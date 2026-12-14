// Vault keys for agents (the owner's decision, 2026-10-22: "no you should ask for it in a request
// card"). The key vault (Settings › Keys, keyVault.ts) gives keys to projects as environment
// variables; agents' key_list / key_get (keyFolderGate.ts) see the vault too:
//
//   key_list   the vault's key names (never a value) and whether this project already has each one.
//   key_get    a key given to this project: its value at once, no card. One not given yet: ONE plain
//              card to the owner (which project and agent asks, which key by its name, the agent's
//              one-line reason) with "Allow for this project" / "Not now". Allow gives the key to the
//              project exactly as Settings › Keys does (vault grant), and the same call gets the value.
//              Not now, or an answer not made by the owner's own click: nothing changes, nothing is
//              kept (no refusal is stored) and nothing is returned.
//   orchestrator  may call both (orchestratorExecutionCore.ts; ASK-15): a note comes back, never the value (it runs no steps).
//
// The card is the project's question, and only the owner's own click answers it (the owner, 18 Nov 2026, shown the
// "cloudflare" card again: "I have approved this before. This project has approval. So, we need to make sure the
// registry that's keeping this is very robust. I don't want to be having to re-approve these every time."). Before,
// his Allow could be lost three ways: the card was taken down as "not allowed" after 10 minutes; "I'm away" answered
// it for him (and an answer made for him never allows a key); and with the project's chat closed it was answered "no"
// at once with no card shown. Each time nothing was saved, so the next try asked again. Now:
//   - the card waits for the owner's own click (keyVaultAgent.ts asks with ownerWaits, opening the chat quietly);
//   - a key_get waits up to `timeoutMs`, then is told the card is still up; the card stays, and the owner's Allow,
//     whenever it comes, gives the key to the project (the grant is made by the card's answer, not by the waiting call);
//   - one card per project and key: a key_get while that card is up waits on the same card, never a second one;
//   - a reason that can't be shown (none, approval wording, a path or code, too vague) is sent back once to be said
//     plainly before the card goes up, so the card shows the helper's own reason.
//
// Matching is by exact name only: the key's name in Settings › Keys or its variable name, case and
// spacing aside. No partial or look-alike matching; more than one match says so and returns nothing.
//
// Pure (no Electron, no disk): tests/keyVaultAgent.test.mjs. Values only ever pass through
// `deps.value`, straight back to the calling tool; this file never logs, keeps or shows one.

import type { KeyKind } from '../shared/keyVault'
import { oneLine, reasonProblem, reasonProblemLine, usableWhy, type ReasonProblem } from '../shared/keyFolderKeys'

// A vault key as agents and cards see it: never its value.
export interface VaultKeyInfo {
  id: string
  name: string // as in Settings › Keys ("Codemagic Key")
  envVar: string // its environment variable ("CODEMAGIC_KEY")
  kind: KeyKind
  money: boolean // can spend money or change admin settings
  given: boolean // already given to this project (Settings › Keys or an earlier card)
}

export const VAULT_PREFIX = 'vault:'
export const FOLDER_PREFIX = 'folder:'

export const VAULT_ALLOW = 'Allow for this project'
export const VAULT_NOT_NOW = 'Not now'

export const VAULT_DECLINED = 'The user declined: they chose "Not now", so this project was not given that key from their key vault. Carry on without it, or tell them in one line what you need it for.'
export const VAULT_NOT_BY_USER = 'Only the user’s own click can give a key from their key vault, and this answer was made for them, so the key was not given. Carry on without it, or tell them what you need it for.'
export const VAULT_TIMED_OUT = 'The user didn’t answer the key card in time, so the key was not given. Carry on without it; ask again later if you still need it.'
export const VAULT_NO_CARD = 'Evani.App can’t show the user a card right now, so the key from their key vault wasn’t given. Try again later.'
// The call stopped waiting; the card stays up for the owner's own click (his Allow still gives the key to the project).
export const VAULT_STILL_WAITING = (name: string): string =>
  `The card asking the user for “${name}” is still up, waiting for their own click. Carry on with other work meanwhile: once they allow it, call key_get {"name": "${name}"} again and the key comes with no new card. Don’t ask them for it in a message or another card.`
// The reason couldn't be shown on the card: sent back once to be said plainly (no card yet).
export const VAULT_ASK_REASON = (name: string, problem: ReasonProblem | null): string => {
  const line = reasonProblemLine(problem)
  return `The user sees your reason on the card before they decide, so Evani.App didn’t ask them yet.${line ? ` ${line}` : ''} Call key_get again with one plain line saying what it is for: {"name": "${name}", "reason": "to <what it is for>"}, for example "to put the new website text live on Cloudflare Pages".`
}

// The orchestrator runs no steps itself, so it never holds a value: its key_get gets the owner's OK
// and gives the key to the project; the worker that uses the key calls key_get itself, with no card.
export const toProjectOnly = (name: string, already: boolean): string =>
  `“${name}” ${already ? 'is already' : 'is now'} given to this project. No value is handed to the orchestrator: the worker that needs it calls key_get {"name": "${name}"} itself and gets it with no card.`

const norm = (s: string): string => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

// The vault key an agent named: exactly one key whose name or variable name is that name (case and
// spacing aside). `matches`: more than one (ambiguous), or none.
export function findVaultKey(keys: readonly VaultKeyInfo[], asked: string): { key: VaultKeyInfo } | { matches: VaultKeyInfo[] } {
  let want = String(asked ?? '').trim()
  if (want.toLowerCase().startsWith(VAULT_PREFIX)) want = want.slice(VAULT_PREFIX.length)
  const w = norm(want)
  if (!w) return { matches: [] }
  const hits = keys.filter((k) => norm(k.name) === w || norm(k.envVar) === w)
  return hits.length === 1 ? { key: hits[0] } : { matches: hits }
}

// Which prefix (if any) the agent used to pick a side.
export function pickedSide(asked: string): 'vault' | 'folder' | null {
  const a = String(asked ?? '').trim().toLowerCase()
  return a.startsWith(VAULT_PREFIX) ? 'vault' : a.startsWith(FOLDER_PREFIX) ? 'folder' : null
}

export const stripSide = (asked: string): string => {
  const a = String(asked ?? '').trim()
  const side = pickedSide(a)
  return side === 'vault' ? a.slice(VAULT_PREFIX.length).trim() : side === 'folder' ? a.slice(FOLDER_PREFIX.length).trim() : a
}

const quote = (k: VaultKeyInfo) => `“${k.name}”`

// One line per vault key for key_list (names only).
export function vaultListLines(keys: readonly VaultKeyInfo[]): string[] {
  return keys.map((k) => `- ${k.name} (key vault; variable ${k.envVar}${k.kind === 'file' ? ', a file' : ''})${k.given ? ' (given to this project)' : ' (asks the user first)'}`)
}

// The message when the name matched more than one vault key (no value, no card).
export function vaultAmbiguous(asked: string, matches: readonly VaultKeyInfo[]): string {
  const names = matches.map((k) => `${quote(k)} (variable ${k.envVar})`).join('; ')
  const sameName = new Set(matches.map((k) => norm(k.name))).size < matches.length
  return (
    `"${asked}" matches more than one key in the user's key vault: ${names}. Nothing was given. ` +
    (sameName
      ? 'Their names are the same, so ask the user to rename one in Settings › Keys, then call key_get with that name.'
      : 'Call key_get again with the exact name of the one you mean.')
  )
}

// The agent's one-line reason, for the card: the same cleaning the key-folder card gives a helper's reason
// (keyFolderKeys.ts): usableWhy decides whether it counts (wording that sounds like an approval or a
// recommendation such as "approved" or "safe to pick", card labels, paths and code, or a reason too vague to
// say anything give '': the card then says no reason was given), and oneLine gives its words as one plain line
// (invisible characters taken out, look-alike letters folded, markup and quotes tidied, about 160 characters).
// Any key-like text is masked first, so a secret is never half-folded into something unmaskable.
export function cleanReason(reason: unknown, mask: (t: string) => string = (t) => t): string {
  const masked = mask(typeof reason === 'string' ? reason : '')
  return usableWhy(masked) ? mask(oneLine(masked)) : ''
}

export interface VaultCard {
  label: string
  detail: string
  raw: string // the card's closed Details
  allowLabel: string
  declineLabel: string
}

// The card the owner sees. Names only, never a value.
export function vaultCardOf(key: VaultKeyInfo, projectName: string, askerName: string, reason: string): VaultCard {
  const who = projectName || 'this project'
  const asker = askerName || 'An agent'
  const why = reason ? `“${reason}”` : 'no reason given'
  const careful = key.money ? ' Careful: this key can spend money or change admin settings.' : ''
  return {
    label: `Let ${who} use your key ${quote(key)}?`,
    detail:
      `${asker} in ${who} is asking for it: ${why}. It’s in your key vault.${careful} ` +
      `“${VAULT_ALLOW}” gives it to ${who} the same way Settings › Keys does (take it back there any time). “${VAULT_NOT_NOW}” changes nothing.`,
    raw: [`Key: ${key.name}`, `Variable: ${key.envVar}`, 'Where: key vault (Settings › Keys)', `Project: ${who}`, `Asked by: ${asker}`].join('\n'),
    allowLabel: VAULT_ALLOW,
    declineLabel: VAULT_NOT_NOW
  }
}

export type VaultAnswer = { allowed: boolean; by: 'user' | 'app' }

export interface VaultAgentDeps {
  keys(projectId: string): VaultKeyInfo[]
  projectName(projectId: string): string
  askerName(projectId: string, agentId: string): string
  // The owner's card. Resolves with whether it was allowed and who answered. It waits for an answer: the agent never
  // takes it down itself (`signal` aborts only when the agent is shut down). `shown`: the card's id once it is up.
  ask(projectId: string, agentId: string, card: VaultCard, signal: AbortSignal, shown?: (cardId: string) => void): Promise<VaultAnswer>
  // Whether a card that is up still waits for an answer (a chat replaced without it, say, leaves it waiting for
  // nothing); unset: it does.
  stillOpen?(projectId: string, cardId: string): boolean
  give(projectId: string, keyId: string): void // as Settings › Keys does it
  value(projectId: string, keyId: string): string // only for a key given to this project
  mask?(text: string): string
  // How long one key_get waits for the card's answer before it is told the card is still up (the card stays).
  timeoutMs?: number
  now?(): number
}

export type VaultGetResult = { ok: true; value: string } | { ok: false; message: string }

/** How long a key_get waits on the card before it is told the card is still up (the card itself stays up). */
export const VAULT_CARD_TIMEOUT_MS = 10 * 60_000
/** A reason sent back once per project and key in this time; after it the card goes up with or without one. */
export const VAULT_REASON_SENT_BACK_MS = 30 * 60_000

// One card that is up: the project's question about one key. `answer` settles once the owner (or Evani.App, for a
// card it had to take down) answers it; the grant is already made by then when it was the owner's Allow.
interface OpenCard {
  cardId?: string
  answer: Promise<VaultAnswer & { failed?: true; giveError?: string }>
}

export function createVaultKeyAgent(d: VaultAgentDeps) {
  const clock = () => (d.now ? d.now() : Date.now())
  const open = new Map<string, OpenCard>() // project \0 key id -> its card
  const reasonAsked = new Map<string, number>() // project \0 key id -> when its reason was sent back
  const slot = (projectId: string, keyId: string) => `${projectId}\u0000${keyId}`

  // The value of one given key (any error: a plain message, never the value).
  const valueOf = (projectId: string, key: VaultKeyInfo): VaultGetResult => {
    try {
      return { ok: true, value: d.value(projectId, key.id) }
    } catch (e) {
      return { ok: false, message: `${quote(key)} couldn’t be read from the key vault (${(e as Error).message}).` }
    }
  }
  const givenNow = (projectId: string, keyId: string): VaultKeyInfo | undefined => {
    try {
      return d.keys(projectId).find((k) => k.id === keyId && k.given)
    } catch {
      return undefined
    }
  }
  const handOver = (projectId: string, key: VaultKeyInfo, deliver: boolean, already: boolean): VaultGetResult =>
    deliver ? valueOf(projectId, key) : { ok: true, value: toProjectOnly(key.name, already) }

  // The card for this project and key, raised once. Its answer makes the grant (only the owner's own Allow), so a
  // late Allow still counts after every key_get waiting on it has stopped waiting.
  function raise(projectId: string, agentId: string, key: VaultKeyInfo, why: string): OpenCard {
    const k = slot(projectId, key.id)
    const card = vaultCardOf(key, d.projectName(projectId), d.askerName(projectId, agentId), why)
    const entry: OpenCard = { answer: Promise.resolve({ allowed: false, by: 'app' }) }
    entry.answer = (async () => {
      let a: VaultAnswer & { failed?: true; giveError?: string }
      try {
        a = await d.ask(projectId, agentId, card, new AbortController().signal, (cardId) => {
          entry.cardId = cardId
        })
      } catch {
        a = { allowed: false, by: 'app', failed: true }
      } finally {
        if (open.get(k) === entry) open.delete(k)
      }
      if (a.allowed && a.by === 'user') {
        try {
          d.give(projectId, key.id)
        } catch (e) {
          a = { ...a, giveError: (e as Error).message }
        }
      }
      return a
    })()
    open.set(k, entry)
    return entry
  }

  return {
    keys: (projectId: string): VaultKeyInfo[] => {
      try {
        return d.keys(projectId)
      } catch {
        return []
      }
    },

    /** Tests: the cards up now (project \0 key id). */
    openCards: (): string[] => [...open.keys()],

    // key_get for one vault key already matched by name. `deliver: false` (the orchestrator): the
    // same card and grant, but a note instead of the value.
    async get(projectId: string, key: VaultKeyInfo, agentId: string, reason: unknown, signal?: AbortSignal, o: { deliver?: boolean } = {}): Promise<VaultGetResult> {
      const deliver = o.deliver !== false
      // Looked up again now: a card in another thread, or Settings › Keys, may have given it meanwhile.
      const now = d.keys(projectId).find((k) => k.id === key.id)
      if (!now) return { ok: false, message: `${quote(key)} isn’t in the user's key vault any more.` }
      if (now.given) return handOver(projectId, now, deliver, true)
      const clash = d.keys(projectId).find((k) => k.id !== now.id && k.given && k.envVar.toUpperCase() === now.envVar.toUpperCase())
      if (clash)
        return {
          ok: false,
          message: `${quote(now)} can’t be given to this project: its variable name ${now.envVar} is already used here by ${quote(clash)}. Use ${quote(clash)} instead, or ask the user to change one variable name in Settings › Keys.`
        }
      if (signal?.aborted) return { ok: false, message: VAULT_TIMED_OUT }
      const k = slot(projectId, now.id)
      let card = open.get(k)
      // A card the chat no longer waits on (replaced without it): a new one goes up.
      if (card?.cardId && d.stillOpen && !d.stillOpen(projectId, card.cardId)) {
        open.delete(k)
        card = undefined
      }
      if (!card) {
        // The owner sees the helper's own reason: one that can't be shown is sent back once to be said plainly.
        const why = cleanReason(reason, d.mask)
        if (!why) {
          const t = clock()
          for (const [x, at] of reasonAsked) if (t - at > VAULT_REASON_SENT_BACK_MS) reasonAsked.delete(x)
          if (!reasonAsked.has(k)) {
            reasonAsked.set(k, t)
            return { ok: false, message: VAULT_ASK_REASON(now.name, reasonProblem(typeof reason === 'string' && d.mask ? d.mask(reason) : reason)) }
          }
        }
        reasonAsked.delete(k)
        card = raise(projectId, agentId, now, why)
      }
      // Wait for the owner's answer, up to the time limit or until the call is stopped; the card stays up either way.
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const stopped = new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), d.timeoutMs ?? VAULT_CARD_TIMEOUT_MS)
        ;(timer as { unref?: () => void }).unref?.()
        onAbort = () => resolve('waiting')
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      let answer: Awaited<OpenCard['answer']> | 'waiting'
      try {
        answer = await Promise.race([card.answer, stopped])
      } finally {
        if (timer) clearTimeout(timer)
        if (onAbort) signal?.removeEventListener('abort', onAbort)
      }
      // Given meanwhile (this card's Allow, another card, or Settings › Keys): handed over.
      const given = givenNow(projectId, now.id)
      if (given) return handOver(projectId, given, deliver, false)
      if (answer === 'waiting') return { ok: false, message: VAULT_STILL_WAITING(now.name) }
      if (answer.failed) return { ok: false, message: VAULT_NO_CARD }
      if (answer.giveError) return { ok: false, message: `${quote(now)} couldn’t be given to this project (${answer.giveError}).` }
      if (!answer.allowed) return { ok: false, message: answer.by === 'user' ? VAULT_DECLINED : VAULT_NOT_BY_USER }
      if (answer.by !== 'user') return { ok: false, message: VAULT_NOT_BY_USER }
      return { ok: false, message: `${quote(now)} couldn’t be given to this project. Try key_get again in a moment.` }
    }
  }
}

export type VaultKeyAgent = ReturnType<typeof createVaultKeyAgent>
