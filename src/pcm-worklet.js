// Collects microphone/tab audio into 50 ms blocks of 16-bit PCM for Deepgram.
// Raw PCM reaches the speech service faster than a compressed container (webm/opus),
// which buffers before it can be decoded.
class PcmSender extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(800); // 50 ms at 16 kHz (smaller blocks reach Deepgram sooner)
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) {
        const out = new Int16Array(this.n);
        for (let k = 0; k < this.n; k++) {
          const v = Math.max(-1, Math.min(1, this.buf[k]));
          out[k] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
        this.port.postMessage(out.buffer, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-sender', PcmSender);
