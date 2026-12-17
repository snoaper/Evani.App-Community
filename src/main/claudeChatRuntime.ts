import { query, type Options, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatInbox, ChatRuntime, ChatTurnOutcome } from './chatRuntime'

export function claudeTurnOutcome(result: Extract<SDKMessage, { type: 'result' }>, stopping: boolean): ChatTurnOutcome {
  if (stopping) return 'stopped'
  return result.subtype === 'success' && !result.is_error ? 'ok' : 'error'
}

// A thin wrapper around the existing streaming SDK call. Options, prompt,
// events, permissions and all SDK-specific controls pass through unchanged.
// Not asked of the pause gate here: chat.ts checks it before opening the
// runtime; your own message and the pause controller's resume are its exceptions.
export class ClaudeChatRuntime implements ChatRuntime<SDKUserMessage, SDKMessage> {
  private session: Query | null = null
  private closed = false
  private inbox: ChatInbox<SDKUserMessage>
  private options: Options
  private open: typeof query

  constructor(inbox: ChatInbox<SDKUserMessage>, options: Options, open: typeof query = query) {
    this.inbox = inbox
    this.options = options
    this.open = open
  }

  start(): Query {
    if (this.closed) throw new Error('This chat has closed.')
    return (this.session ??= this.open({ prompt: this.inbox, options: this.options }))
  }

  send(message: SDKUserMessage): void {
    this.inbox.push(message)
  }

  async interrupt(): Promise<void> {
    if (!this.closed) await this.session?.interrupt()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.inbox.close()
    this.session?.close()
  }
}
