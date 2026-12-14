// Electron's protocol module (owner: the web views worker, DECISIONS.md S8).
// The shell registers the app's three schemes in its own WebView2 environment
// (wv2.rs app_schemes: vibedeck-asset, vibedeck-artifact, mailimg; each
// artifact is its own origin, vibedeck-artifact://v<random>, as the app makes
// them) and sends the main page's requests for them here as the note
// view.protocol-request {rid, url, method, headers: [[k, v]], body}; the
// answer from protocol.handle's handler goes back as the call
// view.protocol-respond {rid, status, headers, body}. Guests never get these
// schemes (wv2.rs answers them 403), so a session's own protocol.handle is a
// no-op (views.cjs).

'use strict'

const APP_SCHEMES = new Set(['vibedeck-asset', 'vibedeck-artifact', 'mailimg'])
/** How long a request waits for its scheme's handler (registered once the app is ready). */
const WAIT_FOR_HANDLER_MS = 5000

function install(ctx) {
  const { partial } = ctx
  const handlers = new Map() // scheme -> handler(request) -> Response
  const waiting = new Map() // scheme -> Set<resolve>
  const privileged = new Map() // scheme -> privileges

  function waitFor(scheme, ms) {
    return new Promise((resolve) => {
      const set = waiting.get(scheme) ?? new Set()
      waiting.set(scheme, set)
      const done = (fn) => {
        clearTimeout(timer)
        set.delete(done)
        resolve(fn)
      }
      const timer = setTimeout(() => done(null), ms)
      set.add(done)
    })
  }

  const protocol = {
    registerSchemesAsPrivileged(list) {
      for (const s of Array.isArray(list) ? list : []) {
        const name = String(s?.scheme ?? '')
        // The shell's environment has its schemes fixed when it starts (wv2.rs).
        if (!APP_SCHEMES.has(name)) console.warn(`[protocol] '${name}' isn't one of the schemes the shell registers; its pages won't load`)
        privileged.set(name, s?.privileges ?? {})
      }
    },
    handle(scheme, handler) {
      scheme = String(scheme)
      if (typeof handler !== 'function') throw new TypeError('protocol.handle needs a function')
      if (handlers.has(scheme)) throw new Error(`Failed to register protocol: ${scheme}`)
      handlers.set(scheme, handler)
      for (const done of [...(waiting.get(scheme) ?? [])]) done(handler)
    },
    unhandle(scheme) {
      handlers.delete(String(scheme))
    },
    isProtocolHandled(scheme) {
      return handlers.has(String(scheme))
    }
  }

  async function answer(m) {
    let status = 500
    let headers = [['content-type', 'text/plain; charset=utf-8']]
    let body = Buffer.from('Evani.App couldn’t answer this request.')
    try {
      const scheme = new URL(m.url).protocol.replace(/:$/, '')
      const handler = handlers.get(scheme) ?? (await waitFor(scheme, WAIT_FOR_HANDLER_MS))
      if (!handler) {
        status = 404
        body = Buffer.from('Nothing answers this address.')
      } else {
        const method = String(m.method || 'GET').toUpperCase()
        const h = new Headers()
        for (const pair of Array.isArray(m.headers) ? m.headers : []) {
          try {
            h.append(String(pair[0]), String(pair[1]))
          } catch {
            // A header Node won't take: left out.
          }
        }
        const init = { method, headers: h }
        if (m.body && m.body.length && method !== 'GET' && method !== 'HEAD') {
          init.body = Buffer.from(m.body)
          init.duplex = 'half'
        }
        const res = await handler(new Request(m.url, init))
        if (!res || typeof res.status !== 'number' || typeof res.arrayBuffer !== 'function') throw new Error('the handler didn’t return a Response')
        status = res.status
        headers = [...res.headers]
        body = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await res.arrayBuffer())
      }
    } catch (e) {
      console.error(`[protocol] ${m?.url}: ${e?.message ?? e}`)
      status = 500
    }
    ctx.call('view.protocol-respond', { rid: m.rid, status, headers, body }).catch(() => {
      // Too late (the shell answered 500 already) or the link is gone.
    })
  }
  ctx.on('view.protocol-request', (m) => void answer(m))

  return { electron: { protocol: partial('protocol', protocol) }, shell: {} }
}

module.exports = { install }
