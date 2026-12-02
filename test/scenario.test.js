'use strict';
// Zero dependencies: node:test only. Calls the class directly, exactly as the Graftcode Gateway would.
// Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'oncallpilot-test-'));
process.env.ONCALLPILOT_DATA_DIR = TMP;

const ROOT = path.resolve(__dirname, '..');
const { OnCallPilot: P } = require('../index.js');
const store = require('../lib/store');
const { buildScenario } = require('../lib/scenario');
const approvals = require('../lib/approvals');

const J = (s) => JSON.parse(s);
function reset() { store.seed(buildScenario()); }
function humanApprove(id) {
  // The real human path: the CLI script, non-interactive confirmation
  return execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'approve.js'), id, '--yes'], {
    env: Object.assign({}, process.env, { ONCALLPILOT_DATA_DIR: TMP }), encoding: 'utf8',
  });
}

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('seed is deterministic and has the planned shape', () => {
  reset();
  const a = fs.readFileSync(path.join(TMP, 'logs.json'), 'utf8');
  reset();
  const b = fs.readFileSync(path.join(TMP, 'logs.json'), 'utf8');
  assert.equal(a, b, 'same seed must give identical logs');
  const logs = J(b);
  assert.ok(logs.length >= 240 && logs.length <= 270, 'about 250 log lines, got ' + logs.length);
  const s = J(P.listServices());
  assert.equal(s.services.length, 5);
  const by = Object.fromEntries(s.services.map((x) => [x.service, x]));
  assert.equal(by.checkout.status, 'down');
  assert.equal(by.payments.status, 'degraded');
  assert.equal(by.notifications.status, 'healthy');
  assert.equal(by.search.status, 'degraded');
  assert.equal(by.inventory.status, 'healthy');
});

test('investigation tools return useful read-only data', () => {
  reset();
  const h = J(P.getServiceHealth('checkout'));
  assert.ok(h.errorRatePercent > 30, 'checkout error rate is high');
  assert.equal(h.currentVersion, 'v5.12.3');
  const logs = J(P.getRecentLogs('checkout', 15));
  assert.ok(logs.levelCounts.ERROR > 10);
  assert.ok(logs.lines.length <= 40);
  assert.ok(logs.lines[0] > logs.lines[logs.lines.length - 1], 'newest first');
  const found = J(P.searchLogs('payments', 'TimeOut'));
  assert.ok(found.totalMatches > 5, 'search is case-insensitive');
  const hist = J(P.getDeployHistory('payments'));
  assert.equal(hist.deploysNewestFirst[0].version, 'v2.4.1');
  assert.equal(hist.deploysNewestFirst[0].changeSummary, 'Reduce gateway timeout 30s to 2s');
  const bad = J(P.getServiceHealth('nope'));
  assert.equal(bad.ok, false);
});

test('correlation identifies payments v2.4.1 from the data, and clears the red herrings', () => {
  reset();
  const c = J(P.correlateDeploysWithErrors('checkout'));
  assert.equal(c.mostSuspicious.service, 'payments');
  assert.equal(c.mostSuspicious.version, 'v2.4.1');
  assert.ok(c.mostSuspicious.confidence >= 80, 'confidence ' + c.mostSuspicious.confidence);
  assert.ok(c.mostSuspicious.reason.includes('0.5') || /0\.\d+%/.test(c.mostSuspicious.reason));
  assert.equal(c.mostSuspicious.previousVersion, 'v2.4.0');
  const inv = c.otherDeploysChecked.find((d) => d.deploy === 'inventory v3.1.0');
  assert.ok(inv && inv.confidence < 15, 'older inventory deploy is not the cause');
  assert.match(c.recommendation, /requestApproval/);
  // Asking from the payments side gives the same answer
  assert.equal(J(P.correlateDeploysWithErrors('payments')).mostSuspicious.version, 'v2.4.1');
  // Red herrings: no deploy is blamed
  assert.equal(J(P.correlateDeploysWithErrors('search')).mostSuspicious, null);
  assert.equal(J(P.correlateDeploysWithErrors('notifications')).mostSuspicious, null);
  // It is computed, not hardcoded: remove the spike from the data and the verdict changes
  const metrics = store.read('metrics');
  for (const name of ['checkout', 'payments']) {
    metrics[name].forEach((m, i) => { m.errorRatePercent = 0.5 + (i % 3) * 0.1; });
  }
  store.write('metrics', metrics);
  assert.equal(J(P.correlateDeploysWithErrors('checkout')).mostSuspicious, null, 'no spike, no suspect');
});

