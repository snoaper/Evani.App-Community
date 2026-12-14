// Owns the bounded browser -> device login lifecycle. Codex owns OAuth/PKCE,
// redirect validation and its localhost listener; Evani never binds a port.
import type { ChildProcess } from 'node:child_process'
import type { ProviderLogin } from '../shared/providers'
import { codexLoginUrl } from './providerAccountsCore'

export type LoginMode = 'browser' | 'device'
/**
 * A sign-in's state inside the main process. `code`: device sign-in's one-time code, for the account's own window
 * only; whoever sends the state to the app's window drops it, with `url` (providerAccounts.ts loginState).
 */
export type CodexLoginState = ProviderLogin & { code?: string }
export const LOGIN_TIMEOUT_MS = 15 * 60_000
/** Device sign-in is the only way that keeps Codex off the normal browser (accountSignInCore.ts): this Codex can't do it. */
export const NO_DEVICE_HELP = 'This version of Codex can’t sign in inside Evani.App’s own account window, and Evani.App never signs in through your normal browser. Update Codex, then try again.'
export const CALLBACK_HELP = 'Codex could not open its local sign-in callback. Windows may have reserved or blocked the port, or another sign-in may be using it. Close other Codex sign-in windows and try again. If it still fails, update Codex and enable device code login in ChatGPT security settings (or ask your workspace administrator).'

export function supportsDeviceLogin(help: string): boolean {
  return /(?:^|\s)--device-auth(?:\s|$)/m.test(help)
}

// A startup WSAEACCES without a sign-in URL is the reported Windows failure.
// After a URL, require explicit listener context so a token/network error is
// never mislabelled as a callback conflict.
export function callbackBindFailure(output: string, hadUrl = false): boolean {
  const bind = /(?:bind|listen|callback|local (?:login )?server|address already in use)/i.test(output)
  const socket = /(?:os error 10013|WSAEACCES|EADDRINUSE|os error 10048|os error 98|os error 48|address already in use)/i.test(output)
  return socket && (bind || (!hadUrl && /error logging in.*(?:socket|10013|10048)/is.test(output)))
}

const clean = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')

// Only an OpenAI device page and its deliberately printed one-time user code
// are shown. Raw CLI output (tokens, callback state, arbitrary URLs) stays out.
export function deviceInstructions(output: string): { url: string; code: string } | null {
  const url = /https:\/\/auth\.openai\.com\/codex\/device\b/.exec(output)?.[0]
  const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/.exec(output)?.[0]
  return url && code ? { url, code } : null
}

export interface CodexLoginDeps {
  accountId: string
  start(mode: LoginMode): ChildProcess
  stop(child: ChildProcess): void
  deviceSupported(signal: AbortSignal): Promise<boolean>
  signedIn(signal: AbortSignal): Promise<boolean>
  emit(state: CodexLoginState): void
  finish(state: ProviderLogin): void
  timers?: { setTimeout(fn: () => void, ms: number): any; clearTimeout(timer: any): void }
  /**
   * Device sign-in only (`--device-auth`): Codex opens no browser and prints OpenAI's device page and a one-time
   * code, which the account's own window shows. The browser mode, which opens the normal browser itself, never
   * runs. Without device support the sign-in fails visibly (NO_DEVICE_HELP).
   */
  deviceOnly?: boolean
  /**
   * The words for the app's window while device sign-in waits (device sign-in only). The one-time code is handed
   * over separately (the state's `code`) for the account's own window; leave it out of these words (review S2).
   */
  deviceMessage?: (code: string) => string
}

