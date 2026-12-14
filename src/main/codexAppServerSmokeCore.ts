// Stage 6 T9: the post-update check's OpenAI helper on the long-lived Codex runtime (safetyGate.ts helper-openai, with
// tools.codexRuntime on): `codex app-server` takes one helper turn the way an OpenAI helper's runtime asks for it
// (initialize, thread/start with approval "never", turn/start) against the stand-in OpenAI service on this PC, and the
// reply comes back as the turn's agent message. No account, no model, nothing spent. Pure apart from the child process
// it is handed (tests drive it with tests/fixtures/codex-helper-stand-in.mjs).
import type { ChildProcess } from 'node:child_process'

export interface AppServerTurn {
  reply: string
  threadId: string
  pid?: number
}

/** One helper turn on `codex app-server`. Throws a plain reason when it doesn't come back. */
export function appServerTurn(o: { start: () => ChildProcess; stop?: (child: ChildProcess) => void; cwd: string; model: string; text: string; expect: (reply: string) => boolean; timeoutMs?: number; onStarted?: (child: ChildProcess) => void; signal?: AbortSignal }): Promise<AppServerTurn> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new Error('The Codex startup check was cancelled.'))
    let child: ChildProcess
    try {
      child = o.start()
    } catch (e) {
      reject(new Error(`Codex's runtime couldn't be started: ${(e as Error).message}`))
      return
    }
    let next = 0
    let buf = ''
    let threadId = ''
    let reply = ''
    let settled = false
    const pending = new Map<number, (m: any) => void>()
    // The turn's last frame arrives while the process still owns its SQLite
    // files. Wait for close (including the pipes) before the caller removes
    // CODEX_HOME. Bound cleanup within the parent check's remaining five seconds.
    const closed = new Promise<void>(done => child.once('close', () => done()))
    const abort = () => finish(new Error('The Codex startup check was cancelled.'))
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', abort)
      pending.clear()
      const deadline = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) try { child.kill() } catch {}
        reject(err ?? new Error("Codex's test process did not close after its turn."))
      }, 3500)
      void closed.then(() => {
        clearTimeout(deadline)
        if (err) reject(err)
        else resolve({ reply, threadId, ...(child.pid ? { pid: child.pid } : {}) })
      })
      try {
        child.stdin?.end()
      } catch {}
      try {
        if (o.stop) o.stop(child)
        else if (child.exitCode === null && child.signalCode === null) child.kill()
      } catch {}
    }
    const timer = setTimeout(() => finish(new Error(`Codex's runtime didn't finish a helper turn in ${Math.round((o.timeoutMs ?? 40_000) / 1000)} s`)), o.timeoutMs ?? 40_000)
    child.stdin?.on('error', e => finish(e))
    const request = (method: string, params: unknown): Promise<any> =>
      new Promise((ok, fail) => {
        const id = ++next
        pending.set(id, (m) => (m.error ? fail(new Error(`Codex's runtime refused ${method} (${String(m.error?.message ?? m.error?.code ?? 'error').slice(0, 160)})`)) : ok(m.result)))
        child.stdin?.write(JSON.stringify({ id, method, params }) + '\n')
      })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      buf += chunk.toString('utf8')
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let m: any
        try {
          m = JSON.parse(line)
        } catch {
          continue
        }
        if (m.id !== undefined && !m.method) {
          pending.get(m.id)?.(m)
          pending.delete(m.id)
          continue
        }
        // A request from the runtime (an approval, a question): never granted here.
        if (m.id !== undefined && m.method) {
          child.stdin?.write(JSON.stringify({ id: m.id, error: { code: -32601, message: 'Not in the post-update check.' } }) + '\n')
          continue
        }
        const p = m.params ?? {}
        if (m.method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') reply = p.item.text
        if (m.method === 'turn/completed') {
          if (p.turn?.status !== 'completed') return finish(new Error(`Codex's runtime ended the helper turn as ${String(p.turn?.status ?? 'unknown')}${p.turn?.error?.message ? ` (${String(p.turn.error.message).slice(0, 160)})` : ''}`))
          if (!o.expect(reply)) return finish(new Error(`Codex's runtime turn didn't carry the expected answer (${reply.slice(0, 80) || 'no reply'})`))
          return finish(null)
        }
      }
    })
    child.stderr?.on('data', () => {})
    child.once('error', (e) => finish(new Error(`Codex's runtime couldn't be started: ${e.message}`)))
    child.once('close', (code) => finish(new Error(`Codex's runtime stopped${Number.isInteger(code) ? ` (exit ${code})` : ''} before its helper turn finished`)))
    o.signal?.addEventListener('abort', abort, { once: true })
    if (o.signal?.aborted) return abort()
    try { o.onStarted?.(child) } catch (e) { return finish(e as Error) }
    if (settled) return
    void (async () => {
      await request('initialize', { clientInfo: { name: 'evani_app', title: 'Evani.App', version: '1' }, capabilities: { experimentalApi: false } })
      child.stdin?.write(JSON.stringify({ method: 'initialized' }) + '\n')
      const t = await request('thread/start', { cwd: o.cwd, model: o.model, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: 'Evani.App post-update check: answer in one word.', config: {} })
      threadId = String(t?.thread?.id ?? '')
      if (!threadId) throw new Error("Codex's runtime gave no conversation id")
      await request('turn/start', { threadId, input: [{ type: 'text', text: o.text }], model: o.model, approvalPolicy: 'never' })
    })().catch((e) => finish(e as Error))
  })
}