test('approval gate refuses every unsafe attempt', () => {
  reset();
  // no approval at all
  let r = J(P.rollbackDeploy('payments', 'v2.4.0', 'APR-DOESNT'));
  assert.equal(r.outcome, 'refused');
  assert.match(r.error, /does not exist/);
  // pending approval is not enough
  const ap = J(P.requestApproval('rollback', 'payments', 'v2.4.1 correlates with checkout errors'));
  assert.equal(ap.status, 'pending');
  assert.match(ap.instructionsForHuman, /node scripts\/approve\.js APR-/);
  r = J(P.rollbackDeploy('payments', 'v2.4.0', ap.approvalId));
  assert.equal(r.outcome, 'refused');
  assert.match(r.error, /pending/);
  // agent has no way to approve
  assert.equal(typeof P.approve, 'undefined');
  assert.equal(typeof P.approveRequest, 'undefined');
  assert.equal(J(P.getApprovalStatus(ap.approvalId)).status, 'pending');
  // state untouched
  assert.equal(J(P.getServiceHealth('payments')).currentVersion, 'v2.4.1');

  humanApprove(ap.approvalId);
  // approved for payments, but wrong service / wrong action are refused
  assert.match(J(P.rollbackDeploy('checkout', 'v5.12.2', ap.approvalId)).error, /payments, not on checkout/);
  assert.match(J(P.restartService('payments', ap.approvalId)).error, /authorises rollback, not restart/);
  assert.equal(J(P.getServiceHealth('payments')).currentVersion, 'v2.4.1', 'still not rolled back');

  // denied approvals stay denied
  const ap2 = J(P.requestApproval('restart', 'search', 'check denial'));
  approvals.decide(ap2.approvalId, 'denied', 'tester');
  assert.match(J(P.restartService('search', ap2.approvalId)).error, /denied/);

  // bad inputs
  assert.equal(J(P.requestApproval('delete', 'payments', 'x')).ok, false);
  assert.equal(J(P.requestApproval('rollback', 'ghost', 'x')).ok, false);
  assert.equal(J(P.requestApproval('rollback', 'payments', '  ')).ok, false);
});

test('approved rollback restores checkout health, is single use, and recovery is visible', () => {
  reset();
  assert.equal(J(P.getServiceHealth('checkout')).status, 'down');
  const ap = J(P.requestApproval('rollback', 'payments', 'payments v2.4.1 caused checkout failures'));
  const out = humanApprove(ap.approvalId);
  assert.match(out, /APPROVED/);
  assert.equal(J(P.getApprovalStatus(ap.approvalId)).status, 'approved');

  const rb = J(P.rollbackDeploy('payments', '2.4.0', ap.approvalId)); // accepts version without the v
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.fromVersion, 'v2.4.1');
  assert.equal(rb.toVersion, 'v2.4.0');

  const checkout = J(P.getServiceHealth('checkout'));
  assert.equal(checkout.status, 'healthy');
  assert.ok(checkout.errorRatePercent < 1.5, 'checkout error rate back to baseline: ' + checkout.errorRatePercent);
  const payments = J(P.getServiceHealth('payments'));
  assert.equal(payments.status, 'healthy');
  assert.equal(payments.currentVersion, 'v2.4.0');
  assert.equal(J(P.listServices()).services.find((s) => s.service === 'checkout').status, 'healthy');
  const hist = J(P.getDeployHistory('payments')).deploysNewestFirst;
  assert.equal(hist[0].version, 'v2.4.0');
  assert.equal(hist.filter((d) => d.current).length, 1, 'exactly one current entry');

  // single use
  assert.match(J(P.rollbackDeploy('payments', 'v2.3.9', ap.approvalId)).error, /already used/);
  // correlation afterwards knows it was already rolled back
  assert.match(J(P.correlateDeploysWithErrors('checkout')).recommendation, /already been rolled back/);
});

test('restart is gated and does not fix a bad deploy', () => {
  reset();
  const ap = J(P.requestApproval('restart', 'checkout', 'try restarting'));
  assert.equal(J(P.restartService('checkout', ap.approvalId)).outcome, 'refused');
  humanApprove(ap.approvalId);
  const r = J(P.restartService('checkout', ap.approvalId));
  assert.equal(r.restarted, true);
  assert.match(r.effect, /unchanged/);
  assert.equal(J(P.getServiceHealth('checkout')).status, 'down');
});

