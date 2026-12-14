// "Free my mouse" and the "Using your mouse and keyboard" banner.
//   - Ctrl+Alt+Shift+F anywhere (a global shortcut; never in test instances,
//     which must not take keys from your desktop) runs freeMouseCore.ts.
//   - The banner (RealInputBar.tsx) shows while an agent has your OK to use the
//     real mouse and keyboard (realInputGate.ts), with Stop, which does the same.
//   - IPC: realInput:status, realInput:freeMouse; events realInput:update (the
//     sessions) and realInput:freed (the "Mouse freed" notice).
//   - Test instances: globalThis.__vibedeckRealInputTest (scripts/realinput-ui-check.mjs).

import { app, globalShortcut, ipcMain, webContents, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { FREE_MOUSE_HOTKEY, FREE_MOUSE_KEYS, type MouseFreed, type RealInputStatus } from '../shared/realInput'
import { CLEAR_CLIP_SCRIPT, createFreeMouse } from './freeMouseCore'
import { onRealInputSessions, realInputGate } from './realInputGate'
import { freeBrowserMouse } from './browser'
import { stopDesktopSession } from './desktopControl'
import { headless, registeredChannels, untrustedSenders } from './health'
import { getState } from './store'

let getWin: () => BrowserWindow | null = () => null
let hotkeyOn = false
let lastFreed: MouseFreed | null = null
let clipRuns = 0 // test instances: how often the cursor box was cleared

const powershell = () => path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// ClipCursor(NULL): frees the cursor from any box a program put it in. Hidden, one shot.
function clearClip(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  clipRuns++
  return new Promise((resolve) => {
    execFile(
      powershell(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CLEAR_CLIP_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15_000 },
      (err, stdout) => resolve(!err && /cleared/.test(String(stdout)))
    )
  })
}

// Pointer lock in Evani.App's own windows (and the pages inside them).
function exitOwnLocks(): void {
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue
    wc.executeJavaScript('document.pointerLockElement && document.exitPointerLock(); true', true).catch(() => {})
  }
}

function send(channel: string, value: unknown): void {
  const w = getWin()
  if (w && !w.isDestroyed()) w.webContents.send(channel, value)
}

function status(): RealInputStatus {
  const projects = getState().projects
  return {
    sessions: realInputGate.sessions().map((s) => ({
      projectId: s.projectId,
      projectName: projects.find((p) => p.id === s.projectId)?.name ?? 'A project',
      agentId: s.agentId,
      what: s.what,
      until: s.until
    })),
    hotkey: FREE_MOUSE_KEYS,
    hotkeyOn
  }
}

const freeMouse = createFreeMouse({
  endSessions: () => realInputGate.endAll(),
  stopDesktop: stopDesktopSession,
  freeBrowser: () => freeBrowserMouse('freeMouse'),
  exitOwnLocks,
  clearClip,
  freed: (result) => {
    lastFreed = result
    send('realInput:freed', result)
    send('realInput:update', status())
  },
  now: Date.now,
  log: (message) => console.warn(message)
})

export const freeMyMouse = (why: string): Promise<MouseFreed> => freeMouse.free(why)

export function registerFreeMouse(win: () => BrowserWindow | null): void {
  getWin = win
  onRealInputSessions(() => send('realInput:update', status()))
  const only =
    (fn: () => unknown) =>
    (event: IpcMainInvokeEvent) => {
      const w = getWin()
      if (untrustedSenders.has(event.sender) || !w || w.isDestroyed() || event.sender !== w.webContents) throw new Error('Only Evani.App’s own window can ask for this.')
      return fn()
    }
  for (const [channel, fn] of [
    ['realInput:status', () => status()],
    ['realInput:freeMouse', () => freeMyMouse('banner')]
  ] as const) {
    ipcMain.handle(channel, only(fn))
    registeredChannels.add(channel)
  }
  // The hotkey: never in a test instance (it would take the keys from your desktop).
  if (!headless) {
    app.whenReady().then(() => {
      hotkeyOn = globalShortcut.register(FREE_MOUSE_HOTKEY, () => void freeMyMouse('hotkey'))
      if (!hotkeyOn) console.warn(`Free my mouse: ${FREE_MOUSE_KEYS} is taken by another app; the banner's Stop still works.`)
    })
    app.on('will-quit', () => globalShortcut.unregister(FREE_MOUSE_HOTKEY))
  }
  if (headless) {
    // Test instances: run the same release path the hotkey runs (no keys are pressed).
    const results = new Map<string, unknown>()
    ;(globalThis as Record<string, unknown>).__vibedeckRealInputTest = {
      free: () => freeMyMouse('test'),
      lastFreed: () => lastFreed,
      clipRuns: () => clipRuns,
      status,
      hotkeyOn: () => hotkeyOn,
      // A made-up tool call through the real gate: its answer lands in result(id).
      call(projectId: string, id: string, toolName: string, toolInput: unknown, agentId = 'test-worker') {
        results.delete(id)
        void realInputGate
          .hook(projectId, { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: id, agent_id: agentId })
          .then((r) => results.set(id, r))
        return true
      },
      result: (id: string) => (results.has(id) ? results.get(id) : 'waiting'),
      waiting: () => realInputGate.waiting()
    }
  }
}
