'use strict';
/**
 * Owner approval of the real-app preview for external presentation.
 *
 * Only Jimmy approves, after reviewing the preview himself:
 *     node os/approval.js approve "<your name>"          (asks him to type the confirmation sentence)
 *     node os/approval.js status
 *     node os/approval.js revoke
 *
 * The approval is bound to a fingerprint of the exact copy he reviewed (every file's path and content). Any change
 * to the copy — a new build from newer code, a changed scrub rule — gives a new fingerprint, and the preview shows
 * as NOT approved again until he reviews it again. Nothing here can be approved by a test or an AI agent: the
 * command needs a person to type the sentence at the keyboard.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const DATA = process.env.DEMO_DATA_DIR || path.join(__dirname, '..', 'data');
const APP = path.join(DATA, 'os-app');
const FILE = path.join(DATA, 'os-approval.json');
const SENTENCE = 'I reviewed this preview and approve showing it outside the company';

function walk(dir, base, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort(function (a, b) { return a.name < b.name ? -1 : 1; })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else if (e.isFile() && e.name !== 'COMMERCIAL-DEMO-COPY.txt') out.push(p);
  }
  return out;
}
/** Fingerprint of the copy: SHA-256 over every file's relative path and content (build timestamp file excluded). */
function fingerprint(app) {
  app = app || APP;
  if (!fs.existsSync(path.join(app, 'server.js'))) return null;
  const h = crypto.createHash('sha256');
  for (const f of walk(app, app, [])) { h.update(path.relative(app, f).split(path.sep).join('/')); h.update('\0'); h.update(fs.readFileSync(f)); h.update('\0'); }
  return h.digest('hex');
}
function read(file) { try { return JSON.parse(fs.readFileSync(file || FILE, 'utf8')); } catch (e) { return null; } }

// ---- The operating-app demo (three businesses): one approval for the three app copies AND their starting data ----
const DEMO_FILE = path.join(DATA, 'os-demo-approval.json');
const DEMO_SENTENCE = 'I reviewed this demo and approve showing it outside the company';
function demoFingerprint() {
  const roots = [];
  ['oakstone', 'cedarline', 'blueheron'].forEach(function (k) { roots.push(path.join(DATA, 'biz', k, 'app')); roots.push(path.join(DATA, 'biz-seed', k)); });
  if (!roots.every(function (r) { return fs.existsSync(r); })) return null;
  const h = crypto.createHash('sha256');
  roots.forEach(function (r) { for (const f of walk(r, r, [])) { h.update(path.relative(DATA, f).split(path.sep).join('/')); h.update('\0'); h.update(fs.readFileSync(f)); h.update('\0'); } });
  return h.digest('hex');
}
function demoStatus() {
  const fp = demoFingerprint(), a = read(DEMO_FILE);
  if (!fp) return { approved: false, reason: 'the demo is not complete (an app copy or starting data is missing)', fingerprint: null };
  if (!a) return { approved: false, reason: 'not reviewed yet', fingerprint: fp };
  if (a.fingerprint !== fp) return { approved: false, reason: 'the demo changed since ' + a.by + ' approved it on ' + a.at + ' — review again', fingerprint: fp };
  return { approved: true, by: a.by, at: a.at, fingerprint: fp };
}
function status(app) {
  const fp = fingerprint(app), a = read();
  if (!fp) return { approved: false, reason: 'no preview copy built', fingerprint: null };
  if (!a) return { approved: false, reason: 'not reviewed yet', fingerprint: fp };
  if (a.fingerprint !== fp) return { approved: false, reason: 'the copy changed since ' + a.by + ' approved it on ' + a.at + ' — review again', fingerprint: fp, previous: a };
  return { approved: true, by: a.by, at: a.at, fingerprint: fp };
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'status' || !cmd) { console.log(JSON.stringify(status(), null, 1)); }
  else if (cmd === 'demo-status') { console.log(JSON.stringify(demoStatus(), null, 1)); }
  else if (cmd === 'demo-revoke') { try { fs.rmSync(DEMO_FILE); } catch (e) { /* none */ } console.log('Demo approval removed.'); }
  else if (cmd === 'demo-approve') {
    const by = String(process.argv[3] || '').trim();
    if (!by) { console.error('Usage: node os/approval.js demo-approve "<your name>"'); process.exit(1); }
    if (!process.stdin.isTTY) { console.error('Approval must be typed by a person at the keyboard.'); process.exit(1); }
    const fp = demoFingerprint(); if (!fp) { console.error('The demo is not complete.'); process.exit(1); }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Type exactly:  ' + DEMO_SENTENCE + '\n> ', function (ans) {
      rl.close();
      if (ans.trim() !== DEMO_SENTENCE) { console.error('Not approved (the sentence did not match).'); process.exit(1); }
      fs.writeFileSync(DEMO_FILE, JSON.stringify({ by: by, at: new Date().toISOString(), fingerprint: fp, statement: DEMO_SENTENCE }, null, 1));
      console.log('Demo approved by ' + by + ' for this exact build and starting data (' + fp.slice(0, 12) + '…).');
    });
  }
  else if (cmd === 'revoke') { try { fs.rmSync(FILE); } catch (e) { /* none */ } console.log('Approval removed.'); }
  else if (cmd === 'approve') {
    const by = String(process.argv[3] || '').trim();
    if (!by) { console.error('Usage: node os/approval.js approve "<your name>"'); process.exit(1); }
    if (!process.stdin.isTTY) { console.error('Approval must be typed by a person at the keyboard.'); process.exit(1); }
    const fp = fingerprint(); if (!fp) { console.error('Build the preview first: node os/build.js'); process.exit(1); }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Type exactly:  ' + SENTENCE + '\n> ', function (ans) {
      rl.close();
      if (ans.trim() !== SENTENCE) { console.error('Not approved (the sentence did not match).'); process.exit(1); }
      fs.writeFileSync(FILE, JSON.stringify({ by: by, at: new Date().toISOString(), fingerprint: fp, statement: SENTENCE }, null, 1));
      console.log('Approved by ' + by + ' for this exact copy (' + fp.slice(0, 12) + '…).');
    });
  } else { console.error('Commands: status | approve "<name>" | revoke'); process.exit(1); }
}
module.exports = { fingerprint, status, FILE, SENTENCE, demoFingerprint, demoStatus, DEMO_FILE, DEMO_SENTENCE };
