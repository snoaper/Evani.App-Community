// The speech process: an Electron utility process started by tts.ts when EVANI AI
// first speaks with a Kokoro voice. It only talks to the main process
// (parentPort); see ttsService.ts for what it does.

import * as ort from 'onnxruntime-node'
import { phonemize } from 'phonemizer'
import { createSpeechService, type FromSpeech, type ToSpeech } from './ttsService'

const port = process.parentPort
const service = createSpeechService({
  ort,
  phonemize,
  post: (m: FromSpeech) => port.postMessage(m)
})

port.on('message', (e) => service.handle(e.data as ToSpeech))
