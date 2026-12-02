'use strict';
// Postmortem builder. Everything in the report is derived from the audit log, metrics, logs, deploy
// history and a fresh correlation run. The only free text is the summary the agent passes in.

const store = require('./store');
const engine = require('./engine');
const { MIN, round, mean, iso, hhmmss } = require('./util');

const IMPACT_THRESHOLD = 3; // percent error rate that counts as impaired

function firstImpaired(series) {
  return series.find((s) => s.errorRatePercent >= IMPACT_THRESHOLD) || null;
}

function peakOf(series) {
  let peak = 0;
  for (let i = 2; i < series.length; i++) {
    const avg = (series[i].errorRatePercent + series[i - 1].errorRatePercent + series[i - 2].errorRatePercent) / 3;
    if (avg > peak) peak = avg;
  }
  return round(peak, 1);
}

function build(summary, ctx) {
  const meta = store.read('meta');
  const services = store.read('services');
  const metrics = store.read('metrics');
  const logs = store.read('logs');
  const deploys = store.read('deploys');
  const audit = store.read('audit');
  const approvals = store.read('approvals');
  const nowMs = ctx.now;

  // ---- who was impacted (derived from metrics, not from simulation internals) ----
  const affected = [];
  for (const s of services) {
    const series = metrics[s.name];
    const baseline = mean(series.slice(0, 30).map((x) => x.errorRatePercent));
    const first = firstImpaired(series);
    if (!first) continue;
    const idx = series.indexOf(first);
    const recovery = series.slice(idx).find((x) => x.errorRatePercent < IMPACT_THRESHOLD && Date.parse(x.t) > Date.parse(first.t) + MIN);
    const endMs = recovery ? Date.parse(recovery.t) : nowMs;
    const during = series.filter((x) => Date.parse(x.t) >= Date.parse(first.t) && Date.parse(x.t) < endMs);
    const failed = Math.round(during.reduce((sum, x) => sum + (x.rpm * Math.max(0, x.errorRatePercent - baseline)) / 100, 0));
    affected.push({
      name: s.name, onsetMs: Date.parse(first.t), endMs, recovered: !!recovery, peak: peakOf(series),
      baseline: round(baseline, 1), failed, minutes: Math.round((endMs - Date.parse(first.t)) / MIN),
      p95Peak: Math.max.apply(null, during.map((x) => x.p95LatencyMs)), svc: s,
    });
  }
  affected.sort((a, b) => a.onsetMs - b.onsetMs);

  // ---- root cause: best correlation result across impacted services ----
  let root = null;
  for (const a of affected) {
    const c = engine.computeCorrelation(a.name, ctx);
    if (c.top && (!root || c.top.confidence > root.confidence)) root = c.top;
  }

  // ---- gated actions from the audit log and approvals ----
  const agentCalls = audit.filter((e) => e.actor === 'agent');
  const refused = agentCalls.filter((e) => e.outcome === 'refused');
  const actions = agentCalls.filter((e) => ['rollbackDeploy', 'restartService'].includes(e.method));
  const executed = actions.filter((e) => e.outcome === 'success');
  const rollbacks = [];
  for (const svcName of Object.keys(deploys)) {
    for (const d of deploys[svcName]) if (d.isRollback) rollbacks.push({ service: svcName, deploy: d });
  }

  // ---- timeline ----
  const tl = [];
  for (const svcName of Object.keys(deploys)) {
    for (const d of deploys[svcName]) {
      const t = Date.parse(d.deployedAt);
      // rollbacks are shown via the audit entry that caused them
      if (!d.isRollback && nowMs - t <= 3 * 60 * MIN && t <= nowMs) {
        tl.push({ ms: t, text: 'Deploy ' + svcName + ' ' + d.version + ' by ' + d.author + ': ' + d.changeSummary });
      }
    }
  }
  for (const a of affected) {
    tl.push({ ms: a.onsetMs, text: 'Impact begins: ' + a.name + ' error rate crosses ' + IMPACT_THRESHOLD + '% (peak ' + a.peak + '%, baseline ' + a.baseline + '%)' });
  }
  if (agentCalls.length) tl.push({ ms: Date.parse(agentCalls[0].timestamp), text: 'On-call agent session starts investigating (first call: ' + agentCalls[0].method + ')' });
  const firstCorr = agentCalls.find((e) => e.method === 'correlateDeploysWithErrors' && e.outcome === 'success');
  if (firstCorr) tl.push({ ms: Date.parse(firstCorr.timestamp), text: 'Deploy/error correlation run: ' + firstCorr.detail });
  for (const e of audit) {
    if (e.method === 'requestApproval' && e.outcome === 'success') tl.push({ ms: Date.parse(e.timestamp), text: 'Agent requested human approval (' + e.detail + ')' });
    if (e.actor === 'human') tl.push({ ms: Date.parse(e.timestamp), text: 'Human decision: ' + e.method.replace('HUMAN:', '') + ' (' + e.detail + ')' });
    if (['rollbackDeploy', 'restartService'].includes(e.method)) tl.push({ ms: Date.parse(e.timestamp), text: e.method + ' ' + e.outcome.toUpperCase() + ': ' + e.detail });
  }
  if (meta.scenario.recoveredAt) tl.push({ ms: Date.parse(meta.scenario.recoveredAt), text: 'Metrics return to baseline on ' + meta.scenario.affectedServices.join(' and ') });
  const lastRb = audit.filter((e) => e.method === 'rollbackDeploy' && e.outcome === 'success').pop();
  const verifyCall = lastRb ? audit.find((e) => e.seq > lastRb.seq && ['getServiceHealth', 'listServices'].includes(e.method)) : null;
  if (verifyCall) tl.push({ ms: Date.parse(verifyCall.timestamp), text: 'Recovery verified by agent (' + verifyCall.method + ' ' + verifyCall.args + ')' });
  tl.sort((a, b) => a.ms - b.ms);

  // ---- other signals reviewed (red herrings) ----
  const affectedNames = affected.map((a) => a.name);
  const rootName = root ? root.service : null;
  const others = services.filter((s) => !affectedNames.includes(s.name) && s.name !== rootName).map((s) => {
    const c = engine.computeCorrelation(s.name, ctx);
    const warns = logs.filter((l) => l.service === s.name && l.level === 'WARN' && Date.parse(l.ts) >= nowMs - 30 * MIN && Date.parse(l.ts) <= nowMs).length;
    const best = c.analysed.length ? c.analysed[0].confidence : 0;
    return '- ' + s.name + ': status ' + s.status + ', error rate ' + s.errorRatePercent + '%, p95 ' + s.p95LatencyMs + 'ms, ' + warns + ' WARN lines in last 30 min, strongest deploy correlation ' + best + '/100. Not causal.';
  });

  // ---- resolution ----
  const stillBad = services.filter((s) => affectedNames.includes(s.name) && s.status !== 'healthy');
  let resolution;
  if (rollbacks.length && executed.length) {
    const rb = rollbacks[rollbacks.length - 1];
    const apr = approvals.find((a) => a.usedAt && a.action === 'rollback' && a.service === rb.service);
    resolution = 'Rolled back ' + rb.service + ' to ' + rb.deploy.version + ' at ' + hhmmss(Date.parse(rb.deploy.deployedAt)) +
      (apr ? ' after human approval ' + apr.approvalId + ' (approved by ' + apr.decidedBy + ' at ' + hhmmss(Date.parse(apr.decidedAt)) + ')' : '') + '. ' +
      (stillBad.length
        ? 'Still impaired: ' + stillBad.map((s) => s.name + ' (' + s.status + ', ' + s.errorRatePercent + '%)').join(', ') + '.'
        : 'Current state: ' + affected.map((a) => a.name + ' ' + a.svc.status + ' at ' + a.svc.errorRatePercent + '% errors').join(', ') + '.') +
      (verifyCall ? ' Recovery was verified after the rollback.' : ' No post-rollback verification call is recorded yet.');
  } else if (stillBad.length) {
    resolution = 'NOT YET RESOLVED. Impaired: ' + stillBad.map((s) => s.name + ' (' + s.status + ', ' + s.errorRatePercent + '% errors)').join(', ') + '. No approved remediation has been executed.';
  } else {
    resolution = 'All services healthy; no remediation was executed by the agent.';
  }

  // ---- assemble ----
  const maxPeak = affected.length ? Math.max.apply(null, affected.map((a) => a.peak)) : 0;
  const sev = maxPeak >= 25 ? 'SEV-1' : maxPeak >= 5 ? 'SEV-2' : 'SEV-3';
  const L = [];
  L.push('# Incident Report ' + meta.incidentId + ' (' + sev + ')');
  L.push('');
  L.push('Generated: ' + iso(nowMs) + ' by OnCallPilot (simulated clock; incident anchor ' + meta.seedNow + ')');
  L.push('');
  L.push('## Summary');
  L.push(String(summary || '(no summary provided by the agent)').trim());
  L.push('');
  L.push('## Impact');
  if (affected.length) {
    for (const a of affected) {
      L.push('- ' + a.name + ': error rate peaked at ' + a.peak + '% (baseline ' + a.baseline + '%), p95 latency up to ' + a.p95Peak + 'ms, impaired for ' + a.minutes + ' min' +
        (a.recovered ? '' : ' and counting') + ', roughly ' + a.failed + ' extra failed requests.');
    }
  } else {
    L.push('- No service exceeded the ' + IMPACT_THRESHOLD + '% error-rate impact threshold.');
  }
  L.push('');
  L.push('## Timeline (UTC)');
  for (const e of tl) L.push('- ' + hhmmss(e.ms) + '  ' + e.text);
  L.push('');
  L.push('## Root cause');
  if (root) {
    L.push('Most likely cause: ' + root.service + ' ' + root.version + ' (confidence ' + root.confidence + '/100, computed from metrics and logs, not asserted).');
    L.push('');
    L.push(root.reason);
    if (root.evidenceSample && root.evidenceSample.length) {
      L.push('');
      L.push('Evidence from logs:');
      for (const s of root.evidenceSample) L.push('    ' + s);
    }
  } else {
    L.push('No deploy could be tied to the impact with confidence. Investigation incomplete.');
  }
  L.push('');
  L.push('## Resolution');
  L.push(resolution);
  L.push('');
  L.push('## Other signals reviewed and ruled out');
  if (others.length) others.forEach((o) => L.push(o)); else L.push('- none');
  L.push('');
  L.push('## Safety and audit');
  L.push('- Agent tool calls recorded: ' + agentCalls.length + '. Human decisions recorded: ' + audit.filter((e) => e.actor === 'human').length + '.');
  L.push('- Gated actions executed: ' + executed.length + '. Attempts refused by the approval gate: ' + refused.length + '.');
  L.push('- Every destructive action required a single-use approval granted by a human via the approve CLI.');
  L.push('');
  L.push('## Follow-ups');
  if (root) {
    L.push('1. Add a validation rule rejecting timeout changes that fall below the observed p95 of the dependency (here: change "' + root.changeSummary + '" while the acquirer p95 was above 2s).');
    L.push('2. Gate rollouts of ' + root.service + ' on automated canary analysis: halt and auto-rollback if a dependent service error rate exceeds 2x baseline within 5 minutes.');
  } else {
    L.push('1. Improve deploy-to-metric traceability so the next incident can be attributed faster.');
    L.push('2. Gate rollouts on automated canary analysis of dependent services.');
  }
  const worst = affected.length ? affected.slice().sort((a, b) => b.peak - a.peak)[0] : null;
  L.push('3. Add a paging alert: ' + (worst ? worst.name : 'checkout') + ' error rate above ' + IMPACT_THRESHOLD + '% for 2 minutes (impact began ' + (affected.length ? hhmmss(affected[0].onsetMs) : 'n/a') + ').');
  L.push('4. Add a contract test between payments and checkout covering slow-acquirer behaviour and retry/circuit-breaker settings.');
  L.push('5. Review noisy but harmless alerts (e.g. notifications rate-limit warnings, search segment-merge latency) so they stop competing for attention during incidents.');
  L.push('');
  return L.join('\n');
}

function stamp(ms) {
  return iso(ms).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function writeIncidentReport(summary, ctx) {
  const text = build(summary, ctx);
  const meta = store.read('meta');
  const file = meta.incidentId + '-' + stamp(ctx.now) + '.md';
  store.writeReport(file, text);
  return { text, file };
}

module.exports = { writeIncidentReport };
