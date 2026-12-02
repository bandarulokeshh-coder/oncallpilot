'use strict';
// Business logic. Every function returns { result, note } or throws UserError.
// Nothing here is exported through index.js directly: index.js wraps each call with auditing.

const store = require('./store');
const approvals = require('./approvals');
const { MIN, round, mean, deriveStatus, iso, hhmmss, normVersion, ago, UserError } = require('./util');

const LOG_CAP = 40;
const CORR_WINDOW_MIN = 15;

// ---------- lookups ----------

function getService(name) {
  const svc = String(name || '').trim().toLowerCase();
  const services = store.read('services');
  const found = services.find((s) => s.name === svc);
  if (!found) {
    throw new UserError("Unknown service '" + name + "'.", { hint: 'Valid services: ' + services.map((s) => s.name).join(', ') });
  }
  return found;
}

function dependentsOf(name, services) {
  return services.filter((s) => s.dependsOn.includes(name)).map((s) => s.name);
}

function upstreamOf(name, services, seen) {
  const out = seen || new Set();
  const svc = services.find((s) => s.name === name);
  for (const dep of svc ? svc.dependsOn : []) {
    if (!out.has(dep)) {
      out.add(dep);
      upstreamOf(dep, services, out);
    }
  }
  return out;
}

function fmtLog(l) {
  return l.ts + ' ' + l.level.padEnd(5) + ' ' + (l.requestId ? '[' + l.requestId + '] ' : '') + l.message;
}

// ---------- investigation (read-only) ----------

function listServices() {
  const services = store.read('services');
  const rows = services.map((s) => ({
    service: s.name,
    status: s.status,
    errorRatePercent: s.errorRatePercent,
    p95LatencyMs: s.p95LatencyMs,
    currentVersion: s.currentVersion,
  }));
  const bad = rows.filter((r) => r.status !== 'healthy');
  return {
    result: {
      services: rows,
      summary: rows.length + ' services: ' + rows.filter((r) => r.status === 'healthy').length + ' healthy, ' +
        rows.filter((r) => r.status === 'degraded').length + ' degraded, ' + rows.filter((r) => r.status === 'down').length + ' down.',
      tip: bad.length ? 'Start with the service whose status is worst, then use getServiceHealth, getRecentLogs and correlateDeploysWithErrors.' : 'All services healthy.',
    },
    note: bad.length + ' not healthy',
  };
}

function getServiceHealth(service) {
  const s = getService(service);
  const services = store.read('services');
  const series = store.read('metrics')[s.name] || [];
  const last10 = series.slice(-10);
  return {
    result: {
      service: s.name,
      status: s.status,
      errorRatePercent: s.errorRatePercent,
      p95LatencyMs: s.p95LatencyMs,
      uptimePercent30d: s.uptimePercent,
      currentVersion: s.currentVersion,
      lastDeployAt: s.lastDeployAt,
      dependsOn: s.dependsOn,
      dependents: dependentsOf(s.name, services),
      errorRateLast10Samples: last10.map((x) => x.errorRatePercent),
      lastSampleAt: last10.length ? last10[last10.length - 1].t : null,
    },
    note: s.name + ' ' + s.status + ' err=' + s.errorRatePercent + '%',
  };
}

function clockNow(ctx) {
  return ctx.now;
}

function getRecentLogs(service, minutes, ctx) {
  const s = getService(service);
  const m = Number(minutes);
  if (!isFinite(m) || m <= 0 || m > 24 * 60) throw new UserError('minutes must be a number between 1 and 1440.');
  const to = clockNow(ctx);
  const from = to - m * MIN;
  const matched = store.read('logs').filter((l) => l.service === s.name && Date.parse(l.ts) >= from && Date.parse(l.ts) <= to);
  matched.sort((a, b) => (a.ts < b.ts ? 1 : -1)); // newest first
  const counts = { INFO: 0, WARN: 0, ERROR: 0 };
  matched.forEach((l) => { counts[l.level] = (counts[l.level] || 0) + 1; });
  const shown = matched.slice(0, LOG_CAP);
  return {
    result: {
      service: s.name,
      window: iso(from) + ' .. ' + iso(to),
      totalLinesInWindow: matched.length,
      levelCounts: counts,
      returned: shown.length,
      note: matched.length > shown.length ? 'Showing the newest ' + shown.length + ' lines. Use searchLogs to dig into a specific pattern.' : 'All lines in window shown.',
      lines: shown.map(fmtLog),
    },
    note: s.name + ' ' + m + 'min: ' + matched.length + ' lines (' + counts.ERROR + ' errors)',
  };
}

