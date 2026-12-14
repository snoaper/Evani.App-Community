// Signed tab bundle updates (docs/tab-bundle-updates.md, Bible REPO-19): the app's code asks the shell whether one of
// the keys built into it signed a tab bundle's manifest (shell/src/tab_sign.rs, op "tabsign.verify"). The keys and
// the check live in the Rust shell only; the archived Electron copy has no such hook, so it never takes a bundle.
//
//   globalThis.__evaniTabSign.verify(manifestBytes: Buffer, signature: string)
//       -> Promise<{ ok: true, key, key_id, trusted } | { ok: false, why }>
//   globalThis.__evaniTabSign.keys() -> Promise<{ keys: [{ name, key_id }] }>
// (src/main/tabBundles.ts reads it.)

'use strict'

function install(ctx) {
  const api = Object.freeze({
    verify: async (data, signature) => {
      try {
        return await ctx.call('tabsign.verify', { data: Buffer.from(data).toString('base64'), signature: String(signature ?? '') })
      } catch (e) {
        return { ok: false, why: `the shell couldn’t check it: ${e?.message ?? e}` }
      }
    },
    keys: () => ctx.call('tabsign.keys')
  })
  Object.defineProperty(globalThis, '__evaniTabSign', { value: api, configurable: false, writable: false, enumerable: false })
  return { electron: {}, shell: {} }
}

module.exports = { install }
