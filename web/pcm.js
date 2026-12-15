class MonoPCM extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Int16Array(1600)
    this.index = 0
    this.port.onmessage = () => {
      if (this.index) this.port.postMessage(this.buffer.slice(0, this.index).buffer)
      this.port.postMessage(null)
      this.index = 0
    }
  }
  process(inputs) {
    const samples = inputs[0]?.[0]
    if (samples)
      for (const sample of samples) {
        this.buffer[this.index++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)))
        if (this.index === this.buffer.length) {
          this.port.postMessage(this.buffer.buffer, [this.buffer.buffer])
          this.buffer = new Int16Array(1600)
          this.index = 0
        }
      }
    return true
  }
}
registerProcessor('mono-pcm', MonoPCM)