function searchLogs(service, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new UserError('query must be a non-empty string.');
  const name = String(service || '').trim().toLowerCase();
  if (name !== 'all') getService(name);
  const matched = store.read('logs').filter((l) =>
    (name === 'all' || l.service === name) &&
    (l.message.toLowerCase().includes(q) || l.level.toLowerCase() === q || (l.requestId || '').toLowerCase() === q));
  matched.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  const shown = matched.slice(0, LOG_CAP);
  return {
    result: {
      service: name,
      query: query,
      totalMatches: matched.length,
      returned: shown.length,
      lines: shown.map((l) => (name === 'all' ? l.service + ' ' : '') + fmtLog(l)),
    },
    note: matched.length + ' matches for ' + q,
  };
}

function getDeployHistory(service, ctx) {
  const s = getService(service);
  const hist = store.read('deploys')[s.name] || [];
  const newestFirst = hist.slice().sort((a, b) => (a.deployedAt < b.deployedAt ? 1 : -1));
  // After a rollback the same version appears twice; only the newest entry is the live one.
  const currentIdx = newestFirst.findIndex((d) => d.version === s.currentVersion);
  const rows = newestFirst.map((d, i) => ({
    version: d.version,
    deployedAt: d.deployedAt,
    ageAtNow: ago(clockNow(ctx) - Date.parse(d.deployedAt)) + ' ago',
    author: d.author,
    changeSummary: d.changeSummary,
    current: i === currentIdx,
  }));
  return { result: { service: s.name, deploysNewestFirst: rows }, note: rows.length + ' deploys' };
}

// ---------- correlation ----------

function rollingPeak(samples) {
  if (samples.length < 3) return mean(samples.map((x) => x.errorRatePercent));
  let peak = -Infinity;
  for (let i = 2; i < samples.length; i++) {
    const avg = (samples[i].errorRatePercent + samples[i - 1].errorRatePercent + samples[i - 2].errorRatePercent) / 3;
    if (avg > peak) peak = avg;
  }
  return peak;
}

// Compares error rate in the 15 minutes before a deploy with the peak (3-sample rolling mean) in the
// 15 minutes after, for the deployed service and everything that depends on it.
function measureDeploy(deploy, deployedSvc, services, metrics, logs, nowMs) {
  const d = Date.parse(deploy.deployedAt);
  const impacted = [deployedSvc].concat(dependentsOf(deployedSvc, services));
  let best = null;
  for (const name of impacted) {
    const series = metrics[name] || [];
    const before = series.filter((x) => { const t = Date.parse(x.t); return t >= d - CORR_WINDOW_MIN * MIN && t < d; });
    const after = series.filter((x) => { const t = Date.parse(x.t); return t >= d && t <= d + CORR_WINDOW_MIN * MIN; });
    if (before.length < 5 || after.length < 3) continue;
    const beforeAvg = mean(before.map((x) => x.errorRatePercent));
    const afterPeak = rollingPeak(after);
    const threshold = beforeAvg + Math.max(2, beforeAvg * 3);
    const onset = after.find((x) => x.errorRatePercent >= threshold);
    const m = {
      service: name,
      before: round(beforeAvg, 2),
      afterPeak: round(afterPeak, 2),
      delta: afterPeak - beforeAvg,
      lagMin: onset ? Math.round((Date.parse(onset.t) - d) / MIN) : null,
      onsetAt: onset ? onset.t : null,
    };
    if (!best || m.delta > best.delta) best = m;
  }
  if (!best) return null;

  // Evidence: ERROR log lines on the impacted service after the deploy that mention the deployed service
  const evidenceLines = logs.filter((l) =>
    l.service === best.service && l.level === 'ERROR' && Date.parse(l.ts) >= d &&
    (best.service === deployedSvc || l.message.toLowerCase().includes(deployedSvc)));
  best.evidenceCount = evidenceLines.length;
  best.evidenceSample = evidenceLines.slice(0, 2).map(fmtLog);

  let confidence;
  const parts = [];
  if (best.delta < 2) {
    confidence = Math.max(0, Math.min(9, Math.round(best.delta * 5)));
  } else {
    const magnitude = Math.min(55, Math.round(best.delta * 1.5));
    const timing = best.lagMin === null ? 0 : best.lagMin <= 10 ? 20 : best.lagMin <= 30 ? 10 : 0;
    const topology = best.service === deployedSvc ? 10 : 5;
    const evidence = Math.min(15, Math.round(best.evidenceCount / 3));
    confidence = Math.min(99, magnitude + timing + topology + evidence);
    parts.push('magnitude ' + magnitude, 'timing ' + timing, 'dependency ' + topology, 'log evidence ' + evidence);
  }
  best.confidence = confidence;
  best.scoreBreakdown = parts.length ? parts.join(', ') + ' (sum capped at 99)' : 'no measurable error-rate increase';
  best.deployedAtMs = d;
  return best;
}

