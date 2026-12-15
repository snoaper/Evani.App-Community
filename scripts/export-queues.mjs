// Offline recovery. Export only the currently authoritative queue into a
// new file. Installation, with every instance closed, is a separate choice.
import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { join, resolve } from 'node:path'
register('../tests/ts-resolve.mjs', import.meta.url)
const { createMessageQueueStore } = await import('../src/main/messageQueueStoreCore.ts')

const [, , profile, output] = process.argv
if (!profile || !output) throw Error('Usage: node scripts/export-queues.mjs <closed profile> <new output file>')
const marker = join(resolve(profile), 'message-queue.json')
if (!existsSync(marker)) throw Error('The selected profile has no saved queue.')
const all = createMessageQueueStore(() => marker, { preserve: () => null }).exportLegacy()
const text = JSON.stringify(all)
const fd = openSync(resolve(output), 'wx', 0o600)
try {
  writeFileSync(fd, text)
  fsyncSync(fd)
} finally { closeSync(fd) }
console.log('Exported queues for', Object.keys(all).length, 'projects. The source profile is unchanged.')
