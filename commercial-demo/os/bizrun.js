'use strict';
/**
 * Starts one demo business's copy of Liberty OS (its own app folder, its own data folder, its own port).
 *   node os/bizrun.js <key> [--port N]
 * Same clean environment as run.js: nothing inherited from the shell, every integration off, outbound connections
 * blocked, plus the dates the copy's go-live gates use set to the start of the demo history.
 */
const path = require('path');
const fs = require('fs');
const run = require('./run');
const multi = require('./multi');
const { byKey } = require('./businesses');

const DEMO_ENV = { AR_BILLING_SINCE: '2020-01-01', PAYROLL_CHECKS_FROM: '2020-01-01', AR_INVOICE_START: '1001' };

function start(key, opts) {
  opts = opts || {};
  const p = byKey(key); if (!p) throw new Error('unknown business ' + key);
  const app = multi.appDir(key), data = multi.dataDir(key);
  if (!fs.existsSync(path.join(app, 'server.js'))) throw new Error('Build it first: node os/multi.js ' + key);
  return run.start(opts.port || p.port, { app: app, data: data, clockControl: !!opts.clockControl, stdio: opts.stdio, env: Object.assign({}, DEMO_ENV, opts.clockControl ? { RATE_LIMIT_MAX: '1000000' } : {}, opts.env || {}) });   // seeding drives the app far faster than people do
}
if (require.main === module) {
  const key = process.argv[2]; const i = process.argv.indexOf('--port');
  const c = start(key, { port: i > 0 ? Number(process.argv[i + 1]) : null, clockControl: process.argv.indexOf('--clock') > 0, stdio: 'inherit' });
  process.on('SIGINT', function () { c.kill(); process.exit(0); }); process.on('SIGTERM', function () { c.kill(); process.exit(0); });
}
module.exports = { start, DEMO_ENV };
