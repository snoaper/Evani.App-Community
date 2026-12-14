// "Key list first": before any agent asks the user for a key, token, password or login, it looks
// at the user's key list (key_list: names only, free for everybody, no card). Reading a key's value
// (key_get) still asks as before. Two parts, both pure (tests/keyListFirst.test.mjs):
//   - KEY_LIST_FIRST_NOTE (and the Codex variant): the one short rule in every orchestrator's,
//     worker's and Codex worker's brief;
//   - a gentle guard on ask_user: a question that asks for a key, token, password or login is
//     answered with KEY_LIST_FIRST_REFUSAL instead of becoming a card, until key_list has been
//     called in this project this session. Conservative: only plain "give me / I need / please
//     provide ... key" style questions match; anything else goes through.

import { KEY_LIST_FIRST_NOTE, KEY_LIST_FIRST_CODEX_NOTE, KEY_REQUEST_RULE, KEY_REQUEST_ORCHESTRATOR_NOTE } from './bible/cards' // words: the Evani Bible
export { KEY_LIST_FIRST_NOTE, KEY_LIST_FIRST_CODEX_NOTE, KEY_REQUEST_RULE, KEY_REQUEST_ORCHESTRATOR_NOTE }

// The owner's rule (2026-10-22): "All projects, all workers, all orchestrators, all AI, has access to
// view what keys we have, and then they should ask me for first-time use." key_get IS the request:
// Evani.App raises its own Allow / Not now card. In every orchestrator's, worker's and Codex brief.

// The orchestrator's part of it (orchestrator.ts): its key_get asks and gives, but hands it no value.

// Codex workers without Evani.App's tools: the orchestrator holds the key list.

import { KEY_LIST_FIRST_REFUSAL } from './bible/cards' // words: the Evani Bible
export { KEY_LIST_FIRST_REFUSAL }

// ---- A card about a key the user already has (keys folder or key vault) ----
// Telling the user to grant it in Settings › Keys or to paste it, or asking them for it, is what
// key_get's own card is for: such an ask_user question is refused with a pointer to key_get, even
// after key_list was called. Names come from the main process (keyFolderGate.ts knownKeyNames).

export interface KnownKeyName {
  name: string
  envVar?: string
}

// Telling the user to do the granting or pasting themselves.
const GRANT_WORDS =
  /\bsettings\s*(›|>|->|\/|,)?\s*keys\b|\bkey vault\b|\b(grant|give|assign|share|allow|tick|switch on|turn on)\b[^.?!]{0,60}\b(access|key|keys|token|to (this|the) project)\b|\bpaste\b/i

const flat = (s: string): string => ` ${String(s ?? '').toLowerCase().replace(/[_\s\-–—./:]+/g, ' ').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim()} `

// The known key this question is about, if it tells the user to grant / paste it or asks them for it.
export function keyCardAbout(q: { question?: unknown; reason?: unknown }, known: readonly KnownKeyName[]): KnownKeyName | null {
  const text = `${String(q.question ?? '')} ${String(q.reason ?? '')}`
  if (!text.trim() || !known.length) return null
  if (!GRANT_WORDS.test(text) && !asksForSecret({ question: text })) return null
  const t = flat(text)
  for (const k of known) {
    for (const n of [k.name, k.envVar ?? '']) {
      const f = flat(n)
      // A name of at least 4 letters, as whole words ("Codemagic", "CODEMAGIC_KEY" -> "codemagic key").
      if (f.trim().length >= 4 && t.includes(f)) return k
    }
  }
  return null
}

// The names of the keys this project's agents can see (set at start-up by keyFolderGate.ts).
let knownKeys: (projectId: string) => KnownKeyName[] = () => []
export function setKnownKeySource(fn: ((projectId: string) => KnownKeyName[]) | null): void {
  knownKeys = fn ?? (() => [])
}

// ask_user's second key check: the refusal, or null to let it through.
export function keyCardGuard(projectId: string, q: { question?: unknown; reason?: unknown }): string | null {
  let known: KnownKeyName[] = []
  try {
    known = knownKeys(projectId)
  } catch {
    return null
  }
  const k = keyCardAbout(q, known)
  return k ? keyCardRefusal(k) : null
}

export const keyCardRefusal = (k: KnownKeyName): string =>
  `Not shown: "${k.name}" is already in the user's keys. Don't ask them to grant it in Settings › Keys, give it to the project or paste it: call key_get {"name": "${k.name}", "reason": "<one line: what it is for>"} and Evani.App shows them its own Allow / Not now card.`

// A secret named in the question.
const SECRET_WORDS = /\b(api[ -]?keys?|access[ -]?tokens?|auth(entication)?[ -]?tokens?|bearer tokens?|tokens?|passwords?|passphrases?|secret keys?|credentials?|log[ -]?ins?|sign[ -]?in (details|credentials))\b/i
// Asking for it (not just mentioning it).
const ASKING_WORDS = /\b(provide|give|send|paste|share|supply|enter|(need|needs|require[sd]?|want) (your|the user(’|')?s|an? (valid|working)))\b|\b(your|the user(’|')?s) (\w+ ){0,2}(api[ -]?keys?|tokens?|passwords?|credentials?|log[ -]?ins?)\b|\bdo you have an? (\w+ ){0,2}(api[ -]?keys?|tokens?|passwords?|account)\b/i

export function asksForSecret(q: { question?: unknown; reason?: unknown }): boolean {
  const question = String(q.question ?? '')
  if (!question.trim()) return false
  return SECRET_WORDS.test(question) && ASKING_WORDS.test(question)
}

// Projects that have called key_list since Evani.App started (a session per project).
const listed = new Set<string>()
export function markKeyListed(projectId: string): void {
  listed.add(projectId)
}
export function keyListWasChecked(projectId: string): boolean {
  return listed.has(projectId)
}
export function forgetKeyListed(): void {
  listed.clear()
}

// The refusal for this ask_user call, or null to let it through.
export function keyListFirstGuard(projectId: string, q: { question?: unknown; reason?: unknown }): string | null {
  if (!asksForSecret(q)) return null
  return keyListWasChecked(projectId) ? null : KEY_LIST_FIRST_REFUSAL
}
