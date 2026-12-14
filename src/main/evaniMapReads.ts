// Evani.Map's "AI reading" sparks: where a helper's step is told in. Claude helpers' steps reach it through their hooks
// (evaniMap.ts listens); OpenAI helpers' through their step guard (codexGuard.ts calls noteMapRead). Kept tiny so the
// guard can call it without pulling in the map. Nothing is done unless the Evani.Map tab has its AI-reading switch on
// for that project (evaniMap.ts sets the sink); the paths and slots are worked out in evaniMapReadsCore.ts.

export type MapReadSink = (project: { id: string; path: string }, helperId: string, step: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }) => void

let sink: MapReadSink | null = null
export function setMapReadSink(fn: MapReadSink | null): void {
  sink = fn
}

/** A helper's step, for the sparks. Never throws, never waits, never refuses anything. */
export function noteMapRead(project: { id: string; path: string }, helperId: string, step: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown }): void {
  try {
    sink?.(project, helperId, step)
  } catch {
    // The sparks are a picture: a problem here must never touch the step.
  }
}
