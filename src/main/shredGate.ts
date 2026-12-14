// Shred project's gate (the Evani Bible's SAFE-28; docs/shred-project.md): from the moment the owner confirms a shred,
// nothing new starts for that project: no helper start, resume, take-back, fresh start, chat, scheduled run, pick-up,
// merge or tab action. The parts of Evani.App that start work ask here (shredRefusal) before they start anything, and a
// helper session that registers anyway is ended at once (ownSessionWorkers.ts). It stays shut for a fully shredded
// project for the rest of this run, and is shut again at the next start for every project whose shred stopped part way
// or finished (shredLeftovers.ts reads shred-progress.json and shredded.json), so nothing ever resumes it. Only "Leave
// it" on a shred that removed nothing opens it again (shred.ts). No imports: anything may ask without an import cycle.

const shut = new Set<string>()

export const SHREDDING_WHY = 'This project is being shredded, so nothing new starts for it.'

export function shutForShred(projectId: string): void {
  if (projectId) shut.add(String(projectId))
}

export function openAfterShred(projectId: string): void {
  shut.delete(String(projectId))
}

export const isShredding = (projectId: string | null | undefined): boolean => !!projectId && shut.has(String(projectId))

// Why nothing may start for this project, or null.
export const shredRefusal = (projectId: string | null | undefined): string | null => (isShredding(projectId) ? SHREDDING_WHY : null)

// Throws the plain reason when the project is being shredded (for the start paths that report a thrown error).
export function refuseIfShredding(projectId: string | null | undefined): void {
  if (isShredding(projectId)) throw new Error(SHREDDING_WHY)
}

export const shreddingIds = (): string[] => [...shut]
