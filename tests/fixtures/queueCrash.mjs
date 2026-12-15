// A deliberately short-lived child of threadReceipts.test. Exit at the
// chosen cut point, without running any queue shutdown or flush code.
import { appendFileSync } from 'node:fs'
import { register } from 'node:module'
import { join } from 'node:path'
register('../ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../../src/main/messageQueueStoreCore.ts')
const { createQueue } = await import('../../src/main/queue.ts')
const { createDirectDelivery } = await import('../../src/main/threadDirectCore.ts')
const { beforeLaunch } = await import('../../src/main/threadReceiptCore.ts')

const [, , dir, engine, cut] = process.argv
const store = createMessageQueueStore(() => join(dir, 'message-queue.json'))
const exitAt = stage => { if (stage === cut) process.exit(73) }
let token
const accept = async (...args) => {
  const attempt = args.at(-1)
  attempt.begin('w')
  token = attempt.id
  appendFileSync(join(dir, 'accepted'), token + '\n', { flush: true })
  exitAt('accepted')
}
const direct = createDirectDelivery({
  run: () => ({ id: 'w', task: 'synthetic', worker: 'fixture', endedAt: 1, ...(engine === 'codex' ? { codexThreadId: 'session' } : {}) }),
  working: () => false, pictures: () => ['image'],
  resumeClaude: engine === 'claude' ? accept : undefined, resumeCodex: engine === 'codex' ? accept : undefined
})
const c = createQueue({
  queues: store.load, update: store.update, updateAsync: store.updateAsync, saving: store.saving,
  newId: () => 'job', now: Date.now, emit() {}, every: () => () => {},
  run: () => ({ title: 'fixture', working: false }),
  direct: (p, a, messages, current, attempt) => beforeLaunch(attempt, guard => direct(p, a, messages, current, guard))
})
if (cut === 'queued') c.setHoldAll(true)
await c.sendToThread('p', 'w', 'synthetic', 'steer', [{ mediaType: 'image/png', data: 'YWJjZA==' }], true, 'thread')
exitAt('queued')
exitAt('sent')
c.acknowledgeThread('p', 'w', token)
await store.saving('p')
exitAt('acknowledged')
c.helperFinished('p', 'w', 'done', token)
await store.saving('p')
exitAt('completed')
throw Error('Missing cut point')
