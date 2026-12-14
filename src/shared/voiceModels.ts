// The two speech models behind "Hey Evani", run with transformers.js:
//   Silero VAD     is anyone speaking? (one 32 ms frame at a time, ~0.5 ms each)
//   Whisper (.en)  what was said, with a short prompt (the wake phrase and your
//                  project names) so it spells them right
//
// The transformers.js module is passed in rather than imported: the speech
// worker gives it the browser build (WebAssembly), the Node tests the Node
// build, and both run exactly this code. No runtime imports.

import type { VoiceModelInfo } from './voice'

type Transformers = any

export interface Vad {
  prob(frame: Float32Array): Promise<number> // 512 samples at 16 kHz -> 0..1
  reset(): void
}

export async function loadVad(tf: Transformers, model: VoiceModelInfo, device: string): Promise<Vad> {
  const session = await tf.AutoModel.from_pretrained(model.repo, { config: { model_type: 'custom' }, dtype: 'fp32', device })
  const sr = new tf.Tensor('int64', BigInt64Array.from([16000n]), [])
  let state = new tf.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
  // Silero v5 reads each frame with the last 64 samples of the one before.
  let context = new Float32Array(64)
  return {
    async prob(frame) {
      const input = new Float32Array(64 + frame.length)
      input.set(context)
      input.set(frame, 64)
      context = frame.slice(frame.length - 64)
      const out = await session({ input: new tf.Tensor('float32', input, [1, input.length]), sr, state })
      state = out.stateN
      return Number(out.output.data[0])
    },
    reset() {
      state = new tf.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
      context = new Float32Array(64)
    }
  }
}

export interface Transcriber {
  setPrompt(text: string): void
  transcribe(audio: Float32Array): Promise<string>
}

// What Whisper writes for noises and silence, not words.
function cleanTranscript(text: string, prompt: string): string {
  const t = text
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Echoing the prompt back is a hallucination.
  if (prompt && t && prompt.toLowerCase().includes(t.toLowerCase()) && t.length > 20) return ''
  return t
}

export async function loadWhisper(tf: Transformers, model: VoiceModelInfo, device: string): Promise<Transcriber> {
  const [processor, tokenizer, whisper] = await Promise.all([
    tf.AutoProcessor.from_pretrained(model.repo),
    tf.AutoTokenizer.from_pretrained(model.repo),
    tf.WhisperForConditionalGeneration.from_pretrained(model.repo, { dtype: 'q8', device })
  ])
  const g = whisper.generation_config
  let prompt = ''
  let promptIds: number[] = []
  return {
    setPrompt(text) {
      prompt = text
      // Whisper reads at most half its context as prompt; stay well inside it.
      promptIds = text ? (tokenizer.encode(' ' + text.trim(), { add_special_tokens: false }) as number[]).slice(0, 120) : []
    },
    async transcribe(audio) {
      if (audio.length < 16000 * 0.15) return ''
      const { input_features } = await processor(audio)
      const start = [g.decoder_start_token_id, g.no_timestamps_token_id]
      const init = promptIds.length ? [g.prev_sot_token_id, ...promptIds, ...start] : start
      const out = await whisper.generate({ inputs: input_features, decoder_input_ids: init, max_new_tokens: 128 })
      const ids = (out.tolist()[0] as (number | bigint)[]).map(Number).slice(init.length)
      return cleanTranscript(tokenizer.decode(ids, { skip_special_tokens: true }), prompt)
    }
  }
}