function reasonText(deploy, deployedSvc, m) {
  const label = deployedSvc + ' ' + deploy.version;
  if (m.delta < 2) {
    return label + ' (deployed ' + hhmmss(m.deployedAtMs) + ' by ' + deploy.author + '): ' + m.service + ' error rate stayed at about ' + m.before +
      '% before and after (peak ' + m.afterPeak + '%). No measurable impact.';
  }
  const where = m.service === deployedSvc ? m.service : m.service + ' (which depends on ' + deployedSvc + ')';
  return where.charAt(0).toUpperCase() + where.slice(1) + ' error rate rose from ' + m.before + '% to ' + m.afterPeak + '% ' +
    (m.lagMin === null ? 'after' : 'starting ' + m.lagMin + ' min after') + ' ' + label + ' was deployed at ' + hhmmss(m.deployedAtMs) +
    ' by ' + deploy.author + ' (change: ' + deploy.changeSummary + '). ' + m.evidenceCount + ' ERROR log lines on ' + m.service +
    (m.service === deployedSvc ? '' : ' reference ' + deployedSvc) + ' since the deploy.';
}

// Pure computation, shared with the report builder. Does not touch the audit log.
function computeCorrelation(serviceName, ctx) {
  const services = store.read('services');
  const metrics = store.read('metrics');
  const logs = store.read('logs');
  const deploysAll = store.read('deploys');
  const meta = store.read('meta');
  const target = services.find((s) => s.name === serviceName);
  const candidates = [target.name].concat(Array.from(upstreamOf(target.name, services)));
  const nowMs = clockNow(ctx);
  const analysed = [];
  const notAnalysable = [];

  for (const svcName of candidates) {
    for (const dep of deploysAll[svcName] || []) {
      const m = measureDeploy(dep, svcName, services, metrics, logs, nowMs);
      if (!m) {
        notAnalysable.push(svcName + ' ' + dep.version + ' (' + ago(nowMs - Date.parse(dep.deployedAt)) + ' ago, not enough metric history around this deploy to compare)');
        continue;
      }
      analysed.push({
        service: svcName,
        version: dep.version,
        deployedAt: dep.deployedAt,
        author: dep.author,
        changeSummary: dep.changeSummary,
        isRollback: !!dep.isRollback,
        confidence: m.confidence,
        reason: dep.isRollback
          ? svcName + ' ' + dep.version + ' is a rollback executed at ' + hhmmss(m.deployedAtMs) + '. ' + m.service + ' error rate went from ' + m.before + '% to ' + m.afterPeak + '% afterwards.'
          : reasonText(dep, svcName, m),
        impact: { affectedService: m.service, beforeErrorRatePercent: m.before, afterPeakErrorRatePercent: m.afterPeak, onsetLagMinutes: m.lagMin },
        scoreBreakdown: m.scoreBreakdown,
        evidenceSample: m.evidenceSample,
      });
    }
  }
  analysed.sort((a, b) => b.confidence - a.confidence);
  const top = analysed.length && analysed[0].confidence >= 30 ? analysed[0] : null;
  return { top, analysed, notAnalysable, faulty: meta.scenario.faultyDeploy, services };
}

