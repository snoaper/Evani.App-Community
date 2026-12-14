// 'electron-updater' in the Rust shell (DECISIONS.md S8, owner: packaging).
//
// src/main/appUpdate.ts runs unchanged: `await import('electron-updater')` (and
// require) resolve to updater-entry.mjs, whose autoUpdater is the look-alike
// below, backed by the shell's update.* calls (shell/src/updater.rs, which uses
// tauri-plugin-updater and the feed and public key in tauri.conf.json).
//
// What it does like electron-updater:
//   events      checking-for-update, update-available, update-not-available,
//               download-progress, update-downloaded, error
//   methods     checkForUpdates, checkForUpdatesAndNotify, downloadUpdate,
//               quitAndInstall, setFeedURL, getFeedURL, isUpdaterActive
//   settings    autoDownload, autoInstallOnAppQuit, logger, channel,
//               allowPrerelease, allowDowngrade (the last three are kept, not used:
//               the shell's feed has one channel and never offers older versions)
// The feed: appUpdateCore.ts's usual address means "the shell's own feed"; any
// other (EVANI_UPDATE_URL) is the base of a shell feed, <base>/shell/latest.json,
// which the shell accepts in test runs only.

'use strict'

const { EventEmitter } = require('node:events')
const Module = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

// appUpdateCore.ts UPDATE_FEED_URL: Electron's feed, which stands for the shell's own.
const ELECTRON_FEED = 'https://downloads.evani.app/releases'
const ENTRY = pathToFileURL(path.join(__dirname, 'updater-entry.mjs')).href

let current = null

function shellFeed(feed) {
  if (!feed) return undefined
  const base = String(feed).replace(/\/+$/, '')
  if (base === ELECTRON_FEED) return undefined
  return /\.json$/i.test(base) ? base : `${base}/shell/latest.json`
}

function createAutoUpdater(ctx) {
  const events = new EventEmitter()
  let feed = null
  let found = null // the UpdateInfo the last check found
  let ready = null // the UpdateInfo downloaded and checked
  let downloading = null

  const log = (level, m) => {
    try {
      u.logger?.[level]?.(m)
    } catch {}
  }
  const failed = (e) => {
    const err = e instanceof Error ? e : new Error(String(e))
    log('error', err.message)
    // EventEmitter throws on an 'error' nobody listens to; electron-updater doesn't.
    if (events.listenerCount('error') > 0) events.emit('error', err, err.message)
    return err
  }
  const info = (r) => ({
    version: r.version,
    releaseDate: r.date ?? '',
    releaseNotes: r.notes ?? null,
    releaseName: null,
    files: [],
    path: '',
    sha512: ''
  })

  const u = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: false,
    allowDowngrade: false,
    forceDevUpdateConfig: false,
    channel: null,
    logger: null,

    on: (e, fn) => (events.on(e, fn), u),
    once: (e, fn) => (events.once(e, fn), u),
    off: (e, fn) => (events.off(e, fn), u),
    addListener: (e, fn) => (events.on(e, fn), u),
    removeListener: (e, fn) => (events.off(e, fn), u),
    removeAllListeners: (e) => (events.removeAllListeners(e), u),
    listenerCount: (e) => events.listenerCount(e),
    emit: (e, ...a) => events.emit(e, ...a),

    setFeedURL(options) {
      feed = typeof options === 'string' ? options : (options?.url ?? null)
    },
    getFeedURL: () => feed,
    isUpdaterActive: () => process.env.EVANI_SHELL_PACKAGED === '1',

    async checkForUpdates() {
      events.emit('checking-for-update')
      let r
      try {
        r = await ctx.call('update.check', { feed: shellFeed(feed) })
      } catch (e) {
        throw failed(e)
      }
      if (!r) {
        found = null
        log('info', 'No newer version on the update feed.')
        events.emit('update-not-available', { version: null })
        return { isUpdateAvailable: false, updateInfo: null, versionInfo: null }
      }
      found = info(r)
      log('info', `Found version ${found.version} (this copy is ${r.current}).`)
      events.emit('update-available', found)
      const downloadPromise = u.autoDownload ? u.downloadUpdate() : null
      return { isUpdateAvailable: true, updateInfo: found, versionInfo: found, downloadPromise, cancellationToken: null }
    },

    checkForUpdatesAndNotify() {
      return u.checkForUpdates()
    },

    downloadUpdate() {
      if (downloading) return downloading
      if (ready) return Promise.resolve([])
      downloading = (async () => {
        const off = ctx.on('update.progress', (p) => {
          events.emit('download-progress', { percent: p.percent, transferred: p.transferred, total: p.total ?? 0, bytesPerSecond: p.bytesPerSecond, delta: 0 })
        })
        try {
          const r = await ctx.call('update.download', {})
          const done = found && found.version === r.version ? found : info(r)
          // A downloaded update also installs when the app quits (without starting it again).
          if (u.autoInstallOnAppQuit) await ctx.call('update.install', { when: 'quit', restart: false })
          ready = done
          log('info', `Downloaded ${done.version}; its signature checks out.`)
          events.emit('update-downloaded', { ...done, downloadedFile: '' })
          return []
        } catch (e) {
          throw failed(e)
        } finally {
          off()
          downloading = null
        }
      })()
      return downloading
    },

    // As electron-updater on Windows: silent and not forced means the new
    // version doesn't start by itself.
    quitAndInstall(isSilent = false, isForceRunAfter = false) {
      if (!ready) {
        log('warn', 'quitAndInstall: there is no downloaded update.')
        return
      }
      const restart = !isSilent || !!isForceRunAfter
      ctx
        .call('update.install', { when: 'quit', restart })
        .then(() => require('../electron-main-shim.cjs').app.quit())
        .catch((e) => failed(e))
    }
  }
  return u
}

function install(ctx) {
  current = createAutoUpdater(ctx)
  // 'electron-updater' -> updater-entry.mjs, for import() as well as require
  // (Module._resolveFilename only sees require).
  Module.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron-updater') return { url: ENTRY, format: 'module', shortCircuit: true }
      return next(specifier, context)
    }
  })
  return { electron: {}, shell: {} }
}

module.exports = { install, current: () => current, shellFeed }
