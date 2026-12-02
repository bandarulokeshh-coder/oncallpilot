'use strict';
// Deterministic incident scenario. Same seed => byte-identical data every time.
//
// Story (fixed "now" = 2025-06-12T14:30:00Z):
//   14:12  payments v2.4.1 deploys. Change: Reduce gateway timeout 30s to 2s
//   14:16  checkout starts failing (0.5% -> ~38%). Payments times out against a slow acquirer.
//   Red herrings: notifications WARN flood (harmless), search latency creep (not deploy related),
//   older inventory deploy v3.1.0 at 12:55 (not the cause).

const { MIN, round, mean, deriveStatus, iso } = require('./util');

const SEED_NOW = Date.parse('2025-06-12T14:30:00.000Z');
const INCIDENT_ONSET = Date.parse('2025-06-12T14:16:00.000Z');
const METRIC_MINUTES = 120;

function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SERVICE_DEFS = [
  { name: 'checkout', owner: 'team-commerce', dependsOn: ['payments', 'inventory'], uptimePercent: 99.71, baseline: { err: 0.5, p95: 380, rpm: 220 } },
  { name: 'payments', owner: 'team-payments', dependsOn: [], uptimePercent: 99.84, baseline: { err: 0.3, p95: 190, rpm: 210 } },
  { name: 'inventory', owner: 'team-fulfilment', dependsOn: [], uptimePercent: 99.97, baseline: { err: 0.4, p95: 85, rpm: 180 } },
  { name: 'notifications', owner: 'team-engagement', dependsOn: [], uptimePercent: 99.95, baseline: { err: 0.4, p95: 140, rpm: 60 } },
  { name: 'search', owner: 'team-discovery', dependsOn: [], uptimePercent: 99.93, baseline: { err: 0.6, p95: 210, rpm: 300 } },
];

const DEPLOYS = {
  checkout: [
    ['v5.12.2', '2025-06-04T09:30:00.000Z', 'priya.n', 'Fix cart rounding for JPY currency'],
    ['v5.12.3', '2025-06-09T10:05:00.000Z', 'sam.o', 'Update order confirmation copy and add cart item limit banner'],
  ],
  payments: [
    ['v2.3.9', '2025-05-29T15:10:00.000Z', 'li.wei', 'Bump acquirer SDK to 4.8.1'],
    ['v2.4.0', '2025-06-10T16:20:00.000Z', 'priya.n', 'Add 3DS2 fallback for EU cards'],
    ['v2.4.1', '2025-06-12T14:12:00.000Z', 'dev.marcus', 'Reduce gateway timeout 30s to 2s'],
  ],
  inventory: [
    ['v3.0.7', '2025-06-06T11:00:00.000Z', 'ana.k', 'Fix duplicate reservation on retry'],
    ['v3.1.0', '2025-06-12T12:55:00.000Z', 'ana.k', 'Add batch reservation index to speed up stock lookups'],
  ],
  notifications: [
    ['v1.9.3', '2025-06-03T08:40:00.000Z', 'jo.m', 'Add SMS opt-out footer'],
    ['v1.9.4', '2025-06-11T09:15:00.000Z', 'jo.m', 'Switch email provider retry policy to exponential backoff'],
  ],
  search: [
    ['v7.1.8', '2025-06-02T12:00:00.000Z', 'rita.s', 'Tune typo tolerance'],
    ['v7.2.0', '2025-06-08T13:40:00.000Z', 'rita.s', 'Reindex product catalog nightly'],
  ],
};

function buildMetrics() {
  const r = rng(20250612);
  const jit = (amp) => (r() * 2 - 1) * amp;
  const out = {};
  for (const def of SERVICE_DEFS) {
    const b = def.baseline;
    const series = [];
    for (let i = -METRIC_MINUTES; i <= 0; i++) {
      const t = SEED_NOW + i * MIN;
      const m = Math.round((t - INCIDENT_ONSET) / MIN); // minutes since onset (negative = before)
      let err = b.err + jit(0.15);
      let p95 = b.p95 + jit(b.p95 * 0.07);
      let rpm = b.rpm + jit(b.rpm * 0.06);

      if (def.name === 'checkout' && m >= 0) {
        err = m === 0 ? 4.0 : m === 1 ? 19.0 : 38.0 + jit(2.5);
        p95 = m === 0 ? 900 : m === 1 ? 1900 : 2350 + jit(150);
      }
      if (def.name === 'payments' && m >= 0) {
        err = m === 0 ? 3.0 : m === 1 ? 14.0 : 22.0 + jit(2.0);
        p95 = m === 0 ? 700 : 1980 + jit(40);
      }
      if (def.name === 'search') {
        // Latency creep that starts at 13:50 and plateaus: unrelated to any deploy
        const creepStart = Date.parse('2025-06-12T13:50:00.000Z');
        const creepEnd = Date.parse('2025-06-12T14:05:00.000Z');
        if (t >= creepEnd) p95 = 640 + jit(25);
        else if (t >= creepStart) p95 = 210 + ((t - creepStart) / (creepEnd - creepStart)) * 430 + jit(15);
      }
      series.push({
        t: iso(t),
        errorRatePercent: round(Math.max(0.05, err), 2),
        p95LatencyMs: Math.round(p95),
        rpm: Math.round(rpm),
      });
    }
    out[def.name] = series;
  }
  return out;
}

