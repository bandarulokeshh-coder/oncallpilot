'use strict';

// OnCallPilot: an incident-response toolkit written as plain public static methods.
// There is intentionally NO MCP, REST, or schema code in this repository. Graftcode Gateway reads this
// class and exposes every public static method as an MCP tool. All logic lives in ./lib (not exported).
// Every method returns a JSON string so agents always get predictable, fully readable output.

const { run } = require('./lib/runtime');
const engine = require('./lib/engine');
const reports = require('./lib/report');

class OnCallPilot {
  /**
   * START HERE; lists every service with its current status (healthy, degraded or down), error rate, p95 latency and version; use it first to see what is broken, then drill into the worst service.
   * @returns {string} JSON with a services array and a one-line summary.
   */
  static listServices() {
    return run('listServices', {}, () => engine.listServices());
  }

  /**
   * Get detailed health for one service: status, errorRatePercent, p95LatencyMs, uptimePercent30d, currentVersion, lastDeployAt, its dependencies and dependents, and the last 10 error-rate samples; use it to confirm a problem or to verify recovery after a fix.
   * @param {string} service Service name such as checkout, payments, inventory, notifications or search.
   * @returns {string} JSON health snapshot for the service.
   */
  static getServiceHealth(service) {
    return run('getServiceHealth', { service }, () => engine.getServiceHealth(service));
  }

  /**
   * Read the newest log lines of one service within a time window, newest first, with counts of INFO, WARN and ERROR lines; use it to see what a failing service is actually reporting; returns at most 40 lines.
   * @param {string} service Service name.
   * @param {number} minutes How many minutes back to look, for example 15.
   * @returns {string} JSON with level counts and formatted log lines.
   */
  static getRecentLogs(service, minutes) {
    return run('getRecentLogs', { service, minutes }, (ctx) => engine.getRecentLogs(service, minutes, ctx));
  }

  /**
   * Case-insensitive text search over the log messages of one service, or of all services when service is all; use it to follow a specific error pattern such as timeout, a request id, or ERROR; returns at most 40 matches, newest first.
   * @param {string} service Service name, or all to search every service.
   * @param {string} query Text to look for. Matches message text, log level or an exact request id.
   * @returns {string} JSON with total match count and matching log lines.
   */
  static searchLogs(service, query) {
    return run('searchLogs', { service, query }, () => engine.searchLogs(service, query));
  }

  /**
   * List the deploy history of one service, newest first: version, deployedAt, author, changeSummary and which version is current; use it to see what changed recently and which earlier version a rollback could target.
   * @param {string} service Service name.
   * @returns {string} JSON list of deploys.
   */
  static getDeployHistory(service) {
    return run('getDeployHistory', { service }, (ctx) => engine.getDeployHistory(service, ctx));
  }

  /**
   * ROOT CAUSE TOOL; for a failing service, computes the error rate before versus after every recent deploy of that service and of its upstream dependencies, then flags the most suspicious deploy with a confidence score from 0 to 100 and a plain-English reason; also states the recommended next step; run it on the worst service after reading its health and logs.
   * @param {string} service The failing service, for example checkout.
   * @returns {string} JSON with mostSuspicious deploy, other deploys checked, and a recommendation.
   */
  static correlateDeploysWithErrors(service) {
    return run('correlateDeploysWithErrors', { service }, (ctx) => engine.correlateDeploysWithErrors(service, ctx));
  }

  /**
   * GATED STEP 1; ask a human for permission before any destructive action; creates a pending approval and returns an approvalId plus the exact command the human must run; you can NOT approve it yourself; after calling this, stop, tell the user to approve, then poll getApprovalStatus.
   * @param {string} action Either rollback or restart.
   * @param {string} service The service the action will target.
   * @param {string} reason Evidence for the human reviewer, for example the correlation result.
   * @returns {string} JSON with approvalId, status pending and instructions.
   */
  static requestApproval(action, service, reason) {
    return run('requestApproval', { action, service, reason }, (ctx) => engine.requestApproval(action, service, reason, ctx));
  }

  /**
   * Check whether a human has approved, denied or not yet reviewed an approval request; call it after asking the user to approve, before calling rollbackDeploy or restartService.
   * @param {string} approvalId The id returned by requestApproval.
   * @returns {string} JSON with status pending, approved or denied, and the next step.
   */
  static getApprovalStatus(approvalId) {
    return run('getApprovalStatus', { approvalId }, () => engine.getApprovalStatus(approvalId));
  }

  /**
   * GATED STEP 2, DESTRUCTIVE; roll a service back to an earlier version; refused unless approvalId refers to an approval that a human approved, for action rollback on this exact service, and has not been used; single use; use getDeployHistory or correlateDeploysWithErrors to choose targetVersion.
   * @param {string} service The service to roll back.
   * @param {string} targetVersion The earlier version to restore, for example v2.4.0.
   * @param {string} approvalId A human-approved approval id for action rollback on this service.
   * @returns {string} JSON describing the rollback result and current health, or a refusal.
   */
  static rollbackDeploy(service, targetVersion, approvalId) {
    return run('rollbackDeploy', { service, targetVersion, approvalId }, (ctx) => engine.rollbackDeploy(service, targetVersion, approvalId, ctx));
  }

  /**
   * GATED STEP 2, DESTRUCTIVE; restart a service; refused unless approvalId refers to a human-approved, unused approval for action restart on this exact service; a restart only helps when the process is stuck; it does not undo a bad deploy.
   * @param {string} service The service to restart.
   * @param {string} approvalId A human-approved approval id for action restart on this service.
   * @returns {string} JSON describing the restart result, or a refusal.
   */
  static restartService(service, approvalId) {
    return run('restartService', { service, approvalId }, (ctx) => engine.restartService(service, approvalId, ctx));
  }

  /**
   * FINAL STEP; builds a structured postmortem (summary, impact, timeline, root cause, resolution, ruled-out signals, audit and follow-ups) from the audit log, metrics and deploy history, saves it under data/reports, and returns the full text; call it after verifying recovery.
   * @param {string} summary Your short plain-English summary of what happened and what was done.
   * @returns {string} The incident report as markdown text.
   */
  static writeIncidentReport(summary) {
    return run('writeIncidentReport', { summary }, (ctx) => {
      const r = reports.writeIncidentReport(summary, ctx);
      return { result: r.text + '\n---\nSaved to data/reports/' + r.file + '\n', note: 'report saved as ' + r.file };
    });
  }

  /**
   * Returns the chronological audit log of every call made to OnCallPilot, with timestamp, actor, method, argument summary and outcome (success, refused or error), including human approval decisions; use it to prove what was done and to show refused attempts.
   * @returns {string} JSON with totalEntries and the entries array.
   */
  static getAuditLog() {
    return run('getAuditLog', {}, () => ({ late: () => engine.auditView(), note: 'audit log read' }));
  }
}

module.exports = { OnCallPilot };