function correlateDeploysWithErrors(service, ctx) {
  const s = getService(service);
  const c = computeCorrelation(s.name, ctx);
  const result = {
    service: s.name,
    method: 'Compared mean error rate in the 15 min before each deploy with the peak 3-minute average in the 15 min after, for the deployed service and its dependents. Checked deploys of ' +
      s.name + ' and its upstream dependencies (' + (Array.from(upstreamOf(s.name, c.services)).join(', ') || 'none') + ').',
    mostSuspicious: null,
    otherDeploysChecked: c.analysed.slice(c.top ? 1 : 0, 6).map((a) => ({
      deploy: a.service + ' ' + a.version, confidence: a.confidence, reason: a.reason,
    })),
    notAnalysable: c.notAnalysable,
  };
  if (c.top) {
    const t = c.top;
    const hist = store.read('deploys')[t.service] || [];
    const sorted = hist.slice().sort((a, b) => (a.deployedAt < b.deployedAt ? -1 : 1));
    const idx = sorted.findIndex((d) => d.version === t.version);
    const prev = idx > 0 ? sorted[idx - 1].version : null;
    const cur = store.read('services').find((x) => x.name === t.service).currentVersion;
    result.mostSuspicious = {
      service: t.service, version: t.version, deployedAt: t.deployedAt, author: t.author, changeSummary: t.changeSummary,
      confidence: t.confidence, reason: t.reason, impact: t.impact, scoreBreakdown: t.scoreBreakdown, evidenceSample: t.evidenceSample,
      previousVersion: prev,
    };
    if (t.isRollback) {
      result.recommendation = 'The top-ranked event is a rollback that already happened; nothing further to roll back. Verify recovery with getServiceHealth.';
    } else if (cur !== t.version) {
      result.recommendation = t.service + ' is no longer on ' + t.version + ' (currently ' + cur + '), so this deploy has already been rolled back. Verify recovery with getServiceHealth.';
    } else if (prev) {
      result.recommendation = 'Likely fix: roll back ' + t.service + ' to ' + prev + '. This is a gated action: call requestApproval(action=rollback, service=' + t.service +
        ', reason=<evidence above>), wait for a human to approve, then call rollbackDeploy(' + t.service + ', ' + prev + ', approvalId).';
    } else {
      result.recommendation = 'No earlier version to roll back to. Consider a forward fix.';
    }
  } else {
    result.recommendation = 'No deploy stands out (best confidence ' + (c.analysed.length ? c.analysed[0].confidence : 0) + '/100). The cause is probably not a recent deploy; check logs and dependencies.';
  }
  return { result, note: t_note(c) };
}

function t_note(c) {
  return c.top ? 'top suspect ' + c.top.service + ' ' + c.top.version + ' confidence=' + c.top.confidence : 'no suspect above threshold';
}

// ---------- gated actions ----------

function requestApproval(action, service, reason, ctx) {
  return approvals.request(action, service, reason, ctx);
}

function getApprovalStatus(approvalId) {
  return approvals.status(approvalId);
}

function recover(ctx, fromService, fromVersion) {
  const meta = store.read('meta');
  const sc = meta.scenario;
  if (sc.recoveredAt || sc.faultyDeploy.service !== fromService || sc.faultyDeploy.version !== fromVersion) return false;
  const services = store.read('services');
  const metrics = store.read('metrics');
  const logs = store.read('logs');
  const nowMs = clockNow(ctx);
  for (const name of sc.affectedServices) {
    const base = sc.baseline[name];
    const svc = services.find((s) => s.name === name);
    svc.errorRatePercent = base.errorRatePercent;
    svc.p95LatencyMs = base.p95LatencyMs;
    svc.status = deriveStatus(svc.errorRatePercent, svc.p95LatencyMs);
    const last = metrics[name][metrics[name].length - 1];
    metrics[name].push({ t: iso(Math.max(nowMs, Date.parse(last.t) + MIN)), errorRatePercent: base.errorRatePercent, p95LatencyMs: base.p95LatencyMs, rpm: last.rpm });
  }
  const add = (service, level, message, offset) => logs.push({ ts: iso(nowMs + offset), service, level, requestId: null, message });
  add('payments', 'INFO', 'Rollback to ' + store.read('deploys').payments.slice(-1)[0].version + ' complete: 3/3 pods healthy, gateway.timeout_ms=30000', 0);
  add('payments', 'INFO', 'acquirer calls completing normally, p95=' + sc.baseline.payments.p95LatencyMs + 'ms', 1000);
  add('checkout', 'INFO', 'Circuit breaker closed for upstream=payments', 2000);
  add('checkout', 'INFO', 'POST /api/checkout 200 in ' + sc.baseline.checkout.p95LatencyMs + 'ms (error rate back to baseline)', 3000);
  store.write('services', services);
  store.write('metrics', metrics);
  store.write('logs', logs);
  meta.scenario.recoveredAt = iso(nowMs);
  store.write('meta', meta);
  return true;
}

