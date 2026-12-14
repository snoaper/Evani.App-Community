// The Mail tab's own SMTP client (RFC 5321, 3207 STARTTLS, 4954 AUTH; no
// libraries): 465 encrypted from the start or 587 with STARTTLS; AUTH PLAIN,
// LOGIN or XOAUTH2; one message per connection. Only ever called when you
// press Send in the Mail tab (mail.ts); agents have no way to reach it.
//
// No Electron here, so tests run it in Node against the stand-in server
// (scripts/fakeMail.mjs).

import type net from 'node:net'
import { MailNetError, openSocket, upgradeSocket, type OpenOptions } from './mailNetCore'

export type SmtpAuth = { kind: 'password'; user: string; password: string } | { kind: 'xoauth2'; user: string; accessToken: string }

export interface SmtpSendOptions extends OpenOptions {
  auth: SmtpAuth
  from: string // envelope sender
  to: string[] // every recipient (To, Cc and Bcc)
  raw: string // the whole message (CRLF line ends)
  clientName?: string
}

export class SmtpError extends Error {
  code: number
  kind: 'auth' | 'rejected' | 'protocol'
  constructor(kind: SmtpError['kind'], code: number, message: string) {
    super(message)
    this.kind = kind
    this.code = code
  }
}

interface Reply {
  code: number
  lines: string[]
}

class SmtpLink {
  sock: net.Socket
  private buf = ''
  private lines: string[] = []
  private waiter: ((r: Reply | Error) => void) | null = null
  private ready: Reply[] = [] // replies that came before anyone asked
  private failure: Error | null = null
  private timeoutMs: number
  constructor(sock: net.Socket, timeoutMs: number) {
    this.sock = sock
    this.timeoutMs = timeoutMs
    this.attach()
  }
  attach(): void {
    this.buf = ''
    this.sock.on('data', (d: Buffer) => this.data(d))
    this.sock.on('close', () => this.fail(new MailNetError('closed', 'The mail server closed the connection.')))
    this.sock.on('error', (e) => this.fail(new MailNetError('closed', `The mail connection failed (${e.message}).`)))
  }
  private fail(e: Error): void {
    if (this.failure) return
    this.failure = e
    const w = this.waiter
    this.waiter = null
    w?.(e)
  }
  private data(d: Buffer): void {
    this.buf += d.toString('utf8')
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '')
      this.buf = this.buf.slice(nl + 1)
      this.lines.push(line)
      // "250-..." continues, "250 ..." ends the reply.
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply: Reply = { code: Number(line.slice(0, 3)), lines: this.lines.map((l) => l.slice(4)) }
        this.lines = []
        const w = this.waiter
        this.waiter = null
        if (w) w(reply)
        else this.ready.push(reply)
      }
    }
  }
  read(): Promise<Reply> {
    const early = this.ready.shift()
    if (early) return Promise.resolve(early)
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        this.sock.destroy()
        reject(new MailNetError('timeout', 'The mail server took too long to answer.'))
      }, this.timeoutMs)
      this.waiter = (r) => {
        clearTimeout(timer)
        if (r instanceof Error) reject(r)
        else resolve(r)
      }
    })
  }
  async cmd(line: string, expect: number[], what: string): Promise<Reply> {
    this.sock.write(`${line}\r\n`)
    const r = await this.read()
    if (!expect.includes(r.code)) throw rejection(r, what)
    return r
  }
}

function rejection(r: Reply, what: string): SmtpError {
  const said = r.lines.join(' ').trim()
  if (r.code === 535 || r.code === 534 || r.code === 530 || r.code === 454) return new SmtpError('auth', r.code, `The mail server didn’t accept the sign-in (${said || r.code}).`)
  return new SmtpError('rejected', r.code, `The mail server refused ${what} (${r.code} ${said}).`)
}

// Lines starting with "." get another "." (RFC 5321 4.5.2); the end is a lone ".".
export function dotStuff(raw: string): string {
  const text = raw.replace(/\r?\n/g, '\r\n')
  return text.replace(/(^|\r\n)\./g, '$1..') + (text.endsWith('\r\n') ? '' : '\r\n') + '.\r\n'
}

