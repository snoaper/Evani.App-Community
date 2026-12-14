// Sound only from what you're looking at. A game or page that Evani.App or an
// agent runs out of sight (a test instance, a hidden check, a frame that isn't
// showing, a headless browser) makes no sound on your speakers. Its audio still
// runs inside the page (Web Audio, media elements, analysers), so a test can
// still measure it: only the output to the speakers is silenced.
//
// Heard only when shown: the Browser tab, the Evani.dev tab's game and App
// Studio's preview frames, while their tab is showing and Evani.App's window
// isn't minimised or hidden. Never in a test instance.
//
// How each kind is muted:
//   - Chromium and Electron processes: the --mute-audio switch (withMutedAudio,
//     health.ts for test instances, the browser host's command line).
//   - A page (an Electron webContents, or the Rust app's WebView2 page, whose
//     setAudioMuted reaches WebView2's IsMuted): syncAudio.
//   - The Rust app's own test copies: --mute-audio in its WebView2 arguments
//     (rust-shell/shell/src/window.rs browser_args).
//   - Agents' own headless browsers: the rule below, in every worker's and
//     orchestrator's guidance (realInput.ts REAL_INPUT_PROMPT_NOTE).

export const MUTE_AUDIO_SWITCH = 'mute-audio'
export const MUTE_AUDIO_ARG = `--${MUTE_AUDIO_SWITCH}`

// A Chromium or Electron command line with its audio output muted (added once).
export function withMutedAudio(args: readonly string[]): string[] {
  return args.includes(MUTE_AUDIO_ARG) ? [...args] : [...args, MUTE_AUDIO_ARG]
}

// The window a view is drawn in, as far as sound cares.
export interface AudioWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
}

// May a view be heard now? Only while it's shown, its window is up (not
// minimised or hidden), and never in a test instance.
export function audible(o: { shown: boolean; window?: AudioWindow | null; headless?: boolean }): boolean {
  if (o.headless || !o.shown) return false
  const w = o.window
  if (!w) return true
  try {
    return !w.isDestroyed() && w.isVisible() && !w.isMinimized()
  } catch {
    return false
  }
}

// The page side: an Electron webContents, or the Rust app's stand-in for one.
export interface MutablePage {
  isDestroyed(): boolean
  isAudioMuted(): boolean
  setAudioMuted(muted: boolean): void
}

// Mutes or unmutes a page to match `heard` (only when it changes). Returns
// whether it is muted now; a page that's gone counts as muted.
export function syncAudio(page: MutablePage | null | undefined, heard: boolean): boolean {
  if (!page) return true
  try {
    if (page.isDestroyed()) return true
    if (page.isAudioMuted() !== !heard) page.setAudioMuted(!heard)
    return page.isAudioMuted()
  } catch {
    return true
  }
}

// For every worker and orchestrator, next to the headless-testing rule (realInput.ts).
import { HIDDEN_AUDIO_PROMPT_NOTE } from './bible/safety' // words: the Evani Bible
export { HIDDEN_AUDIO_PROMPT_NOTE }

// Hidden test browsers and test copies also open no sound device at all (src/shared/silentTestAudio.ts).
export { NULL_AUDIO_OUTPUT_ARG, SILENT_TEST_AUDIO_ARGS, withSilentTestAudio } from './silentTestAudio'
