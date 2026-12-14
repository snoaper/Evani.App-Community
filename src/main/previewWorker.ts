import { parentPort, workerData } from 'node:worker_threads'
import { savePreviewShot, type PreviewShotInput, type SavedShot } from './htmlPreviewSaveCore'
import { findTestBrowser, measurePage, type MeasureInput, type MeasureResult } from './previewMeasureCore'

interface Job<Input, Output> { input: Input; output: Output }
export interface PreviewJobs {
  measure: Job<{ input: MeasureInput; profile: string }, MeasureResult>
  save: Job<PreviewShotInput, SavedShot>
}
type Task = { [K in keyof PreviewJobs]: { kind: K; input: PreviewJobs[K]['input'] } }[keyof PreviewJobs]

async function run(): Promise<void> {
  const port = parentPort!
  const task = workerData as Task
  const stop = new AbortController()
  port.on('message', (reason: string) => stop.abort(Error(reason)))
  try {
    if (task.kind === 'save') {
      const { png, ...shot } = task.input
      port.postMessage({ result: savePreviewShot({ ...shot, png: Buffer.from(png, 'base64') }) })
      return
    }
    const exe = findTestBrowser()
    if (!exe) throw Error('No Chrome or Edge was found on this computer, so the page can’t be measured. Use action "capture" for a picture.')
    const result = await measurePage(task.input.input, { exe, profile: task.input.profile, signal: stop.signal })
    port.postMessage({ result })
  } catch (e) {
    port.postMessage({ error: e instanceof Error ? e.message : 'Preview work failed.' })
  } finally {
    port.close()
  }
}

void run()
