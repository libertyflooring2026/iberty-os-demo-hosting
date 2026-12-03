'use strict';
/**
 * Keeps a seeded demo business current: every date in its data folder moves forward by whole weeks, so a year of
 * history made on one day still ends "today" (with the same weekdays) on the day the demo is opened.
 *
 *   shift(dir, days)            moves ISO date-times, YYYY-MM-DD dates, epoch-millisecond "...At"/"at" numbers, and
 *                               payroll period keys ("2026-11-1" = 1st–15th, "-2" = 16th–end) in every .json/.jsonl file
 *   weeksSince(seedNowIso)      whole weeks between the moment the data was made and now (0 if the data is current).
 *                               The data is made "as of" a Monday 07:00, so the demo opens on the latest Monday morning:
 *                               the week's work from then on is still to be recorded, as it would be on a Monday.
 *
 * Nothing but dates changes. Ids, amounts and text are left as they are.
 */
const fs = require('fs');
const path = require('path');

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERIOD = /^(\d{4})-(\d{2})-([12])$/;
const DAY = 864e5;

// `days` is a number (calendar days) or a plan {weeks, biz} (see planTo): whole weeks, then `biz` business days
// (Mon–Fri; a weekend date keeps its weekend, so no two entries meet). Weekdays of the work stay weekdays.
function etDate(ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
function addBiz(ymd, n) {
  let t = Date.parse(ymd + 'T12:00:00Z'); const dow = new Date(t).getUTCDay();
  if (dow === 0 || dow === 6) return ymd;   // weekend work stays on its own weekend (weeks still move): nobody is double-booked
  while (n > 0) { t += DAY; const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) n--; }
  return new Date(t).toISOString().slice(0, 10);
}
const memo = new Map();
function daysFor(ms, days) {   // calendar days to add to the instant / date `ms` (worked out once per hour of time)
  if (typeof days === 'number') return days;
  const key = days.weeks + ':' + days.biz + ':' + Math.floor(ms / 3600e3);
  let v = memo.get(key); if (v === undefined) { v = daysForUncached(ms, days); if (memo.size > 200000) memo.clear(); memo.set(key, v); }
  return v;
}
function daysForUncached(ms, days) {
  const d0 = etDate(ms), d1 = addBiz(new Date(Date.parse(d0 + 'T12:00:00Z') + days.weeks * 7 * DAY).toISOString().slice(0, 10), days.biz);
  return Math.round((Date.parse(d1 + 'T12:00:00Z') - Date.parse(d0 + 'T12:00:00Z')) / DAY);
}
function shiftIso(s, days) {
  const t = Date.parse(s); if (!isFinite(t)) return s;
  const out = new Date(t + daysFor(t, days) * DAY).toISOString();
  return /\.\d+Z$/.test(s) ? out : out.replace(/\.\d{3}Z$/, 'Z');
}
function shiftYmd(s, days) { const t = Date.parse(s + 'T12:00:00Z'); return isFinite(t) ? new Date(t + daysFor(t, days) * DAY).toISOString().slice(0, 10) : s; }
function periodOf(ymd) { const d = +ymd.slice(8, 10); return ymd.slice(0, 7) + '-' + (d <= 15 ? '1' : '2'); }

function walk(v, days, key) {
  if (typeof v === 'string') {
    if (ISO.test(v)) return shiftIso(v, days);
    if (YMD.test(v)) return shiftYmd(v, days);
    return v;
  }
  if (typeof v === 'number') {
    if (key && /(^at$|At$|Ms$)/.test(key) && v > 1.5e12 && v < 2.2e12) return v + daysFor(v, days) * DAY;
    return v;
  }
  if (Array.isArray(v)) return v.map(function (x) { return walk(x, days, key); });
  if (v && typeof v === 'object') {
    const o = {};
    Object.keys(v).forEach(function (k) {
      const nk = YMD.test(k) ? shiftYmd(k, days) : ISO.test(k) ? shiftIso(k, days) : k;
      o[nk] = walk(v[k], days, k);
    });
    // a payroll entry's pay period follows its (moved) approval day
    if (typeof o.periodKey === 'string' && PERIOD.test(o.periodKey)) {
      const when = (typeof o.approvedAt === 'string' && ISO.test(o.approvedAt)) ? o.approvedAt.slice(0, 10) : null;
      o.periodKey = when ? periodOf(when) : o.periodKey;
    }
    return o;
  }
  return v;
}

function shiftFile(f, days) {
  const raw = fs.readFileSync(f, 'utf8');
  if (/\.jsonl$/.test(f)) {
    const out = raw.split('\n').map(function (l) { if (!l.trim()) return l; try { return JSON.stringify(walk(JSON.parse(l), days)); } catch (e) { return l; } }).join('\n');
    fs.writeFileSync(f, out); return;
  }
  let j; try { j = JSON.parse(raw); } catch (e) { return; }
  fs.writeFileSync(f, JSON.stringify(walk(j, days), null, /\n {2}"/.test(raw.slice(0, 200)) ? 2 : 0));
}

function shift(dir, days) {
  if (!days || (typeof days === 'object' && !days.weeks && !days.biz)) return 0;
  let n = 0;
  (function go(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'rollmaster') go(p); return; }   // the catalog has no dates worth moving
      if (/\.(json|jsonl)$/.test(e.name)) { shiftFile(p, days); n++; }
    });
  })(dir);
  return n;
}

function weeksSince(seedNowIso, nowMs) {
  const t = Date.parse(seedNowIso); if (!isFinite(t)) return 0;
  const w = Math.floor(((nowMs || Date.now()) - t) / (7 * DAY));
  return w > 0 ? w * 7 : 0;
}

/**
 * The move that makes data made "as of" a Monday 07:00 end on the target day: whole weeks to the target's week, then
 * as many business days as the target is past Monday (before 07:00 counts as the day before; Saturday and Sunday as
 * Friday). So a demo opened on a Wednesday afternoon has Monday and Tuesday of its own week already worked, and work
 * that was on a weekday is still on a weekday.
 */
function planTo(seedNowIso, targetMs) {
  const t0 = Date.parse(seedNowIso); if (!isFinite(t0)) return { weeks: 0, biz: 0 };
  let day = etDate((targetMs || Date.now()) - 7 * 3600e3);   // before 07:00 → the previous day
  let dow = new Date(day + 'T12:00:00Z').getUTCDay();
  if (dow === 6) day = addDays(day, -1); else if (dow === 0) day = addDays(day, -2);
  dow = new Date(day + 'T12:00:00Z').getUTCDay();   // 1..5
  const monday = addDays(day, -(dow - 1)), seedMonday = etDate(t0);
  const weeks = Math.round((Date.parse(monday + 'T12:00:00Z') - Date.parse(seedMonday + 'T12:00:00Z')) / (7 * DAY));
  if (weeks < 0) return { weeks: 0, biz: 0 };
  return { weeks: weeks, biz: dow - 1 };
}
function addDays(ymd, n) { return new Date(Date.parse(ymd + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10); }

module.exports = { shift, weeksSince, planTo, _walk: walk, _addBiz: addBiz };
