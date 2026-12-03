'use strict';
/**
 * Phone notifications (Web Push) for the installed Liberty OS app. No outside packages: the encryption and the
 * sender signature are done with Node's own crypto (RFC 8291 aes128gcm + RFC 8292 VAPID).
 *
 *   file = <data root>/push.json   { vapid:{ pub, jwk }, subs:[{ id, user, endpoint, p256dh, auth, ua, createdAt, lastOkAt }], lastMorning:'YYYY-MM-DD' }
 *
 * The sender key pair is made once, the first time it is needed, and kept in that file (or set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).
 * Each phone that turns notifications on registers its own address here; a phone that is gone (404/410) is dropped automatically.
 *
 * The morning reminder: every day from MORNING_HOUR (default 8, Eastern) the admins get one notification that says how many
 * "$100 Down" homes need today's Zillow check. It is sent once a day, and only if the server is up in the first 3 hours of that window.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');
const logger = require('./logger');

const FILE = process.env.PUSH_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'push.json');
const TZ = process.env.LIBERTY_TIMEZONE || 'America/New_York';
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:hello@oakandstone.example';
// Only real browser push services are ever contacted (the address comes from a phone, so it is checked).
const HOSTS = /(^|\.)(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|push\.api\.mozilla\.org|mozaws\.net|notify\.windows\.com|windows\.com)$/i;
const MAX_SUBS = 60;
let transport = null;   // tests swap this out

function str(v, n) { v = v == null ? '' : String(v).trim(); return n ? v.slice(0, n) : v; }
function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64u(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64'); }
function load() { const d = store.readJSON(FILE, null) || {}; if (!Array.isArray(d.subs)) d.subs = []; return d; }
function save(d) { store.writeJSON(FILE, d); }

// ---------- the sender key (VAPID) ----------
function keys() {
  const ePub = process.env.VAPID_PUBLIC_KEY, ePriv = process.env.VAPID_PRIVATE_KEY;
  if (ePub && ePriv) {
    const pub = unb64u(ePub); if (pub.length === 65) return { pub: b64u(pub), jwk: { kty: 'EC', crv: 'P-256', x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)), d: b64u(unb64u(ePriv)) } };
  }
  const d = load();
  if (d.vapid && d.vapid.pub && d.vapid.jwk) return d.vapid;
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = kp.privateKey.export({ format: 'jwk' });
  const pub = b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]));
  d.vapid = { pub: pub, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } };
  save(d);
  return d.vapid;
}
function publicKey() { return keys().pub; }

function vapidHeader(endpoint) {
  const k = keys();
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT }));
  const key = crypto.createPrivateKey({ key: k.jwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + k.pub;
}

// ---------- message encryption (RFC 8291, aes128gcm) ----------
function encrypt(sub, payload) {
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  if (ua.length !== 65 || auth.length < 16) throw new Error('bad_subscription');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(ua);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([65]), asPub, data]);
}

function post(endpoint, headers, body) {
  if (transport) return Promise.resolve(transport(endpoint, headers, body));
  return new Promise(function (resolve) {
    const u = new URL(endpoint);
    const req = https.request({ method: 'POST', hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: Object.assign({ 'Content-Length': body.length }, headers) }, function (res) {
      let t = ''; res.on('data', function (c) { if (t.length < 400) t += c; }); res.on('end', function () { resolve({ status: res.statusCode, text: t }); });
    });
    req.setTimeout(15000, function () { req.destroy(new Error('timeout')); });
    req.on('error', function (e) { resolve({ status: 0, text: String(e && e.message || e) }); });
    req.end(body);
  });
}

/** Sends one notification to one phone. Resolves { ok, gone, status }. */
function sendOne(sub, message, opts) {
  let body;
  try { body = encrypt(sub, JSON.stringify(message)); } catch (e) { return Promise.resolve({ ok: false, gone: true, status: 0 }); }
  const headers = { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'TTL': String((opts && opts.ttl) || 43200), 'Urgency': (opts && opts.urgency) || 'normal', 'Authorization': vapidHeader(sub.endpoint) };
  return post(sub.endpoint, headers, body).then(function (r) {
    const s = r && r.status || 0;
    return { ok: s >= 200 && s < 300, gone: s === 404 || s === 410, status: s };
  });
}

/** Sends to every phone whose owner passes `who(userName)`; dead phones are removed. Resolves { sent, failed, devices }. */
function sendTo(who, message, opts) {
  const d = load();
  const targets = d.subs.filter(function (s) { return !who || who(s.user); });
  return Promise.all(targets.map(function (s) { return sendOne(s, message, opts).then(function (r) { return { s: s, r: r }; }); })).then(function (rs) {
    const gone = {}, okAt = {};
    rs.forEach(function (x) { if (x.r.gone) gone[x.s.id] = 1; else if (x.r.ok) okAt[x.s.id] = new Date().toISOString(); });
    if (Object.keys(gone).length || Object.keys(okAt).length) {
      const d2 = load();
      d2.subs = d2.subs.filter(function (s) { return !gone[s.id]; }).map(function (s) { if (okAt[s.id]) s.lastOkAt = okAt[s.id]; return s; });
      save(d2);
    }
    const sent = rs.filter(function (x) { return x.r.ok; }).length;
    if (rs.length && sent < rs.length) logger.warn('push: some notifications failed', { failed: rs.length - sent, statuses: rs.filter(function (x) { return !x.r.ok; }).map(function (x) { return x.r.status; }) });
    return { devices: rs.length, sent: sent, failed: rs.length - sent };
  });
}

