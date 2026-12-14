// The tray icon, and closing the window to it.
//
//   Close the window (X, Alt+F4, the taskbar's Close window): it hides; Evani.App
//   and every orchestrator keep running. The first time, a notice says so.
//   The tray icon: click to show the window; right-click for Open Evani.App, a
//   status line (is Claude ready?), Restart & update… (greyed out as "Evani.App
//   is up to date" when there's nothing to install), Pause all and quit… (the
//   safe pause, then quit; the work resumes next start) and Quit Evani.App. Its
//   tooltip says whether Claude is ready ("Evani.App · Claude ready (Gauntlet)").
//
// What really quits:
//   - Quit Evani.App (tray), app.quit() (Restart & update, pauseControl.ts), the
//     quit-request file (quitRequest.ts) and Windows shutting down or signing
//     out: they set `quitting` first, so the close isn't turned into a hide.
//   - A WM_CLOSE nobody clicked for (taskkill /PID <pid> without /F, as the
//     updaters do): a close you start always comes as WM_SYSCOMMAND/SC_CLOSE
//     first (watched with hookWindowMessage), so a bare one quits. If watching
//     SC_CLOSE ever stopped working, closing would simply quit, as before.
// Never in headless mode (tests, the updater's smoke test): no tray, and
// closing the window quits.

import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { ClaudeReadiness } from '../shared/types'
import type { UpdatePendingState } from '../shared/updatePending'
import { closeDecision, isScClose, pickLaunchProject, trayStatus, WM_SYSCOMMAND } from './launcherCore'
import { getState, updateState } from './store'
import { appIcon } from './shortcut'

let tray: Tray | null = null
let quitting = false
let readinessOf: (projectId: string) => ClaudeReadiness = () => ({ state: 'idle' })
let getWindow: () => BrowserWindow | null = () => null
let onRestart: () => void = () => {}
let onPauseAndQuit: (() => void) | null = null
let updatePending: () => UpdatePendingState = () => ({ pending: true, reason: '', checkedAt: 0 })

// Something wants Evani.App to really quit (not hide): call before app.quit().
export function markQuitting(): void {
  quitting = true
}

export const isQuitting = () => quitting

// Show the window: from the tray, a second start, or a notification.
export function showWindow(): void {
  const win = getWindow()
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

function quit(): void {
  markQuitting()
  app.quit()
}

// The status line and tooltip for the project whose Claude started with Evani.App
// (the one you were last on).
export function refreshTray(): void {
  if (!tray || tray.isDestroyed()) return
  const project = pickLaunchProject(getState())
  const { tooltip, line } = trayStatus(project ? readinessOf(project.id) : undefined, project?.name ?? null)
  tray.setToolTip(tooltip)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Evani.App', click: showWindow },
      { label: line, enabled: false },
      { type: 'separator' },
      // Only when there's something to install (updatePending.ts); otherwise
      // greyed out. Settings › General › Update anyway still forces one.
      trayUpdateItem(updatePending(), () => {
        showWindow()
        onRestart()
      }),
      // The safe pause (pause.ts), then quit; the work resumes next start.
      ...(onPauseAndQuit
        ? [
            {
              label: 'Pause all and quit…',
              toolTip: 'Let every agent finish its current step, save the work, then close. It carries on next time Evani.App starts.',
              click: () => {
                showWindow()
                onPauseAndQuit?.()
              }
            }
          ]
        : []),
      { label: 'Quit Evani.App', click: quit }
    ])
  )
}

function trayUpdateItem(state: UpdatePendingState, open: () => void): Electron.MenuItemConstructorOptions {
  if (!state.pending) return { label: state.unavailable ? 'Restart && update isn’t available here' : 'Evani.App is up to date', enabled: false }
  return { label: 'Restart && update…', toolTip: 'Changes are ready to install. Evani.App will pause work, update and reopen.', click: open }
}

export interface TrayOptions {
  window: () => BrowserWindow | null
  readiness: (projectId: string) => ClaudeReadiness
  restart: () => void // open Restart & update in the window
  pauseAndQuit?: () => void // open Pause all and quit in the window
  updatePending?: () => UpdatePendingState // is there anything to install?
}

// The tray (menu bar) picture. A Mac can't read the .ico, so it gets the PNG at menu-bar size.
function trayPicture(): string | Electron.NativeImage {
  if (process.platform !== 'darwin') {
    if (!fs.existsSync(appIcon())) throw new Error(`no icon at ${appIcon()}`)
    return appIcon()
  }
  const png = path.join(app.getAppPath(), 'resources', 'icon.png')
  if (!fs.existsSync(png)) throw new Error(`no icon at ${png}`)
  const image = nativeImage.createFromPath(png)
  if (image.isEmpty()) throw new Error(`couldn't read ${png}`)
  // 36 px drawn at 2x so it's sharp on Retina screens.
  const small = image.resize({ width: 36, height: 36 })
  return nativeImage.createFromBuffer(small.toPNG(), { scaleFactor: 2 })
}

// Make the tray icon. Returns false (and closing then quits) if it can't.
export function setupTray(options: TrayOptions): boolean {
  getWindow = options.window
  readinessOf = options.readiness
  onRestart = options.restart
  onPauseAndQuit = options.pauseAndQuit ?? null
  if (options.updatePending) updatePending = options.updatePending
  if (tray) return true
  try {
    tray = new Tray(trayPicture())
  } catch (e) {
    console.error(`[tray] couldn't make the tray icon: ${(e as Error).message}`)
    tray = null
    return false
  }
  tray.on('click', showWindow)
  tray.on('double-click', showWindow)
  // A Mac: the Dock icon brings back a window that was closed to the menu bar.
  if (process.platform === 'darwin') app.on('activate', showWindow)
  refreshTray()
  return true
}

// Closing `win` hides it to the tray, except when Evani.App is really quitting.
export function closeToTray(win: BrowserWindow): void {
  let userCloseAt: number | null = null
  const detectsUserClose = process.platform === 'win32'
  if (detectsUserClose) {
    try {
      win.hookWindowMessage(WM_SYSCOMMAND, (wParam: Buffer) => {
        const value = wParam.length >= 4 ? wParam.readUInt32LE(0) : 0
        if (isScClose(value)) userCloseAt = Date.now()
      })
    } catch (e) {
      console.error(`[tray] couldn't watch the window's close button: ${(e as Error).message}`)
    }
  }
  // Windows is shutting down or signing out: really quit.
  win.on('session-end', () => quit())

  win.on('close', (event) => {
    const decision = closeDecision({ quitting, trayReady: !!tray && !tray.isDestroyed(), detectsUserClose, userCloseAt, now: Date.now() })
    userCloseAt = null
    if (decision === 'close') return
    event.preventDefault()
    if (decision === 'quit') return quit() // a WM_CLOSE nobody clicked for (e.g. taskkill)
    win.hide()
    noticeOnce()
  })
}

function noticeOnce(): void {
  if (!tray || getState().trayNoticeShown) return
  try {
    tray.displayBalloon({
      title: 'Evani.App is still running',
      content: 'It’s in the tray, and work keeps going. Click the icon to open it; right-click › Quit Evani.App to close it.',
      iconType: 'info'
    })
  } catch {
    // Not on this platform.
  }
  updateState((s) => {
    s.trayNoticeShown = true
  })
}

export function destroyTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}
