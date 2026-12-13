'use strict';

/**
 * Ears with fallbacks: one createEars made from several providers, tried in order.
 *
 *   const createEars = createEarsChain([
 *     { name: 'google', create: require('./ears-google').createEars, readyTimeoutMs: 3000 },
 *     { name: 'sarvam', create: require('./ears-sarvam').createEars, marksSarvamCredit: true },
 *   ], { onProvider(name, info), log });
 *   createEars(opts) -> { push(pcm16Buffer, meta), close() } | null   (opts as ears-sarvam.js)
 *
 * Per call: the first provider whose create() gives ears is started. When it reports a
 * fatal error, or, for a provider with readyTimeoutMs, has not called opts.onReady()
 * within that time, it is closed and the next one is opened for the rest of the call.
 * The last replayMs (1 s) of audio pushed is sent to the new provider first, so the
 * words said while the switch happened are heard. A provider that was hearing speech
 * gets its speechEnd sent on its behalf. Non-fatal errors are passed on as they are.
 *
 * The session hears a fatal error only when the last provider fails (then it moves the
 * call to the browser's own recognition, as before). err.creditUsedUp marks the day's
 * Sarvam credit used up in session.js, so it is passed on only from a provider with
 * marksSarvamCredit; for another provider it becomes err.providerCreditUsedUp.
 *
 * onProvider(name, { from, reason }) runs when a provider starts, the first one too; both
 * the chain's own option and opts.onProvider (from the session, later) are called.
 *
 *   earsFromConfig()   the createEars for server/index.js from CARFIX_STT, or undefined to keep
 *                      session.js's default (Sarvam only), which is what happens with no
 *                      GEMINI_API_KEY, with CARFIX_STT=sarvam, and under `node --test` unless
 *                      CARFIX_STT is set (so the test suite never calls Google with a real key).
 */

const config = require('../config');

const BYTES_PER_MS = 32;
const DEFAULTS = { replayMs: 1000, readyTimeoutMs: 3000 };

