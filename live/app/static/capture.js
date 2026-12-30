// マイクの音を 16kHz・16bit にして 40ms ずつ送り出す
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.sum = 0; this.n = 0; this.next = this.step; this.t = 0;
    this.out = new Int16Array(640); this.k = 0;
  }
  process(inputs) {
    const ch = inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i]; this.n++; this.t++;
      if (this.t < this.next) continue;
      const v = Math.max(-1, Math.min(1, this.sum / this.n));
      this.out[this.k++] = v * 32767;
      this.sum = 0; this.n = 0; this.next += this.step;
      if (this.k === 640) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(640); this.k = 0;
      }
    }
    return true;
  }
}
registerProcessor('capture', Capture);
