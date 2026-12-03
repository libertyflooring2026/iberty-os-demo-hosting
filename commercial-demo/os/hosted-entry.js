'use strict';
/**
 * Container entry for the hosted demo (hosted/Dockerfile). Render mounts its persistent disk owned by root, so this starts
 * as root only long enough to give the sign-ups folder (DEMO_LEADS_DIR) and the sessions folder to the unprivileged user,
 * then drops to that user (DEMO_RUN_AS, default "node") for good and starts the gateway. Nothing else runs as root.
 */
const fs = require('fs');
const path = require('path');

function account(name) {
  const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').map(function (l) { return l.split(':'); }).filter(function (f) { return f[0] === name; })[0];
  if (!line) throw new Error('user ' + name + ' does not exist');
  return { uid: Number(line[2]), gid: Number(line[3]) };
}

if (typeof process.getuid === 'function' && process.getuid() === 0) {
  const who = process.env.DEMO_RUN_AS || 'node', a = account(who);
  const dirs = [process.env.DEMO_LEADS_DIR, process.env.DEMO_HOSTED_DIR || path.join(__dirname, '..', 'data', 'hosted')].filter(Boolean);
  dirs.forEach(function (d) { fs.mkdirSync(d, { recursive: true }); fs.chownSync(d, a.uid, a.gid); fs.chmodSync(d, 0o700); });
  if (process.env.DEMO_LEADS_DIR) {   // files already on the disk from an earlier start
    fs.readdirSync(process.env.DEMO_LEADS_DIR).forEach(function (f) { try { fs.chownSync(path.join(process.env.DEMO_LEADS_DIR, f), a.uid, a.gid); } catch (e) { /* not ours */ } });
  }
  process.setgroups([]); process.setgid(a.gid); process.setuid(a.uid);
  if (process.getuid() === 0) throw new Error('could not leave root');
}
require('./gateway').start();