function buildLogs() {
  const r = rng(1337);
  const logs = [];
  const rid = () => 'req_' + Math.floor(r() * 0xffffffff).toString(16).padStart(8, '0');
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const between = (a, b) => Math.round(a + r() * (b - a));
  const T = (hhmmss) => Date.parse('2025-06-12T' + hhmmss + '.000Z');
  const add = (service, level, ts, message, withReq) =>
    logs.push({ ts: iso(ts), service, level, requestId: withReq === false ? null : rid(), message });
  const spread = (n, from, to) => Array.from({ length: n }, () => between(from, to)).sort((a, b) => a - b);

  const cart = () => 'cart_' + between(10000, 99999);
  const sku = () => 'SKU-' + between(1000, 9999);

  // ---- checkout (about 70 lines) ----
  for (const ts of spread(12, T('14:00:05'), T('14:15:50'))) {
    add('checkout', 'INFO', ts, pick([
      'POST /api/checkout 200 in ' + between(280, 460) + 'ms',
      'order created for ' + cart() + ' total=' + between(15, 240) + '.' + between(10, 99) + ' EUR',
      'payment authorized via payments service in ' + between(150, 260) + 'ms',
    ]));
  }
  for (const ts of spread(58, INCIDENT_ONSET + 2000, T('14:29:50'))) {
    const x = r();
    if (x < 0.38) add('checkout', 'ERROR', ts, 'POST /api/checkout 500 PaymentGatewayTimeout: upstream payments did not respond within 2000ms');
    else if (x < 0.62) add('checkout', 'ERROR', ts, 'Checkout failed for ' + cart() + ': payment authorization timed out (upstream=payments)');
    else if (x < 0.82) add('checkout', 'WARN', ts, 'payments client retry ' + pick(['1/2', '2/2']) + ' after timeout (upstream=payments, timeoutMs=2000)');
    else if (x < 0.92) add('checkout', 'ERROR', ts, 'Circuit breaker half-open for upstream=payments, ' + between(60, 95) + '% of probes failing');
    else add('checkout', 'INFO', ts, 'POST /api/checkout 200 in ' + between(1500, 2300) + 'ms');
  }

  // ---- payments (about 65 lines) ----
  for (const ts of spread(10, T('14:00:10'), T('14:11:40'))) {
    add('payments', 'INFO', ts, pick([
      'POST /v2/authorize 200 acquirer=eu-acquirer-1 latency=' + between(140, 240) + 'ms',
      'capture ok charge=ch_' + between(100000, 999999) + ' amount=' + between(10, 250) + '.00 EUR',
    ]));
  }
  add('payments', 'INFO', T('14:12:02'), 'Deploy v2.4.1 started by dev.marcus (rolling update, 3 pods)', false);
  add('payments', 'INFO', T('14:12:41'), 'Config loaded: gateway.timeout_ms=2000 (previous value 30000)', false);
  add('payments', 'INFO', T('14:14:05'), 'Traffic shift 50% -> v2.4.1, readiness probes passing', false);
  add('payments', 'INFO', T('14:15:46'), 'Deploy v2.4.1 complete: 3/3 pods healthy, 100% traffic on v2.4.1', false);
  for (const ts of spread(48, INCIDENT_ONSET + 1000, T('14:29:55'))) {
    const x = r();
    if (x < 0.34) add('payments', 'WARN', ts, 'acquirer call exceeded gateway.timeout_ms=2000 (acquirer p95=' + (2.1 + r() * 0.6).toFixed(1) + 's)');
    else if (x < 0.62) add('payments', 'ERROR', ts, 'GatewayTimeoutError: acquirer did not respond within 2000ms');
    else if (x < 0.82) add('payments', 'ERROR', ts, 'POST /v2/authorize 504 after 2001ms (timeout)');
    else if (x < 0.9) add('payments', 'WARN', ts, 'Acquirer latency elevated: p95 ' + between(2100, 2700) + 'ms, previously handled by 30s timeout');
    else add('payments', 'INFO', ts, 'POST /v2/authorize 200 acquirer=eu-acquirer-1 latency=' + between(900, 1800) + 'ms');
  }

  // ---- inventory (about 36 lines, healthy; older deploy at 12:55 is not the cause) ----
  add('inventory', 'INFO', T('12:55:10'), 'Deploy v3.1.0 started by ana.k', false);
  add('inventory', 'INFO', T('12:56:30'), 'Deploy v3.1.0 complete: 2/2 pods healthy', false);
  for (const ts of spread(31, T('13:40:00'), T('14:29:40'))) {
    const x = r();
    if (x < 0.55) add('inventory', 'INFO', ts, 'GET /stock/' + sku() + ' 200 in ' + between(40, 110) + 'ms');
    else if (x < 0.85) add('inventory', 'INFO', ts, 'reservation batch committed items=' + between(1, 6) + ' in ' + between(30, 90) + 'ms');
    else add('inventory', 'WARN', ts, 'cache miss ratio ' + between(12, 19) + '% for hot SKUs, warming');
  }
  add('inventory', 'INFO', T('14:29:58'), 'health check ok', false);

  // ---- notifications (about 50 lines): noisy but harmless WARN flood ----
  for (const ts of spread(50, T('14:00:00'), T('14:29:58'))) {
    const x = r();
    if (x < 0.55) add('notifications', 'WARN', ts, 'Email provider rate limited (HTTP 429), retrying in ' + between(2, 9) + 's');
    else if (x < 0.7) add('notifications', 'WARN', ts, 'Template cache stale for template=' + pick(['order_confirmation', 'shipping_update', 'welcome']) + ', refreshing');
    else if (x < 0.82) add('notifications', 'WARN', ts, 'Deprecated header X-Mailer-Id in use, ignoring');
    else add('notifications', 'INFO', ts, 'Delivered after retry attempt ' + between(1, 3) + ' msgId=msg_' + between(100000, 999999));
  }

  // ---- search (about 35 lines): mild latency, unrelated to deploys ----
  add('search', 'INFO', T('13:48:12'), 'Index segment merge started (scheduled maintenance)', false);
  for (const ts of spread(34, T('13:45:00'), T('14:29:50'))) {
    const slow = ts > T('13:50:00');
    const q = pick(['running shoes', 'usb c cable', 'coffee grinder', 'desk lamp', 'yoga mat']);
    if (slow && r() < 0.45) add('search', 'WARN', ts, "slow query took " + between(560, 900) + "ms q='" + q + "' (segment merge in progress)");
    else add('search', 'INFO', ts, "query q='" + q + "' hits=" + between(12, 400) + ' took ' + between(slow ? 300 : 90, slow ? 560 : 240) + 'ms');
  }

  logs.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return logs;
}

