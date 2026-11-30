/*
  Two ways to listen and speak.

  CloudVoice   The microphone is recorded in the page; a simple voice detector
               notices when the caller starts and stops talking, and the clip
               is sent to the server, which asks Sarvam for the words. Replies
               are Sarvam audio. Works the same in every modern browser.

  BrowserVoice The browser's own speech recognition and voices (Chrome, Edge).
               Used when Sarvam is not switched on.

  Both expose level() (0..1) so the orb can move with the voice.
*/

const TARGET_RATE = 16000;

/* ---------- WAV encoding ---------- */

function downsample(samples, fromRate) {
  if (fromRate === TARGET_RATE) return samples;
  const ratio = fromRate / TARGET_RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

function encodeWav(samples) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (offset, s) => [...s].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/* ---------- Sarvam (cloud) voice ---------- */

export class CloudVoice {
  constructor() {
    this.kind = 'cloud';
    this.micLevel = 0;
    this.recording = null;
    this.playing = null;
  }

  /** Set up audio playback. Must run inside a click, so the browser allows sound. */
  async initPlayback() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await this.ctx.resume();
    this.audio = new Audio();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.ctx.createMediaElementSource(this.audio).connect(this.analyser).connect(this.ctx.destination);
    this.wave = new Uint8Array(this.analyser.fftSize);
  }

  /** Ask for the microphone. Throws if it is blocked or missing. */
  async initMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no microphone API');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    await this.ctx.audioWorklet.addModule('capture-worklet.js');
    const source = this.ctx.createMediaStreamSource(this.stream);
    this.capture = new AudioWorkletNode(this.ctx, 'capture');
    const mute = this.ctx.createGain();
    mute.gain.value = 0; // keeps the node running without echoing the microphone
    source.connect(this.capture).connect(mute).connect(this.ctx.destination);
    this.capture.port.onmessage = (event) => this.onBlock(event.data);
  }

  level() {
    if (this.playing) {
      this.analyser.getByteTimeDomainData(this.wave);
      let sum = 0;
      for (const v of this.wave) sum += ((v - 128) / 128) ** 2;
      return Math.min(1, Math.sqrt(sum / this.wave.length) * 4);
    }
    return Math.min(1, this.micLevel * 6);
  }

  /** Play a reply. Resolves when it ends or is skipped; rejects if it cannot load. */
  /** Fetch a reply's audio. Start this early so it is ready when needed. */
  static async load(url) {
    const res = await fetch(url);
    if (!res.ok) {
      let info = {};
      try {
        info = await res.json();
      } catch {
        /* not JSON */
      }
      throw Object.assign(new Error(`voice ${res.status}`), { status: res.status, code: info.code, reason: info.reason });
    }
    return res.blob();
  }

  /** Play audio (a URL, a Blob or a promise of one). Resolves when it ends or is skipped. */
  async play(source) {
    this.stopPlayback();
    const blob = typeof source === 'string' ? await CloudVoice.load(source) : await source;
    const src = URL.createObjectURL(blob);
    await this.ctx.resume();
    return new Promise((resolve, reject) => {
      const token = {};
      const cleanup = () => {
        this.audio.onended = this.audio.onerror = null;
        URL.revokeObjectURL(src);
        if (this.playing && this.playing.token === token) this.playing = null;
      };
      const finish = () => {
        cleanup();
        resolve();
      };
      const fail = (err) => {
        cleanup();
        reject(err);
      };
      this.playing = { token, finish };
      this.audio.onended = finish;
      this.audio.onerror = () => fail(new Error('voice could not play'));
      this.audio.src = src;
      this.audio.play().catch(fail);
    });
  }

  stopPlayback() {
    const current = this.playing;
    if (!current) return;
    this.playing = null;
    this.audio.pause();
    current.finish();
  }

  /**
   * Wait for the caller to speak, record until they pause, and return a WAV
   * clip. Resolves { wav: null } if they say nothing.
   */
  record({ onSpeech, onNoise, maxMs = 25000, silenceMs = 1100, quietMs = 10000 } = {}) {
    this.cancelRecord();
    return new Promise((resolve) => {
      this.recording = {
        resolve,
        onSpeech,
        onNoise,
        blocks: [],
        preroll: [],
        floor: null,
        speaking: false,
        loudRun: 0,
        quietFor: 0,
        heardFor: 0,
        voicedMs: 0,
        elapsed: 0,
        maxMs,
        silenceMs,
        quietMs,
      };
    });
  }

  cancelRecord() {
    if (!this.recording) return;
    const { resolve } = this.recording;
    this.recording = null;
    resolve({ cancelled: true });
  }

  onBlock(block) {
    let sum = 0;
    for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
    const rms = Math.sqrt(sum / block.length);
    this.micLevel = this.micLevel * 0.6 + rms * 0.4;

    const r = this.recording;
    if (!r) return;
    const ms = (block.length / this.ctx.sampleRate) * 1000;
    r.elapsed += ms;

    // Learn the room's background noise, then listen for something clearly louder.
    // The first 0.7 s is ignored: on speakers it can hold the echo of our own reply.
    if (r.floor === null) r.floor = Math.min(rms, 0.004);
    if (r.elapsed < 700) {
      r.floor = Math.min(r.floor, rms);
      return;
    }
    if (!r.speaking) r.floor = Math.min(r.floor * 1.02 + 0.0002, Math.max(r.floor * 0.95, rms));
    const threshold = Math.max(0.02, r.floor * 3.5);

    if (!r.speaking) {
      r.preroll.push(block);
      if (r.preroll.length > 8) r.preroll.shift();
      r.loudRun = rms > threshold ? r.loudRun + 1 : 0;
      if (r.loudRun >= 5) {
        // About 0.2 s of steady sound: someone is speaking.
        r.speaking = true;
        r.blocks.push(...r.preroll);
        r.voicedMs = r.loudRun * ms;
        r.onSpeech && r.onSpeech();
      } else if (r.elapsed > r.quietMs) {
        return this.finish(null);
      }
      return;
    }

    r.blocks.push(block);
    r.heardFor += ms;
    if (rms >= threshold * 0.8) {
      r.voicedMs += ms;
      r.quietFor = 0;
    } else {
      r.quietFor += ms;
    }
    if (r.quietFor >= r.silenceMs || r.heardFor >= r.maxMs) {
      if (r.voicedMs < 450) return this.resetToWaiting(); // a cough, a click, a door: not speech
      this.finish(r.blocks);
    }
  }

  /** A short burst was not speech: forget it and keep waiting, without sending anything. */
  resetToWaiting() {
    const r = this.recording;
    Object.assign(r, { blocks: [], preroll: [], speaking: false, loudRun: 0, quietFor: 0, heardFor: 0, voicedMs: 0 });
    r.onNoise && r.onNoise();
  }

  /** The caller tapped to say they are done: send what we have now. */
  finishNow() {
    const r = this.recording;
    if (!r || !r.speaking) return false;
    if (r.voicedMs < 300) return false;
    this.finish(r.blocks);
    return true;
  }

  finish(blocks) {
    const r = this.recording;
    this.recording = null;
    if (!blocks || !blocks.length) return r.resolve({ wav: null });
    const length = blocks.reduce((n, b) => n + b.length, 0);
    const all = new Float32Array(length);
    let offset = 0;
    for (const b of blocks) {
      all.set(b, offset);
      offset += b.length;
    }
    r.resolve({ wav: encodeWav(downsample(all, this.ctx.sampleRate)) });
  }

  stop() {
    this.cancelRecord();
    this.stopPlayback();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close();
  }
}

