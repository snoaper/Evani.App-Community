// Live sessions can wake themselves after a tool result/notification, without sendMessage.
// Settings changes synchronously ask only affected owners to close/stop their own session/task.
import { modelMode, type ModelToggles } from '../shared/modelToggles'

type Run = { models: () => readonly string[]; hold: (model: string) => void; held: Set<string> }
const runs = new Set<Run>()

export const modelOffReason = (model: string): string =>
  `${model} is Off in Settings > Chat & agents > Models. Work on this model was stopped. Choose an available model or re-enable it, then resume the unfinished work.`

export function watchModelRun(models: Run['models'], hold: Run['hold']): () => void {
  const run: Run = { models, hold, held: new Set() }
  runs.add(run)
  return () => { runs.delete(run) }
}

export function holdOffModelRuns(toggles: ModelToggles): void {
  for (const run of [...runs]) {
    const off = new Set(run.models().filter((model) => modelMode(model, toggles) === 'off'))
    for (const model of off) if (!run.held.has(model)) {
      run.held.add(model)
      run.hold(model)
    }
    for (const model of run.held) if (!off.has(model)) run.held.delete(model)
  }
}
