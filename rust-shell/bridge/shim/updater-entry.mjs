// What import('electron-updater') and require('electron-updater') give the
// app's main-process code in the Rust shell (shim/updater.cjs).
import { createRequire } from 'node:module'

export const autoUpdater = createRequire(import.meta.url)('./updater.cjs').current()
export default { autoUpdater }
