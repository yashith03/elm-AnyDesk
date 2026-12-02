/**
 * Stereo bounded ring-buffer AudioWorkletProcessor for Windows WASAPI Loopback.
 * Runs on the dedicated WebAudio rendering thread to eliminate main-thread
 * AudioBufferSourceNode scheduling crackles and bound clock drift cleanly.
 */
class WasapiStereoRingProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const sr = opts.sampleRate || sampleRate || 48000;
    const targetBufferMs = opts.targetBufferMs || 50;
    const maxBufferMs = opts.maxBufferMs || 120;
    const capacityMs = Math.max(maxBufferMs * 2, opts.capacityMs || 480);

    this.sampleRate = sr;
    this.capacityFrames = Math.max(512, Math.floor((sr * capacityMs) / 1000));
    this.targetFrames = Math.max(128, Math.floor((sr * targetBufferMs) / 1000));
    this.maxFrames = Math.max(
      this.targetFrames + 256,
      Math.floor((sr * maxBufferMs) / 1000)
    );

    this.left = new Float32Array(this.capacityFrames);
    this.right = new Float32Array(this.capacityFrames);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.availableFrames = 0;
    this.primed = false;
    this.underruns = 0;
    this.overruns = 0;
    this.droppedDriftFrames = 0;
    this.lastOutL = 0;
    this.lastOutR = 0;
    this.processCallsSinceReport = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'pcm' || !msg.samples) return;
      const samples =
        msg.samples instanceof Float32Array
          ? msg.samples
          : new Float32Array(msg.samples);
      const ch = msg.channels >= 2 ? 2 : 1;
      const frameCount = Math.floor(samples.length / ch);
      if (frameCount <= 0) return;

      if (this.availableFrames + frameCount > this.capacityFrames) {
        const overflow = this.availableFrames + frameCount - this.capacityFrames;
        this.readIdx = (this.readIdx + overflow) % this.capacityFrames;
        this.availableFrames = Math.max(0, this.availableFrames - overflow);
        this.overruns += 1;
      }

      for (let i = 0; i < frameCount; i++) {
        const l = ch === 2 ? samples[i * 2] : samples[i];
        const r = ch === 2 ? samples[i * 2 + 1] : samples[i];
        this.left[this.writeIdx] = l;
        this.right[this.writeIdx] = r;
        this.writeIdx = (this.writeIdx + 1) % this.capacityFrames;
      }
      this.availableFrames += frameCount;

      if (this.availableFrames > this.maxFrames) {
        const excess = this.availableFrames - this.targetFrames;
        this.readIdx = (this.readIdx + excess) % this.capacityFrames;
        this.availableFrames -= excess;
        this.droppedDriftFrames += excess;
      }

      if (!this.primed && this.availableFrames >= this.targetFrames) {
        this.primed = true;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    if (!this.primed || this.availableFrames < frames) {
      if (this.primed && this.availableFrames < frames) {
        this.underruns += 1;
        this.primed = false;
      }
      let l = this.lastOutL;
      let r = this.lastOutR;
      for (let i = 0; i < frames; i++) {
        l *= 0.92;
        r *= 0.92;
        const valL = Math.abs(l) < 1e-6 ? 0 : l;
        const valR = Math.abs(r) < 1e-6 ? 0 : r;
        outL[i] = valL;
        if (outR) outR[i] = valR;
      }
      this.lastOutL = outL[frames - 1] || 0;
      this.lastOutR = outR ? outR[frames - 1] || 0 : this.lastOutL;
    } else {
      for (let i = 0; i < frames; i++) {
        const valL = this.left[this.readIdx];
        const valR = this.right[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacityFrames;
        outL[i] = valL;
        if (outR) outR[i] = valR;
      }
      this.availableFrames -= frames;
      this.lastOutL = outL[frames - 1] || 0;
      this.lastOutR = outR ? outR[frames - 1] || 0 : this.lastOutL;
    }

    this.processCallsSinceReport += 1;
    // Report telemetry roughly every ~500ms (187 blocks of 128 frames at 48kHz)
    if (this.processCallsSinceReport >= 187) {
      this.processCallsSinceReport = 0;
      this.port.postMessage({
        type: 'stats',
        bufferMs:
          Math.round((this.availableFrames / this.sampleRate) * 10000) / 10,
        bufferedFrames: this.availableFrames,
        underruns: this.underruns,
        overruns: this.overruns,
        droppedDriftFrames: this.droppedDriftFrames,
      });
    }

    return true;
  }
}

registerProcessor('wasapi-stereo-ring-processor', WasapiStereoRingProcessor);
