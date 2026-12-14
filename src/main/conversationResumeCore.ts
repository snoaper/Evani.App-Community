// Which conversation the orchestrator's session starts on (orchestrator.ts conversationOptions): every start, a
// restart included (chat.ts restartChat, "Restart chat" in src/shared/chatRestart.ts), carries on the project's
// saved conversation when its transcript is there. Electron-free, so tests can check it.

export interface ResumeFacts {
  sessionId?: string
  rewind?: { sessionId: string; at?: string } | null
}

export type ConversationStart =
  | { resume: string; resumeSessionAt: string; forkSession: true } // carry on from just before stopped work, as a new branch
  | { resume: string } // carry on the same conversation
  | { sessionId: string; fresh: true } // nothing said yet: start it under this id

export function conversationStart(p: ResumeFacts, exists: (sessionId: string) => boolean, newId: () => string): ConversationStart {
  // Work you stopped and removed (stopWork.ts): the conversation carries on from just before it, as a new branch
  // (the original stays as the recovery copy).
  const rewind = p.rewind
  if (rewind && rewind.sessionId === p.sessionId && rewind.at && exists(rewind.sessionId)) return { resume: rewind.sessionId, resumeSessionAt: rewind.at, forkSession: true }
  if (p.sessionId && exists(p.sessionId)) return { resume: p.sessionId }
  return { sessionId: p.sessionId ?? newId(), fresh: true }
}
