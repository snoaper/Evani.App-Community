// A hidden test browser or test copy never touches the PC's sound output (SAFE-11), not even silently.
//
// Why (8 Dec 2026, about 03:00): the chat sound check (scripts/chat-audio-check.mjs) went red on untouched code. Its hidden
// browser had only --mute-audio, which silences what reaches the speakers but still opens the PC's default output device and
// lets that device's clock drive playback. The default output that night was the HP monitor's USB speakers, still listed as
// active while asleep, and a sleeping device takes no sound: every <audio> and every AudioContext stood still at 0 s
// (measured: 0 s and 0.01 s after 1.2 s of "playing"). With Chromium's --disable-audio-output the browser opens no device at
// all and plays into its own fake output stream, whose clock runs in real time (measured on the same PC at the same moment:
// 1.14 s and 1.22 s), and nothing can reach any speaker. Audio still runs inside the page (media elements, Web Audio,
// analysers), so a check can measure it; a page whose clock really stands still is still caught.
//
// Only for hidden test browsers and test copies: the Browser tab, the Evani.dev tab and previews are heard when shown, so
// they keep --mute-audio alone (src/shared/hiddenAudio.ts). Pure: no imports, so .mjs scripts load it directly.

export const MUTE_AUDIO_ARG = '--mute-audio'

/** Chromium's switch for no audio device at all: output goes to a fake stream whose clock advances in real time. */
export const NULL_AUDIO_OUTPUT_ARG = '--disable-audio-output'

/** Every hidden test browser or test copy gets both (scripts/hiddenBrowserMinder.mjs, scripts/viewport-matrix.mjs openBrowser). */
export const SILENT_TEST_AUDIO_ARGS: readonly string[] = [MUTE_AUDIO_ARG, NULL_AUDIO_OUTPUT_ARG]

/** The ones of SILENT_TEST_AUDIO_ARGS a command line still lacks (each added once). */
export const missingSilentTestAudio = (args: readonly string[]): string[] => SILENT_TEST_AUDIO_ARGS.filter((a) => !args.includes(a))

/** A hidden test browser's command line with its sound muted and no audio device opened. */
export function withSilentTestAudio(args: readonly string[]): string[] {
  return [...args, ...missingSilentTestAudio(args)]
}
