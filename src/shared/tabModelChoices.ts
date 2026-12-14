// The OpenAI (Codex) models a custom tab may offer for its helpers (the `accounts` ability's `choices`):
// every model of the account that Settings > Chat & agents > Models has switched on in Auto mode, each with
// only the efforts that are on. This is the list a tab's own start (agents.start with model and effort) can
// really run: a tab start never carries the owner's own pick, so a Manual model is refused there
// (codexRunCore.pickCodexModel with keepInUse=false) and stays out of the list.
//
// It reads the switches through modelToggles (the one place that answers "is this model on"), the same way the
// worker roster and the Threads switch menu do, so a change in Settings (one shared setting or not) shows here
// without a change to this file. Read-only: ids, names and efforts, nothing else (no key, no account, no usage).
// Pure: tests/tabModelChoices.test.mjs.

import { codexWorkerModels, type CodexModel } from './providers'
import { automaticModels, currentToggles, type ModelToggles } from './modelToggles'

export interface TabModelChoice {
  id: string
  name: string
  efforts: string[]
}

export function tabModelChoices(models: readonly CodexModel[] | null | undefined, t: ModelToggles = currentToggles()): TabModelChoice[] {
  return automaticModels(codexWorkerModels(models), t).map((m) => ({ id: m.id, name: m.name || m.id, efforts: [...(m.efforts ?? [])] }))
}
