// node --test rust-shell/bridge/updater.test.cjs
// The electron-updater look-alike (shim/updater.cjs) against a fake shell link.

'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// quitAndInstall quits through the electron shim: a stand-in records it.
const quits = []
const shimPath = path.join(__dirname, 'electron-main-shim.cjs')
require.cache[shimPath] = { id: shimPath, filename: shimPath, loaded: true, exports: { app: { quit: () => quits.push(Date.now()) } } }

function fakeShell(answers) {
  const calls = []
  const listeners = new Map()
  return {
    calls,
    note: (kind, args) => [...(listeners.get(kind) ?? [])].forEach((fn) => fn(args)),
    ctx: {
      call: async (op, args) => {
        calls.push([op, args])
        const a = answers[op]
        if (a instanceof Error) throw a
        return typeof a === 'function' ? a(args) : a
      },
      on: (kind, fn) => {
        if (!listeners.has(kind)) listeners.set(kind, new Set())
        listeners.get(kind).add(fn)
        return () => listeners.get(kind).delete(fn)
      }
    }
  }
}

const shim = require('./shim/updater.cjs')

test('import() and require() of electron-updater give the look-alike', async () => {
  const s = fakeShell({})
  shim.install(s.ctx)
  const viaImport = (await import('electron-updater')).autoUpdater
  const viaRequire = require('electron-updater').autoUpdater
  assert.equal(viaImport, shim.current())
  assert.equal(viaRequire, shim.current())
})

test('a check that finds a version downloads it, reports progress, and arms the install on quit', async () => {
  let shell
  shell = fakeShell({
    'update.check': { version: '0.1.1', current: '0.1.0', notes: 'Fixes', date: '2026-10-12T10:00:00Z' },
    'update.download': () => {
      shell.note('update.progress', { percent: 50, transferred: 5, total: 10, bytesPerSecond: 100 })
      shell.note('update.progress', { percent: 100, transferred: 10, total: 10, bytesPerSecond: 100 })
      return { version: '0.1.1', bytes: 10 }
    },
    'update.install': (a) => ({ version: '0.1.1', ...a })
  })
  shim.install(shell.ctx)
  const u = shim.current()
  const seen = []
  const logs = []
  u.logger = { info: (m) => logs.push(m), warn: () => {}, error: () => {} }
  u.setFeedURL({ provider: 'generic', url: 'https://downloads.evani.app/releases' })
  u.autoDownload = true
  u.autoInstallOnAppQuit = true
  for (const e of ['checking-for-update', 'update-available', 'update-not-available', 'download-progress', 'update-downloaded', 'error']) u.on(e, (a) => seen.push([e, a]))

  const r = await u.checkForUpdates()
  assert.equal(r.updateInfo.version, '0.1.1')
  await r.downloadPromise
  assert.deepEqual(
    seen.map(([e]) => e),
    ['checking-for-update', 'update-available', 'download-progress', 'download-progress', 'update-downloaded']
  )
  assert.equal(seen[1][1].releaseNotes, 'Fixes')
  assert.equal(seen[3][1].percent, 100)
  assert.equal(seen[4][1].version, '0.1.1')
  // The usual feed means the shell's own (no override); install armed for quit, no restart.
  assert.deepEqual(shell.calls[0], ['update.check', { feed: undefined }])
  assert.deepEqual(shell.calls[2], ['update.install', { when: 'quit', restart: false }])
  assert.ok(logs.some((m) => /signature/.test(m)))

  // Restart & update: quitAndInstall(true, true) asks for a restart, then quits.
  u.quitAndInstall(true, true)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(shell.calls.at(-1), ['update.install', { when: 'quit', restart: true }])
  assert.equal(quits.length, 1)
})

test('nothing newer: update-not-available, and no download', async () => {
  const shell = fakeShell({ 'update.check': null })
  shim.install(shell.ctx)
  const u = shim.current()
  const seen = []
  u.on('update-not-available', () => seen.push('none'))
  const r = await u.checkForUpdates()
  assert.equal(r.isUpdateAvailable, false)
  assert.deepEqual(seen, ['none'])
  assert.equal(shell.calls.length, 1)
  // Nothing downloaded: quitAndInstall does nothing.
  u.quitAndInstall(true, true)
  assert.equal(shell.calls.length, 1)
})

test("a refused download is an 'error' event and a rejection; with no listener it doesn't throw", async () => {
  const shell = fakeShell({ 'update.check': { version: '0.1.1', current: '0.1.0' }, 'update.download': new Error('The signature verification failed') })
  shim.install(shell.ctx)
  const u = shim.current()
  const errors = []
  u.on('error', (e) => errors.push(e.message))
  const r = await u.checkForUpdates()
  await assert.rejects(r.downloadPromise, /signature verification failed/)
  assert.deepEqual(errors, ['The signature verification failed'])

  shim.install(fakeShell({ 'update.check': new Error('offline') }).ctx)
  await assert.rejects(shim.current().checkForUpdates(), /offline/)
})

test('a test feed is the base of a shell feed; the usual one is the shell’s own', () => {
  assert.equal(shim.shellFeed('https://downloads.evani.app/releases/'), undefined)
  assert.equal(shim.shellFeed(''), undefined)
  assert.equal(shim.shellFeed('http://127.0.0.1:47811'), 'http://127.0.0.1:47811/shell/latest.json')
  assert.equal(shim.shellFeed('http://127.0.0.1:47811/shell/latest.json'), 'http://127.0.0.1:47811/shell/latest.json')
})
