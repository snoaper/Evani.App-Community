import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { CodexChatRuntime, CODEX_CHAT_CLI_VERSION, type CodexChatEvent } from './codexChatRuntimeCore'

/** Local fault injection for the update smoke. It uses no account, model, connector or real chat. */
export async function checkCodexRecovery(): Promise<void> {
  await checkRecovery('initialize', 'completed')
  await checkRecovery('thread/resume', 'inProgress')
  await checkRecovery('thread/resume', 'completed', false)
  await checkRecovery('initialize', 'completed', false, 2)
  await checkRecovery('thread/resume', 'completed', true, 2)
}

async function checkRecovery(stall: 'initialize' | 'thread/resume', savedStatus: 'completed' | 'inProgress', crash = true, stallOnStart = 1): Promise<void> {
  const threadId = 'saved-smoke-thread'
  const originalId = 'pending-smoke-message'
  const followupId = 'followup-smoke-message'
  const originalTurn = 'interrupted-smoke-turn'
  const followupTurn = 'followup-smoke-turn'
  let starts = 0
  let connectorConnectedAgain = false
  let resumedWrongThread = false
  let live: EventEmitter | undefined
  const sent: string[] = []
  const chat = new CodexChatRuntime({
    cwd: process.cwd(), model: 'recovery-check', cliVersion: CODEX_CHAT_CLI_VERSION, threadId,
    instructions: 'Evani recovery check', hasHistory: true, standIn: true, timeoutMs: 200,
    retireForRecovery: async () => true,
    start: () => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
      live = child
      const attempt = ++starts
      let buffer = ''
      const send = (message: object) => child.stdout.write(`${JSON.stringify(message)}\n`)
      child.stdin.on('data', (data) => {
        buffer += String(data)
        let end: number
        while ((end = buffer.indexOf('\n')) >= 0) {
          const request = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (request.id === undefined || (attempt === stallOnStart && request.method === stall)) continue
          if (request.method === 'turn/start') {
            const clientId = request.params.clientUserMessageId
            const turnId = clientId === originalId ? originalTurn : followupTurn
            sent.push(clientId)
            if (request.params.threadId !== threadId) resumedWrongThread = true
            const item = { id: turnId + '-user', type: 'userMessage', clientId, content: [] }
            send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
            // Deliberately lose the RPC reply. The echoed client ID proves which message reached the turn.
            send({ method: 'item/completed', params: { threadId, turnId, item } })
            if (clientId === originalId) {
              send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'lost-connector-call', type: 'mcpToolCall', server: 'fixture', tool: 'probe', status: 'failed', error: { message: 'Transport closed' } } } })
              if (!crash) send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
            } else send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
          } else {
            let result: object = {}
            if (request.method === 'thread/resume') {
              if (request.params.threadId !== threadId) resumedWrongThread = true
              result = { thread: { id: threadId, status: { type: 'idle' } } }
              if (attempt === 3) {
                connectorConnectedAgain = true
                send({ method: 'mcpServer/startupStatus/updated', params: { threadId, name: 'fixture', status: 'ready' } })
              }
            }
            if (request.method === 'thread/turns/list') result = { data: [{ id: originalTurn, status: savedStatus, items: [{ id: 'saved-answer', type: 'agentMessage', text: 'Recovered saved answer' }] }] }
            send({ id: request.id, result })
          }
        }
      })
      return child as unknown as ChildProcess
    },
    stop: () => {}, log: () => {}, approve: async () => false, ask: async () => ({})
  })

  const events: CodexChatEvent[] = []
  const deadline = setTimeout(() => chat.close(), 2500)
  let followupQueued = false
  try {
    const stream = chat.start()
    chat.send({ id: originalId, input: [{ type: 'text', text: 'Recovery check' }] })
    for await (const event of stream) {
      events.push(event)
      if (event.kind === 'seen' && event.id === originalId && !followupQueued) {
        followupQueued = true
        if (crash) live?.emit('exit', 1)
        chat.send({ id: followupId, input: [{ type: 'text', text: 'Another queued message' }] })
      }
      if (event.kind === 'held' || (event.kind === 'seen' && event.id === followupId && events.some((item) => item.kind === 'done' && item.inputIds?.includes(followupId)))) break
    }
    if (starts !== 3 || !connectorConnectedAgain || resumedWrongThread || sent.join(',') !== `${originalId},${followupId}`
      || events.some((event) => event.kind === 'held')
      || events.filter((event) => event.kind === 'ready' && event.threadId === threadId).length !== 2
      || (crash && !events.some((event) => event.kind === 'item' && event.item.id === 'codex-saved-answer'))
      || !events.some((event) => event.kind === 'done' && event.outcome === (savedStatus === 'completed' ? 'ok' : 'stopped') && event.inputIds?.includes(originalId))) {
      throw new Error(`Codex recovery failed after ${stall} timed out on process start ${stallOnStart}. Expected the same thread, reconnected tools and one delivery per queued message.`)
    }
  } finally { clearTimeout(deadline); chat.close() }
}