export function createCodexLogin(d: CodexLoginDeps): { state(): CodexLoginState; cancel(): void; fail(message: string): void } {
  const timers = d.timers ?? globalThis
  const controller = new AbortController()
  let state: CodexLoginState = { accountId: d.accountId, phase: 'starting', message: 'Starting sign-in…' }
  let child: ChildProcess | undefined
  let done = false
  let timer: any
  const emit = (next: CodexLoginState) => { state = next; d.emit(state) }
  const finish = (phase: ProviderLogin['phase'], message: string) => {
    if (done) return
    done = true
    timers.clearTimeout(timer)
    controller.abort()
    const running = child
    child = undefined
    if (running) d.stop(running)
    // Expired codes and OAuth URLs must not survive completion/cancellation.
    state = { accountId: d.accountId, phase, message }
    d.finish(state)
  }
  const start = (mode: LoginMode) => {
    if (done) return
    let current: ChildProcess
    try { current = d.start(mode) } catch { finish('failed', 'Could not start Codex. Check that Codex is installed, then try again.'); return }
    child = current
    let output = ''
    let hadUrl = false
    const onOutput = (data: Buffer) => {
      if (done || child !== current) return
      output = (output + clean(data.toString('utf8'))).slice(-16_384)
      if (mode === 'device') {
        const info = deviceInstructions(output)
        if (info && state.phase !== 'waiting') emit({ accountId: d.accountId, phase: 'waiting', url: info.url, code: info.code,
          message: d.deviceMessage ? d.deviceMessage(info.code) : `Open ${info.url} and enter this one-time code: ${info.code}. If device login is disabled, enable it in ChatGPT security settings or ask your workspace administrator.` })
      } else {
        const url = codexLoginUrl(output)
        if (url && !hadUrl) {
          hadUrl = true
          emit({ accountId: d.accountId, phase: 'waiting', url, message: 'Sign in with the ChatGPT account to add in the browser window that opened.' })
        }
      }
    }
    current.stdout?.on('data', onOutput)
    current.stderr?.on('data', onOutput)
    current.once('error', () => {
      if (child === current) finish('failed', 'Could not start Codex. Check that Codex is installed, then try again.')
    })
    // close includes drained stdout/stderr, unlike exit.
    current.once('close', async (code) => {
      if (done || child !== current) return
      child = undefined
      if (code === 0) {
        let ok = false
        try { ok = await d.signedIn(controller.signal) } catch { /* a failed status check is not a successful login */ }
        if (!done) finish(ok ? 'done' : 'failed', ok ? 'Signed in with ChatGPT. Codex now runs on this plan.' : 'Codex finished, but the account is not signed in. Try again.')
        return
      }
      if (mode === 'browser' && callbackBindFailure(output, hadUrl)) {
        emit({ accountId: d.accountId, phase: 'starting', message: 'The local sign-in callback is blocked. Checking whether Codex supports device sign-in…' })
        let supported = false
        try { supported = await d.deviceSupported(controller.signal) } catch { /* actionable failure below */ }
        if (done) return
        if (supported) {
          emit({ accountId: d.accountId, phase: 'starting', message: 'The local sign-in callback is blocked. Starting device sign-in; a link and one-time code will appear here.' })
          start('device') // exactly one fallback; the device branch never retries
        } else finish('failed', CALLBACK_HELP)
        return
      }
      finish('failed', mode === 'device'
        ? 'Device sign-in did not finish. Enable device code login in ChatGPT security settings (or ask your workspace administrator), then try again. Check your internet connection if it is already enabled.'
        : 'ChatGPT sign-in did not finish. Check your internet connection and finish the browser sign-in, then try again.')
    })
  }
  timer = timers.setTimeout(() => finish('failed', 'Sign-in timed out. Try again.'), LOGIN_TIMEOUT_MS)
  if (!d.deviceOnly) start('browser')
  else {
    // Asked of the very program that will run; a failed probe is no support (never a browser fallback).
    void d.deviceSupported(controller.signal).then((ok) => ok, () => false).then((ok) => {
      if (done) return
      if (ok) start('device')
      else finish('failed', NO_DEVICE_HELP)
    })
  }
  return { state: () => state, cancel: () => finish('cancelled', 'Sign-in cancelled.'), fail: (message: string) => finish('failed', message) }
}
