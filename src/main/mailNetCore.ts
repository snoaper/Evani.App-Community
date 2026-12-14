// Opening the Mail tab's connections (IMAP and SMTP) with Node's own tls and
// net: encrypted from the start (993, 465) or upgraded with STARTTLS (587).
// Certificates are always checked. A connection without encryption is only
// allowed when the caller says so: a test copy of Evani.App talking to the
// stand-in mail server on this computer (scripts/fakeMail.mjs).

import net from 'node:net'
import tls from 'node:tls'
import type { MailServer } from '../shared/mail'

export interface OpenOptions {
  server: MailServer
  allowPlain?: boolean // only for the test server on 127.0.0.1
  timeoutMs?: number
}

export class MailNetError extends Error {
  kind: 'connect' | 'timeout' | 'closed' | 'tls' | 'refused-plain'
  constructor(kind: MailNetError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost' || host === '::1'

export function openSocket(o: OpenOptions): Promise<net.Socket> {
  const { host, port, security } = o.server
  const timeoutMs = o.timeoutMs ?? 20_000
  return new Promise((resolve, reject) => {
    if (security === 'plain-test' && !(o.allowPlain && isLoopback(host))) {
      reject(new MailNetError('refused-plain', 'Unencrypted mail connections are only allowed for Evani.App’s own tests.'))
      return
    }
    let done = false
    const finish = (err: Error | null, s?: net.Socket) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        sock.destroy()
        reject(err)
      } else resolve(s!)
    }
    const sock: net.Socket =
      security === 'tls'
        ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, minVersion: 'TLSv1.2' }, () => finish(null, sock))
        : net.connect({ host, port }, () => finish(null, sock))
    const timer = setTimeout(() => finish(new MailNetError('timeout', `No answer from ${host} in time.`)), timeoutMs)
    sock.once('error', (e) => finish(security === 'tls' && /certificate|self.signed|CERT|SSL|TLS/i.test(e.message) ? new MailNetError('tls', `The secure connection to ${host} couldn’t be checked (${e.message}).`) : new MailNetError('connect', `Couldn’t reach ${host}:${port} (${(e as NodeJS.ErrnoException).code ?? e.message}).`)))
  })
}

// STARTTLS: turn a plain connection into an encrypted one.
export function upgradeSocket(sock: net.Socket, host: string, timeoutMs = 20_000): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    sock.removeAllListeners('data')
    const t = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, minVersion: 'TLSv1.2' }, () => {
      clearTimeout(timer)
      resolve(t)
    })
    const timer = setTimeout(() => {
      t.destroy()
      reject(new MailNetError('timeout', `The secure connection to ${host} took too long.`))
    }, timeoutMs)
    t.once('error', (e) => {
      clearTimeout(timer)
      reject(new MailNetError('tls', `The secure connection to ${host} couldn’t be checked (${e.message}).`))
    })
  })
}
