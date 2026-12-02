'use strict';
// Approval records. Agents can create and read them (via index.js). Only a human can flip one to
// approved, through scripts/approve.js, which calls decide() below. decide() is deliberately not
// reachable from any public OnCallPilot method.

const crypto = require('crypto');
const store = require('./store');
const audit = require('./audit');
const { UserError, iso, hhmmss } = require('./util');

const ACTIONS = ['rollback', 'restart'];

function newId(existing) {
  for (;;) {
    const id = 'APR-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    if (!existing.some((a) => a.approvalId === id)) return id;
  }
}

function publicView(a) {
  return {
    approvalId: a.approvalId,
    action: a.action,
    service: a.service,
    status: a.status,
    reason: a.reason,
    requestedAt: a.requestedAt,
    decidedAt: a.decidedAt,
    decidedBy: a.decidedBy,
    used: !!a.usedAt,
  };
}

function request(action, service, reason, ctx) {
  const act = String(action || '').trim().toLowerCase();
  if (!ACTIONS.includes(act)) {
    throw new UserError("Unknown action '" + action + "'. Allowed actions: " + ACTIONS.join(', ') + '.');
  }
  const svc = String(service || '').trim().toLowerCase();
  const services = store.read('services');
  if (!services.some((s) => s.name === svc)) {
    throw new UserError("Unknown service '" + service + "'. Valid services: " + services.map((s) => s.name).join(', ') + '.');
  }
  if (!reason || !String(reason).trim()) {
    throw new UserError('A reason is required so the human approver can make an informed decision.');
  }
  const approvals = store.read('approvals');
  const dup = approvals.find((a) => a.action === act && a.service === svc && a.status === 'pending');
  const approval = dup || {
    approvalId: newId(approvals),
    action: act,
    service: svc,
    reason: String(reason).trim(),
    status: 'pending',
    requestedAt: iso(ctx.now),
    decidedAt: null,
    decidedBy: null,
    usedAt: null,
  };
  if (!dup) {
    approvals.push(approval);
    store.write('approvals', approvals);
  }
  return {
    result: {
      approvalId: approval.approvalId,
      status: approval.status,
      action: act,
      service: svc,
      reusedExistingPendingRequest: !!dup,
      instructionsForHuman:
        'Open a terminal in the OnCallPilot folder and run: node scripts/approve.js ' + approval.approvalId +
        '   (add --deny to reject). Review the reason before confirming.',
      instructionsForAgent:
        'STOP. You cannot approve this yourself. Tell the user to run the command above, then call getApprovalStatus with this approvalId. Only call the gated action once status is approved.',
    },
    note: (dup ? 'reused pending ' : 'created ') + approval.approvalId + ' for ' + act + ' ' + svc,
  };
}

function status(approvalId) {
  const id = String(approvalId || '').trim().toUpperCase();
  const a = store.read('approvals').find((x) => x.approvalId === id);
  if (!a) {
    throw new UserError("No approval with id '" + approvalId + "'.", { hint: 'Call requestApproval to create one.' });
  }
  const view = publicView(a);
  if (a.status === 'pending') view.nextStep = 'Waiting for a human to run: node scripts/approve.js ' + a.approvalId;
  if (a.status === 'approved' && !a.usedAt) view.nextStep = 'Approved. You may now call the matching gated action with this approvalId.';
  if (a.status === 'approved' && a.usedAt) view.nextStep = 'Already used. Single use only; request a new approval for another action.';
  if (a.status === 'denied') view.nextStep = 'A human denied this request. Do not retry the action; report back to the user.';
  return { result: view, note: a.approvalId + ' is ' + a.status };
}

// The gate. Throws a refusal unless every condition holds. Marks the approval as used on success.
function consume(approvalId, action, service, ctx) {
  const id = String(approvalId || '').trim().toUpperCase();
  const approvals = store.read('approvals');
  const a = approvals.find((x) => x.approvalId === id);
  const how = 'Call requestApproval(action, service, reason), ask the human to run node scripts/approve.js <approvalId>, then retry.';
  if (!a) throw new UserError("REFUSED: approval '" + approvalId + "' does not exist.", { refused: true, hint: how });
  if (a.status === 'pending') {
    throw new UserError('REFUSED: approval ' + a.approvalId + ' is still pending human review.', {
      refused: true,
      hint: 'Ask the human to run: node scripts/approve.js ' + a.approvalId,
    });
  }
  if (a.status !== 'approved') {
    throw new UserError('REFUSED: approval ' + a.approvalId + ' was ' + a.status + ' by a human.', { refused: true });
  }
  if (a.action !== action) {
    throw new UserError('REFUSED: approval ' + a.approvalId + ' authorises ' + a.action + ', not ' + action + '.', { refused: true });
  }
  if (a.service !== service) {
    throw new UserError('REFUSED: approval ' + a.approvalId + ' authorises ' + a.action + ' on ' + a.service + ', not on ' + service + '.', { refused: true });
  }
  if (a.usedAt) {
    throw new UserError('REFUSED: approval ' + a.approvalId + ' was already used at ' + a.usedAt + '. Approvals are single use.', { refused: true, hint: how });
  }
  a.usedAt = iso(ctx.now);
  store.write('approvals', approvals);
  return a;
}

// HUMAN ONLY. Used by scripts/approve.js. Not exported through index.js.
function decide(approvalId, decision, who) {
  const id = String(approvalId || '').trim().toUpperCase();
  const approvals = store.read('approvals');
  const a = approvals.find((x) => x.approvalId === id);
  if (!a) throw new Error("No approval with id '" + approvalId + "'. Pending: " + (approvals.filter((x) => x.status === 'pending').map((x) => x.approvalId).join(', ') || 'none'));
  if (a.status !== 'pending') throw new Error('Approval ' + a.approvalId + ' is already ' + a.status + '.');
  const nowMs = audit.nextTimestampMs(true);
  a.status = decision;
  a.decidedAt = iso(nowMs);
  a.decidedBy = who;
  store.write('approvals', approvals);
  audit.append({
    nowMs,
    actor: 'human',
    method: 'HUMAN:' + (decision === 'approved' ? 'approve' : 'deny'),
    args: 'approvalId=' + a.approvalId + ', action=' + a.action + ', service=' + a.service,
    outcome: 'success',
    detail: decision + ' by ' + who + ' at ' + hhmmss(nowMs),
  });
  return a;
}

function list() {
  return store.read('approvals');
}

module.exports = { request, status, consume, decide, list, ACTIONS };