function buildScenario() {
  const metrics = buildMetrics();

  const deploys = {};
  for (const svc of Object.keys(DEPLOYS)) {
    deploys[svc] = DEPLOYS[svc].map((d) => ({ version: d[0], deployedAt: d[1], author: d[2], changeSummary: d[3] }));
  }

  const services = SERVICE_DEFS.map((def) => {
    const last3 = metrics[def.name].slice(-3);
    const err = round(mean(last3.map((s) => s.errorRatePercent)), 2);
    const p95 = Math.round(mean(last3.map((s) => s.p95LatencyMs)));
    const history = deploys[def.name];
    const cur = history[history.length - 1];
    return {
      name: def.name,
      owner: def.owner,
      dependsOn: def.dependsOn,
      currentVersion: cur.version,
      lastDeployAt: cur.deployedAt,
      uptimePercent: def.uptimePercent,
      errorRatePercent: err,
      p95LatencyMs: p95,
      status: deriveStatus(err, p95),
      lastRestartAt: null,
    };
  });

  const baseline = {};
  for (const def of SERVICE_DEFS) baseline[def.name] = { errorRatePercent: def.baseline.err, p95LatencyMs: def.baseline.p95 };

  return {
    meta: {
      seedVersion: 1,
      seedNow: iso(SEED_NOW),
      incidentId: 'INC-20250612-001',
      // Simulation internals, never exposed to the agent: which deploy is really at fault.
      scenario: {
        faultyDeploy: { service: 'payments', version: 'v2.4.1' },
        affectedServices: ['payments', 'checkout'],
        baseline,
        recoveredAt: null,
      },
    },
    services,
    deploys,
    logs: buildLogs(),
    metrics,
    approvals: [],
    audit: [],
  };
}

module.exports = { buildScenario, SEED_NOW, INCIDENT_ONSET };
