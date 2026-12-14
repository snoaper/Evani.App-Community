import type { RunStatus } from './runStatus'

export interface RuntimeFacts {
  startedAt?: number
  model?: string
  effort?: string
  reroutedFrom?: string
  waiting?: string
  goal?: string
  changes?: { files: string[]; added: number; removed: number; partial: boolean }
  instructions?: string[]
  step?: string
}

export interface WorkerSnapshot {
  projectId: string
  project: string
  id: string
  task: string
  worker: string
  model?: string
  effort?: string
  startedAt?: number
  status: RunStatus
  step: string
  files: string[]
  fileCount: number
  steps: number
  budget?: { tokens: number; dollars: number; startedAt: number; active: number; limits: import('./helperLimits').HelperLimits }
  facts?: RuntimeFacts
}
