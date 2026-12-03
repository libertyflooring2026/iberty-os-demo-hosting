'use strict';
/**
 * Finance settings (Marcus only). Changing a setting needs a fresh authenticator code and is audited.
 *  ai_reading          false until Marcus turns it on: may scanned statements/photos be sent to the AI service to be transcribed?
 *  quickbooks_edition  'unknown' | 'online' | 'desktop' — decides how QuickBooks is connected (Phase 2)
 *  thresholds          PROPOSED defaults (job gross margin 42%, forecast cash $30,000) — stored as unconfirmed until Marcus confirms them
 */
const db = require('./db');
const audit = require('./audit');
const money = require('./money');

const DEFAULTS = {
  ai_reading: false,
  quickbooks_edition: 'unknown',
  thresholds: { jobGrossMarginPct: '42', minForecastCashCents: 3000000, confirmed: false },
};
function fail(code, message) { const e = new Error(message); e.code = code; e.status = 400; e.friendly = message; return e; }

function getAll() {
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  db.all('SELECT key, value FROM settings').forEach(function (r) { if (Object.prototype.hasOwnProperty.call(DEFAULTS, r.key)) out[r.key] = JSON.parse(r.value); });
  return out;
}

function set(actor, body) {
  body = body || {};
  const cur = getAll(), next = {};
  if (body.ai_reading !== undefined) {
    next.ai_reading = body.ai_reading === true;
    if (next.ai_reading && !cur.ai_reading) {
      const model = process.env.FIN_AI_MODEL || require('../config').ai.model;
      if (!require('./selfTest').aiPassedFor(model)) throw fail('ai_not_verified', 'Run the AI reading live check first (it sends only a made-up sample statement). AI reading can be turned on once it passes.');
    }
  }
  if (body.quickbooks_edition !== undefined) { if (['unknown', 'online', 'desktop'].indexOf(body.quickbooks_edition) < 0) throw fail('bad_edition', 'Choose QuickBooks Online, QuickBooks Desktop, or Not sure.'); next.quickbooks_edition = body.quickbooks_edition; }
  if (body.thresholds !== undefined) {
    const t = body.thresholds || {};
    const pct = String(t.jobGrossMarginPct == null ? cur.thresholds.jobGrossMarginPct : t.jobGrossMarginPct).trim();
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(pct)) throw fail('bad_threshold', 'Margin threshold must be a percentage like 42 or 42.5.');
    const cash = t.minForecastCash != null ? money.parse(String(t.minForecastCash)) : cur.thresholds.minForecastCashCents;
    if (cash == null || cash < 0) throw fail('bad_threshold', 'Enter the minimum forecast cash as a dollar amount.');
    next.thresholds = { jobGrossMarginPct: pct, minForecastCashCents: cash, confirmed: t.confirmed === true };
  }
  return db.tx(function (d) {
    Object.keys(next).forEach(function (k) {
      d.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(k, JSON.stringify(next[k]), db.nowISO());
    });
    const before = {}; Object.keys(next).forEach(function (k) { before[k] = cur[k]; });
    if (Object.keys(next).length) audit.record(actor, 'settings_changed', 'settings', null, { before: before, after: next });
    return getAll();
  });
}

module.exports = { getAll: getAll, set: set, DEFAULTS: DEFAULTS };
