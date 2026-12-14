// The shim's shared pieces (DECISIONS.md S8): the API census, the recorder for
// what isn't implemented, partial() for what partly is, and the link to the
// shell. Every other shim module gets these on `ctx`:
//
//   ctx.bridge          globalThis.__evaniBridge (sidecar-boot.cjs): send(msg),
//                       headless, root, and the link below
//   ctx.call(op, args)  -> Promise: a call to the shell's module for op's
//                       prefix ("view.", "native.", "secret.", "app.", "update.")
//   ctx.onAsk(kind, fn) answer the shell's synchronous questions (fn may be async)
//   ctx.on(kind, fn)    the shell's notes (events)
//   ctx.note(name, stub)            count one use of an API in the census
//   ctx.recorder(name)              a harmless stand-in that counts every use
//   ctx.partial(name, impl)         impl's members, a recorder for the rest
//
// The census (EVANI_CENSUS_FILE) is PARITY.md's to-do list: keep the names.

'use strict'
const fs = require('node:fs')
const path = require('node:path')

function install(ctx) {
  const bridge = globalThis.__evaniBridge
  const census = new Map() // "app.getPath" -> { calls, stub }
  function note(name, stub) {
    const c = census.get(name) ?? { calls: 0, stub }
    c.calls++
    census.set(name, c)
  }
  function writeCensus() {
    const file = process.env.EVANI_CENSUS_FILE
    if (!file) return
    const rows = [...census.entries()].map(([api, c]) => ({ api, calls: c.calls, how: c.stub ? 'stub' : 'bridged' })).sort((a, b) => a.api.localeCompare(b.api))
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(rows, null, 1))
    } catch {}
  }
  process.on('exit', writeCensus)
  setInterval(writeCensus, 5000).unref()

  // Anything not implemented: callable, chainable, never a promise, empty when
  // iterated, '' as text. Each use is counted under its full name.
  function recorder(name) {
    const fn = function () {}
    return new Proxy(fn, {
      get(_t, prop) {
        if (prop === 'then') return undefined
        if (prop === Symbol.iterator) return function* () {}
        if (prop === Symbol.toPrimitive) return () => ''
        if (prop === 'toJSON') return () => null
        if (prop === 'length') return 0
        if (typeof prop === 'symbol') return undefined
        note(`${name}.${prop}`, true)
        return recorder(`${name}.${prop}`)
      },
      apply() {
        note(`${name}()`, true)
        return recorder(`${name}()`)
      },
      construct() {
        note(`new ${name}`, true)
        return recorder(`${name}#instance`)
      },
      set() {
        return true
      }
    })
  }

  // Wraps a real object: implemented members are used (and counted as bridged);
  // missing ones fall back to a recorder.
  function partial(name, impl) {
    return new Proxy(impl, {
      get(t, prop, recv) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'prototype' || prop === 'constructor') return Reflect.get(t, prop, recv)
        if (prop in t) {
          note(`${name}.${prop}`, false)
          return Reflect.get(t, prop, recv)
        }
        note(`${name}.${prop}`, true)
        return recorder(`${name}.${prop}`)
      }
    })
  }

  Object.assign(ctx, {
    bridge,
    note,
    recorder,
    partial,
    writeCensus,
    census,
    call: (op, args) => bridge.call(op, args),
    onAsk: (kind, fn) => bridge.onAsk(kind, fn),
    on: (kind, fn) => bridge.on(kind, fn)
  })
  return {
    // Renderer-side modules, in case main code touches them.
    electron: { contextBridge: recorder('contextBridge'), ipcRenderer: recorder('ipcRenderer') },
    shell: { writeCensus }
  }
}

module.exports = { install }
