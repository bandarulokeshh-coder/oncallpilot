'use strict';
// Starts Graftcode Gateway on this module. This file only launches the gateway binary;
// it contains no server, MCP or API code.
//
//   npm start
//
// Equivalent to:  .\gg.exe .\package.json --port 8080 --httpPort 8081 --verbosity info
// If .env contains GC_PROJECT_KEY it is passed with --projectKey (the key is never printed).

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('../lib/store');
const { ensureSeeded } = require('../lib/runtime');

const root = store.ROOT;

function readEnv() {
  const out = {};
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

ensureSeeded();

const isWin = process.platform === 'win32';
const localGg = path.join(root, isWin ? 'gg.exe' : 'gg');
const cmd = fs.existsSync(localGg) ? localGg : 'gg'; // fall back to gg on PATH (Linux installer)
const args = [path.join(root, 'package.json'), '--port', '8080', '--httpPort', '8081', '--verbosity', 'info'];

const env = readEnv();
const key = env.GC_PROJECT_KEY && !/^your[-_ ]/i.test(env.GC_PROJECT_KEY) ? env.GC_PROJECT_KEY : '';
if (key) args.push('--projectKey', key);

console.log('Starting Graftcode Gateway: ' + path.basename(cmd) + ' package.json --port 8080 --httpPort 8081' + (key ? ' --projectKey ***' : ' (no project key: local mode)'));
console.log('  Vision : http://localhost:8080  (also /GV)');
console.log('  MCP    : http://localhost:8080/mcp  (also http://localhost:8081/mcp)');
console.log('  Approve: node scripts/approve.js <approvalId>   (in another terminal)');

const child = spawn(cmd, args, { stdio: 'inherit', cwd: root });
child.on('error', (e) => {
  console.error('Could not start the gateway (' + e.message + '). Install gg first: see README, section Setup.');
  process.exit(1);
});
child.on('exit', (code) => process.exit(code === null ? 1 : code));
