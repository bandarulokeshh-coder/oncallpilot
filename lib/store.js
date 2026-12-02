'use strict';
// Plain JSON files under ./data. Node built-ins only, no database, no native modules.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FILES = ['meta', 'services', 'deploys', 'logs', 'metrics', 'approvals', 'audit'];

// ONCALLPILOT_DATA_DIR lets the tests run against an isolated temp folder.
function dataDir() {
  return process.env.ONCALLPILOT_DATA_DIR ? path.resolve(process.env.ONCALLPILOT_DATA_DIR) : path.join(ROOT, 'data');
}

function filePath(name) {
  return path.join(dataDir(), name + '.json');
}

function reportsDir() {
  return path.join(dataDir(), 'reports');
}

function read(name) {
  return JSON.parse(fs.readFileSync(filePath(name), 'utf8'));
}

function write(name, obj) {
  fs.mkdirSync(dataDir(), { recursive: true });
  const target = filePath(name);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    // Windows can refuse to rename over a file another process has open
    fs.writeFileSync(target, JSON.stringify(obj, null, 2));
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
  }
}

function isSeeded() {
  return FILES.every((f) => fs.existsSync(filePath(f)));
}

// Wipe only the files we own, then write a fresh scenario.
function seed(scenario) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.mkdirSync(reportsDir(), { recursive: true });
  for (const f of fs.readdirSync(reportsDir())) {
    if (f.endsWith('.md')) fs.unlinkSync(path.join(reportsDir(), f));
  }
  for (const name of FILES) write(name, scenario[name]);
}

function writeReport(fileName, text) {
  fs.mkdirSync(reportsDir(), { recursive: true });
  const full = path.join(reportsDir(), fileName);
  fs.writeFileSync(full, text);
  return full;
}

module.exports = { ROOT, FILES, dataDir, reportsDir, read, write, isSeeded, seed, writeReport };
