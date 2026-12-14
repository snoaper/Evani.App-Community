// Stage 6 T7: the owner's typed approvals in force for a job, as the start packet's lines. ownerGrants.ts registers the
// reader at load (it knows the grants and whether the owner's word drives); the packet (startPacketMain.ts) asks it here,
// so neither imports the other's chain (the card desk, the chat). None registered: no lines.

let reader: ((projectId: string, job: string) => string[]) | null = null
export function bindPacketGrants(fn: ((projectId: string, job: string) => string[]) | null): void {
  reader = fn
}
export function packetGrantsOf(projectId: string, job: string): string[] {
  try {
    return reader?.(projectId, job) ?? []
  } catch {
    return []
  }
}
