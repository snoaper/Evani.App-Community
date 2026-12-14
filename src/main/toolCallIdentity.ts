export const CODEX_RUN_META = 'evani/codexRun'

/** The app supplies this metadata after authenticating the run. Tool arguments never supply it. */
export function codexRunOf(extra: unknown): string | undefined {
  const run = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.[CODEX_RUN_META]
  return typeof run === 'string' && run ? run : undefined
}
