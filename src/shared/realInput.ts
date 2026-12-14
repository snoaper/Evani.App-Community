// Your real mouse and keyboard: agents only use them with your OK, and you can
// always get them back.
//
// - Which tool calls drive the real mouse or keyboard (realInputKind): computer
//   use, desktop control steps in front, and scripts that inject global input
//   (SendKeys, SetCursorPos, pyautogui, AutoHotkey...). Everything else is
//   synthetic or isolated (headless browsers, CDP/Playwright events, the Browser
//   tab's own page input, adb on a leased phone) and needs no OK.
// - The card's words (realInputCardOf) and the rule every agent is told
//   (REAL_INPUT_PROMPT_NOTE).
// - "Free my mouse" (Ctrl+Alt+Shift+F): what it does is in src/main/freeMouse.ts.
// - The Browser tab's mouse lock: when a page may lock it (lockRequestAllowed)
//   and what always lets it go (LOCK_RELEASE_TRIGGERS).
// - The same rule carries the hidden-sound one (shared/hiddenAudio.ts): hidden
//   test browsers and engines run with their audio output muted.
// Pure: no Electron, so tests/realInput.test.mjs loads it in Node.

import { HIDDEN_AUDIO_PROMPT_NOTE } from './hiddenAudio'

export const FREE_MOUSE_HOTKEY = 'Control+Alt+Shift+F'
export const FREE_MOUSE_KEYS = 'Ctrl+Alt+Shift+F'

// One OK lasts for one test session: until it ends, you stop it, or this long.
export const REAL_INPUT_SESSION_MS = 30 * 60_000

export interface RealInputKind {
  what: 'mouse and keyboard' | 'keyboard'
  via: string // plain words: how it would use them
}

const READ_ONLY_FIRST = new Set([
  'grep', 'rg', 'egrep', 'fgrep', 'findstr', 'select-string', 'sls', 'git', 'cat', 'type', 'get-content', 'gc',
  'head', 'tail', 'less', 'more', 'wc', 'ls', 'dir', 'find', 'echo', 'printf', 'write-output', 'write-host', 'sed', 'awk', 'diff'
])

// Scripts that move or click the real pointer, press real keys, or confine the
// cursor (ClipCursor with a box; ClipCursor(NULL) only frees it and is fine).
const INJECTORS: { re: RegExp; what: RealInputKind['what'] }[] = [
  { re: /\bpyautogui\b|\bpydirectinput\b|\bpynput\b|\bmouse_event\b|\bSetCursorPos\b|\bSendInput\b|\brobotjs\b|@nut-tree\/nut-js|\bxdotool\b|\bydotool\b|\bcliclick\b/i, what: 'mouse and keyboard' },
  { re: /Cursor\]?::Position\s*=|\.Cursor\.Position\s*=/i, what: 'mouse and keyboard' },
  // (Its declaration, "ClipCursor(IntPtr rect)", isn't a call either.)
  {
    re: /\bClipCursor\s*\(\s*(?!NULL\b|null\b|None\b|0\s*\)|nullptr\b|IntPtr\.Zero\b|\[IntPtr\]::Zero\b|\)|\[System\.IntPtr\]::Zero\b|(?:ref\s+|out\s+)?(?:System\.)?(?:IntPtr|RECT|Rectangle)\s+\w+\s*\))/i,
    what: 'mouse and keyboard'
  },
  { re: /\bAutoHotkey\b|\.ahk\b|\bnircmdc?(\.exe)?\b[^\n]*\b(sendkey|sendkeypress|setcursor|setcursorwnd|movecursor|sendmouse)\b/i, what: 'mouse and keyboard' },
  { re: /\bSendKeys\b|\bSendWait\b|\bkeybd_event\b/i, what: 'keyboard' }
]

// The parts of a command line: split at && || ; | and new lines, but not inside quotes ("a\|b").
function parts(command: string): string[] {
  const out: string[] = []
  let quote = ''
  let cur = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = ''
      cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === '|' || c === ';' || c === '\n' || (c === '&' && command[i + 1] === '&')) {
      out.push(cur)
      cur = ''
      if (command[i + 1] === c) i++
    } else cur += c
  }
  out.push(cur)
  return out
}

