// cloud_media_start's attachment and option fields (cloudMediaTool.ts spreads
// them in). Which ones a model takes, and their limits, come from its
// capability entry; the desk refuses the rest before any server call.
import { z } from 'zod'

const file = (what: string) => z.string().min(1).max(1024).optional().describe(`Project file path: ${what}.`)
const files = (what: string, max: number) => z.array(z.string().min(1).max(1024)).min(1).max(max).optional().describe(`Project file paths: ${what}.`)
export const MEDIA_START_FIELDS = {
  seconds: z.number().int().min(1).max(60).optional().describe('Video length in seconds (capabilities.options.seconds).'),
  resolution: z.string().min(1).max(20).optional().describe('Video resolution, e.g. 480p or 720p (capabilities.options.resolution).'),
  ratio: z.string().min(1).max(10).optional().describe('Video aspect ratio, e.g. 16:9 (capabilities.options.ratio).'),
  width: z.number().int().min(64).max(4096).optional().describe('Picture width in pixels (capabilities.options.width).'),
  height: z.number().int().min(64).max(4096).optional().describe('Picture height in pixels (capabilities.options.height).'),
  voice: z.string().min(1).max(100).optional().describe('Speech voice name (capabilities.options.voice).'),
  language: z.string().min(2).max(10).optional().describe('Speech language, e.g. en (capabilities.options.language).'),
  prompt_upsampling: z.boolean().optional().describe('Let the model expand the prompt (capabilities.options.promptUpsampling).'),
  first_frame: file('the picture the video starts on (image to video)'),
  last_frame: file('the picture the video ends on (needs first_frame)'),
  reference_images: files('pictures that keep a character, object or style the same', 30),
  reference_videos: files('videos whose motion, camera or look the result follows', 10),
  reference_audios: files('audio for lip sync, beat or narration', 10),
  audio: file('a soundtrack or voice the video follows'),
  source_image: file('the picture to edit (instead of source_job_id)')
}
type Args = { [K in keyof typeof MEDIA_START_FIELDS]?: unknown }
export function mediaStartOptions(a: Args): { options?: Record<string, unknown> } {
  const options = Object.fromEntries(([['seconds', a.seconds], ['resolution', a.resolution], ['ratio', a.ratio], ['width', a.width], ['height', a.height], ['voice', a.voice], ['language', a.language], ['promptUpsampling', a.prompt_upsampling]] as const).filter(([, v]) => v !== undefined))
  return Object.keys(options).length ? { options } : {}
}
export function mediaStartAttachments(a: Args): { attachments?: Record<string, unknown> } {
  const attachments = Object.fromEntries(([['firstFrame', a.first_frame], ['lastFrame', a.last_frame], ['referenceImages', a.reference_images], ['referenceVideos', a.reference_videos], ['referenceAudios', a.reference_audios], ['audio', a.audio], ['sourceImage', a.source_image]] as const).filter(([, v]) => v !== undefined))
  return Object.keys(attachments).length ? { attachments } : {}
}