function rollbackDeploy(service, targetVersion, approvalId, ctx) {
  const svcName = String(service || '').trim().toLowerCase();
  getService(svcName); // validates the service name before touching the gate
  const target = normVersion(targetVersion);
  const deploys = store.read('deploys');
  const hist = deploys[svcName];
  if (!hist.some((d) => d.version === target)) {
    throw new UserError("Unknown version '" + targetVersion + "' for " + svcName + '. Known versions: ' + hist.map((d) => d.version).join(', ') + '.');
  }
  const services0 = store.read('services');
  const cur0 = services0.find((s) => s.name === svcName);
  if (cur0.currentVersion === target) throw new UserError(svcName + ' is already running ' + target + '. Nothing to roll back.');

  approvals.consume(approvalId, 'rollback', svcName, ctx); // throws a refusal if the gate is not satisfied

  const services = store.read('services');
  const svc = services.find((s) => s.name === svcName);
  const from = svc.currentVersion;
  hist.push({
    version: target, deployedAt: iso(ctx.now),
    author: 'oncallpilot (approved rollback ' + String(approvalId).toUpperCase() + ')',
    changeSummary: 'Rollback from ' + from + ' to ' + target, isRollback: true,
  });
  svc.currentVersion = target;
  svc.lastDeployAt = iso(ctx.now);
  store.write('deploys', deploys);
  store.write('services', services);
  const logs = store.read('logs');
  logs.push({ ts: iso(ctx.now), service: svcName, level: 'INFO', requestId: null, message: 'Rollback ' + from + ' -> ' + target + ' started (approval ' + String(approvalId).toUpperCase() + ')' });
  store.write('logs', logs);

  const recovered = recover(ctx, svcName, from);
  const after = store.read('services').filter((s) => ['checkout', 'payments'].includes(s.name)).map((s) => ({
    service: s.name, status: s.status, errorRatePercent: s.errorRatePercent, p95LatencyMs: s.p95LatencyMs,
  }));
  return {
    result: {
      rolledBack: true, service: svcName, fromVersion: from, toVersion: target, approvalId: String(approvalId).toUpperCase(),
      effect: recovered
        ? 'Faulty deploy removed. Error rates and latency returned to baseline on the affected services.'
        : 'Rollback applied, but ' + from + ' was not the faulty deploy, so health metrics are unchanged.',
      healthNow: after,
      nextStep: 'Verify with getServiceHealth for the impacted services, then call writeIncidentReport.',
    },
    note: 'rolled back ' + svcName + ' ' + from + ' -> ' + target + (recovered ? ' (recovery observed)' : ' (no metric change)'),
  };
}

function restartService(service, approvalId, ctx) {
  const svcName = String(service || '').trim().toLowerCase();
  getService(svcName);
  approvals.consume(approvalId, 'restart', svcName, ctx);
  const services = store.read('services');
  const svc = services.find((s) => s.name === svcName);
  svc.lastRestartAt = iso(ctx.now);
  store.write('services', services);
  const logs = store.read('logs');
  logs.push({ ts: iso(ctx.now), service: svcName, level: 'INFO', requestId: null, message: 'Service restarted (approval ' + String(approvalId).toUpperCase() + ')' });
  store.write('logs', logs);
  const meta = store.read('meta');
  const stillBroken = !meta.scenario.recoveredAt && meta.scenario.affectedServices.includes(svcName);
  return {
    result: {
      restarted: true, service: svcName, approvalId: String(approvalId).toUpperCase(),
      effect: stillBroken
        ? 'Restart completed but error rate and latency are unchanged: the root cause is not a stuck process.'
        : 'Restart completed. No change in health metrics.',
      healthNow: { status: svc.status, errorRatePercent: svc.errorRatePercent, p95LatencyMs: svc.p95LatencyMs },
    },
    note: 'restarted ' + svcName + (stillBroken ? ' (no improvement)' : ''),
  };
}

// ---------- audit ----------

function auditView() {
  const entries = store.read('audit');
  return {
    totalEntries: entries.length,
    note: 'Chronological. Includes human approval decisions (actor=human).',
    entries: entries.map((e) => ({ seq: e.seq, timestamp: e.timestamp, actor: e.actor, method: e.method, args: e.args, outcome: e.outcome, detail: e.detail })),
  };
}

module.exports = {
  listServices, getServiceHealth, getRecentLogs, searchLogs, getDeployHistory, correlateDeploysWithErrors,
  requestApproval, getApprovalStatus, rollbackDeploy, restartService, auditView,
  computeCorrelation, fmtLog, getService,
};
