'use strict';
// Private helpers. This file is NOT part of the public API: index.js exports only the OnCallPilot class.

const MIN = 60 * 1000;

function round(n, digits) {
  const f = Math.pow(10, digits === undefined ? 1 : digits);
  return Math.round(n * f) / f;
}

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// Shared by the seeder and the recovery logic so status is always derived the same way.
function deriveStatus(errorRatePercent, p95LatencyMs) {
  if (errorRatePercent >= 25) return 'down';
  if (errorRatePercent >= 3 || p95LatencyMs >= 500) return 'degraded';
  return 'healthy';
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function hhmmss(ms) {
  return new Date(ms).toISOString().substring(11, 19) + 'Z';
}

// Accepts 2.4.0 or v2.4.0 and always returns v2.4.0
function normVersion(v) {
  return 'v' + String(v === undefined || v === null ? '' : v).trim().replace(/^v/i, '');
}

function ago(ms) {
  const m = Math.round(ms / MIN);
  if (m < 120) return m + ' min';
  if (m < 60 * 48) return round(m / 60, 1) + ' h';
  return round(m / 60 / 24, 1) + ' days';
}

class UserError extends Error {
  constructor(message, opts) {
    super(message);
    this.refused = !!(opts && opts.refused);
    this.hint = opts && opts.hint ? opts.hint : undefined;
  }
}

module.exports = { MIN, round, mean, deriveStatus, iso, hhmmss, normVersion, ago, UserError };
