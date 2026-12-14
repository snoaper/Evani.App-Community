// Evani.motion Audio's example song, written with the kit's builder exactly as the Motion AI would
// write song.js: two decks of a 124 bpm house track (drums, acid bass, electric-piano chords on deck
// A; a second groove, a saw lead and a warm pad on deck B) with a resonant filter sweep, an
// equal-power crossfade, a scratch, a stutter and a vinyl brake. The Music editor's "Add the example
// song" writes it into a motion folder; the tests and the export check play it.
// Pure text: no DOM, no Node.

export const SONG_EXAMPLE_FILE = 'song.js'

export const SONG_EXAMPLE_JS = `// "Night drive": an example Evani.motion Audio song (16 bars at 124 bpm, about 31 seconds).
import { Song } from '/kit/song.js'

const song = new Song({ bpm: 124, bars: 16, swing: 0.06, seed: 11, loop: false, title: 'Night drive', reason: 'An upbeat house groove that shows the decks: a filter sweep, a crossfade, a scratch, a stutter and a brake.' })

// Deck A: the groove
const drums = song.track('drums', 'drums', { kit: '909', deck: 'A' })
drums.steps('kick', 'x...x...x...x...')
drums.steps('clap', '....x.......x...')
drums.steps('hat', '..x...x...x...x.')
drums.steps('shaker', 'o.o.o.o.o.o.o.o.', { times: 8 })
drums.steps('openhat', '..............x.', { every: '2m' })

const bass = song.track('bass', 'acid', { deck: 'A', gain: 0.9, duck: { by: 'drums:kick', depth: 0.5, release: '8n' } })
bass.mini('A1 ~ A1 A2 ~ A1 <C2 G1> E2')

const keys = song.track('keys', 'epiano', { deck: 'A', gain: 0.85, send: { reverb: 0.3 } })
keys.chords(['Am7', 'Fmaj7', 'Cmaj7', 'G'], { every: '1m', octave: 3, velocity: 0.6 })

// Deck B: the lift (crossfaded in over bars 9 and 10)
const drums2 = song.track('drums2', 'drums', { kit: 'house', deck: 'B' })
drums2.steps('kick', 'x...x...x...x...')
drums2.steps('snare', '....x.......x...')
drums2.mini('[~ hh]*4')
drums2.steps('crash', 'x...............', { at: '8:0:0', times: 1 })

const sub = song.track('sub', 'sub', { deck: 'B', duck: { by: 'drums2:kick', depth: 0.6, release: '8n' } })
sub.mini('A1 ~ ~ A1 ~ ~ <F1 C2> ~')

const pad = song.track('pad', 'pad-warm', { deck: 'B', gain: 0.75, send: { reverb: 0.5 } })
pad.chords(['Am', 'F', 'C', 'G'], { every: '1m', octave: 4, velocity: 0.55 })

const lead = song.track('lead', 'lead-saw', { deck: 'B', gain: 0.8, send: { delay: 0.35, reverb: 0.2 } })
lead.mini('<[E5 ~ D5 C5] [A4 ~ ~ C5] [G4 ~ E5 ~] [D5 C5 B4 G4]>', { at: '8:0:0' })

// The DJ moves
song.crossfade('8:0:0', '10:0:0', 'B')
song.filterSweep('deckA', '5:0:0', '8:0:0', { from: 0, to: 0.75, res: 0.7 })
song.scratch('3:3:0', { beats: 1, deck: 'A', slice: '8n', rate: 2 })
song.stutter('11:3:0', { beats: 1, slice: '16n', deck: 'B' })
song.brake('15:2:0', { beats: 2, deck: 'B' })
song.master({ reverb: { size: 0.6, wet: 0.25 }, delay: { time: '8n.', feedback: 0.4, wet: 0.22 } })

export default song
`

// The motion.json clip that plays it.
export const SONG_EXAMPLE_CLIP = { id: 'song', kind: 'music', song: SONG_EXAMPLE_FILE, at: 0, gain: 1 }
