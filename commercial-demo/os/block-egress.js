'use strict';
/**
 * Loaded with `node --require` into the isolated Liberty OS commercial instance.
 * Refuses every outbound network connection that is not to this computer, so no email, text
 * message, payment, bank, calendar, AI or supplier request can leave the demo — even if a setting
 * or a code path were missed. Covers http, https, fetch (undici), raw TCP and TLS: they all go
 * through net.Socket#connect. DNS lookups for non-local names are refused too.
 */
const net = require('net');
const dns = require('dns');

const LOCAL = /^(127\.\d+\.\d+\.\d+|::1|localhost|0\.0\.0\.0|::ffff:127\.\d+\.\d+\.\d+)$/i;
const blocked = [];

function hostOf(args) {
  const a = args[0];
  if (Array.isArray(a)) return hostOf(a); // internal normalized form [options, cb]
  if (a && typeof a === 'object') return a.path ? null : (a.host || a.hostname || 'localhost');
  if (typeof a === 'number') return typeof args[1] === 'string' ? args[1] : 'localhost';
  if (typeof a === 'string' && !/^\d+$/.test(a)) return null; // unix socket path
  return 'localhost';
}

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function () {
  const host = hostOf(Array.prototype.slice.call(arguments));
  if (host !== null && !LOCAL.test(String(host).replace(/^\[|\]$/g, ''))) {
    blocked.push({ host: String(host), at: new Date().toISOString() });
    if (blocked.length > 200) blocked.shift();
    process.emitWarning('[commercial-demo] blocked outbound connection to ' + host);
    const sock = this;
    process.nextTick(function () { sock.destroy(Object.assign(new Error('Outbound network blocked in the Liberty OS commercial demo (' + host + ')'), { code: 'DEMO_EGRESS_BLOCKED' })); });
    return sock;
  }
  return origConnect.apply(this, arguments);
};

const origLookup = dns.lookup;
dns.lookup = function (hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  if (!LOCAL.test(String(hostname))) {
    blocked.push({ host: String(hostname), at: new Date().toISOString(), dns: true });
    const err = Object.assign(new Error('DNS blocked in the Liberty OS commercial demo (' + hostname + ')'), { code: 'DEMO_EGRESS_BLOCKED' });
    return process.nextTick(function () { cb(err); });
  }
  return origLookup.call(dns, hostname, options, cb);
};

global.__demoEgressBlocked = blocked;
