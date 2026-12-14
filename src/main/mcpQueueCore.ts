// A small queue for jobs that each start a heavy process (e.g. `claude mcp get`,
// which starts the MCP servers it checks). At most `max` jobs run at once; the
// rest wait their turn. A job asked for again while it's still waiting or
// running isn't started twice: the caller shares the one already on its way.
// No Electron here, so tests run it in Node (tests/mcpQueue.test.mjs).

export interface KeyedLimiter {
  run<T>(key: string, job: () => Promise<T>): Promise<T>
  active(): number // jobs running now
  waiting(): number // jobs waiting their turn
}

export function createKeyedLimiter(max: number): KeyedLimiter {
  const limit = Math.max(1, Math.floor(max))
  let running = 0
  const queue: (() => void)[] = []
  const inFlight = new Map<string, Promise<unknown>>()

  const next = () => {
    while (running < limit && queue.length) {
      running++
      queue.shift()!()
    }
  }

  return {
    run<T>(key: string, job: () => Promise<T>): Promise<T> {
      const shared = inFlight.get(key)
      if (shared) return shared as Promise<T>
      const p = new Promise<T>((resolve, reject) => {
        queue.push(() => {
          let result: Promise<T>
          try {
            result = Promise.resolve(job())
          } catch (e) {
            result = Promise.reject(e)
          }
          // Its place is free before its callers hear back.
          const done = () => {
            running--
            if (inFlight.get(key) === p) inFlight.delete(key)
            next()
          }
          result.then(
            (v) => {
              done()
              resolve(v)
            },
            (e) => {
              done()
              reject(e)
            }
          )
        })
      })
      inFlight.set(key, p)
      next()
      return p
    },
    active: () => running,
    waiting: () => queue.length
  }
}
