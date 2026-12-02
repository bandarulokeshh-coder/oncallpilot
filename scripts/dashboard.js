'use strict';
// Optional dashboard. Reads the JSON state files directly and bakes them into a single static
// HTML file (dashboard/live.html) that refreshes itself every 2 seconds. No web server, no API.
//
//   node scripts/dashboard.js      then open dashboard/live.html in a browser
//   node scripts/dashboard.js --once   write once and exit

const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const { ensureSeeded } = require('../lib/runtime');

ensureSeeded();
const out = path.join(store.ROOT, 'dashboard', 'live.html');
const template = fs.readFileSync(path.join(store.ROOT, 'dashboard', 'template.html'), 'utf8');
let lastSig = '';

function build() {
  const data = {
    generatedAt: new Date().toISOString(),
    meta: store.read('meta'),
    services: store.read('services'),
    deploys: store.read('deploys'),
    metrics: store.read('metrics'),
    approvals: store.read('approvals'),
    audit: store.read('audit'),
  };
  const sig = JSON.stringify([data.services, data.deploys, data.approvals, data.audit]);
  if (sig === lastSig) return false;
  lastSig = sig;
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  fs.writeFileSync(out, template.replace('/*__DATA__*/null', () => json));
  return true;
}

function safeBuild() {
  try {
    if (build()) console.log(new Date().toLocaleTimeString() + '  dashboard updated');
  } catch (e) { /* a file was mid-write; the next tick will succeed */ }
}

safeBuild();
console.log('Dashboard written to ' + out);
if (!process.argv.includes('--once')) {
  console.log('Open that file in your browser. Watching ' + store.dataDir() + ' (Ctrl+C to stop).');
  setInterval(safeBuild, 1000);
}
