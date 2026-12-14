import fs from 'node:fs'

interface AtomicRenameOptions {
  validate?: () => void
  platform?: NodeJS.Platform
  rename?: (source: string, target: string) => void
  wait?: (milliseconds: number) => void
}

// fs.rmSync's maxRetries/retryDelay are ignored on current Node (24) on Windows:
// the native remover fails at once with EPERM/EBUSY when a scanner or indexer
// holds a file for a moment. This tries again a few times (at most ~300 ms of
// waiting), then throws the last error. Other errors are thrown immediately.
export function rmRetrySync(target: string, options: { recursive?: boolean; force?: boolean } = { recursive: true, force: true }, deps: { platform?: NodeJS.Platform; rm?: (target: string, options: { recursive?: boolean; force?: boolean }) => void; wait?: (milliseconds: number) => void } = {}): void {
  const rm = deps.rm ?? fs.rmSync
  const wait = deps.wait ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) })
  for (let attempt = 0; ; attempt++) {
    try { rm(target, options); return } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if ((deps.platform ?? process.platform) !== 'win32' || attempt >= 6 || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(code ?? '')) throw error
      wait(25 * (attempt + 1))
    }
  }
}

// Keep the old target intact when Windows temporarily refuses replacement.
// Six attempts, at most 300 ms of waiting; never delete/truncate either file.
export function atomicRenameSync(source: string, target: string, options: AtomicRenameOptions = {}): void {
  const rename = options.rename ?? fs.renameSync
  const wait = options.wait ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) })
  for (let attempt = 0; ; attempt++) {
    // Authorization/path failures are not sharing violations and must not retry.
    options.validate?.()
    try { rename(source, target); return } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if ((options.platform ?? process.platform) !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error
      wait(20 * (attempt + 1))
    }
  }
}
