// The main window's right-click menu (the Electron app, which is the Mac app):
// spelling suggestions, "Add to dictionary" and Cut / Copy / Paste / Select all
// in a text box; Copy (selected text) or Copy message, Copy image on a picture,
// and Screenshot (drag over an area, it goes to the clipboard) elsewhere. The
// items come from contextMenuCore.ts, the same on every platform: on a Mac a
// two-finger click and a Ctrl-click raise this same event. A native menu, so it
// follows the light or dark choice (nativeTheme.themeSource is set in index.ts).
// Chromium only raises 'context-menu' when the page did not cancel its own
// contextmenu event, so the app's own menus (sidebar...) never get a second one.

import { app, clipboard, ClipboardItem, Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron'
import { buildContextMenu, captureRect, pickSpellLanguages, readPageTarget, REGION_PICK_JS, type MenuEntry, type Rect } from './contextMenuCore'

export function setContextMenuUi(win: BrowserWindow): void {
  const wc = win.webContents
  const ses = wc.session
  try {
    if (process.platform !== 'darwin') {
      const langs = pickSpellLanguages([app.getLocale(), ...app.getPreferredSystemLanguages()], ses.availableSpellCheckerLanguages)
      if (langs.length) ses.setSpellCheckerLanguages(langs)
    }
  } catch (e) {
    console.error(`[spell] couldn't set languages: ${(e as Error).message}`)
  }

  // Screenshot: drag over an area of the window; the picture goes to the clipboard.
  const screenshot = async (): Promise<void> => {
    try {
      const picked = (await wc.executeJavaScript(REGION_PICK_JS, true)) as Rect | null
      const [width, height] = win.getContentSize()
      const rect = captureRect(picked, wc.getZoomFactor(), { width, height })
      if (!rect || win.isDestroyed()) return
      const image = await wc.capturePage(rect)
      if (!image.isEmpty()) await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })])
    } catch (e) {
      console.error(`[menu] screenshot failed: ${(e as Error).message}`)
    }
  }

  const show = (params: ContextMenuParams, page: { message?: string; editor: boolean }): void => {
    const mainFrame = !params.frame || params.frame === wc.mainFrame
    const entries: MenuEntry[] = buildContextMenu({ ...params, mainFrame, message: page.message, editor: page.editor })
    if (!entries.length || win.isDestroyed()) return
    const template: MenuItemConstructorOptions[] = entries.map((e) => {
      if (e.kind === 'separator') return { type: 'separator' }
      const base = { label: e.label, enabled: e.enabled }
      switch (e.action) {
        case 'suggestion':
          return { ...base, click: () => e.word && wc.replaceMisspelling(e.word) }
        case 'addToDictionary':
          return { ...base, click: () => e.word && ses.addWordToSpellCheckerDictionary(e.word) }
        case 'cut':
          return { ...base, click: () => wc.cut() }
        case 'copy':
          return { ...base, click: () => wc.copy() }
        case 'paste':
          return { ...base, click: () => wc.paste() }
        case 'copyMessage':
          return { ...base, click: () => void clipboard.writeText(page.message ?? '').catch(() => {}) }
        // Chromium copies the picture's own pixels (any kind, data: and blob: too) as an image.
        case 'copyImage':
          return { ...base, click: () => wc.copyImageAt(params.x, params.y) }
        case 'screenshot':
          return { ...base, click: () => void screenshot() }
        default:
          return { ...base, click: () => wc.selectAll() }
      }
    })
    Menu.buildFromTemplate(template).popup({ window: win })
  }

  wc.on('context-menu', (_event, params) => {
    // A text box doesn't need the page's answer; elsewhere it says what's under
    // the pointer (a chat message for Copy message, or the code editor).
    const mainFrame = !params.frame || params.frame === wc.mainFrame
    if (params.isEditable || !mainFrame) return show(params, { editor: false })
    wc.executeJavaScript('window.__evaniContextTarget ? window.__evaniContextTarget() : null')
      .then((v) => show(params, readPageTarget(v)))
      .catch(() => show(params, { editor: false }))
  })
}
