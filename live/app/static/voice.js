// 音声のやり取り。マイクの音を送り続け、届いた声をすぐに流す。
export class Voice {
  constructor(on) { this.on = on; this.playing = new Set(); this.playEnd = 0; this.level = 0; }

  // ボタンを押した時に呼ぶ(iPhone は、押した時でないと音を出せない)
  async openMic() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await this.ctx.resume();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    await this.ctx.audioWorklet.addModule('/static/capture.js');
    this.node = new AudioWorkletNode(this.ctx, 'capture', { numberOfOutputs: 0 });
    this.ctx.createMediaStreamSource(this.stream).connect(this.node);
    this.node.port.onmessage = (e) => {
      const a = new Int16Array(e.data);
      let s = 0;
      for (const v of a) s += v * v;
      this.level = Math.sqrt(s / a.length) / 32768;
      if (this.live && this.ws.readyState === 1) this.ws.send(e.data);
    };
  }

  connect(hello) {
    this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => this.ws.send(JSON.stringify(hello));
    this.ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return this.play(e.data);
      const m = JSON.parse(e.data);
      if (m.type === 'started') this.live = true;
      if (m.type === 'interrupted') this.silence();
      if (m.type === 'evaluating') this.live = false;
      this.on(m);
    };
    this.ws.onclose = () => { this.live = false; this.on({ type: 'closed' }); };
    if ('wakeLock' in navigator) navigator.wakeLock.request('screen').then((l) => { this.lock = l; }, () => {});
  }

  play(buf) {
    const a = new Int16Array(buf), b = this.ctx.createBuffer(1, a.length, 24000), d = b.getChannelData(0);
    for (let i = 0; i < a.length; i++) d[i] = a[i] / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = b; src.connect(this.ctx.destination);
    const at = Math.max(this.ctx.currentTime + 0.06, this.playEnd);
    src.start(at); this.playEnd = at + b.duration;
    this.playing.add(src); src.onended = () => this.playing.delete(src);
  }

  silence() { this.playing.forEach((s) => s.stop()); this.playing.clear(); this.playEnd = 0; }
  get speaking() { return !!this.ctx && this.playEnd > this.ctx.currentTime; }
  stop() { this.silence(); this.live = false; if (this.ws && this.ws.readyState === 1) this.ws.send('stop'); }
  closeMic() { if (this.stream) this.stream.getTracks().forEach((t) => t.stop()); if (this.lock) this.lock.release().catch(() => {}); }
}
