// Evani Cloud first for image, video and audio, and the user's preferred model for each (Settings >
// Models > Evani Cloud). A preference only chooses which option the paid-model card shows first and
// marks recommended; it never approves anything (src/main/modelUseCore.ts keeps the approval rules).
// No Electron, no Node: the Settings view, the main process and tests/cloudMediaPreference.test.mjs share it.

import { mediaCapability, type MediaInputKind } from './cloudMediaModels'

export type MediaOutput = 'image' | 'video' | 'audio'
export const MEDIA_OUTPUTS: readonly MediaOutput[] = ['image', 'video', 'audio']
export const MEDIA_OUTPUT_LABEL: Record<MediaOutput, string> = { image: 'Image', video: 'Video', audio: 'Audio' }

// Settings.cloudMediaPreferred: a model id per output type; a missing one is "No preference".
export type CloudMediaPreferred = Partial<Record<MediaOutput, string>>

// Whatever is saved, as a clean preference: only known types, only plain ids.
export function cloudMediaPreferredOf(raw: unknown): CloudMediaPreferred {
  const out: CloudMediaPreferred = {}
  if (!raw || typeof raw !== 'object') return out
  for (const k of MEDIA_OUTPUTS) {
    const v = (raw as Record<string, unknown>)[k]
    if (typeof v === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(v)) out[k] = v
  }
  return out
}

// One Evani Cloud model as the model list has it (the same fields in the Settings view and the gate).
export interface PreferenceModel {
  id: string
  role: string
  state: string
  active: boolean
  mode: string
  capabilities?: readonly string[]
}

// What a generator makes: the capability list first, else the one of image, video or audio the catalog names.
export function outputOf(m: Pick<PreferenceModel, 'id' | 'capabilities'>): MediaOutput | undefined {
  const known = mediaCapability(m.id)?.kind
  if (known) return known
  const named = MEDIA_OUTPUTS.filter((o) => m.capabilities?.includes(o))
  return named.length === 1 ? named[0] : undefined
}

// Enabled means Auto or Manual, switched on and ready; Off, unavailable and non-generators never.
export const isEnabledGenerator = (m: PreferenceModel): boolean => m.role === 'generator' && m.state === 'ready' && m.active && m.mode !== 'off'

// The models a selector offers for one output type.
export function selectableModels<T extends PreferenceModel>(models: readonly T[], output: MediaOutput): T[] {
  return models.filter((m) => isEnabledGenerator(m) && outputOf(m) === output)
}

// The preferred model for an output type, if it can still be used: on, in the catalog and able to take the
// request's inputs (a picture, video or audio file the request attaches). Otherwise undefined, which reads
// as "no preference" and the helper picks any suitable model.
export function resolvePreferred<T extends PreferenceModel>(output: MediaOutput, preferred: CloudMediaPreferred, models: readonly T[], inputs: readonly MediaInputKind[] = []): T | undefined {
  const id = preferred[output]
  if (!id) return undefined
  const m = selectableModels(models, output).find((x) => x.id === id)
  if (!m) return undefined
  const cap = mediaCapability(m.id)
  if (cap && inputs.some((k) => !cap.accepts[k])) return undefined
  return m
}

// Order the options so the preferred model is first. Pure: the caller decides when it applies.
export function preferredFirst<T extends { modelId: string }>(options: readonly T[], modelId: string): T[] {
  const i = options.findIndex((o) => o.modelId === modelId)
  return i <= 0 ? [...options] : [options[i], ...options.slice(0, i), ...options.slice(i + 1)]
}

// The "credits have been added" signal: the cloud status shows a credit balance above zero (available or
// held for running work), or a purchase receipt says paid. The app keeps it once seen (Settings.cloudCreditsAdded).
export function statusShowsCredits(status: { wallet?: { state?: string; availableCredits?: number | null; reservedCredits?: number | null } } | null | undefined): boolean {
  const w = status?.wallet
  if (!w || w.state !== 'available') return false
  return (typeof w.availableCredits === 'number' && w.availableCredits > 0) || (typeof w.reservedCredits === 'number' && w.reservedCredits > 0)
}
export const receiptShowsCredits = (receipt: { state?: string } | null | undefined): boolean => receipt?.state === 'paid'

// The standing rule for helpers, once the user has added credits (before that, nothing steers them to Evani Cloud).
import { cloudFirstPromptNote } from './bible/tools' // words: the Evani Bible
export { cloudFirstPromptNote }
