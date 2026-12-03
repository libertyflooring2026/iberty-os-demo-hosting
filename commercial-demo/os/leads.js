'use strict';
/**
 * Demo sign-ups for the hosted demo (os/gateway.js): name, e-mail, phone and business name, asked once before a visitor's
 * first demo. These are REAL people's contact details, so:
 *   - saved only in DEMO_LEADS_DIR (on Render: a persistent disk), file mode 600, append-only, never logged;
 *   - shown only on the presenter screen (presenter key) and downloadable there as a spreadsheet (CSV);
 *   - never passed to the app copies (they run with a clean environment and never see this folder).
 * Optional alerts on each new sign-up, sent from the gateway only:
 *   e-mail via Resend:  RESEND_API_KEY, DEMO_LEAD_EMAIL_TO, DEMO_LEAD_EMAIL_FROM
 *   text via Twilio:    TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, DEMO_LEAD_SMS_TO
 * A failed alert never blocks the visitor; the sign-up is saved first.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let DIR = null, FILE = null, ACT = null;
let leads = [];          // in memory, newest last
const byId = {};
const opened = {};       // lead id → Set of companies/network opened

function init(dir) {
  DIR = dir; FILE = path.join(DIR, 'leads.jsonl'); ACT = path.join(DIR, 'activity.jsonl');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  leads = []; Object.keys(byId).forEach(function (k) { delete byId[k]; }); Object.keys(opened).forEach(function (k) { delete opened[k]; });
  readLines(FILE).forEach(function (l) { if (l && l.id && !byId[l.id]) { leads.push(l); byId[l.id] = l; } });
  readLines(ACT).forEach(function (a) { if (a && a.lead && a.key) (opened[a.lead] = opened[a.lead] || new Set()).add(a.key); });
  return { dir: DIR, count: leads.length };
}
function readLines(f) {
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }   // unreadable ≠ empty
  return txt.split('\n').filter(Boolean).map(function (s) { try { return JSON.parse(s); } catch (e) { return null; } });
}
function append(f, o) { fs.appendFileSync(f, JSON.stringify(o) + '\n', { mode: 0o600 }); }

const clean = function (v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); };
/** Server-side check of the form. Returns { ok, lead } or { ok:false, errors:{field:message}, values }. */
function validate(b) {
  const v = { name: clean(b.name, 100), email: clean(b.email, 160).toLowerCase(), phone: clean(b.phone, 40), business: clean(b.business, 120) };
  const e = {};
  if (v.name.length < 2) e.name = 'Please enter your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.email)) e.email = 'Please enter a valid e-mail address.';
  const digits = v.phone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) e.phone = 'Please enter a phone number with area code.';
  if (v.business.length < 2) e.business = 'Please enter your business name.';
  return Object.keys(e).length ? { ok: false, errors: e, values: v } : { ok: true, values: v };
}
function save(values, meta) {
  const lead = Object.assign({ id: crypto.randomBytes(12).toString('base64url'), at: new Date().toISOString() }, values, meta || {});
  append(FILE, lead); leads.push(lead); byId[lead.id] = lead;
  return lead;
}
function get(id) { return id && byId[id] ? byId[id] : null; }
function noteOpened(id, key) {
  if (!get(id)) return;
  const s = (opened[id] = opened[id] || new Set()); if (s.has(key)) return;
  s.add(key); try { append(ACT, { lead: id, key: key, at: new Date().toISOString() }); } catch (e) { /* the sign-up itself is saved */ }
}
function list(n, label) {
  const out = leads.slice(-n).reverse();
  return out.map(function (l) { return { at: l.at, name: l.name, business: l.business, email: l.email, phone: l.phone, opened: Array.from(opened[l.id] || []).map(label || String) }; });
}
function count() { return leads.length; }
function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;   // no formulas when opened in Excel or Sheets
  return '"' + s.replace(/"/g, '""') + '"';
}
function csv(label) {
  const rows = [['Signed up', 'Name', 'Business', 'E-mail', 'Phone', 'Opened']];
  leads.forEach(function (l) { rows.push([l.at, l.name, l.business, l.email, l.phone, Array.from(opened[l.id] || []).map(label || String).join(', ')]); });
  return '﻿' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
}

// ---- alerts (optional) ----
function alertsConfigured() {
  const E = process.env;
  return { email: !!(E.RESEND_API_KEY && E.DEMO_LEAD_EMAIL_TO && E.DEMO_LEAD_EMAIL_FROM), sms: !!(E.TWILIO_ACCOUNT_SID && E.TWILIO_AUTH_TOKEN && E.TWILIO_FROM && E.DEMO_LEAD_SMS_TO) };
}
const lastAlert = { email: null, sms: null };
async function notify(lead) {
  const E = process.env, on = alertsConfigured(), line = lead.name + ' · ' + lead.business + ' · ' + lead.phone + ' · ' + lead.email;
  const jobs = [];
  if (on.email) {
    jobs.push(fetch((E.DEMO_RESEND_URL || 'https://api.resend.com') + '/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + E.RESEND_API_KEY, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ from: E.DEMO_LEAD_EMAIL_FROM, to: E.DEMO_LEAD_EMAIL_TO.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
        subject: 'New Liberty OS demo sign-up: ' + lead.name + ' (' + lead.business + ')',
        text: 'Someone just started the Liberty OS demo.\n\nName: ' + lead.name + '\nBusiness: ' + lead.business + '\nPhone: ' + lead.phone + '\nE-mail: ' + lead.email + '\nTime: ' + lead.at + '\n\nAll sign-ups: presenter screen → Sign-ups → Download.' }),
    }).then(function (r) { lastAlert.email = { at: new Date().toISOString(), ok: r.ok, status: r.status }; }).catch(function () { lastAlert.email = { at: new Date().toISOString(), ok: false, status: 'unreachable' }; }));
  }
  if (on.sms) {
    const to = E.DEMO_LEAD_SMS_TO.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    to.forEach(function (num) {
      jobs.push(fetch((E.DEMO_TWILIO_URL || 'https://api.twilio.com') + '/2010-04-01/Accounts/' + encodeURIComponent(E.TWILIO_ACCOUNT_SID) + '/Messages.json', {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Basic ' + Buffer.from(E.TWILIO_ACCOUNT_SID + ':' + E.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: num, From: E.TWILIO_FROM, Body: 'Liberty OS demo sign-up: ' + line }).toString(),
      }).then(function (r) { lastAlert.sms = { at: new Date().toISOString(), ok: r.ok, status: r.status }; }).catch(function () { lastAlert.sms = { at: new Date().toISOString(), ok: false, status: 'unreachable' }; }));
    });
  }
  await Promise.all(jobs);
}
function alertStatus() { return { configured: alertsConfigured(), last: lastAlert }; }

module.exports = { init, validate, save, get, noteOpened, list, count, csv, notify, alertStatus, _clean: clean, _csvCell: csvCell };
