#!/usr/bin/env node
'use strict';

/**
 * Try the V2 conductor in a terminal, against the in-memory app:
 *
 *   node server/voice/text-call.js [--lang en|hi|kn|ta|te] [--outbound <visitId>] [--customer <phone> | --no-phone]
 *                                  [--desks N] [--rules] [--acks] [--events]
 *
 * Type what the caller says. Lines starting with "/" simulate the rest of the
 * world: /queue waiting 2, /queue callback timeout (the wait limit) or
 * /queue callback no_desk, /queue connected Asha, /desks 0, /silence 1,
 * /interrupt, /inbox, /tickets, /visits, /case, /fail confirm stale_version,
 * /unavailable on, /hangup, /help. Lines can also be piped in.
 *
 * --desks N says how many people are signed in at the desk (absent: unknown,
 * which behaves as if someone is). With 0, a handoff says the callback
 * statement instead of "stay on the line". --no-phone is a caller whose
 * number we do not hold: no callback is promised.
 *
 * The model is used when ANTHROPIC_API_KEY is set, unless --rules is given.
 * The demo data has four customers: +919800000001 (Priya, one visit),
 * +919800000002 (Arjun, two visits), +919800000003 (Meena, none) and
 * +919800000004 (Ravi, a visit that can no longer be changed).
 *
 * `createTextCall` is the same harness the tests use.
 */

const readline = require('node:readline');
require('../config'); // loads .env, so the key there switches the model on
const { createConductor } = require('./conductor');
const { createAppClient } = require('./app-client');
const { createAppMock } = require('./app-mock');
const { createExtractor } = require('./extractor');

let callN = 0;

/**
 * A conductor wired to a mock app, with every action recorded.
 * Options: lang, outbound (visitId), phone or customerId, mock, extractor,
 * clock, playbackAcks, autoAck (ack every clause as played), maxTurns, onAction.
 */
function createTextCall({
  lang = 'en',
  outbound = null,
  phone = null,
  customerId = null,
  mock = null,
  extractor = null,
  clock = null,
  playbackAcks = false,
  autoAck = false,
  maxTurns,
  modelTimeoutMs,
  desksOnline = undefined,
  playbackGraceMs,
  onAction = null,
} = {}) {
  const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
  const useClock = clock || realClock;
  const app = mock || createAppMock({ clock: useClock, seed: 'demo' });
  const client = createAppClient(app, { onViolation: (v) => violations.push(v) });
  const violations = [];
  const customer = customerId ? app.getCustomer(customerId) : phone ? app.findCustomerByPhone(phone) : null;
  const actions = [];
  let seq = 0;
  callN += 1;
  const callId = `call-${Date.now().toString(36)}-${callN}`;

  // People at the desk: a number (changeable with setDesks) or a function; undefined means unknown.
  let desks = typeof desksOnline === 'number' ? desksOnline : null;
  const desksFn = typeof desksOnline === 'function' ? desksOnline : typeof desksOnline === 'number' ? () => desks : null;

  let conductor = null;
  const emit = (action) => {
    actions.push(action);
    if (onAction) onAction(action);
    if (autoAck && playbackAcks && action.type === 'say') {
      queueMicrotask(() => {
        for (const c of action.clauses) {
          conductor.onPlayback({ genId: action.genId, clauseId: c.clauseId, state: 'started', playedMs: 0 });
          conductor.onPlayback({ genId: action.genId, clauseId: c.clauseId, state: 'ended', playedMs: 1000 });
        }
      });
    }
  };

  conductor = createConductor({
    callId,
    session: {
      role: 'customer',
      customerId: customer ? customer.customerId : null,
      phone: customer ? customer.phone : phone,
      lang,
      direction: outbound ? 'outbound' : 'inbound',
      visitId: outbound || undefined,
    },
    app: client,
    extractor,
    clock: useClock,
    playbackAcks,
    maxTurns,
    modelTimeoutMs,
    desksOnline: desksFn,
    playbackGraceMs,
    emit,
  });

  const says = () => actions.filter((a) => a.type === 'say');
  const sayText = (a) => a.clauses.map((c) => c.text).join(' ');

  return {
    callId,
    conductor,
    mock: app,
    app: client,
    actions,
    violations,
    customer,
    start: () => conductor.start(),
    /** How many people are signed in at the desk (only when the call was made with a number). */
    setDesks: (n) => {
      desks = n;
    },
    /** The caller says (types) something. */
    say: (text, extra = {}) => {
      seq += 1;
      return conductor.onFinal({ text, lang: extra.lang ?? null, turnSeq: extra.turnSeq ?? seq, source: extra.source || 'typed' });
    },
    says,
    texts: () => says().map(sayText),
    lastSay: () => says().slice(-1)[0] || null,
    lastText: () => {
      const last = says().slice(-1)[0];
      return last ? sayText(last) : '';
    },
    sayText,
    ofType: (type) => actions.filter((a) => a.type === type),
    events: (name) => actions.filter((a) => a.type === 'event' && (!name || a.name === name)),
    ended: () => actions.find((a) => a.type === 'ended') || null,
    inspect: () => conductor.inspect(),
    /** Report that a say was played: all of it, or cut off at a clause. */
    played: (say, { interruptAt = null } = {}) => {
      for (const c of say.clauses) {
        if (interruptAt !== null && c.clauseId >= interruptAt) {
          conductor.onPlayback({ genId: say.genId, clauseId: c.clauseId, state: 'interrupted', playedMs: 300 });
          return;
        }
        conductor.onPlayback({ genId: say.genId, clauseId: c.clauseId, state: 'started', playedMs: 0 });
        conductor.onPlayback({ genId: say.genId, clauseId: c.clauseId, state: 'ended', playedMs: 1000 });
      }
    },
  };
}

