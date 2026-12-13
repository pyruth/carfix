/*
  CarFix on demand: the partner (mechanic) screen at /partner.
  W5 owns this file (docs/ondemand/PLAN.md), and W5 is later: not in this
  prototype, where every partner is simulated. Today: a stub that lists the
  sample partners. Sign-in will reuse staff-session.js (role mechanic,
  mapped to partners.json by staffMechanicId).
*/

const $ = (id) => document.getElementById(id);

fetch('/api/od/partners', { headers: { accept: 'application/json' } })
  .then((r) => r.json())
  .then(({ partners }) => {
    const real = partners.find((p) => p.real);
    $('status').textContent = `${partners.length} partners (${real ? real.firstName : 'none'} is the real one). The offer and job screens come in workstream W5.`;
  })
  .catch((err) => {
    $('status').textContent = `Could not load: ${err.message}`;
  });
