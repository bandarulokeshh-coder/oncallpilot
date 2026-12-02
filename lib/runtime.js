'use strict';
// The single place every public OnCallPilot method goes through: seeds on first use, runs the
// logic, writes the audit entry, and serialises the result as a JSON string.

const store = require('./store');
const audit = require('./audit');
const { buildScenario } = require('./scenario');
const { UserError } = require('./util');

function ensureSeeded() {
  if (!store.isSeeded()) store.seed(buildScenario());
}

// fn(ctx) returns { result, note } or { late: () => result, note }. UserError becomes a clean refusal/error payload.
function run(method, args, fn) {
  ensureSeeded();
  const ctx = { now: audit.nextTimestampMs(false) };
  let outcome = 'success';
  let detail = '';
  let payload;
  let late = null;
  try {
    const r = fn(ctx);
    detail = r.note || '';
    if (r.late) late = r.late; else payload = r.result;
  } catch (e) {
    if (e instanceof UserError) {
      outcome = e.refused ? 'refused' : 'error';
      detail = e.message;
      payload = { ok: false, outcome, error: e.message };
      if (e.hint) payload.hint = e.hint;
    } else {
      outcome = 'error';
      detail = 'internal error: ' + e.message;
      payload = { ok: false, outcome: 'error', error: 'Internal error: ' + e.message };
    }
  }
  audit.append({ nowMs: ctx.now, method, args, outcome, detail });
  if (late) payload = late();
  return typeof payload === 'string' ? payload : JSON.stringify(payload);
}

module.exports = { run, ensureSeeded };
