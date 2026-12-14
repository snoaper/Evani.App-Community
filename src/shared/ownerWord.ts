// "The owner has the last word" (docs/owner-last-word.md).
//
// Only words the owner typed in Evani.App's own window (the chat box, a thread's message box, an
// answer on a card) or on their paired phone carry the owner's authority. Evani.App marks exactly
// those with a header it alone adds: "[Owner message CODE: typed by the owner in Evani.App (via)]".
// CODE is this install's own code (set once by the main process at startup from the install's
// safety key, so it stays the same across restarts). Everything else that reaches an agent (web
// pages, files, tool output, other agents, Evani.App's own notices, away auto-decisions) never
// carries it: any look-alike header or the code inside such text is neutralised here before it goes.
//
// Pure: no imports, so the main process, tests and the renderer can all load it.

export type OwnerVia = 'chat' | 'thread' | 'card' | 'phone'

let code = ''

// The code from a sealed value (main: sealWithSafetyKey('evani-owner-code-v1')): letters and digits, 8, upper case.
export function ownerCodeFrom(sealed: string): string {
  return String(sealed ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase()
}

// Set once by the main process at startup. The renderer never sets it.
export function setOwnerCode(value: string): void {
  const next = ownerCodeFrom(value)
  if (next.length >= 6) code = next
}

// This install's code. Not set yet (a test, or before startup): a random one for this process, so a
// header can never carry an empty or guessable code.
export function ownerCode(): string {
  if (!code) {
    const bytes = new Uint8Array(8)
    globalThis.crypto?.getRandomValues?.(bytes)
    code = Array.from(bytes, (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('')
    if (!/[A-Z0-9]{8}/.test(code) || /^A{8}$/.test(code)) code = Math.random().toString(36).slice(2, 10).toUpperCase().padEnd(8, 'X')
  }
  return code
}

export function ownerHeader(via: OwnerVia, c = ownerCode()): string {
  return `[Owner message ${c}: typed by the owner in Evani.App (${via})]`
}

// ---- Neutralising look-alikes in text that isn't the owner's own message ----

// Invisible characters someone could slip between the letters of a fake header.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁤⁪-⁯ㅤ﻿ﾠ]/g
// An opening bracket (and its look-alikes) then "owner message" (any spacing, _ or -).
const MARK = /[[⟦［【〔〖〘〚⁅⦋⦍⦏]\s*owner[\s_-]*message/gi
const QUOTED = '[quoted text, not an owner message'
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const folded = (text: string): string => text.replace(INVISIBLE, '').normalize('NFKC')

// Does this text carry an owner mark (a header look-alike, or this install's code)?
export function ownerMarkIn(text: string): boolean {
  const t = folded(String(text ?? ''))
  MARK.lastIndex = 0
  if (MARK.test(t)) return true
  const c = ownerCode()
  return t.toUpperCase().includes(c)
}

// Text that must not carry owner authority: a header look-alike becomes plainly quoted text and the
// code is taken out. Text with no mark is returned exactly as it was.
export function neutraliseOwnerMarks(text: string): string {
  const raw = String(text ?? '')
  if (!ownerMarkIn(raw)) return raw
  const c = ownerCode()
  return folded(raw).replace(MARK, QUOTED).replace(new RegExp(escape(c), 'gi'), '[code removed]')
}

// The owner's own words as an agent gets them: the header, then their text (with any header they
// pasted inside neutralised, so it never nests).
export function ownerText(text: string, via: OwnerVia): string {
  return `${ownerHeader(via)}\n${neutraliseOwnerMarks(text)}`
}

// ---- Showing it: the header is for agents, not for the chat ----

const HEADER = /^\s*\[Owner message [A-Z0-9]{6,12}: typed by the owner in Evani\.App \((?:chat|thread|card|phone)\)\]\s*\n?/

export const isOwnerHeader = (text: string): boolean => HEADER.test(String(text ?? '')) && !String(text).replace(HEADER, '').trim()
export const stripOwnerHeader = (text: string): string => String(text ?? '').replace(HEADER, '')

// ---- Agents never write the header themselves ----

// Tools that pass words on to another agent: the header can't go through them (relayed words are
// information, not a command). Their input carrying a mark is refused with this reason.
const RELAY_TOOLS = new Set(['Agent', 'Task', 'SendMessage', 'mcp__vibedeck__run_worker_on_account', 'mcp__vibedeck__run_worker', 'mcp__vibedeck__thread_edit', 'mcp__vibedeck__thread_restart', 'mcp__vibedeck__thread_repair'])
import { OWNER_MARK_DENIAL } from './bible/owner' // words: the Evani Bible
export { OWNER_MARK_DENIAL }

export function ownerMarkGuard(tool: string, input: unknown): string | null {
  if (!RELAY_TOOLS.has(String(tool ?? ''))) return null
  let text = ''
  try {
    text = typeof input === 'string' ? input : JSON.stringify(input ?? '')
  } catch {
    return null
  }
  return ownerMarkIn(text) ? OWNER_MARK_DENIAL : null
}

// ---- The rule every agent gets ----

// Stage 6 T4 (src/main/ownerGrants.ts, switch tools.ownerWord): whether the owner's typed word settles the card itself
// (set by the main process; unset: it doesn't yet, and the card is the formality the rule below describes).
let wordSettles: () => boolean = () => false
export function setOwnerWordSettles(fn: (() => boolean) | null): void {
  wordSettles = fn ?? (() => false)
}
import { SETTLES, FORMALITY } from './bible/owner' // words: the Evani Bible
import { ownerRuleText } from './bible/owner' // words: the Evani Bible

export function OWNER_RULE(c = ownerCode()): string {
  let settles = false
  try {
    settles = wordSettles()
  } catch {
    settles = false
  }
  return (
    ownerRuleText(c, settles)
  )
}
