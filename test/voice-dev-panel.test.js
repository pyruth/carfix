'use strict';

// The developer panel: call events reach the caller's own page only when the server allows
// it (CARFIX_DEV_PANEL) and the page asks for it (hello dev: true).

const test = require('node:test');
const assert = require('node:assert/strict');
// The helpers first: they blank the API keys before the settings load.
const h = require('./voice-helpers');
const config = require('../server/config');

async function callWith(dev) {
  const ears = h.fakeEars();
  const srv = await h.voiceServer({ mouth: h.fakeMouth(), createEars: ears.createEars });
  const c = await h.callIn(srv.url(h.customerToken({ lang: 'en' })), { dev });
  await c.json('say');
  await h.until(() => ears.made.length === 1);
  const e = ears.made[0].opts;
  e.onSpeechStart();
  e.onSpeechEnd();
  e.onFinal({ text: 'my brakes squeak', lang: 'en' });
  await c.json('final');
  await new Promise((r) => setTimeout(r, 150));
  return { srv, c };
}

test('Developer panel: with the server switch on and ?dev=1, the page gets setup, speech to text and timing lines', async () => {
  const was = config.devPanel;
  config.devPanel = true;
  const { srv, c } = await callWith(true);
  try {
    const names = c.all('dev').map((m) => m.name);
    assert.ok(names.includes('dev.setup'), names.join(','));
    assert.ok(names.includes('stt.final'), names.join(','));
    const stt = c.all('dev').find((m) => m.name === 'stt.final');
    assert.equal(stt.data.text, 'my brakes squeak');
    assert.equal(typeof stt.t, 'number');
  } finally {
    config.devPanel = was;
    c.close();
    await srv.close();
  }
});

test('Developer panel: never without the server switch, even if the page asks', async () => {
  const was = config.devPanel;
  config.devPanel = false;
  const { srv, c } = await callWith(true);
  try {
    assert.equal(c.all('dev').length, 0);
  } finally {
    config.devPanel = was;
    c.close();
    await srv.close();
  }
});
