import type { ImageAttachment } from './types'
import type { EngineerAnswers, StoredCard } from './promptEngineer'

export interface EditAssignment { worker: string; account: string; model: string; label?: string; codexEffort?: string }
export interface SentRevision {
  revision: number
  text: string
  brief?: string
  at: number
  delivery: 'queued' | 'steering' | 'replacement'
}
export interface SentMessageView {
  // Set only by the read-only Remote transport after main-process validation.
  // The phone has no filesystem root. Identity remains the original promptKey.
  scopeVerified?: true
  stages?: import('./promptStages').PromptStageView
  // App-owned origin and lifecycle for Threads, including requests without workers.
  submittedRequest?: import('./submittedRequest').SubmittedRequest
  replyFinished?: boolean
  workerIds?: string[]
  // Its helpers whose report this request's own record kept (its stageReports): when their thread records have aged
  // out of the saved list, Pending action can still say they reported (pendingAction.ts history-cleared).
  reportedWorkers?: string[]
  // Short thread title and the confirmed prompt engineer brief's title and goal (promptSmartTitle.ts).
  // Both optional: submissions saved before they existed carry neither and show the typed prompt.
  title?: string
  brief?: import('./promptSmartTitle').BriefSummary
  size?: import('./types').StepSize // the job's size on its prompt-engineer card (Threads' usage guess)
  sentAt?: number // when it was sent; absent on submissions saved before it was recorded
  // QQ is on for this prompt (its saved Confirm & start record, or switched on mid-run). The Threads
  // regroup never moves a task from a QQ prompt into one without QQ (promptGroups.ts regroup).
  qq?: true
  // 5 Whys is on for this prompt: its full confirmed message has the switch line (fiveWhys.ts rootCauseFlagged).
  // Its submittedRequest.text is only the owner's words, which never carry it.
  fiveWhys?: true
  id: string
  revision: number
  eligible: boolean
  state: 'queued' | 'running' | 'finished' | 'replacing' | 'failed'
  note?: string
  revisions: SentRevision[]
}
export interface SentEditDraft {
  token: string
  submissionId: string
  projectId: string
  revision: number
  text: string
  images: ImageAttachment[]
  card?: StoredCard
  answers?: EngineerAnswers
  assignment?: EditAssignment
  selection?: EditAssignment // isolated editor selection; assignment remains the opened binding
  assignments: EditAssignment[]
}
export interface SaveSentEdit {
  token: string
  revision: number
  text: string
  // Only a choice offered by the main process is accepted; prose has no authority.
  assignment?: EditAssignment
}
