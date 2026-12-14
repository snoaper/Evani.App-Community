// The run video on a worker's report card (KitReviewCard.tsx): a saved MP4 in the project's review
// folder, shown as a poster picture with a play button that opens it in the computer's own video
// player. No <video> element and no local web address. Pure helpers here (the tests run them in
// Node); src/main/kitVideoCore.ts does the files and the converter.

export const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i

// What the card shows for its video.
export interface KitVideoInfo {
  state: 'ready' | 'missing'
  video: string | null // project-relative path of the file that opens (the MP4 when there is one)
  poster: string | null // project-relative path of the poster picture, if one could be made
  converted: boolean // the MP4 was made from another format just now (or earlier)
  note: string // plain words for the card: '' when all is well
}

export const NOT_FOUND_NOTE = 'Video not found'
export const GONE_NOTE = 'This video is no longer available'
export const NO_CONVERTER_NOTE = 'Saved as it was recorded (not an MP4): this computer has no video converter.'

// The file names next to a source video: <name>.mp4 and <name>-poster.jpg.
export function videoSiblings(file: string): { base: string; mp4: string; poster: string; isMp4: boolean } {
  const name = file.slice(file.lastIndexOf('/') + 1)
  const base = name.replace(/\.[^.]+$/, '')
  return { base, mp4: `${base}.mp4`, poster: `${base}-poster.jpg`, isMp4: /\.mp4$/i.test(name) }
}

// H.264 video and AAC sound in an MP4 that plays in any player (even sides, 4:2:0, index up front).
export function mp4Args(input: string, output: string): string[] {
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', input,
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-threads', '2',
    '-movflags', '+faststart',
    output
  ]
}

// One frame from the middle of the video as a JPG.
export function posterArgs(input: string, output: string, seconds: number | null): string[] {
  const at = seconds && seconds > 0 ? Math.max(0, seconds / 2) : 0
  return ['-y', '-hide_banner', '-loglevel', 'error', '-ss', at.toFixed(2), '-i', input, '-frames:v', '1', '-q:v', '3', output]
}

// What the card says under the picture: "Run video · 10 s".
export function videoCaption(seconds: number | null | undefined): string {
  return `Run video${seconds ? ` · ${Math.round(seconds)} s` : ''}`
}