// Each part of a command line, first word lower-cased, path and quotes stripped.
function firstWords(command: string): string[] {
  return parts(command)
    .map((part) => part.trim().replace(/^[({\s]+/, ''))
    .filter(Boolean)
    .map((part) => (part.split(/\s+/)[0] ?? '').replace(/^["'&]+|["']+$/g, '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase())
}

function commandKind(command: string): RealInputKind | null {
  if (!command) return null
  const hit = INJECTORS.find((i) => i.re.test(command))
  if (!hit) return null
  // Only searching or reading text that mentions them (grep SendKeys src/...): not running anything.
  if (firstWords(command).every((w) => READ_ONLY_FIRST.has(w))) return null
  return { what: hit.what, via: 'a script that drives your mouse or keyboard' }
}

// Computer-use actions that only look (screenshots, zoom, listing) don't touch input.
const LOOK_ONLY = /^(screenshot|zoom|cursor_position|get_|list|read|request_access|open_application|wait)/i
const INPUT_ACTION = /click|type|key|press|hold|mouse|scroll|drag|cursor|move/i

function computerAction(name: string, input: Record<string, unknown>): RealInputKind | null {
  const action = typeof input.action === 'string' ? input.action : name
  if (LOOK_ONLY.test(action) || !INPUT_ACTION.test(action)) return null
  return { what: 'mouse and keyboard', via: 'computer use' }
}

// Does this tool call drive your real mouse or keyboard? Null when it doesn't
// (or only looks). Claude in Chrome's tools act inside one Chrome tab through
// the extension (synthetic page events), not on your pointer, so they're not here.
export function realInputKind(toolName: unknown, toolInput: unknown): RealInputKind | null {
  if (typeof toolName !== 'string') return null
  const input = (toolInput && typeof toolInput === 'object' ? toolInput : {}) as Record<string, unknown>
  if (toolName === 'Bash' || toolName === 'PowerShell') return commandKind(typeof input.command === 'string' ? input.command : '')
  // Claude's own computer use (the desktop app's, or a linked computer's).
  let m = /^mcp__computer-use__(.+)$/.exec(toolName) ?? /^mcp__remote-devices__computer_?(.*)$/.exec(toolName)
  if (m) return computerAction(m[1] || 'computer', input)
  if (toolName === 'computer') return computerAction('computer', input)
  // Background remains isolated. Foreground left drag moves the real pointer
  // under its separate per-window permission; keyboard grants do not cover it.
  if (toolName === 'mcp__desktop__act') {
    const steps = Array.isArray(input.steps) ? input.steps : []
    if(steps.some(s=>s&&typeof s==='object'&&(s as Record<string,unknown>).foreground===true&&(s as Record<string,unknown>).action==='drag'))return {what:'mouse and keyboard',via:'desktop control with an explicitly approved foreground drag'}
    return steps.some((s) => s && typeof s === 'object' && (s as Record<string, unknown>).foreground === true)
      ? { what: 'keyboard', via: 'desktop control with the app in front' }
      : null
  }
  // Cua Driver registered as its own MCP server (outside Evani.App's wrapper): its input tools.
  m = /^mcp__[^_]*cua[^_]*__(.+)$/i.exec(toolName)
  if (m) return computerAction(m[1], input)
  return null
}

// ---- The banner and "Free my mouse" (src/main/freeMouse.ts, RealInputBar.tsx) ----

export interface RealInputSessionView {
  projectId: string
  projectName: string
  agentId: string
  what: RealInputKind['what']
  until: number
}

export interface RealInputStatus {
  sessions: RealInputSessionView[] // allowed sessions now running: the "Using your mouse and keyboard" banner
  hotkey: string // Ctrl+Alt+Shift+F
  hotkeyOn: boolean // false: another app has that key, so only the banner's Stop works
}

export interface MouseFreed {
  at: number
  sessions: number // allowed sessions it ended
  pages: number // Browser-tab pages that held the mouse
  clipCleared: boolean // Windows' cursor box was cleared (ClipCursor(NULL))
}

export const MOUSE_FREED = 'Mouse freed'

// ---- The card ----

export const REAL_INPUT_OPTIONS = ['Allow for this test', 'Not now'] as const
export const REAL_INPUT_RECOMMENDED = 1 // Not now
export const REAL_INPUT_RECOMMENDED_WHY = 'Keep your mouse and keyboard unless you’re stepping away.'

export interface RealInputCard {
  question: string
  reason: string
  impact: string
}

export function realInputCardOf(o: { projectName: string; agentId: string; kind: RealInputKind; minutes?: number }): RealInputCard {
  const who = `${o.projectName}’s ${o.agentId === 'orchestrator' ? 'orchestrator' : 'worker'}`
  const minutes = Math.max(1, Math.round(o.minutes ?? REAL_INPUT_SESSION_MS / 60_000))
  const what = o.kind.what === 'keyboard' ? 'real keyboard' : 'real mouse and keyboard'
  return {
    question: `${who} wants to use your ${what} to test an app for up to ${minutes} minutes. You can’t use them while it runs. Press ${FREE_MOUSE_KEYS} to stop it and free your mouse.`,
    reason: `It would use ${o.kind.via}, which moves your own pointer or presses your own keys.`,
    impact: 'Nothing uses your mouse or keyboard unless you allow it. It stays paused until you choose.'
  }
}

// What the agent hears when it's refused, and why.
export const REAL_INPUT_REFUSED = {
  declined: 'The user said not now: don’t use the real mouse or keyboard. Test with headless or synthetic input instead (a headless browser, Playwright or CDP events, the Browser tab, adb on a test phone).',
  away: 'The user is away, so the real mouse and keyboard can’t be used (only the user can allow that, through Evani.App’s card). Test with headless or synthetic input instead.',
  timeout: 'No answer in time, so the real mouse and keyboard were not used. Test with headless or synthetic input instead.',
  released: 'The work was paused or stopped, so the real mouse and keyboard were not used.',
  freed: `The user pressed ${FREE_MOUSE_KEYS} (Free my mouse): the real-input session ended. Don’t use the real mouse or keyboard again unless the user allows it on a new card.`,
  nowhere: 'The real mouse and keyboard can only be used with the user’s OK on an Evani.App card, and there is no project to ask in.'
} as const

// For every project's orchestrator and workers (orchestrator.ts).
import { REAL_INPUT_PROMPT_NOTE } from './bible/safety' // words: the Evani Bible
export { REAL_INPUT_PROMPT_NOTE }

// ---- The Browser tab's mouse lock ----

// Everything that lets a page's pointer lock go (src/preload/browserLockGuard.ts and browserPages.ts).
export const LOCK_RELEASE_TRIGGERS = ['escape', 'blur', 'hidden', 'pagehide', 'navigate', 'error', 'crash', 'tabSwitch', 'minimise', 'freeMouse'] as const
export type LockReleaseWhy = (typeof LOCK_RELEASE_TRIGGERS)[number]
export const releasesLock = (trigger: unknown): trigger is LockReleaseWhy => LOCK_RELEASE_TRIGGERS.includes(trigger as LockReleaseWhy)

export const LOCK_HINT = 'Press Esc to free your mouse'

// May a page in the Browser tab lock the pointer (or the keyboard) now? Chromium already
// needs a click in the page; on top of that it must be your own: Evani.App's window and the
// page have focus and your real pointer is over the page (a scripted click elsewhere is
// not), and never in a test instance. The keyboard lock is never allowed.
export function lockRequestAllowed(o: {
  permission: string
  headless: boolean
  windowFocused: boolean
  pageFocused: boolean
  cursorInside: boolean
}): boolean {
  if (o.permission !== 'pointerLock') return o.permission !== 'keyboardLock'
  return !o.headless && o.windowFocused && o.pageFocused && o.cursorInside
}

export const LOCK_REFUSED_NOTICE = 'This page tried to lock your mouse without your own click in it, so Evani.App said no.'
