// Evani.motion Audio: the Music editor's changes to motion.json's "audio" list, pure (the main
// process reads and writes the file, src/main/motion.ts songSave). "Add the example song" puts the
// example on the video's music (a plain music style stays as the fallback) or adds it as its own
// clip; "Record take" saves the live take on the song's clip, and "Clear take" removes it.
// tests/motionSong.test.mjs.

import { parseAudioClips } from './motionAudio'
import { parseTake, type SongTakeEvent } from './motionSong'
import { SONG_EXAMPLE_CLIP } from './motionSongExample'

type Raw = Record<string, unknown>
const isObj = (x: unknown): x is Raw => !!x && typeof x === 'object' && !Array.isArray(x)

export type SongChangeResult = { ok: true; audio: unknown[]; message: string } | { ok: false; error: string }

// The song file name to write the example to: "song.js" unless the folder already has a different one.
export function exampleFileName(existing: (name: string) => string | null, content: string): string {
  for (let n = 1; n < 50; n++) {
    const name = n === 1 ? 'song.js' : n === 2 ? 'song-example.js' : `song-example-${n - 1}.js`
    const have = existing(name)
    if (have === null || have === content) return name
  }
  return `song-example-${Date.now()}.js`
}

export function addExampleSong(audio: unknown, file: string): SongChangeResult {
  const list: unknown[] = Array.isArray(audio) ? audio.slice() : []
  if (list.some((c) => isObj(c) && c.song !== undefined && c.song !== null && c.song !== '')) return { ok: false, error: 'This motion already has a song. Ask Motion AI to change it.' }
  // The video's music when it is a plain style: the song plays on it, the style stays as the fallback.
  const { clips } = parseAudioClips(list)
  const music = clips.find((c) => c.kind === 'music' && c.preset && !c.src && !c.sound && !c.score)
  if (music) {
    const i = list.findIndex((c) => isObj(c) && c.id === music.id)
    if (i >= 0) {
      list[i] = { ...(list[i] as Raw), song: file }
      return { ok: true, audio: list, message: `The example song now plays as the music (from ${file}).` }
    }
  }
  const ids = new Set(list.map((c) => (isObj(c) && typeof c.id === 'string' ? c.id : '')))
  let id = SONG_EXAMPLE_CLIP.id
  for (let n = 2; ids.has(id); n++) id = `${SONG_EXAMPLE_CLIP.id}-${n}`
  list.push({ ...SONG_EXAMPLE_CLIP, id, song: file })
  const other = clips.some((c) => c.kind === 'music')
  return { ok: true, audio: list, message: other ? `The example song was added (from ${file}); it plays beside the video’s other music.` : `The example song was added (from ${file}).` }
}

export function setSongTake(audio: unknown, id: string, take: unknown): SongChangeResult {
  const list: unknown[] = Array.isArray(audio) ? audio.slice() : []
  const i = list.findIndex((c) => isObj(c) && c.id === id && c.song !== undefined && c.song !== null && c.song !== '')
  if (i < 0) return { ok: false, error: 'That song isn’t in motion.json any more.' }
  const clip = { ...(list[i] as Raw) }
  if (take === null || take === undefined || (Array.isArray(take) && take.length === 0)) {
    if (!('take' in clip)) return { ok: false, error: 'There is no take to clear.' }
    delete clip.take
    list[i] = clip
    return { ok: true, audio: list, message: 'The take was cleared: the song plays as written.' }
  }
  const problems: string[] = []
  const t: SongTakeEvent[] | undefined = parseTake(take, null, 'The take', problems)
  if (problems.length || !t) return { ok: false, error: problems[0] ?? 'The take couldn’t be read.' }
  clip.take = t
  list[i] = clip
  return { ok: true, audio: list, message: `Take saved: ${t.length} move${t.length === 1 ? '' : 's'}. The preview and every export play it.` }
}
