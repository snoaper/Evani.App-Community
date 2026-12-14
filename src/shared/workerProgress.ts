// Public worker updates only. This is also used by Codex workers, whose brief is separate.
// No words about the model's reasoning or thinking here: asking a model to write out
// (or to talk about) its reasoning can set off Claude's safety check
// ("reasoning_extraction", src/shared/safeguardRetry.ts).
import { WORKER_PUBLIC_PROGRESS_RULE } from './bible/work' // words: the Evani Bible
export { WORKER_PUBLIC_PROGRESS_RULE }
