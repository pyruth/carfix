/*
  CarFix service desk: On demand (car wash, breakdown help, battery).
  W6 owns this file (docs/ondemand/PLAN.md). Today: a stub that lists the
  jobs GET /api/od/desk/jobs returns (the fixtures until W1 is merged).

  To build (PLAN.md W6, contract section 10): two tabs. Jobs, a live
  read-only list (GET /api/od/desk/jobs, /api/od/desk/stream). Voice
  learning: the voice numbers, the worst calls with lessons, the missed
  words and the export (GET /api/od/desk/voice, /calls, /learning/*).
  The business numbers (/api/od/desk/metrics) and desk actions are later.
*/

import { h, api, page, pageHead, card, empty } from './core.js';

const view = { jobs: null, error: '' };

async function load(main) {
  try {
    const r = await api('/api/od/desk/jobs');
    view.jobs = r.jobs || [];
    view.error = '';
  } catch (err) {
    view.error = err.message;
  }
  render(main);
}

function render(main) {
  if (!view.jobs && !view.error) {
    main.replaceChildren(pageHead('On demand', 'Car wash, breakdown help and battery jobs.'), empty('Loading…'));
    load(main);
    return;
  }
  const rows = (view.jobs || []).map((j) => h('li', {}, h('b', { text: `${j.ref} · ${j.service}` }), ` ${j.state}`));
  main.replaceChildren(
    pageHead('On demand', 'Car wash, breakdown help and battery jobs. Stub: the live board comes in workstream W6.'),
    view.error ? empty('Could not load the jobs', view.error) : card('', rows.length ? h('ul', {}, ...rows) : empty('No jobs yet')),
  );
}

page('ondemand', { render });
