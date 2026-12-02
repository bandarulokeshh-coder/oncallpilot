'use strict';
// HUMAN-ONLY approval CLI. The agent has no tool that can do this.
//
//   node scripts/approve.js <approvalId>          review and approve (asks for confirmation)
//   node scripts/approve.js <approvalId> --deny   deny
//   node scripts/approve.js <approvalId> --yes    skip the confirmation prompt (demos, scripts)
//   node scripts/approve.js --list                show all approval requests

const os = require('os');
const readline = require('readline');
const store = require('../lib/store');
const approvals = require('../lib/approvals');
const { ensureSeeded } = require('../lib/runtime');

function printList() {
  const all = approvals.list();
  if (!all.length) return console.log('No approval requests yet.');
  for (const a of all) {
    console.log(a.approvalId.padEnd(11) + a.status.padEnd(9) + a.action.padEnd(9) + a.service.padEnd(14) + (a.usedAt ? 'used' : ''));
  }
}

function ask(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (ans) => { rl.close(); resolve(ans.trim().toLowerCase()); });
  });
}

async function main() {
  ensureSeeded();
  const args = process.argv.slice(2);
  if (args.includes('--list') || args.length === 0) {
    printList();
    if (args.length === 0) console.log('\nUsage: node scripts/approve.js <approvalId> [--deny] [--yes]');
    return;
  }
  const id = args.find((a) => !a.startsWith('--'));
  const deny = args.includes('--deny');
  const yes = args.includes('--yes');
  const a = approvals.list().find((x) => x.approvalId === String(id).toUpperCase());
  if (!a) {
    console.error("No approval '" + id + "' found in " + store.dataDir());
    printList();
    process.exit(1);
  }
  console.log('');
  console.log('  Approval request ' + a.approvalId);
  console.log('  Action  : ' + a.action.toUpperCase() + ' ' + a.service);
  console.log('  Requested: ' + a.requestedAt);
  console.log('  Reason  : ' + a.reason);
  console.log('  Status  : ' + a.status);
  console.log('');
  if (a.status !== 'pending') {
    console.error('Nothing to do: this request is already ' + a.status + '.');
    process.exit(1);
  }
  if (!yes) {
    const ans = await ask('  ' + (deny ? 'Deny' : 'Approve') + ' this request? [y/N] ');
    if (ans !== 'y' && ans !== 'yes') {
      console.log('  Cancelled. Status unchanged.');
      return;
    }
  }
  const who = os.userInfo().username;
  approvals.decide(a.approvalId, deny ? 'denied' : 'approved', who);
  console.log('  ' + (deny ? 'DENIED' : 'APPROVED') + ' ' + a.approvalId + ' as ' + who + '. Tell the agent to continue.');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
