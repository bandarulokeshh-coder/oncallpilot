'use strict';
// Audit trail + simulated clock. The clock is deterministic: every audited event advances
// simulated time by 15 seconds, so runs are reproducible and timelines line up with the seeded incident.

const store = require('./store');
const { iso } = require('./util');

const STEP_MS = 15 * 1000;
const HUMAN_STEP_MS = 60 * 1000;

function nextTimestampMs(humanStep) {
  const audit = store.read('audit');
  const step = humanStep ? HUMAN_STEP_MS : STEP_MS;
  if (audit.length === 0) return Date.parse(store.read('meta').seedNow) + step;
  return Date.parse(audit[audit.length - 1].timestamp) + step;
}

function summarizeArgs(args) {
  const parts = [];
  for (const k of Object.keys(args || {})) {
    let v = String(args[k]);
    if (v.length > 80) v = v.substring(0, 77) + '...';
    parts.push(k + '=' + v);
  }
  return parts.join(', ');
}

function append(entry) {
  const audit = store.read('audit');
  const full = {
    seq: audit.length + 1,
    timestamp: iso(entry.nowMs),
    actor: entry.actor || 'agent',
    method: entry.method,
    args: typeof entry.args === 'string' ? entry.args : summarizeArgs(entry.args),
    outcome: entry.outcome,
    detail: entry.detail || '',
  };
  audit.push(full);
  store.write('audit', audit);
  return full;
}

module.exports = { nextTimestampMs, append, summarizeArgs };
