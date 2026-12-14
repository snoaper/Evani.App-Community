// A Motion AI keeps its own Codex thread, independent of the project chat and the visible film.
import { randomUUID } from 'node:crypto'
import type { DevChatLine } from '../shared/evaniDev'
import type { ImageAttachment, Project } from '../shared/types'
import type { MotionJobArgs } from './motionJobCore'
import type { GameAi } from './evaniDevAiCore'
import type { CodexHelperRun } from './codexHelperRuntimeCore'
import type { CodexModel } from '../shared/providers'
import { codexSwitchChoices, codexTarget } from '../shared/codexWorkerChoices'
import { orchestratorKey } from '../shared/accountOrchestrator'
import { allowedModelEffort } from '../shared/modelToggles'
import { pickCodexModel } from './codexRunCore'

export type MotionTarget = { kind: 'claude' } | { kind: 'orchestrator' } |
  { kind: 'codex'; account: string; model: string; effort?: string; threadId?: string }
export type MotionAi = Pick<GameAi, 'busy' | 'lines' | 'doing' | 'running' | 'sessionId' | 'close' | 'halt' | 'send'> & { readonly stopping?: boolean }
export type CodexFilm = Extract<MotionTarget, { kind: 'codex' }>
export type FilmAccount = { id: string; label: string; models: CodexModel[] }

export function filmKey(t: MotionTarget): string {
  return t.kind === 'codex' ? JSON.stringify([t.account, codexTarget(t.model, t.effort)]) : t.kind
}

export function filmChoices(accounts: FilmAccount[]) {
  return accounts.flatMap(a => codexSwitchChoices(a.models).flatMap(m => m.efforts.map(e => {
    const target: CodexFilm = { kind: 'codex', account: a.id, model: m.model, effort: e.effort }
    return { key: filmKey(target), label: a.label + ' · ' + e.label, target }
  })))
}

// A project worker setting wins over its chat. Custom providers keep their existing delegation.
export function filmDefault(p: Project, accounts: FilmAccount[], customWorker: boolean, job?: MotionJobArgs): MotionTarget {
  if (job?.effort && !job.openai_model) throw Error('Include openai_model when requesting an effort.')
  if (job?.openai_model && (customWorker || (!p.workerAccount && (p.chatProvider || !p.chatAccount)))) throw Error('Choose an OpenAI project account before requesting a Codex model.')
  if (customWorker || (!p.workerAccount && p.chatProvider)) return { kind: 'orchestrator' }
  const account = p.workerAccount || p.chatAccount
  if (!account) return { kind: 'claude' }
  const a = accounts.find(x => x.id === account)
  if (!a) throw Error('This OpenAI account is unavailable. Sign in under Settings or choose another Motion model.')
  // The tool may name a model, never grant Manual consent or change accounts.
  if (job?.openai_model) {
    const pick = pickCodexModel(a.models, job.openai_model, a.label, false)
    if ('error' in pick) throw Error(pick.error)
    const effort = allowedModelEffort(pick.model, job.effort || 'medium')
    if (job.effort && effort !== job.effort) throw Error('The requested effort is unavailable on this model.')
    return { kind: 'codex', account, model: pick.model.id, effort }
  }
  const saved = !p.workerAccount ? p.chatOrchestrators?.[orchestratorKey('openai', account)] : undefined
  const model = p.workerAccount ? p.workerModel : saved?.model || p.chatCodexModel
  const pick = pickCodexModel(a.models, model, a.label, !!(p.workerAccount ? p.workerModelUserSelected : saved?.userSelected))
  if ('error' in pick) throw Error(pick.error)
  const effort = allowedModelEffort(pick.model, saved?.effort || 'medium')
  if (saved?.effort && effort !== saved.effort) throw Error('This project’s effort is unavailable. Choose a Motion model and effort.')
  return { kind: 'codex', account, model: pick.model.id, effort }
}

export interface FilmTurn {
  input: string
  images: ImageAttachment[]
  signal: AbortSignal
  progress: (text: string) => void
  thread: (id: string) => void
}
export function createFilmAi(d: {
  seed: DevChatLine[]
  target: CodexFilm
  prefix: (lines: DevChatLine[]) => string
  now: () => string
  launch: (turn: FilmTurn) => Promise<CodexHelperRun>
  changed: () => void
  saveThread: (id: string) => void
}): MotionAi {
  const lines = [...d.seed]
  const queue: { prefix: string; text: string; images: ImageAttachment[] }[] = []
  const prompt = (prefix: string, text: string) => [prefix, d.now(), text].filter(Boolean).join('\n\n')
  let active: CodexHelperRun | undefined
  let controller: AbortController | undefined
  let closed = false
  let doing = ''
  const add = (who: DevChatLine['who'], text: string, tag?: string, bad?: boolean) => {
    lines.push({ id: randomUUID(), at: Date.now(), who, text, tag, bad })
  }
  async function drain() {
    const turn = controller = new AbortController()
    try {
      while (queue.length && !turn.signal.aborted) {
        const message = queue.shift()!
        doing = 'Starting Codex…'
        d.changed()
        active = await d.launch({
          // A queued edit may start several checkpoints after the user typed it.
          input: prompt(message.prefix, message.text), images: message.images, signal: turn.signal,
          progress(text) { if (!turn.signal.aborted) { doing = text; d.changed() } },
          thread(id) { if (!turn.signal.aborted) d.saveThread(id) }
        })
        if (turn.signal.aborted) active.stop()
        const result = await active.done
        active = undefined
        if (turn.signal.aborted) break
        const failure = result.breach || result.paused || result.failed || result.held?.reason
        if (failure || result.stopped || result.interrupted) throw Error(failure || 'Codex stopped.')
        if (result.lastMessage) add('ai', result.lastMessage)
      }
    } catch (e) {
      if (!turn.signal.aborted) add('note', (e as Error).message + (queue.length ? ' Pending edits were not sent. Send them again.' : ''), undefined, true)
    } finally {
      if (turn.signal.aborted && !closed) add('note', 'Motion AI stopped. Send again to carry on.')
      queue.length = 0
      controller = active = undefined
      doing = ''
      if (!closed) d.changed()
    }
  }
  return {
    lines, sessionId: null,
    get busy() { return !!controller },
    get stopping() { return controller?.signal.aborted === true },
    get running() { return !!active },
    get doing() { return doing },
    send(text, _run, options = {}) {
      if (closed) return
      const prefix = !controller && !d.target.threadId ? d.prefix(lines) : ''
      const images = options.images ?? []
      add('you', options.shown ?? text, options.tag)
      // Image input goes on a new turn. Never let a later message jump ahead of a queued picture.
      if (images.length || queue.length || !active?.steer(prompt(prefix, text))) queue.push({ prefix, text, images })
      if (!controller) void drain()
      else d.changed()
    },
    async halt() {
      if (!controller) return false
      controller.abort()
      active?.stop()
      return true
    },
    close() { closed = true; controller?.abort(); active?.stop() }
  }
}