/* ---------- the browser's own voice ---------- */

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;

export const browserCanListen = Boolean(Recognition);

export class BrowserVoice {
  constructor() {
    this.kind = 'browser';
    this.speaking = false;
    this.hearing = false;
    if (synth) synth.getVoices();
  }

  async start() {
    if (synth) {
      synth.cancel();
      const unlock = new SpeechSynthesisUtterance(' ');
      unlock.volume = 0;
      synth.speak(unlock);
    }
  }

  level() {
    const t = performance.now() / 1000;
    if (this.speaking) return 0.45 + 0.25 * Math.sin(t * 9) * Math.sin(t * 3.1);
    if (this.hearing) return 0.35 + 0.2 * Math.sin(t * 7);
    return 0;
  }

  voiceFor(locale) {
    const voices = synth ? synth.getVoices() : [];
    if (!voices.length) return { voice: null, known: false };
    const tag = (v) => v.lang.replace('_', '-').toLowerCase();
    const want = locale.toLowerCase();
    const base = want.split('-')[0];
    const voice = voices.find((v) => tag(v) === want) || voices.find((v) => tag(v).split('-')[0] === base) || null;
    return { voice, known: true };
  }

  /** Speak a reply. Returns false if the device has no voice for the language. */
  async speak(text, locale, isCurrent) {
    if (!synth || !text) return false;
    const { voice, known } = this.voiceFor(locale);
    if (known && !voice) return false;
    this.speaking = true;
    // Some voices stop after ~15 s of continuous speech, so speak sentence by sentence.
    const sentences = text.match(/[^.?!।]+[.?!।]*/g) || [text];
    for (const sentence of sentences) {
      if (!isCurrent()) break;
      const clean = sentence.trim();
      if (!clean) continue;
      await new Promise((resolve) => {
        const u = new SpeechSynthesisUtterance(clean);
        u.lang = locale;
        if (voice) u.voice = voice;
        const timer = setTimeout(resolve, 4000 + clean.length * 140);
        u.onend = u.onerror = () => {
          clearTimeout(timer);
          resolve();
        };
        synth.resume();
        synth.speak(u);
      });
    }
    this.speaking = false;
    return true;
  }

  stopPlayback() {
    if (synth) synth.cancel();
    this.speaking = false;
  }

  /** Listen once. Resolves { text } or { error }. */
  listen(locale, { onInterim, onSpeech } = {}) {
    this.cancelRecord();
    return new Promise((resolve) => {
      const rec = new Recognition();
      this.rec = rec;
      rec.lang = locale;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      let finalText = '';
      let error = null;
      this.hearing = true;
      rec.onresult = (event) => {
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const r = event.results[i];
          if (r.isFinal) finalText += r[0].transcript;
          else interim += r[0].transcript;
        }
        onSpeech && onSpeech();
        onInterim && onInterim(`${finalText} ${interim}`.trim());
      };
      rec.onerror = (event) => {
        if (['not-allowed', 'service-not-allowed', 'audio-capture', 'network', 'language-not-supported'].includes(event.error)) {
          error = event.error;
        }
      };
      rec.onend = () => {
        this.hearing = false;
        if (this.rec !== rec) return resolve({ cancelled: true });
        this.rec = null;
        resolve(error ? { error } : { text: finalText.trim() });
      };
      try {
        rec.start();
      } catch {
        this.hearing = false;
        this.rec = null;
        resolve({ error: 'start-failed' });
      }
    });
  }

  cancelRecord() {
    const rec = this.rec;
    this.rec = null;
    this.hearing = false;
    if (rec) {
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
  }

  stop() {
    this.cancelRecord();
    this.stopPlayback();
  }
}
