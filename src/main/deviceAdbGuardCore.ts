// Which steps an agent runs on a test device need its screen awake and unlocked first: the adb
// commands in a Bash or PowerShell step that take a screenshot (screencap, screenrecord) or act on
// the screen (input, am start, monkey, uiautomator). The device desk (deviceDeskCore.ts
// adbGuard) wakes and unlocks the device before such a step runs, and refuses a screenshot of a
// lock screen or a dark screen with a clear "device locked / screen off" mark instead of letting a
// black picture through. Everything else (adb devices, install, logcat, getprop, dumpsys, push,
// pull) works on a locked device and is left alone.
//
// Pure: no Electron, no adb. tests/deviceLockGuard.test.mjs checks it.

export type AdbStepKind = 'screenshot' | 'action'

export interface AdbStep {
  // The device it names (-s or ANDROID_SERIAL); null: the one device adb picks (or -d, USB).
  serial: string | null
  kind: AdbStepKind
}

// The mark a refused screenshot starts with, so nobody reads it as a black app screen.
export const LOCKED_MARK = '[DEVICE LOCKED / SCREEN OFF]'

const SCREENSHOT = /\b(screencap|screenrecord)\b/i
const ACTION = /\binput\s+\w|\bam\s+(start|start-activity|instrument)\b|\bmonkey\b|\buiautomator\b/i
// Turning the screen on or off on purpose: not a step that needs it unlocked.
const POWER_KEY = /\binput\s+keyevent\s+(--longpress\s+)?(KEYCODE_(POWER|SLEEP|WAKEUP|SOFT_SLEEP)|26|223|224|276)\b/gi
const OPTION_WITH_VALUE = new Set(['-s', '-t', '-H', '-P', '-L'])

// Words and separators, quote-aware (bash and PowerShell, loosely): a quoted word keeps what's
// inside it, so `adb shell "input tap 1 2; screencap -p"` is one word after "shell".
function segments(command: string): string[][] {
  const out: string[][] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: string | null = null
  const endWord = () => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
  }
  const endSegment = () => {
    endWord()
    if (words.length) out.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length && command[i + 1] === '"') word += command[++i]
      else word += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      inWord = true
      continue
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '{' || c === '}') {
      endSegment()
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      continue
    }
    word += c
    inWord = true
  }
  endSegment()
  return out
}

const isAdb = (word: string): boolean => /^adb(\.exe)?$/i.test(word.split(/[\\/]/).pop() ?? '')

// ANDROID_SERIAL set in the same step (bash `ANDROID_SERIAL=X`, PowerShell `$env:ANDROID_SERIAL = "X"`).
function envSerial(command: string): string | null {
  const m = /(?:\$env:)?ANDROID_SERIAL\s*=\s*["']?([A-Za-z0-9._:-]+)/.exec(command)
  return m ? m[1] : null
}

// The device steps in one Bash or PowerShell tool call (empty for anything else).
export function adbSteps(toolName: string, toolInput: unknown): AdbStep[] {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return []
  const command = typeof (toolInput as any)?.command === 'string' ? ((toolInput as any).command as string) : ''
  if (!/\badb(\.exe)?\b/i.test(command)) return []
  const fromEnv = envSerial(command)
  const out: AdbStep[] = []
  for (const words of segments(command)) {
    const at = words.findIndex(isAdb)
    if (at < 0) continue
    let serial: string | null = null
    let emulator = false
    let i = at + 1
    while (i < words.length && words[i].startsWith('-')) {
      const opt = words[i]
      if (opt === '-e') emulator = true
      if (OPTION_WITH_VALUE.has(opt)) {
        if (opt === '-s') serial = words[i + 1] ?? null
        i += 2
      } else i += 1
    }
    if (emulator || /^emulator-\d+$/.test(serial ?? '')) continue
    const sub = (words[i] ?? '').toLowerCase()
    if (sub !== 'shell' && sub !== 'exec-out') continue
    const rest = words.slice(i + 1).join(' ')
    const kind: AdbStepKind | null = SCREENSHOT.test(rest) ? 'screenshot' : ACTION.test(rest.replace(POWER_KEY, '')) ? 'action' : null
    if (kind) out.push({ serial: serial ?? fromEnv, kind })
  }
  return out
}
