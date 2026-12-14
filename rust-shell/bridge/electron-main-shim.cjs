// The 'electron' module for Evani.App's main-process code running as a Node
// sidecar of the Rust shell. The code itself is unchanged: it is the same
// electron-vite build, and require('electron') resolves here
// (sidecar-boot.cjs). What the shell provides is implemented; everything else
// answers harmlessly and is counted in the API census (EVANI_CENSUS_FILE),
// which is PARITY.md's to-do list.
//
// This file only assembles the modules in shim/ (DECISIONS.md S8). Each one
// exports install(ctx) -> { electron: {...its exports}, shell: {...} }; core
// comes first and puts the shared helpers on ctx (the census, recorder,
// partial, and the link: ctx.call, ctx.onAsk, ctx.on). An export name may come
// from one module only.
//
// Never your real profile: the sidecar refuses one it wasn't told it may use
// (sidecar-boot.cjs, config.rs's profile policy).

'use strict'

const MODULES = ['core', 'app', 'window', 'views', 'native', 'secrets', 'protocol', 'utility', 'updater', 'tabsign']

const ctx = {}
const electron = {}
const shellApi = {}
for (const name of MODULES) {
  const part = require(`./shim/${name}.cjs`).install(ctx)
  for (const [k, v] of Object.entries(part.electron ?? {})) {
    if (k in electron) throw new Error(`shim/${name}.cjs: electron.${k} is already another module's`)
    electron[k] = v
  }
  for (const [k, v] of Object.entries(part.shell ?? {})) {
    if (k in shellApi) throw new Error(`shim/${name}.cjs: __shell.${k} is already another module's`)
    shellApi[k] = v
  }
}

module.exports = new Proxy(electron, {
  get(t, prop) {
    // For sidecar-boot.cjs: invoke, send, markReady, windowEvent, osTheme, writeCensus, handlers.
    if (prop === '__shell') return shellApi
    if (prop === 'default') return module.exports
    if (typeof prop === 'symbol' || prop === '__esModule') return undefined
    if (prop in t) return t[prop]
    ctx.note(prop, true)
    return ctx.recorder(prop)
  }
})
