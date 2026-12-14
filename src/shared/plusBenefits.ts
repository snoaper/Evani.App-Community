// The short benefits animation at the top of Settings › Evani Plus
// (renderer/src/components/PlusBenefits.tsx): four scenes, one per benefit, then
// a still summary with Replay. Pure data and timing, so tests can check it
// without React (tests/evaniPlusSettings.test.mjs).

export type PlusScene = 'anywhere' | 'files' | 'link' | 'mail'

export interface PlusBenefit {
  scene: PlusScene
  title: string
  line: string
  // Shown as a small "Preview" tag (Evani.Link is a Preview: shared/linkPreview.ts).
  preview?: boolean
}

export const PLUS_NAME = 'Evani Plus'

// In the order the section shows its settings: remote, file sharing, Evani.Link, mail.
export const PLUS_BENEFITS: readonly PlusBenefit[] = [
  { scene: 'anywhere', title: 'Reach Evani from anywhere', line: 'Your projects and chats on your phone, wherever you are in the world.' },
  { scene: 'files', title: 'Share files', line: 'Send files and photos from your phone to a chat, and get the results back.' },
  { scene: 'link', title: 'Link your PCs', line: 'Use one mouse and keyboard across your computers, drag files between them, and see your other PC’s screen.', preview: true },
  { scene: 'mail', title: 'Give Evani its own mailbox', line: 'An inbox Evani can read, sort and answer for you.' }
]

// Seconds each scene shows; the summary stays until Replay.
export const PLUS_SCENE_SECONDS = 3.5
export const PLUS_TOTAL_SECONDS = PLUS_BENEFITS.length * PLUS_SCENE_SECONDS

// Which scene shows `t` seconds after the start: an index into PLUS_BENEFITS,
// or 'summary' once they have all played (and for any bad time).
export function plusSceneAt(t: number): number | 'summary' {
  if (!Number.isFinite(t) || t < 0) return t < 0 ? 0 : 'summary'
  const i = Math.floor(t / PLUS_SCENE_SECONDS)
  return i < PLUS_BENEFITS.length ? i : 'summary'
}
