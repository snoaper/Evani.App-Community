// Live Studio's music player (src/renderer/src/liveMusicEngine.ts): the tap on its mix. On the audio
// thread it gathers the music (stereo, the context's 48 kHz) into blocks of 2048 frames and posts each
// with its loudness, so the stream gets every block even while the window's own thread is busy.
class EvaniMusicTap extends AudioWorkletProcessor {
  constructor() {
    super()
    this.size = 2048
    this.buf = new Float32Array(this.size * 2)
    this.n = 0
    this.sq = 0
  }
  process(inputs) {
    const inp = inputs[0] || []
    const l = inp[0]
    const r = inp[1] || inp[0]
    const frames = l ? l.length : 128
    for (let i = 0; i < frames; i++) {
      const a = l ? l[i] : 0
      const b = r ? r[i] : 0
      this.buf[this.n * 2] = a
      this.buf[this.n * 2 + 1] = b
      this.sq += a * a + b * b
      this.n++
      if (this.n === this.size) {
        const out = this.buf
        this.port.postMessage({ pcm: out, rms: Math.sqrt(this.sq / (this.size * 2)) }, [out.buffer])
        this.buf = new Float32Array(this.size * 2)
        this.n = 0
        this.sq = 0
      }
    }
    return true
  }
}
registerProcessor('evani-music-tap', EvaniMusicTap)