const extensionsOf = (r: Reply) => new Set(r.lines.slice(1).map((l) => l.split(' ')[0].toUpperCase()))
const authKinds = (r: Reply) => new Set(r.lines.filter((l) => /^AUTH[ =]/i.test(l)).flatMap((l) => l.slice(5).toUpperCase().split(/\s+/)))

export async function sendSmtp(o: SmtpSendOptions): Promise<{ accepted: string[]; reply: string }> {
  if (!o.to.length) throw new SmtpError('rejected', 0, 'Add at least one person to send to.')
  const timeoutMs = o.timeoutMs ?? 60_000
  let sock = await openSocket(o)
  let link = new SmtpLink(sock, timeoutMs)
  const name = o.clientName ?? '[127.0.0.1]'
  try {
    const hello = await link.read()
    if (hello.code !== 220) throw rejection(hello, 'the connection')
    let ehlo = await link.cmd(`EHLO ${name}`, [250], 'the hello')
    if (o.server.security === 'starttls') {
      if (!extensionsOf(ehlo).has('STARTTLS')) throw new SmtpError('protocol', 0, 'This server doesn’t offer an encrypted connection on that port.')
      await link.cmd('STARTTLS', [220], 'encryption')
      sock.removeAllListeners('data')
      sock.removeAllListeners('close')
      sock.removeAllListeners('error')
      sock = await upgradeSocket(sock, o.server.host)
      link = new SmtpLink(sock, timeoutMs)
      ehlo = await link.cmd(`EHLO ${name}`, [250], 'the hello')
    }
    const kinds = authKinds(ehlo)
    if (o.auth.kind === 'xoauth2') {
      const sasl = Buffer.from(`user=${o.auth.user}\x01auth=Bearer ${o.auth.accessToken}\x01\x01`, 'utf8').toString('base64')
      link.sock.write(`AUTH XOAUTH2 ${sasl}\r\n`)
      let r = await link.read()
      if (r.code === 334) {
        // The server's reason comes as a challenge; an empty line gets the final answer.
        link.sock.write('\r\n')
        r = await link.read()
      }
      if (r.code !== 235) throw rejection({ code: r.code === 334 ? 535 : r.code, lines: r.lines }, 'the sign-in')
    } else if (kinds.has('PLAIN') || !kinds.has('LOGIN')) {
      const token = Buffer.from(`\0${o.auth.user}\0${o.auth.password}`, 'utf8').toString('base64')
      await link.cmd(`AUTH PLAIN ${token}`, [235], 'the sign-in').catch((e) => {
        throw e instanceof SmtpError ? new SmtpError('auth', e.code, e.message) : e
      })
    } else {
      await link.cmd('AUTH LOGIN', [334], 'the sign-in')
      await link.cmd(Buffer.from(o.auth.user, 'utf8').toString('base64'), [334], 'the sign-in')
      await link.cmd(Buffer.from(o.auth.password, 'utf8').toString('base64'), [235], 'the sign-in').catch((e) => {
        throw e instanceof SmtpError ? new SmtpError('auth', e.code, e.message) : e
      })
    }
    const utf8 = extensionsOf(ehlo).has('SMTPUTF8') && /[^\x00-\x7f]/.test(o.from + o.to.join(''))
    await link.cmd(`MAIL FROM:<${o.from}>${utf8 ? ' SMTPUTF8' : ''}`, [250], `the sender ${o.from}`)
    const accepted: string[] = []
    for (const rcpt of o.to) {
      await link.cmd(`RCPT TO:<${rcpt}>`, [250, 251], `the address ${rcpt}`)
      accepted.push(rcpt)
    }
    await link.cmd('DATA', [354], 'the message')
    link.sock.write(dotStuff(o.raw))
    const end = await link.read()
    if (end.code !== 250) throw rejection(end, 'the message')
    link.sock.write('QUIT\r\n')
    return { accepted, reply: end.lines.join(' ') }
  } finally {
    setTimeout(() => sock.destroy(), 500).unref?.()
  }
}
