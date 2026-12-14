// The sidecar's end of the link's request kinds (shell/src/link.rs;
// DECISIONS.md S1). sidecar-boot.cjs owns the socket and the encoding; this is
// the bookkeeping, so it can be tested alone (link.test.cjs):
//
//   call(op, args) -> Promise   {t:'call', id, op, args} out; the shell's
//                               {t:'reply', id, ok, value|error} settles it.
//                               ops are '<module>.<name>' ("view.navigate").
//   onAsk(kind, fn)             answers the shell's {t:'ask', id, kind, args}
//                               with {t:'answer', id, value}: fn(args) may
//                               return a value or a promise. One handler per
//                               kind; no handler, a throw or undefined answers
//                               null. The shell is waiting (often its UI
//                               thread): answer quickly.
//   on(kind, fn)                the shell's {t:'note', kind, args} events.
//   handle(m)                   one message from the shell: true if it was
//                               one of the above (reply, ask, note).
//   close(why)                  the link is gone: pending calls reject.

'use strict'

function createLink({ send }) {
  let next = 0
  let closed = null
  const pending = new Map() // id -> { op, resolve, reject }
  const askers = new Map() // kind -> fn
  const listeners = new Map() // kind -> Set<fn>

  function call(op, args) {
    op = String(op)
    if (closed) return Promise.reject(new Error(`${op}: the link to the shell is closed (${closed})`))
    return new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { op, resolve, reject })
      try {
        send({ t: 'call', id, op, args: args === undefined ? null : args })
      } catch (e) {
        pending.delete(id)
        reject(e)
      }
    })
  }

  function onAsk(kind, fn) {
    if (typeof fn !== 'function') throw new TypeError('onAsk needs a function')
    if (askers.has(kind)) throw new Error(`the ask '${kind}' already has a handler`)
    askers.set(kind, fn)
    return () => {
      if (askers.get(kind) === fn) askers.delete(kind)
    }
  }

  function on(kind, fn) {
    if (typeof fn !== 'function') throw new TypeError('on needs a function')
    if (!listeners.has(kind)) listeners.set(kind, new Set())
    listeners.get(kind).add(fn)
    return () => listeners.get(kind)?.delete(fn)
  }

  async function answer(m) {
    let value = null
    const fn = askers.get(m.kind)
    if (fn) {
      try {
        value = await fn(m.args)
      } catch (e) {
        console.error(`[sidecar] the ask '${m.kind}' failed: ${e?.message ?? e}`)
        value = null
      }
    }
    send({ t: 'answer', id: m.id, value: value === undefined ? null : value })
  }

  function handle(m) {
    switch (m?.t) {
      case 'reply': {
        const p = pending.get(m.id)
        if (!p) return true // a reply after close
        pending.delete(m.id)
        if (m.ok) p.resolve(m.value)
        else p.reject(new Error(typeof m.error === 'string' ? m.error : `${p.op} failed`))
        return true
      }
      case 'ask':
        void answer(m)
        return true
      case 'note': {
        const set = listeners.get(m.kind)
        if (set)
          for (const fn of [...set]) {
            try {
              fn(m.args)
            } catch (e) {
              console.error(`[sidecar] the note '${m.kind}' failed: ${e?.message ?? e}`)
            }
          }
        return true
      }
      default:
        return false
    }
  }

  function close(why = 'closed') {
    if (closed) return
    closed = why
    for (const p of pending.values()) p.reject(new Error(`${p.op}: the link to the shell closed (${why})`))
    pending.clear()
  }

  return {
    call,
    onAsk,
    on,
    handle,
    close,
    get pending() {
      return pending.size
    }
  }
}

module.exports = { createLink }
