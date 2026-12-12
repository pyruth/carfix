/*
  CarFix voice: the microphone's audio thread (an AudioWorklet).

  voice-client.js loads it with audioWorklet.addModule('voice-worklet.js') and makes
  an AudioWorkletNode called 'carfix-mic'. It turns the microphone, at whatever rate
  the device runs (usually 48 kHz), into 16 kHz mono PCM16 and posts:

    { type: 'frame', pcm: Int16Array, at }   every frameMs (60 ms: 960 samples).
                                            `at` is the first sample's number since
                                            capture started (at / 16 = ms).
    { type: 'level', rms }                  every levelMs (20 ms): loudness, 0..1,
                                            for the level meter and interruptions

  Post { type: 'stop' } to end it.

  The maths (the resampler and the framer) also loads under Node, for tests:
  require('../public/voice-worklet.js').
*/

/**
 * A streaming resampler from `fromRate` to `toRate`. Going down, each output sample
 * is the average of the input samples it covers (a simple low-pass, so 48 kHz
 * hiss does not fold into the voice band); going up, it interpolates. Blocks can be
 * any length; the result is the same as resampling the whole stream at once.
 */
function createResampler(fromRate, toRate) {
  const ratio = fromRate / toRate;
  let carry = new Float32Array(0); // input not used yet
  let carryStart = 0; // the stream index of carry[0]
  let produced = 0; // output samples made so far

  function push(block) {
    if (ratio === 1) return Float32Array.from(block);
    const all = new Float32Array(carry.length + block.length);
    all.set(carry, 0);
    all.set(block, carry.length);
    const total = carryStart + all.length;
    const out = [];
    if (ratio > 1) {
      for (;;) {
        const start = Math.floor(produced * ratio);
        const end = Math.floor((produced + 1) * ratio);
        if (end > total) break;
        let sum = 0;
        for (let j = start; j < end; j++) sum += all[j - carryStart];
        out.push(sum / (end - start));
        produced += 1;
      }
    } else {
      for (;;) {
        const pos = produced * ratio;
        const i = Math.floor(pos);
        if (i + 1 >= total) break;
        const a = all[i - carryStart];
        const b = all[i + 1 - carryStart];
        out.push(a + (b - a) * (pos - i));
        produced += 1;
      }
    }
    const keepFrom = Math.floor(produced * ratio);
    carry = all.slice(Math.max(0, keepFrom - carryStart));
    carryStart = Math.max(carryStart, keepFrom);
    return Float32Array.from(out);
  }

  return { push, ratio };
}

/** -1..1 floats to signed 16-bit. */
function floatTo16(x) {
  const v = Math.round((x < -1 ? -1 : x > 1 ? 1 : x) * 32767);
  return v < -32768 ? -32768 : v;
}

/**
 * Resample, then cut into frames and measure loudness. `post(msg, transfer)` gets the
 * messages described at the top.
 */
function createMicFramer({ inRate, outRate = 16000, frameMs = 60, levelMs = 20, post }) {
  const resampler = createResampler(inRate, outRate);
  const frameSamples = Math.max(1, Math.round((outRate * frameMs) / 1000));
  const levelSamples = Math.max(1, Math.round((outRate * levelMs) / 1000));
  let frame = new Int16Array(frameSamples);
  let filled = 0;
  let at = 0;
  let sum = 0;
  let count = 0;

  function push(block) {
    const out = resampler.push(block);
    for (let i = 0; i < out.length; i++) {
      const x = out[i];
      sum += x * x;
      count += 1;
      if (count === levelSamples) {
        post({ type: 'level', rms: Math.sqrt(sum / count) });
        sum = 0;
        count = 0;
      }
      frame[filled++] = floatTo16(x);
      if (filled === frameSamples) {
        post({ type: 'frame', pcm: frame, at }, [frame.buffer]);
        at += frameSamples;
        frame = new Int16Array(frameSamples);
        filled = 0;
      }
    }
  }

  return { push, frameSamples, levelSamples };
}

if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
  class CarfixMicProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const o = (options && options.processorOptions) || {};
      this.stopped = false;
      this.framer = createMicFramer({
        inRate: sampleRate, // the AudioWorkletGlobalScope's rate
        outRate: o.outRate || 16000,
        frameMs: o.frameMs || 60,
        levelMs: o.levelMs || 20,
        post: (msg, transfer) => this.port.postMessage(msg, transfer || []),
      });
      this.port.onmessage = (event) => {
        if (event.data && event.data.type === 'stop') this.stopped = true;
      };
    }

    process(inputs) {
      if (this.stopped) return false;
      const channel = inputs[0] && inputs[0][0];
      if (channel && channel.length) this.framer.push(channel);
      return true;
    }
  }
  registerProcessor('carfix-mic', CarfixMicProcessor);
}

if (typeof module === 'object' && module && module.exports) {
  module.exports = { createResampler, createMicFramer, floatTo16 };
}
