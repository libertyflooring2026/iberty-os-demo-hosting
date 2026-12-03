'use strict';
/**
 * Starts the isolated Liberty OS commercial instance (the real app, fictional data).
 * The child process gets a CLEAN environment — nothing is inherited from your shell, so no
 * production key or setting can leak in — plus every integration forced into mock/off mode and
 * the egress blocker preloaded.
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { APP, OSDATA, SNAPSHOT, SRC, scrubData } = require('./build');
const scrub = require('./scrub');

/** Restores the fictional dataset from the shipped snapshot (used on first start and on reset). */
function restoreSnapshot() {
  if (!fs.existsSync(SNAPSHOT)) return false;
  if (fs.existsSync(OSDATA)) fs.rmSync(OSDATA, { recursive: true, force: true });
  fs.cpSync(SNAPSHOT, OSDATA, { recursive: true });
  scrubData(OSDATA, scrub.sourceContacts(SRC));   // same treatment as at build time (the snapshot is already clean; this is a second guard)
  return true;
}

const ACCESS_CODE = 'demo-access-code'; // shared team code of the DEMO copy only

function env(port, data) {
  const D = data || OSDATA;
  return {
    PATH: process.env.PATH, HOME: D, TZ: 'America/New_York', NODE_ENV: 'demo',
    PORT: String(port), HOST: '127.0.0.1',
    AI_DATA_DIR: path.join(D, 'knowledge'), TEAM_DATA_FILE: path.join(D, 'team.json'),
    LIBERTY_ACCESS_TOKEN: ACCESS_CODE,
    // Every integration in mock / off mode.
    ROLLMASTER_MOCK: 'false',   // standalone: the catalog is answered by the local backend (src/demoLocal), never the network
    GOOGLE_MOCK: 'true', AI_MOCK: 'true', PAYRILLA_MOCK: 'true', PLAID_MOCK: 'true',
    TWILIO_MOCK: 'true', SMS_MOCK: 'true', RESEND_MOCK: 'true', EMAIL_MOCK: 'true', JOBBER_MOCK: 'true', QBO_MOCK: 'true', S3_MOCK: 'true',
    // No background jobs that reach outside or rewrite data on their own.
    QUOTE_REPAIR_AUTO: '0', INSTALLER_CAL_AUTO: '0', SYNC_DEDUPE_AUTO: '0', BACKUP_AUTO: '0', OFFSITE_BACKUP: '0',
    COMMERCIAL_DEMO: '1',
    RATE_LIMIT_MAX: '600',   // one presenter on localhost clicking fast is not abuse
  };
}

function start(port, opts) {
  opts = opts || {};
  if (!fs.existsSync(path.join(opts.app || APP, 'server.js'))) throw new Error('Build the instance first: node os/build.js');
  if (!opts.data && (opts.reset || !fs.existsSync(path.join(OSDATA, 'team.json')))) restoreSnapshot();
  const pre = ['--require', path.join(__dirname, 'block-egress.js')];
  if (opts.clockControl) pre.push('--require', path.join(__dirname, 'fake-clock.js'));   // seeding only
  const child = spawn(process.execPath, pre.concat([path.join(opts.app || APP, 'server.js')]), {
    cwd: opts.app || APP, env: Object.assign(env(port, opts.data), opts.env || {}), stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function waitUp(port, ms) {
  const end = Date.now() + (ms || 20000);
  while (Date.now() < end) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/api/health'); if (r.ok) return true; } catch (e) { /* not yet */ }
    await new Promise(function (r) { setTimeout(r, 200); });
  }
  return false;
}

if (require.main === module && process.argv.indexOf('--reset-only') !== -1) {
  console.log(restoreSnapshot() ? 'Real-app preview data reset to the fictional snapshot.' : 'No preview snapshot found (nothing to reset).');
} else if (require.main === module) {
  const port = Number(process.env.OS_PORT || 4601);
  const c = start(port, { stdio: 'inherit', reset: process.argv.indexOf('--reset') !== -1 });
  waitUp(port).then(function (ok) { console.log(ok ? 'Liberty OS (commercial demo copy, fictional data) → http://127.0.0.1:' + port : 'Liberty OS copy did not start'); });
  process.on('SIGINT', function () { c.kill(); process.exit(0); });
}
module.exports = { start, waitUp, env, restoreSnapshot, ACCESS_CODE };
