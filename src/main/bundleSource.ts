// The Claude bundle's readings for the prompts and hooks (orchestrator.ts), handed over by
// claudePlacement.ts when it loads. A leaf module with no imports of its own, so the prompt code
// never pulls in the placement code (tess.ts, askUserControl.ts) while chat.ts is still loading.
// Unset (a test that loads only the prompt code) or failing: an empty bundle, never a broken prompt.
import type { AccountReading } from '../shared/accountPolicy'

let source: (() => AccountReading[]) | undefined

export function setBundleSource(fn: () => AccountReading[]): void {
  source = fn
}

export function bundleReadingsNow(): AccountReading[] {
  try {
    return source?.() ?? []
  } catch {
    return []
  }
}