// ---------- phones signing up ----------
function subscribe(user, sub, ua) {
  sub = sub || {}; const k = sub.keys || {};
  const endpoint = str(sub.endpoint, 1000);
  let u; try { u = new URL(endpoint); } catch (e) { u = null; }
  if (!u || u.protocol !== 'https:' || !HOSTS.test(u.hostname)) { const e = new Error('bad_endpoint'); e.friendly = 'That phone did not give a valid notification address.'; throw e; }
  if (!k.p256dh || !k.auth) { const e = new Error('bad_keys'); e.friendly = 'That phone did not give valid notification keys.'; throw e; }
  const d = load();
  d.subs = d.subs.filter(function (s) { return s.endpoint !== endpoint; });
  d.subs.push({ id: crypto.randomBytes(6).toString('hex'), user: str(user, 60), endpoint: endpoint, p256dh: str(k.p256dh, 200), auth: str(k.auth, 100), ua: str(ua, 160), createdAt: new Date().toISOString(), lastOkAt: null });
  if (d.subs.length > MAX_SUBS) d.subs = d.subs.slice(-MAX_SUBS);
  save(d);
  return { devices: d.subs.filter(function (s) { return s.user === str(user, 60); }).length };
}
function unsubscribe(endpoint) { const d = load(); const n = d.subs.length; d.subs = d.subs.filter(function (s) { return s.endpoint !== endpoint; }); if (d.subs.length !== n) save(d); return { removed: n - d.subs.length }; }
function statusFor(user, endpoint) {
  const d = load(); const mine = d.subs.filter(function (s) { return s.user === str(user, 60); });
  return { publicKey: publicKey(), devices: mine.length, thisDevice: !!(endpoint && mine.some(function (s) { return s.endpoint === endpoint; })) };
}

// ---------- the morning Zillow reminder ----------
function etParts(d) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d || new Date());
  const g = function (t) { return (f.filter(function (x) { return x.type === t; })[0] || {}).value; };
  return { ymd: g('year') + '-' + g('month') + '-' + g('day'), hour: Number(g('hour')) };
}
function adminNames() { try { return require('./team/teamStore').list().filter(function (p) { return p.role === 'admin'; }).map(function (p) { return p.name; }); } catch (e) { return []; } }

/** What the morning notice says, or null if there is nothing to say. */
function morningMessage() {
  let clients = []; try { clients = require('./downClients/downClientStore').list({}).clients || []; } catch (e) { clients = []; }
  const open = clients.filter(function (c) { return c && !c.isPaid; });
  const checks = open.filter(function (c) { return c.needsCheck && c.listingStatus !== 'Sold'; });
  const collect = open.filter(function (c) { return c.status === 'Collect Now'; });
  if (!checks.length && !collect.length) return null;
  const names = function (a) { const n = a.slice(0, 3).map(function (c) { return str(c.name).split(/\s+/).slice(-1)[0] || str(c.name); }); return n.join(', ') + (a.length > 3 ? ' +' + (a.length - 3) + ' more' : ''); };
  const lines = [];
  if (checks.length) lines.push(checks.length + ' Zillow listing' + (checks.length === 1 ? '' : 's') + ' to check: ' + names(checks));
  if (collect.length) lines.push(collect.length + ' sold home' + (collect.length === 1 ? '' : 's') + ' to collect from: ' + names(collect));
  return { title: 'Good morning ☀️ Liberty OS', body: lines.join('\n'), tag: 'morning-zillow', url: '/' };
}
function sendMorning() {
  const msg = morningMessage(); if (!msg) return Promise.resolve({ sent: 0, skipped: 'nothing_due' });
  const admins = adminNames().map(function (n) { return n.toLowerCase(); });
  return sendTo(function (u) { return admins.indexOf(String(u || '').toLowerCase()) >= 0; }, msg);
}
function tickMorning(now) {
  const hr = Number(process.env.MORNING_HOUR || 8), p = etParts(now);
  if (!(p.hour >= hr && p.hour < hr + 3)) return Promise.resolve({ skipped: 'not_morning' });
  const d = load(); if (d.lastMorning === p.ymd) return Promise.resolve({ skipped: 'already_sent' });
  d.lastMorning = p.ymd; save(d);   // marked first, so a slow send can never go out twice
  return sendMorning();
}
function start() {
  if (process.env.MORNING_PUSH === 'off') return;
  const t = setInterval(function () { tickMorning().catch(function (e) { logger.warn('morning push failed', { msg: e && e.message }); }); }, 60000); if (t.unref) t.unref();
}

module.exports = { publicKey, subscribe, unsubscribe, statusFor, sendTo, sendOne, sendMorning, tickMorning, morningMessage, start, encrypt, vapidHeader, FILE, _setTransport: function (f) { transport = f; } };
