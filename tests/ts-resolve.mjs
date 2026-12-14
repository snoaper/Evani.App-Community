// A module hook for tests that load main-process code directly with Node's
// type stripping: imports without an extension ("./usageCost") get ".ts", as
// Vite resolves them, and "electron" becomes a small stand-in (nothing here
// starts Electron). Register it before importing: see context.test.mjs.
// WebContentsView, nativeImage and screen hand over to the fakes a test puts in
// globalThis.__electronStub (tests/browserTeardown.test.mjs); without them they do nothing.
const ELECTRON_STUB =
  'data:text/javascript,' +
  encodeURIComponent(
    'const noop = () => {}; const os = await import("node:os"); const fake = () => globalThis.__electronStub ?? {};' +
      'export const app = { getPath: () => os.tmpdir(), on: noop, removeListener: noop, getAppMetrics: () => [], whenReady: () => new Promise(noop) };' +
      'export const dialog = {}; export const shell = {}; export const ipcMain = { handle: noop, on: noop };' +
      'export class BrowserWindow {};' +
      'export class WebContentsView { constructor(o) { const F = fake().WebContentsView; if (F) return new F(o) } };' +
      'export const nativeImage = { createFromBuffer: (b) => fake().nativeImage?.createFromBuffer(b), createEmpty: () => fake().nativeImage?.createEmpty() };' +
      'export const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), on: noop };' +
      'export default { app, dialog, shell, ipcMain, BrowserWindow, WebContentsView, nativeImage, screen };'
  )

export async function resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
  try {
    return await next(specifier, context)
  } catch (e) {
    if (!/^\.\.?\//.test(specifier) || /\.[cm]?[jt]s$/.test(specifier)) throw e
    return next(`${specifier}.ts`, context)
  }
}
