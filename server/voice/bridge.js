'use strict';

/**
 * The live line between a caller and a person at the desk.
 *
 * Once a desk accepts a call, microphone frames are copied from each socket to
 * the other, unchanged: [seq u32][captureMs u32][PCM16 mono 16 kHz], little-
 * endian, with the sender's own seq and captureMs. A side that cannot keep up
 * loses frames instead of building a queue: live speech that arrives late is
 * worse than a short gap.
 *
 *   const b = createBridge({ customer: ws, desk: ws, maxBufferedBytes, onDrop });
 *   b.fromCustomer(frame)   true if sent to the desk
 *   b.fromDesk(frame)       true if sent to the caller
 *   b.stop()                nothing more is copied
 *   b.stats()               { toDesk, toCustomer, dropped }
 *
 * The session keeps feeding the caller's frames to speech to text as well, so
 * the desk still gets a live transcript.
 */

const OPEN = 1; // WebSocket.OPEN
const DEFAULT_MAX_BUFFERED = 32 * 1024; // about one second of PCM16 at 16 kHz

function createBridge({ customer, desk, maxBufferedBytes = DEFAULT_MAX_BUFFERED, onDrop } = {}) {
  let open = true;
  const counts = { toDesk: 0, toCustomer: 0, dropped: 0 };

  function pass(target, frame, key) {
    if (!open || !target || target.readyState !== OPEN) return false;
    if (target.bufferedAmount > maxBufferedBytes) {
      counts.dropped += 1;
      if (onDrop) onDrop(key, counts.dropped);
      return false;
    }
    target.send(frame, { binary: true });
    counts[key] += 1;
    return true;
  }

  return {
    fromCustomer: (frame) => pass(desk, frame, 'toDesk'),
    fromDesk: (frame) => pass(customer, frame, 'toCustomer'),
    stop() {
      open = false;
    },
    get open() {
      return open;
    },
    stats: () => ({ ...counts }),
  };
}

module.exports = { createBridge, DEFAULT_MAX_BUFFERED };