/* ---------- the terminal ---------- */

function parseArgs(argv) {
  const out = { lang: 'en', outbound: null, customer: null, noPhone: false, desks: undefined, rules: false, acks: false, events: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lang') out.lang = argv[++i];
    else if (a === '--outbound') out.outbound = argv[++i];
    else if (a === '--customer') out.customer = argv[++i];
    else if (a === '--no-phone') out.noPhone = true;
    else if (a === '--desks') out.desks = Number(argv[++i]);
    else if (a === '--rules') out.rules = true;
    else if (a === '--acks') out.acks = true;
    else if (a === '--events') out.events = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const HELP = `Type what the caller says. Commands:
  /queue position N | /queue waiting N | /queue connected [name] | /queue desk_ended
  /queue callback timeout|no_desk   nobody at the desk is free: the wait limit was reached (timeout) or no desk
                                    is signed in (no_desk). The caller hears the callback statement and the call ends.
  /desks N              people signed in at the desk from now on (start with --desks N); 0 skips "stay on the line"
  /silence 1|2|3        nobody spoke for about 5 s, 12 s, 25 s
  /interrupt            the caller cut off the last reply at its first clause (with --acks)
  /inbox /tickets /visits /case     what the app holds now
  /fail <command> <error>           e.g. /fail confirm stale_version   (stale_version, unavailable, not_allowed, not_found)
  /unavailable on|off               the whole app is down, or back
  /hangup /help /quit`;

function printAction(a, { events }) {
  switch (a.type) {
    case 'say':
      console.log(`agent  ${a.clauses.map((c) => c.text).join(' ')}`);
      console.log(`       [say #${a.genId} ${a.promptId} | ${a.lane}${a.cache ? ' | cacheable' : ''}]`);
      break;
    case 'state':
      break;
    case 'handoff':
      console.log(`       [handoff ${a.ticket.ticketId}: ${a.ticket.kind}${a.ticket.urgent ? ', URGENT' : ''}; trigger "${a.ticket.packet.triggerPhrase}"]`);
      break;
    case 'handoff_cancel':
      console.log(`       [handoff cancelled: ${a.reason}]`);
      break;
    case 'clear':
      console.log(`       [clear playback #${a.genId}]`);
      break;
    case 'lane':
      console.log(`       [lane ${a.value}: ${a.reason}]`);
      break;
    case 'ended':
      console.log(`       [call ended: ${a.reason}${a.caseRef ? `, case ${a.caseRef}` : ''}]`);
      break;
    case 'event':
      if (events) console.log(`       (event ${a.name} ${JSON.stringify(a.data)})`);
      break;
    default:
      console.log(`       [${a.type}]`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const key = process.env.ANTHROPIC_API_KEY || '';
  const extractor = opts.rules ? null : createExtractor({ apiKey: key });
  const phone = opts.noPhone ? null : opts.customer || (opts.outbound ? null : '+919800000001');
  const call = createTextCall({
    lang: opts.lang,
    outbound: opts.outbound,
    phone,
    extractor,
    playbackAcks: opts.acks,
    autoAck: false,
    desksOnline: Number.isFinite(opts.desks) ? opts.desks : opts.desks === undefined ? undefined : 0,
    onAction: (a) => printAction(a, opts),
  });
  console.log(`CarFix V2 text call (${opts.outbound ? `outbound, visit ${opts.outbound}` : 'inbound'}; ${extractor ? `model ${extractor.model}` : 'rules only'}; customer ${call.customer ? `${call.customer.name} ${call.customer.phone}` : 'unknown, no number'}; desks ${Number.isFinite(opts.desks) ? opts.desks : 'unknown'})`);
  if (!opts.outbound) console.log(`Visits for this customer: ${call.customer ? call.mock.listVisits(call.customer.customerId).map((v) => `${v.visitId} ${v.car.name} ${v.window.start}`).join('; ') || 'none' : 'none'}`);
  console.log('Type /help for commands.\n');
  await call.start();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  if (process.stdin.isTTY) rl.setPrompt('caller > ');
  if (process.stdin.isTTY) rl.prompt();
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) {
      if (process.stdin.isTTY) rl.prompt();
      continue;
    }
    if (!process.stdin.isTTY) console.log(`caller ${line}`);
    if (line.startsWith('/')) {
      const [cmd, ...args] = line.slice(1).split(/\s+/);
      if (cmd === 'quit' || cmd === 'exit') break;
      if (cmd === 'help') console.log(HELP);
      else if (cmd === 'queue') {
        const type = args[0] === 'callback' ? 'callback_offer' : args[0];
        const evt = { type };
        if (type === 'position' || type === 'waiting') evt.position = Number(args[1] || 1);
        if (type === 'callback_offer') evt.reason = args[1] === 'no_desk' ? 'no_desk' : 'timeout';
        if (type === 'connected') evt.deskUser = args[1] || 'desk';
        await call.conductor.onQueue(evt);
      } else if (cmd === 'desks') {
        if (Number.isFinite(opts.desks)) call.setDesks(Number(args[0] || 0));
        else console.log('start the call with --desks N to change the number of desks');
      } else if (cmd === 'silence') await call.conductor.onSilence(Number(args[0] || 1));
      else if (cmd === 'interrupt') {
        const last = call.lastSay();
        if (last) call.played(last, { interruptAt: 0 });
      } else if (cmd === 'inbox') console.log(JSON.stringify(call.mock.listInbox(call.customer ? call.customer.customerId : 'guest'), null, 2));
      else if (cmd === 'tickets') console.log(JSON.stringify(call.mock.listTickets().map(({ transcript, ...t }) => t), null, 2));
      else if (cmd === 'visits') console.log(JSON.stringify(call.mock.listVisits(call.customer ? call.customer.customerId : null), null, 2));
      else if (cmd === 'case') console.log(JSON.stringify(call.mock.getCaseByCall(call.callId), null, 2));
      else if (cmd === 'fail') call.mock.failNext(args[0], args[1] || 'unavailable');
      else if (cmd === 'unavailable') call.mock.setUnavailable(args[0] !== 'off');
      else if (cmd === 'hangup') await call.conductor.end('caller_hung_up');
      else console.log(`unknown command /${cmd}`);
    } else {
      await call.say(line);
    }
    if (call.ended()) break;
    if (process.stdin.isTTY) rl.prompt();
  }
  rl.close();
  if (!call.ended()) await call.conductor.end('caller_hung_up');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { createTextCall };
