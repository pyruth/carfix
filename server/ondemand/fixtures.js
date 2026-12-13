'use strict';

/**
 * The sample jobs in contracts/fixtures/ondemand (scripts/build-od-fixtures.js
 * writes them). The stub routes serve them until the real backend is merged,
 * and the screens open them with ?fixture=<name>.
 */

const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '..', 'contracts', 'fixtures', 'ondemand');

let cache = null;
function load() {
  if (cache) return cache;
  cache = new Map();
  for (const name of JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8'))) {
    cache.set(name, JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8')));
  }
  return cache;
}

const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : null);

/** A fresh copy of one fixture job, or null. */
const get = (name) => clone(load().get(name));
/** The fixture whose job id is fx-<name>, or null. */
const byId = (id) => (String(id).startsWith('fx-') ? get(String(id).slice(3)) : null);
const names = () => [...load().keys()];
const all = () => names().map(get);

module.exports = { get, byId, names, all };
