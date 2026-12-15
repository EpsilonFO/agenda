// Environ 80 ms de PCM mono par message. La sortie reste silencieuse.
class VoxtralPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new DataView(new ArrayBuffer(Math.round(sampleRate * 0.08) * 2));
    this.offset = 0;
    this.stopped = false;
    this.port.onmessage = () => {
      this.stopped = true;
      this.flush();
      this.port.postMessage(null);
    };
  }

  flush() {
    if (this.offset) {
      const chunk = this.buffer.buffer.slice(0, this.offset);
      this.port.postMessage(chunk, [chunk]);
      this.offset = 0;
    }
  }

  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const value = Math.max(-1, Math.min(1, channel[i]));
      this.buffer.setInt16(this.offset, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      this.offset += 2;
      if (this.offset === this.buffer.byteLength) this.flush();
    }
    return true;
  }
}
registerProcessor("voxtral-pcm", VoxtralPCM);
