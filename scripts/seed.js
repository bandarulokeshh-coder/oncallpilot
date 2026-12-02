'use strict';
// Resets the simulated incident. Safe to run any time: node scripts/seed.js
const store = require('../lib/store');
const { buildScenario } = require('../lib/scenario');

const scenario = buildScenario();
store.seed(scenario);

const downs = scenario.services.filter((s) => s.status !== 'healthy').map((s) => s.name + ':' + s.status);
console.log('OnCallPilot scenario seeded into ' + store.dataDir());
console.log('  services: ' + scenario.services.length + ', log lines: ' + scenario.logs.length + ', metric samples/service: ' + scenario.metrics.checkout.length);
console.log('  simulated now: ' + scenario.meta.seedNow);
console.log('  unhealthy: ' + downs.join(', '));
