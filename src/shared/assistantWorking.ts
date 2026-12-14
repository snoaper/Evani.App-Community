// Whether EVANI AI's sidebar entry shows "Working" (the spinner and the busy orb).
//
// Only real work counts: a reply in progress (her own view's turn, or her project
// orchestrator mid-turn) or one of her workers still running. Her orchestrator
// being connected, voice listening, or her conversation simply being open is not
// work: those are idle, so the spinner stays off. The same rule as a project row's
// (Sidebar.tsx: busy, or workers neither ended nor paused).
//
// Pure, so the window and the tests share it. Driven by the existing status
// events; nothing polls.

export interface AssistantWorkInput {
  thinking: boolean // this window is waiting for her answer
  homeBusy: boolean // her own view's turn is in progress (tessHomeCore status)
  orchestratorBusy: boolean // her project orchestrator is mid-reply (chat status busy, or activity says so)
  runs: readonly { endedAt?: number; paused?: boolean }[] // her workers
}

export function assistantWorking(i: AssistantWorkInput): boolean {
  return i.thinking || i.homeBusy || i.orchestratorBusy || i.runs.some((r) => !r.endedAt && !r.paused)
}