function createEarsChain(providers, chainOpts = {}) {
  const list = (providers || [])
    .map((p, i) => (typeof p === 'function' ? { name: p.providerName || `ears${i + 1}`, create: p } : p))
    .filter((p) => p && typeof p.create === 'function');
  const log = chainOpts.log || console;
  const replayBytes = Math.round((chainOpts.replayMs ?? DEFAULTS.replayMs) * BYTES_PER_MS) & ~1;

  return function createEars(opts = {}) {
    let idx = -1;
    let current = null; // { name, ears, gen }
    let gen = 0;
    let closed = false;
    let speaking = false;
    let readyTimer = null;
    let lastError = null;
    let ring = [];
    let ringBytes = 0;

    const safe = (name, fn) => (...args) => {
      if (closed || typeof fn !== 'function') return;
      try {
        fn(...args);
      } catch (err) {
        log.warn(`[ears-chain] the ${name} callback failed: ${err.message}`);
      }
    };
    const out = {
      partial: safe('onPartial', opts.onPartial),
      final: safe('onFinal', opts.onFinal),
      speechStart: safe('onSpeechStart', opts.onSpeechStart),
      speechEnd: safe('onSpeechEnd', opts.onSpeechEnd),
      error: safe('onError', opts.onError),
    };
    const announce = (name, info) => {
      for (const fn of [chainOpts.onProvider, opts.onProvider]) {
        if (typeof fn !== 'function') continue;
        try {
          fn(name, info);
        } catch (err) {
          log.warn(`[ears-chain] onProvider failed: ${err.message}`);
        }
      }
    };

    function remember(buf) {
      if (!replayBytes) return;
      ring.push(buf);
      ringBytes += buf.length;
      while (ringBytes - ring[0].length >= replayBytes) ringBytes -= ring.shift().length;
    }

    function replayAudio() {
      if (!ringBytes) return null;
      const all = Buffer.concat(ring);
      return all.length > replayBytes ? all.subarray(all.length - replayBytes) : all;
    }

    function start(reason) {
      const from = current ? current.name : null;
      for (idx += 1; idx < list.length; idx += 1) {
        const p = list[idx];
        const myGen = ++gen;
        const mine = (fn) => (...args) => {
          if (myGen === gen && !closed) fn(...args);
        };
        let ears = null;
        try {
          ears = p.create({
            ...opts,
            onProvider: undefined,
            onPartial: mine((x) => out.partial(x)),
            onFinal: mine((x) => out.final(x)),
            onSpeechStart: mine(() => {
              speaking = true;
              out.speechStart();
            }),
            onSpeechEnd: mine(() => {
              speaking = false;
              out.speechEnd();
            }),
            onError: mine((err) => onProviderError(p, err)),
            onReady: mine(() => {
              clearTimeout(readyTimer);
              readyTimer = null;
              if (typeof opts.onReady === 'function') safe('onReady', opts.onReady)();
            }),
          });
        } catch (err) {
          log.warn(`[ears-chain] ${p.name} did not start: ${err.message}`);
          lastError = err;
          ears = null;
        }
        if (myGen !== gen || closed) return true; // it failed while starting and a later one took over
        if (!ears) continue;
        current = { name: p.name, ears, gen: myGen, p };
        if (from || reason) log.warn(`[ears-chain] speech to text: ${from || '-'} -> ${p.name} (${reason})`);
        else log.info(`[ears-chain] speech to text: ${p.name}`);
        announce(p.name, { from, reason: reason || 'start' });
        if (p.readyTimeoutMs) {
          readyTimer = setTimeout(() => {
            readyTimer = null;
            if (myGen === gen && !closed) next(p, Object.assign(new Error(`${p.name} did not connect within ${p.readyTimeoutMs} ms`), { code: 'connect_timeout', fatal: true }));
          }, p.readyTimeoutMs);
          if (typeof readyTimer.unref === 'function') readyTimer.unref();
        }
        const replay = from ? replayAudio() : null;
        if (replay) {
          try {
            ears.push(replay, { replay: true });
          } catch (err) {
            log.warn(`[ears-chain] replay to ${p.name} failed: ${err.message}`);
          }
        }
        return true;
      }
      current = null;
      return false;
    }

    function onProviderError(p, err) {
      if (!err || !err.fatal) return out.error(err);
      return next(p, err);
    }

    /** Provider p is gone: open the next one, or tell the session. */
    function next(p, err) {
      clearTimeout(readyTimer);
      readyTimer = null;
      lastError = err;
      const old = current;
      gen += 1; // nothing more from the old provider
      if (old) {
        try {
          old.ears.close();
        } catch (e) {
          log.warn(`[ears-chain] closing ${old.name} failed: ${e.message}`);
        }
      }
      if (speaking) {
        speaking = false;
        out.speechEnd();
      }
      const reason = `${err.code || 'error'}${err.creditUsedUp ? ', quota' : ''}`;
      if (start(reason)) return null;
      return reportFatal(p, err);
    }

    function reportFatal(p, err) {
      const e = err instanceof Error ? err : new Error(String(err));
      e.fatal = true;
      e.provider = e.provider || (p && p.name) || null;
      if (e.creditUsedUp && !(p && p.marksSarvamCredit)) {
        e.providerCreditUsedUp = true;
        e.creditUsedUp = false;
      }
      e.creditUsedUp = Boolean(e.creditUsedUp);
      out.error(e);
      closed = true;
      return null;
    }

    if (!start(null)) return null; // no provider could start: the session listens in the browser

    function push(pcm, meta) {
      if (closed) return;
      let buf = null;
      if (Buffer.isBuffer(pcm)) buf = pcm;
      else if (ArrayBuffer.isView(pcm)) buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      else if (pcm instanceof ArrayBuffer) buf = Buffer.from(pcm);
      if (!buf || buf.length < 2) return;
      remember(Buffer.from(buf));
      if (!current) return;
      try {
        current.ears.push(buf, meta);
      } catch (err) {
        log.warn(`[ears-chain] push to ${current.name} failed: ${err.message}`);
      }
    }

    function close() {
      if (closed && !current) return;
      closed = true;
      clearTimeout(readyTimer);
      readyTimer = null;
      ring = [];
      ringBytes = 0;
      const c = current;
      current = null;
      gen += 1;
      if (c) {
        try {
          c.ears.close();
        } catch (err) {
          log.warn(`[ears-chain] closing ${c.name} failed: ${err.message}`);
        }
      }
    }

    return {
      push,
      close,
      get provider() {
        return current ? current.name : null;
      },
      get lastError() {
        return lastError;
      },
    };
  };
}

/** CARFIX_STT ('google,sarvam' | 'sarvam' | 'google') as a provider list. */
function sttOrder(value) {
  const names = String(value || '')
    .toLowerCase()
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n === 'google' || n === 'sarvam');
  return [...new Set(names)];
}

const PROVIDERS = {
  google: () => ({ name: 'google', create: require('./ears-google').createEars, readyTimeoutMs: DEFAULTS.readyTimeoutMs }),
  sarvam: () => ({ name: 'sarvam', create: require('./ears-sarvam').createEars, marksSarvamCredit: true }),
};

/**
 * The deps.createEars for server/index.js, or undefined for session.js's default
 * (Sarvam only, exactly as before).
 */
function earsFromConfig({ cfg = config, env = process.env, log = console } = {}) {
  const explicit = Boolean((env.CARFIX_STT || '').trim());
  if (!explicit && env.NODE_TEST_CONTEXT) return undefined; // the test suite never reaches Google by default
  const order = sttOrder(cfg.stt);
  if (!order.includes('google')) return undefined;
  if (!cfg.geminiKey) {
    if (explicit) log.warn('[voice] CARFIX_STT asks for google but GEMINI_API_KEY is not set; using Sarvam only.');
    return undefined;
  }
  const usable = order.filter((n) => n !== 'sarvam' || cfg.sarvamEnabled);
  log.info(`[voice] speech to text: ${usable.join(' -> ')}, then the browser`);
  return createEarsChain(usable.map((n) => PROVIDERS[n]()), { log });
}

module.exports = { createEarsChain, earsFromConfig, sttOrder, DEFAULTS };