test('full scenario: report is generated, grounded in the data, and audit log is complete', () => {
  reset();
  const calls = [];
  const call = (name, ...args) => { calls.push(name); return P[name](...args); };

  call('listServices');
  call('getServiceHealth', 'checkout');
  call('getRecentLogs', 'checkout', 15);
  call('searchLogs', 'payments', 'timeout');
  call('getDeployHistory', 'payments');
  call('correlateDeploysWithErrors', 'checkout');
  const ap = J(call('requestApproval', 'rollback', 'payments', 'v2.4.1 timeout change'));
  call('rollbackDeploy', 'payments', 'v2.4.0', ap.approvalId); // refused: pending
  humanApprove(ap.approvalId);
  call('getApprovalStatus', ap.approvalId);
  call('rollbackDeploy', 'payments', 'v2.4.0', ap.approvalId);
  call('getServiceHealth', 'checkout');
  const report = call('writeIncidentReport', 'Checkout failures were caused by payments v2.4.1 lowering the gateway timeout. Rolled back.');

  for (const section of ['## Summary', '## Impact', '## Timeline', '## Root cause', '## Resolution', '## Follow-ups']) {
    assert.ok(report.includes(section), 'report has ' + section);
  }
  assert.match(report, /payments v2\.4\.1/);
  assert.match(report, /Reduce gateway timeout 30s to 2s/);
  assert.match(report, /SEV-1/);
  assert.match(report, /human approval APR-/);
  assert.match(report, /refused by the approval gate: 1/);
  assert.match(report, /Recovery was verified/);
  assert.match(report, /notifications: status healthy/);
  assert.match(report, /search: status degraded/);
  const saved = fs.readdirSync(path.join(TMP, 'reports')).filter((f) => f.endsWith('.md'));
  assert.equal(saved.length, 1, 'report saved to disk');
  assert.ok(fs.readFileSync(path.join(TMP, 'reports', saved[0]), 'utf8').includes('# Incident Report INC-20250612-001'));

  const audit = J(call('getAuditLog'));
  const agentMethods = audit.entries.filter((e) => e.actor === 'agent').map((e) => e.method);
  assert.deepEqual(agentMethods, calls, 'every call, in order, including getAuditLog itself');
  assert.equal(audit.totalEntries, audit.entries.length);
  const human = audit.entries.filter((e) => e.actor === 'human');
  assert.equal(human.length, 1);
  assert.equal(human[0].method, 'HUMAN:approve');
  const refused = audit.entries.filter((e) => e.outcome === 'refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].method, 'rollbackDeploy');
  for (const e of audit.entries) {
    for (const k of ['seq', 'timestamp', 'actor', 'method', 'args', 'outcome']) assert.ok(k in e, 'entry has ' + k);
    assert.ok(['success', 'refused', 'error'].includes(e.outcome));
  }
  const ts = audit.entries.map((e) => e.timestamp);
  assert.deepEqual(ts.slice().sort(), ts, 'chronological');
});

test('module follows Graftcode rules: one exported class, documented static methods, no glue code, no deps', () => {
  const mod = require('../index.js');
  assert.deepEqual(Object.keys(mod), ['OnCallPilot']);
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

  const methods = Object.getOwnPropertyNames(P).filter((n) => typeof P[n] === 'function' && !['length', 'name', 'prototype'].includes(n));
  assert.equal(methods.length, 12);
  assert.deepEqual(Object.getOwnPropertyNames(P.prototype), ['constructor'], 'no instance methods');

  for (const name of methods) {
    const re = new RegExp('(/\\*\\*(?:(?!\\*/)[\\s\\S])*\\*/)\\s*static\\s+' + name + '\\(([^)]*)\\)');
    const m = src.match(re);
    assert.ok(m, name + ' has a JSDoc block');
    const doc = m[1];
    const arity = m[2].trim() ? m[2].split(',').length : 0;
    const params = (doc.match(/@param \{(string|number|boolean)\}/g) || []).length;
    assert.equal(params, arity, name + ': every parameter has a typed @param');
    assert.match(doc, /@returns \{string\}/, name + ' has @returns');
    assert.ok(doc.split('\n')[1].trim().length > 60, name + ' has a real description for the agent');
    // the gateway analyzer embeds comments into JSON by hand: keep them free of characters that need escaping
    assert.ok(!/["\\\t]/.test(doc), name + ': JSDoc contains no double quotes, backslashes or tabs');
    assert.ok(!/@param \{(object|any|\*)\}/.test(doc));
  }
  const classBody = src.slice(src.indexOf('class OnCallPilot')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\bthis\b/.test(classBody), 'static methods must not rely on this');

  // zero MCP / REST glue anywhere in the shipped source
  const files = [];
  (function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'data', '.git', 'test', 'docs'].includes(f.name)) continue;
      const full = path.join(dir, f.name);
      if (f.isDirectory()) walk(full); else if (f.name.endsWith('.js')) files.push(full);
    }
  })(ROOT);
  const banned = /jsonrpc|tools\/list|tools\/call|@modelcontextprotocol|require\(['"]express|require\(['"]http|createServer|app\.(get|post)\(/;
  for (const f of files) assert.ok(!banned.test(fs.readFileSync(f, 'utf8')), path.relative(ROOT, f) + ' contains no MCP or REST glue');

  const pkg = J(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'index.js');
  assert.ok(!pkg.dependencies && !pkg.devDependencies, 'zero npm dependencies');
});
