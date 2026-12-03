'use strict';
/**
 * Customer quote sharing.
 *
 *   App (Send to customer)  ->  POST /api/quotes/share  -> snapshot saved, token returned
 *                               POST /api/quotes/send   -> text (Twilio) and/or email (Resend)
 *   Customer opens             /q/<token>  (read-only page; can only cycle between the
 *                               quoted options and accept one)
 *
 * The snapshot holds ONLY customer-facing numbers (retail prices). Costs, margins and
 * Catalog identifiers are never stored here.
 *
 * Secrets (Twilio / Resend) come from environment variables only and are never logged
 * or returned:
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM (a number) or
 *   TWILIO_MESSAGING_SERVICE_SID
 *   RESEND_API_KEY, MAIL_FROM  (e.g. "Oak & Stone Flooring <quotes@yourdomain.com>")
 *   MAIL_REPLY_TO (optional), PUBLIC_BASE_URL (optional, e.g. http://127.0.0.1:4601)
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const config = require('./config');
const logger = require('./logger');
const terms = require('./quoteTerms');

const DIR = process.env.QUOTE_SHARE_DIR || path.join(path.dirname(config.ai.dataDir), 'quote_shares');
const INDEX_FILE = path.join(DIR, '_index.json');
// New links are short (10 letters/digits, no look-alikes: no 0/o/1/l/i); links already sent are 32 hex characters and keep working.
const SHORT_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const TOKEN_RE = /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})$/;
function newToken() { let t = ''; const b = crypto.randomBytes(10); for (let i = 0; i < 10; i++) t += SHORT_CHARS[b[i] % SHORT_CHARS.length]; return t; }
// Oak & Stone's payment portal (Payrilla). One company-wide link for every quote — a link saved on
// someone's device (old Settings field) is ignored so a stale one can never send a customer to a
// dead page. QUOTE_PAY_URL on the server changes it for everyone.
const DEFAULT_PAY_URL = 'https://pay.example.com/oakandstone';
function payUrlOf() {
  const env = String(process.env.QUOTE_PAY_URL || '').trim();
  return str(/^https?:\/\//i.test(env) ? env : DEFAULT_PAY_URL, 500);
}

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* best effort */ } }
function fileFor(t) { return path.join(DIR, t + '.json'); }
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }
function writeJson(file, obj) { ensureDir(); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, file); }

function num(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; }
function str(v, max) { return String(v == null ? '' : v).slice(0, max || 300); }

/** Keep only the customer-facing shape; coerce everything so the page can trust it. */
/** The colors the customer may choose for a Color TBD room: every color in that Catalog style, A-Z, no repeats. */
function colorsOfStyle(mfr, style) {
  try {
    if (!str(mfr, 80) || !str(style, 120)) return [];
    const seen = {}, out = [];
    require('./rollmasterCatalog').listColors(String(mfr), String(style)).forEach(function (c) {
      const n = str(c && c.color, 80).trim(); if (n && !seen[n.toLowerCase()]) { seen[n.toLowerCase()] = 1; out.push(n); }
    });
    return out.slice(0, 300);
  } catch (e) { return []; }
}
/** Photos the salesperson put on the quote to point something out: [{ id, caption }] (the picture itself is served at /photo/<id>). */
function cleanPhotos(list) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map(function (p) {
    const id = String((p && p.id) || '');
    return /^[a-f0-9]{24}$/.test(id) ? { id: id, caption: str(p.caption, 200) } : null;
  }).filter(Boolean);
}
/** One priced line of a broken-down quote: label, optional detail (a trim piece's length), quantity + unit, unit price, amount. */
function cleanItems(list) {
  return (Array.isArray(list) ? list : []).slice(0, 40).map(function (it) {
    it = it || {};
    const out = { label: str(it.label, 160), detail: str(it.detail, 120), qty: str(it.qty, 20), unit: str(it.unit, 12), amount: num(it.amount) };
    const p = Number(it.price);
    out.price = out.qty && isFinite(p) && p >= 0 ? Math.round(p * 10000) / 10000 : null;
    if (!out.detail) delete out.detail;
    if (!out.qty) { delete out.qty; delete out.unit; }
    return out;
  }).filter(function (it) { return it.label; });
}
function sanitizeOptions(opts) {
  return (Array.isArray(opts) ? opts : []).slice(0, 6).map(function (o, i) {
    const out = {
      id: str(o && o.id || ('opt' + (i + 1)), 40),
      name: str(o && o.name || ('Option ' + (i + 1)), 80),
      rooms: (Array.isArray(o && o.rooms) ? o.rooms : []).slice(0, 80).map(function (r) {
        const room = { name: str(r.name, 80), product: str(r.product, 200), dims: str(r.dims, 80), qty: str(r.qty, 40), amount: num(r.amount), includes: str(r.includes, 200) };
        const items = cleanItems(r.items); if (items.length) room.items = items;   // "break down the pricing": the room's lines, adding up to its amount
        return room;
      }),
      extras: (Array.isArray(o && o.extras) ? o.extras : []).slice(0, 60).map(function (e) {
        const ex = { label: str(e.label, 160), amount: num(e.amount) };
        const aid = str(e && e.addon, 40); if (aid && /^[A-Za-z0-9_-]+$/.test(aid)) ex.addon = aid;   // an optional add-on the customer can take off
        const one = cleanItems([e])[0]; if (one && one.qty) { ex.qty = one.qty; ex.unit = one.unit; ex.price = one.price; if (one.detail) ex.detail = one.detail; }
        return ex;
      }),
      mat: num(o && o.mat), lab: num(o && o.lab),
      discPct: num(o && o.discPct), disc: num(o && o.disc),
      taxLabel: str(o && o.taxLabel, 80), tax: num(o && o.tax), taxExempt: !!(o && o.taxExempt), ship: Math.max(0, num(o && o.ship)),   // flat shipping, added after tax
      total: num(o && o.total), dep: num(o && o.dep), bal: num(o && o.bal),
    };
    if (o && o.contractorSave && num(o.contractorSave.amount) > 0) out.contractorSave = { amount: num(o.contractorSave.amount), pct: num(o.contractorSave.pct) };   // contractor accounts: what they save against standard retail
    const qid = str(o && o.qid, 60).trim();   // which saved quote in the app this option came from (several quotes can share one link)
    if (qid) out.qid = qid;
    if (o && o.job && typeof o.job === 'object') {   // contractor jobs: job name, PO #, job site ... the customer sees on this quote
      const job = { jobName: str(o.job.jobName, 120), po: str(o.job.po, 60), address: str(o.job.address, 200), lot: str(o.job.lot, 60), contact: str(o.job.contact, 120), note: str(o.job.note, 600) };
      Object.keys(job).forEach(function (k) { job[k] = String(job[k] || '').trim(); if (!job[k]) delete job[k]; });
      if (Object.keys(job).length) out.job = job;
    }
    const note = str(o && o.note, 1000).trim();   // the note the salesperson typed on the Pricing page
    if (note) out.note = note;
    // Flooring types in this option decide which Terms & Expectations the customer signs.
    if (o && Array.isArray(o.ftypes)) out.ftypes = terms.cleanFtypes(o.ftypes);
    if (o && o.colorTbd === true) {   // flooring color not chosen yet: priced, but the customer can't sign until a color is chosen (they pick from this style's colors on the page)
      out.colorTbd = true;
      out.colorPicks = (Array.isArray(o.colorPicks) ? o.colorPicks : []).slice(0, 20).map(function (p) {
        p = p || {};
        return { id: str(p.id, 40), room: str(p.room, 80), style: str(p.style, 160), colors: colorsOfStyle(p.mfr, p.rmStyle) };   // the list comes from the catalog, never from the browser
      }).filter(function (p) { return p.id; });
    }
    if (o && Array.isArray(o.totalOnly)) {   // kept even when empty (a quote with only "also included" lines): the customer still sees no amounts   // "show just the total price": what is being installed (product, color, labor) with no amounts
      out.totalOnly = o.totalOnly.slice(0, 40).map(function (b) { b = b || {}; return { rooms: str(b.rooms, 600), product: str(b.product, 200), includes: str(b.includes, 300) }; });
      out.rooms.forEach(function (r) { delete r.items; });
    } else if (o && o.itemized === true && out.rooms.some(function (r) { return r.items; })) out.itemized = true;   // the customer page shows every line instead of one price per room
    if (o && o.sellersSol === true && o.cashCarry !== true) out.sellersSol = true;   // Seller’s Solutions ($100 down): the program terms are added to this option's terms
    if (o && o.cashCarry === true) out.cashCarry = true;   // Cash & Carry: materials only, paid in full up front (the deposit is the whole total)
    if (o && (o.matOnly === 'all' || o.matOnly === 'some')) out.matOnly = o.matOnly;   // no installation on any (all) / some (some) of this option: the materials-only terms apply
    if (o && o.furn === true) out.furn = true;   // furniture moving is charged on a room → the "we move it" wording replaces "homeowner removes it"
    // materials-only quotes: the materials list (quantities only, never prices or costs)
    if (o && Array.isArray(o.materials) && o.materials.length) {
      out.materials = o.materials.slice(0, 80).map(function (m) {
        m = m || {};
        return { group: str(m.group, 60), label: str(m.label, 200), detail: str(m.detail, 200), qty: str(m.qty, 30), unit: str(m.unit, 20) };
      }).filter(function (m) { return m.label && m.qty; });
      if (!out.materials.length) delete out.materials;
    }
    const pad = cleanPad(o && o.pad, out.total);
    if (pad) out.pad = pad;
    if (o && o.padName && str(o.padName, 120)) out.padName = str(o.padName, 120);   // the pad the salesperson sold, by name
    const paint = cleanPaint(o && o.paint, out.total, out.extras);
    if (paint) out.paint = paint;
    const addons = cleanAddons(o && o.addons, out.total, out.extras);
    if (addons) out.addons = addons; else out.extras.forEach(function (e) { delete e.addon; });
    return out;
  }).filter(function (o) { return o.total > 0 || o.rooms.length; });
}

// Caulk & paint the customer may take off: { labels:[the extras lines that are painting], save, np:{ the option's FULL numbers with no painting } }.
// Like the pad upgrades, the app prices the whole option both ways, so discount, tax and deposit are exact.
function cleanNp(n, baseTotal) {
  if (!n || typeof n !== 'object') return null;
  const o = { mat: num(n.mat), lab: num(n.lab), disc: num(n.disc), tax: num(n.tax), total: num(n.total), dep: num(n.dep), bal: num(n.bal) };
  return (o.total >= 0 && o.total < baseTotal) ? o : null;
}
function cleanPaint(p, baseTotal, extras) {
  if (!p || typeof p !== 'object') return null;
  const have = (extras || []).map(function (e) { return e.label; });
  const labels = (Array.isArray(p.labels) ? p.labels : []).map(function (l) { return str(l, 160); }).filter(function (l) { return l && have.indexOf(l) >= 0; }).slice(0, 4);
  const np = cleanNp(p.np, baseTotal);
  if (!labels.length || !np) return null;
  return { labels: labels, save: Math.round((baseTotal - np.total) * 100) / 100, np: np };
}
// Optional add-ons the customer can take off (flush-mount vents, say): [{ id, label, save, d:{ mat,lab,disc,tax,total,dep,bal: what comes off }, cb: commission base that comes off }].
// The app prices the option without each add-on, so discount, tax and deposit are exact for one; several are added up.
function cleanAddons(list, baseTotal, extras) {
  if (!Array.isArray(list)) return null;
  const seen = {};
  const out = list.slice(0, 12).map(function (a) {
    a = a || {}; const d = a.d || {};
    const row = { id: str(a.id, 40), label: str(a.label, 160), d: { mat: num(d.mat), lab: num(d.lab), disc: num(d.disc), tax: num(d.tax), total: num(d.total), dep: num(d.dep), bal: num(d.bal) }, cb: num(a.cb) };
    row.save = row.d.total;
    return row;
  }).filter(function (a) {
    if (!a.id || seen[a.id] || !(a.d.total > 0) || a.d.total > baseTotal) return false;
    if (!(extras || []).some(function (e) { return e.addon === a.id; })) return false;
    seen[a.id] = 1; return true;
  });
  return out.length ? out : null;
}
/** "opt1:a1|a2,opt2:a3" (query) or { opt1:['a1','a2'] } (JSON) -> { opt1:['a1','a2'] }: the add-ons the customer took off. */
function parseOffs(v) {
  const out = {};
  const put = function (k, ids) { k = str(k, 40).trim(); const l = (ids || []).map(function (x) { return str(x, 40).trim(); }).filter(Boolean).slice(0, 12); if (k && l.length) out[k] = l; };
  if (v && typeof v === 'object' && !Array.isArray(v)) { Object.keys(v).slice(0, 12).forEach(function (k) { put(k, Array.isArray(v[k]) ? v[k] : String(v[k] || '').split('|')); }); return out; }
  String(v || '').split(',').slice(0, 12).forEach(function (pair) { const i = pair.indexOf(':'); if (i > 0) put(pair.slice(0, i), pair.slice(i + 1).split('|')); });
  return out;
}
/** The option with the customer's add-ons taken off. null when an id is not an optional add-on on this option. */
function withAddons(o, ids) {
  if (!ids || !ids.length) return o;
  const list = o.addons || [], off = [];
  for (let i = 0; i < ids.length; i++) { const a = list.filter(function (x) { return x.id === ids[i]; })[0]; if (!a) return null; if (off.indexOf(a) < 0) off.push(a); }
  const r2 = function (n) { return Math.round(n * 100) / 100; };
  const sub = function (k) { return r2(Math.max(0, (Number(o[k]) || 0) - off.reduce(function (s, a) { return s + (Number(a.d[k]) || 0); }, 0))); };
  const total = sub('total'), dep = Math.min(sub('dep'), total);
  return Object.assign({}, o, { mat: sub('mat'), lab: sub('lab'), disc: sub('disc'), tax: sub('tax'), total: total, dep: dep, bal: r2(total - dep),
    extras: (o.extras || []).filter(function (e) { return !e.addon || !off.some(function (a) { return a.id === e.addon; }); }),
    addonsOff: { ids: off.map(function (a) { return a.id; }), labels: off.map(function (a) { return a.label; }), save: r2(off.reduce(function (s, a) { return s + a.d.total; }, 0)), cb: r2(off.reduce(function (s, a) { return s + a.cb; }, 0)) } });
}
function addonLine(list) {
  const off = list.filter(function (o) { return o.addonsOff; });
  if (!off.length) return '';
  const m = function (n) { return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  return 'Optional add-ons removed by the customer: ' + off.map(function (o) { return (list.length > 1 ? o.name + ' — ' : '') + o.addonsOff.labels.join(', ') + ' (saves ' + m(o.addonsOff.save) + ')'; }).join('; ');
}
// Carpet pad upgrades for one option: { std, msg, ups:[{id,name,add, mat,lab,disc,tax,total,dep,bal}] }.
// Each upgrade carries the option's FULL numbers with that pad (the app re-prices the whole option, so
// discount, tax and deposit are exact), plus `add` = how much more than the standard pad.
function cleanPad(p, baseTotal) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.ups)) return null;
  const seen = {};
  const ups = p.ups.slice(0, 8).map(function (u) {
    u = u || {};
    const row = { id: str(u.id, 60), name: str(u.name, 80), add: num(u.add), mat: num(u.mat), lab: num(u.lab), disc: num(u.disc), tax: num(u.tax), total: num(u.total), dep: num(u.dep), bal: num(u.bal) };
    const np = cleanNp(u.np, row.total); if (np) row.np = np;   // this upgrade with the painting taken off
    return row;
  }).filter(function (u) {
    if (!u.id || !u.name || seen[u.id] || !(u.add > 0) || !(u.total > baseTotal)) return false;
    seen[u.id] = 1; return true;
  });
  if (!ups.length) return null;
  return { std: str(p.std, 80), msg: str(p.msg, 600), ups: ups };
}
/** "opt1:up1,opt2:up2" (query string) or {opt1:'up1'} (JSON body) -> {opt1:'up1'}. Empty / missing = standard pad. */
function parsePads(v) {
  const out = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    Object.keys(v).slice(0, 12).forEach(function (k) { const u = str(v[k], 60); if (u) out[str(k, 40)] = u; });
    return out;
  }
  String(v || '').split(',').slice(0, 12).forEach(function (pair) {
    const i = pair.indexOf(':'); if (i <= 0) return;
    const k = str(pair.slice(0, i).trim(), 40), u = str(pair.slice(i + 1).trim(), 60);
    if (k && u) out[k] = u;
  });
  return out;
}
/** The option as the customer chose it: the standard pad (as quoted), or an upgrade's numbers. null = that upgrade is not on this option. */
function withPad(o, upId) {
  if (!upId) return o;
  const u = o.pad && o.pad.ups.filter(function (x) { return x.id === upId; })[0];
  if (!u) return null;
  const out = Object.assign({}, o, { mat: u.mat, lab: u.lab, disc: u.disc, tax: u.tax, total: u.total, dep: u.dep, bal: u.bal, padUp: { id: u.id, name: u.name, add: u.add, np: u.np || null } });
  return renamePad(out, o.padName, u.name);
}
/** The option's lines with the pad that was quoted renamed to the one the customer chose. */
function renamePad(o, from, to) {
  if (!from || !to || from === to) return o;
  const sw = function (v) { return typeof v === 'string' ? v.split(from).join(to) : v; };
  const fix = function (x) {
    if (!x || typeof x !== 'object') return x;
    const c = Object.assign({}, x);
    ['includes', 'label', 'product', 'detail'].forEach(function (k) { if (c[k] != null) c[k] = sw(c[k]); });
    if (Array.isArray(c.items)) c.items = c.items.map(fix);
    return c;
  };
  const out = Object.assign({}, o, { padName: to });
  if (Array.isArray(o.rooms)) out.rooms = o.rooms.map(fix);
  if (Array.isArray(o.extras)) out.extras = o.extras.map(fix);
  if (Array.isArray(o.totalOnly)) out.totalOnly = o.totalOnly.map(fix);
  return out;
}

// The salesperson on the quote ({name, phone, email}) — shown to the customer as who to contact.
/** Bill To / Paid By: someone other than the client pays (a landlord, a parent ...). The quote, its deposit link and the invoice go to them. */
function cleanBillTo(x) {
  if (!x || typeof x !== 'object') return null;
  const o = { name: str(x.name, 120).trim(), relation: str(x.relation, 60).trim(), phone: str(x.phone, 40).trim(), email: str(x.email, 160).trim(), address: str(x.address, 200).trim() };
  if (!o.name) return null;
  if (o.email && !validEmail(o.email)) o.email = '';
  Object.keys(o).forEach(function (k) { if (!o[k]) delete o[k]; });
  return o;
}
/** "Jane Doe" or "Jane Doe (Pat Smith paying)": how the salesperson's alerts name who opened or signed. */
function whoOf(snap) { return (snap.client || 'Your customer') + (snap.billTo && snap.billTo.name ? ' (' + snap.billTo.name + ' paying)' : ''); }
function cleanSender(x) {
  if (!x || typeof x !== 'object') return null;
  const name = str(x.name, 60), phone = str(x.phone, 30), email = str(x.email, 120);
  if (!name || !(phone || validEmail(email))) return null;
  return { name: name, firstName: name.split(/\s+/)[0], phone: phone, email: validEmail(email) ? email : '' };
}
function contactLine(snap) {
  const s = snap.sender; if (!s) return '';
  return 'Questions? ' + (s.phone ? 'Call or text ' + s.firstName + ' at ' + s.phone + '.' : 'Reply to this email and ' + s.firstName + ' will get back to you.');
}

/** The app's client id: sent directly, or the front part of the quote key ("<clientId>:<quoteId>" / "<clientId>:multi:<hash>"). */
function clientIdFromKey(k) { const m = String(k || '').match(/^([A-Za-z0-9_-]{6,60}):/); return m ? m[1] : ''; }

function create(input) {
  const options = sanitizeOptions(input && input.options);
  let photos = cleanPhotos(input && input.photos);
  try { const cp = require('./clientPhotos'); photos = photos.filter(function (p) { return cp.exists(p.id); }); } catch (e) { /* keep them */ }   // a deleted photo is not sent
  if (!options.length) { const e = new Error('no_options'); e.code = 'no_options'; throw e; }
  ensureDir();
  // Same quote, same content, not yet accepted -> reuse the existing link instead of
  // issuing a new one (so re-opening "Send" never invalidates a link the customer has).
  const qkey = str(input.quoteKey, 120);
  if (qkey) {
    const prev = readJson(INDEX_FILE, {})[qkey];
    const p = prev && TOKEN_RE.test(prev) ? readJson(fileFor(prev), null) : null;
    if (p && !p.accepted && !p.supersededBy) {
      const same = JSON.stringify(p.options) === JSON.stringify(options)
        && p.project === str(input.project, 160) && p.client === str(input.client, 120)
        && p.notes === str(input.notes, 1500) && p.date === str(input.date, 60)
        && JSON.stringify(p.photos || []) === JSON.stringify(photos)
        && payUrlOf(p.payUrl) === payUrlOf(input.payUrl);
      if (same) {
        p.phone = str(input.phone, 40); p.email = str(input.email, 160); p.notifyEmail = str(input.notifyEmail, 160);
        p.sender = cleanSender(input.sender);
        if (input.billTo !== undefined) { const bt = cleanBillTo(input.billTo); if (bt) p.billTo = bt; else delete p.billTo; p.firstName = str(input.firstName, 80); }   // who pays can change; the quote itself did not
        save(p);
        return p;
      }
    }
  }
  let token = newToken(); while (fs.existsSync(fileFor(token))) token = newToken();
  const snap = snapOf(input, options, photos, token);
  writeJson(fileFor(token), snap);
  // A re-send of the same quote supersedes the earlier link (it will point at the new one).
  if (snap.quoteKey) {
    const idx = readJson(INDEX_FILE, {});
    const prev = idx[snap.quoteKey];
    if (prev && TOKEN_RE.test(prev) && prev !== token) {
      const p = readJson(fileFor(prev), null);
      if (p && !p.accepted) { p.supersededBy = token; writeJson(fileFor(prev), p); }
    }
    idx[snap.quoteKey] = token;
    writeJson(INDEX_FILE, idx);
  }
  return snap;
}
function snapOf(input, options, photos, token) {
  const now = new Date().toISOString();
  return {
    token: token, createdAt: now, updatedAt: now,
    quoteKey: str(input.quoteKey, 120),
    clientId: str(input.clientId, 60) || clientIdFromKey(input.quoteKey),
    company: str(input.company || 'Oak & Stone Flooring Co.', 120),
    client: str(input.client, 120), firstName: str(input.firstName, 80),
    phone: str(input.phone, 40), email: str(input.email, 160),
    project: str(input.project, 160), address: str(input.address, 200),
    date: str(input.date, 60), qn: str(input.qn, 40),
    notes: str(input.notes, 1500),
    photos: photos,
    payUrl: payUrlOf(input.payUrl),
    notifyEmail: str(input.notifyEmail, 160),
    sender: cleanSender(input.sender),
    billTo: cleanBillTo(input.billTo) || undefined,
    selectedIdx: Math.max(0, Math.min(options.length - 1, parseInt(input.selectedIdx, 10) || 0)),
    options: options,
    views: 0, viewedAt: null, sent: [], accepted: null, supersededBy: null,
  };
}

// ---- Preview: the quote page exactly as the customer would see it, for the office only. ----
// Kept in memory for a few hours and never written to the quote links: no link on the quote, nothing
// "sent", no customer views, the customer's existing link is untouched, and it cannot be signed or paid.
// Its id is 12 characters, so none of the customer routes (accept, pay, views) ever find it.
const PREVIEW_RE = /^[a-hj-km-np-z2-9]{12}$/;
const PREVIEW_MS = 6 * 3600 * 1000, PREVIEW_MAX = 300;
const previews = new Map();
function previewToken() { let t = ''; const b = crypto.randomBytes(12); for (let i = 0; i < 12; i++) t += SHORT_CHARS[b[i] % SHORT_CHARS.length]; return t; }
function previewCreate(input) {
  input = input || {};
  const options = sanitizeOptions(input.options);
  let photos = cleanPhotos(input.photos);
  try { const cp = require('./clientPhotos'); photos = photos.filter(function (p) { return cp.exists(p.id); }); } catch (e) { /* keep them */ }
  if (!options.length) { const e = new Error('no_options'); e.code = 'no_options'; throw e; }
  const now = Date.now();
  previews.forEach(function (v, k) { if (now - v.at > PREVIEW_MS) previews.delete(k); });
  while (previews.size >= PREVIEW_MAX) previews.delete(previews.keys().next().value);
  let token = previewToken(); while (previews.has(token)) token = previewToken();
  const snap = snapOf(input, options, photos, token);
  snap.preview = true;
  previews.set(token, { at: now, snap: snap });
  return snap;
}
function previewLoad(token) {
  token = String(token || '');
  if (!PREVIEW_RE.test(token)) return null;
  const v = previews.get(token);
  if (!v) return null;
  if (Date.now() - v.at > PREVIEW_MS) { previews.delete(token); return null; }
  return v.snap;
}
function previewView(token) {
  const snap = previewLoad(token);
  if (!snap) return null;
  return Object.assign(publicView(snap, null), { preview: true, payUrl: '', newerToken: null });
}
function previewLink(req, token) { return baseUrl(req) + '/qp/' + token; }

// Links sent before the short style are 32 characters long. They keep working, and anything we hand out now
// (Copy link, texts, emails) uses a short alias for them, so every quote link looks the same.
const ALIAS_FILE = path.join(DIR, '_aliases.json');
function aliases() { const a = readJson(ALIAS_FILE, null); return (a && a.toShort && a.toLong) ? a : { toShort: {}, toLong: {} }; }
function shortFor(token) {
  token = String(token || '');
  if (!/^[a-f0-9]{32}$/.test(token)) return token;
  const a = aliases();
  if (a.toShort[token]) return a.toShort[token];
  try {
    ensureDir();
    let sh = newToken(); while (fs.existsSync(fileFor(sh)) || a.toLong[sh]) sh = newToken();
    a.toShort[token] = sh; a.toLong[sh] = token; writeJson(ALIAS_FILE, a);
    return sh;
  } catch (e) { return token; }   // never block a send over this
}
function load(token) {
  token = String(token || '');
  if (!TOKEN_RE.test(token)) return null;
  const snap = readJson(fileFor(token), null);
  if (snap || token.length !== 10) return snap;
  const long = aliases().toLong[token];   // a short alias of an older long link
  return long ? readJson(fileFor(long), null) : null;
}
function save(snap) { snap.updatedAt = new Date().toISOString(); writeJson(fileFor(snap.token), snap); }

/** Re-send a quote that was already sent, exactly as it went out: the same link, nothing on it rebuilt (prices included).
 *  Only the contact it's sent to is updated. Null when the link is gone or a newer version replaced it. */
function reuse(token, input) {
  const p = load(token);
  if (!p || p.supersededBy) return null;
  input = input || {};
  if (input.phone != null) p.phone = str(input.phone, 40);
  if (input.email != null) p.email = str(input.email, 160);
  if (input.notifyEmail != null) p.notifyEmail = str(input.notifyEmail, 160);
  if (input.sender !== undefined) p.sender = cleanSender(input.sender);
  if (input.billTo !== undefined && !p.accepted) {   // who pays can change on a sent quote (same prices, same link) until it is signed
    const bt = cleanBillTo(input.billTo); if (bt) p.billTo = bt; else delete p.billTo;
    if (input.firstName != null) p.firstName = str(input.firstName, 80);
  }
  save(p);
  return p;
}
/** A changed COPY of a sent quote went out: the old link now points the customer at the new one (unless they already signed the old one). */
function supersede(oldToken, newToken) {
  if (!oldToken || !newToken || oldToken === newToken) return false;
  const p = load(oldToken);
  if (!p || p.accepted || p.supersededBy) return false;
  p.supersededBy = newToken; writeJson(fileFor(p.token), p);
  return true;
}

function colorText(cols, withOption) {
  return cols.map(function (c) { return (withOption && c.optionName ? c.optionName + ' \u00b7 ' : '') + c.room + ': ' + c.color; }).join('; ');
}
function acceptedView(snap) {
  const a = snap.accepted; if (!a) return null;
  return { optionId: a.optionId, optionIds: a.optionIds || [a.optionId], optionName: a.optionName, total: a.total, name: a.name, at: a.at, payBy: a.payBy === 'check' ? 'check' : 'online', pads: a.pads || null, padText: a.padText || null, padKept: a.padKept || null, padKeptText: a.padKeptText || null, paintOff: a.paintOff || null, paintText: a.paintText || null, addonsOff: a.addonsOff ? a.addonsOff.map(function (x) { return { optionId: x.optionId, ids: x.ids, labels: x.labels, save: x.save }; }) : null, addonText: a.addonText || null, colors: a.colors || null, colorText: a.colorText || null,
    terms: a.terms ? { version: a.terms.version, scope: a.terms.scope, initials: a.terms.initials, sections: a.terms.sections } : null };
}

// ---------------------------------------------------------------- views
// A "view" is a real person opening the customer link. Not counted: staff (the app flags its own browser),
// link-preview / crawler / scanner user agents, and the same visitor coming back within VIEW_WINDOW_MS
// (a refresh, switching options, reopening the tab). The salesperson gets a text on the opens listed in
// QUOTE_VIEW_ALERT_AT (default "2,3" - the 1st open is usually just the customer checking the text arrived;
// set "1,2,3" to be told right away, or "off" for no texts).
const VIEW_WINDOW_MS = 30 * 60 * 1000;
const LOG_MAX = 60;
const BOT_RE = /bot\b|bot\/|crawl|spider|slurp|preview|scanner|facebookexternalhit|facebot|whatsapp|telegram|discord|slack|skype|embedly|quora|pinterest|linkedin|twitter|mastodon|google-?(read|inspect|safety|favicon|pagerenderer)|bingpreview|apple-?news|headless|lighthouse|pingdom|uptime|monitor|python-requests|python-urllib|curl\/|wget|go-http|axios|node-fetch|okhttp|java\/|libwww|httpclient|postman/i;

function isBot(ua) { const u = String(ua || ''); return !u || BOT_RE.test(u); }
function deviceOf(ua) { return /iphone|ipod|android.*mobile|windows phone/i.test(ua || '') ? 'phone' : (/ipad|tablet|android/i.test(ua || '') ? 'tablet' : 'computer'); }
function visitorKey(ctx) {
  const v = String((ctx && ctx.vid) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  if (v.length >= 8) return 'v' + v;
  return 'h' + crypto.createHash('sha1').update(String((ctx && ctx.ip) || '') + '|' + String((ctx && ctx.ua) || '')).digest('hex').slice(0, 12);
}
function alertCounts() {
  const raw = String(process.env.QUOTE_VIEW_ALERT_AT == null ? '2,3' : process.env.QUOTE_VIEW_ALERT_AT).trim().toLowerCase();
  if (raw === 'off' || raw === 'none' || raw === '0') return [];
  const nums = raw.split(/[\s,]+/).map(function (x) { return parseInt(x, 10); }).filter(function (n) { return n >= 1 && n <= 50; });
  return nums.length ? nums : [2, 3];
}
function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
function etParts(iso) {
  const d = new Date(iso); if (isNaN(d)) return null;
  const f = function (o) { return new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: process.env.APP_TZ || 'America/New_York' }, o)).format(d); };
  return { day: f({ weekday: 'short' }), date: f({ month: 'short', day: 'numeric' }), time: f({ hour: 'numeric', minute: '2-digit' }) };
}
/** "Viewed 3 times, last Tue 4:12 PM" / "Not opened yet" (server-side wording for Home and texts). */
function viewText(v) {
  if (!v || !v.views) return 'Not opened yet';
  const p = v.viewedAt ? etParts(v.viewedAt) : null;
  return 'Viewed ' + (v.views === 1 ? 'once' : v.views + ' times') + (p ? ', last ' + p.day + ' ' + p.time : '');
}
/** Plain numbers for a quote's views (what the app shows). */
function viewSummary(snap) {
  if (!snap) return null;
  const log = Array.isArray(snap.viewLog) ? snap.viewLog : [];
  return { views: snap.views || 0, viewedAt: snap.viewedAt || null, firstViewedAt: (log[0] && log[0].at) || snap.viewedAt || null,
    log: log.slice(-20).map(function (x) { return { at: x.at, dev: x.dev || '', secs: x.secs || 0 }; }),
    time: timeSummary(snap),
    sentAt: ((snap.sent || [])[0] || {}).at || snap.createdAt || null, accepted: !!snap.accepted, acceptedAt: snap.accepted ? snap.accepted.at : null,
    acceptedBy: snap.accepted ? snap.accepted.name : null, acceptedOptionName: snap.accepted ? snap.accepted.optionName : null, acceptedTotal: snap.accepted ? snap.accepted.total : null, acceptedPad: snap.accepted ? (snap.accepted.padText || null) : null, acceptedColors: snap.accepted ? (snap.accepted.colorText || null) : null, acceptedCheck: checkLine(snap),
    superseded: !!snap.supersededBy };
}
function viewsOf(token) { return viewSummary(load(token)); }

// ---------------------------------------------------------------- time on the quote
// The customer page sends a small "still here" ping every ~10 seconds while it is on screen, saying which option is
// showing. We add those seconds up (per option, per visit) and remember when the last one arrived, so the app can say
// "looking at it right now" only while pings are actually coming in, and show where the time went.
const LIVE_WITHIN_MS = 45 * 1000;
const PING_MAX_SECS = 20;
function timeSummary(snap) {
  const t = snap && snap.time; if (!t) return { total: 0, lastSeenAt: null, ageSec: null, live: false, byOption: [] };
  const names = {}; (snap.options || []).forEach(function (o) { names[o.id] = o.name || o.id; });
  const byOption = Object.keys(t.byOpt || {}).map(function (id) {
    return { id: id, name: id === 'final' ? 'Final step (choosing)' : (names[id] || id), secs: Math.round(t.byOpt[id] || 0) };
  }).filter(function (x) { return x.secs > 0; }).sort(function (a, b) { return b.secs - a.secs; });
  const age = t.last ? Math.max(0, Date.now() - Date.parse(t.last)) : null;
  return { total: Math.round(t.total || 0), lastSeenAt: t.last || null, ageSec: age == null ? null : Math.round(age / 1000), live: age != null && age < LIVE_WITHIN_MS && !snap.accepted, byOption: byOption };
}
/** One "still here" ping from the customer page: { o: option id (or 'final'), s: seconds since the last ping }. */
function recordPing(token, body, ctx) {
  ctx = ctx || {}; body = body || {};
  const snap = load(token); if (!snap) return { ok: false };
  if (ctx.staff || isBot(ctx.ua)) return { ok: true, ignored: true };
  const secs = Math.max(0, Math.min(PING_MAX_SECS, Number(body.s) || 0));
  const ids = (snap.options || []).map(function (o) { return o.id; });
  const opt = String(body.o || '');
  const t = snap.time = snap.time || { total: 0, last: null, byOpt: {} };
  t.byOpt = t.byOpt || {};
  t.total = (t.total || 0) + secs;
  if (secs > 0 && (opt === 'final' || ids.indexOf(opt) >= 0)) t.byOpt[opt] = (t.byOpt[opt] || 0) + secs;
  t.last = new Date().toISOString();
  const key = visitorKey(ctx), log = Array.isArray(snap.viewLog) ? snap.viewLog : [];
  for (let i = log.length - 1; i >= 0; i--) { if (log[i].v === key) { log[i].secs = (log[i].secs || 0) + secs; break; } }
  save(snap);
  return { ok: true };
}

/** Count one customer open (see rules above). Returns { counted, views }. */
function recordView(snap, ctx) {
  ctx = ctx || {};
  if (ctx.staff) return { counted: false, why: 'staff', views: snap.views || 0 };
  if (isBot(ctx.ua)) return { counted: false, why: 'bot', views: snap.views || 0 };
  const key = visitorKey(ctx), now = Date.now();
  snap.viewLog = Array.isArray(snap.viewLog) ? snap.viewLog : [];
  const recent = snap.viewLog.some(function (x) { return x.v === key && now - Date.parse(x.at) < VIEW_WINDOW_MS; });
  if (recent) return { counted: false, why: 'same_visit', views: snap.views || 0 };
  const at = new Date(now).toISOString();
  snap.viewLog.push({ at: at, v: key, dev: deviceOf(ctx.ua) });
  if (snap.viewLog.length > LOG_MAX) snap.viewLog = snap.viewLog.slice(-LOG_MAX);
  snap.views = (snap.views || 0) + 1; snap.viewedAt = at;
  save(snap);
  maybeAlert(snap);
  markViewedSent(snap);   // opened on a device that isn't ours: the quote was sent, whatever the app still says
  return { counted: true, views: snap.views };
}

function alertText(snap) {
  const n = snap.views || 0;
  const bits = ['Oak & Stone: ' + whoOf(snap) + ' just opened quote' + (snap.qn ? ' #' + snap.qn : '') + ' (' + ordinal(n) + ' time)'];
  if (snap.viewLog && snap.viewLog.length > 1) { const f = etParts(snap.viewLog[0].at); if (f) bits.push('first opened ' + f.day + ' ' + f.time); }
  const phone = snap.phone ? ' Call ' + snap.phone + '.' : '';
  return bits.join(', ') + '.' + phone;
}
/** Text (or email, if no mobile number) to the salesperson on the configured open counts; once per count. Never blocks the customer. */
function maybeAlert(snap) {
  try {
    if (snap.accepted || snap.supersededBy) return;
    const n = snap.views || 0;
    if (alertCounts().indexOf(n) < 0) return;
    snap.viewAlerts = Array.isArray(snap.viewAlerts) ? snap.viewAlerts : [];
    if (snap.viewAlerts.some(function (a) { return a.n === n; })) return;
    const s = snap.sender || {};
    const text = alertText(snap);
    const rec = { n: n, at: new Date().toISOString(), channel: '', ok: false };
    snap.viewAlerts.push(rec); save(snap);
    const done = function (channel, r) {
      const f = load(snap.token); if (!f) return;
      const a = (f.viewAlerts || []).filter(function (x) { return x.n === n; })[0];
      if (a) { a.channel = channel; a.ok = !!(r && r.ok); if (r && !r.ok) a.reason = r.reason || ''; save(f); }
    };
    const emailTo = s.email || snap.notifyEmail;
    const viaEmail = function () {
      if (!emailTo) { done('none', { ok: false, reason: 'no_contact' }); return null; }
      const subj = whoOf(snap) + ' opened quote' + (snap.qn ? ' #' + snap.qn : '') + ' (' + ordinal(n) + ' time)';
      return sendEmail(emailTo, subj, '<p>' + escHtml(text) + '</p>', text).then(function (r) { done('email', r); });
    };
    if (s.phone && providers().sms) {
      sendSms(s.phone, text).then(function (r) { if (r && r.ok) { done('sms', r); return null; } return viaEmail(); }).catch(function () { return viaEmail(); });
    } else { const p = viaEmail(); if (p) p.catch(function () {}); }
  } catch (e) { logger.warn('quote_view_alert_error', { msg: e && e.message }); }
}

/**
 * Links sent before the app recorded "furniture moving is on this quote" have no furn flag. For those (still unsigned),
 * work it out from the saved quote the option came from: is furniture moving set to Yes on any of its rooms?
 * Returns true / false, or undefined when the saved quote cannot be found (then the old wording stays).
 */
function derivedFurn(snap, o) {
  if (!o) return undefined;
  if (typeof o.furn === 'boolean') return o.furn;
  try {
    const all = require('./data/syncStore').liveRecords('quotes');
    let q = o.qid ? all.filter(function (x) { return x && x.quoteId === o.qid; })[0] : null;
    if (!q) { const byTok = all.filter(function (x) { return x && x.shareToken === snap.token; }); if (byTok.length === 1) q = byTok[0]; }
    const sn = q && q.snapshot;
    if (!sn || !Array.isArray(sn.rooms)) return undefined;
    let rooms = sn.rooms;
    const qo = (sn.quoteOptions || []).filter(function (x) { return x && (x.id === o.id || String(o.id).slice(-String(x.id).length - 1) === ':' + x.id); })[0];
    if (qo && Array.isArray(qo.selectedRoomIds) && qo.selectedRoomIds.length) rooms = rooms.filter(function (r) { return qo.selectedRoomIds.indexOf(r.id) >= 0; });
    return rooms.some(function (r) { return r && r.furn === 'Yes' && !(r.sfOnly && !r.sfInstall) && r.ftype && r.ftype !== 'undecided'; });
  } catch (e) { return undefined; }
}
function withFurn(snap, o) {
  if (typeof o.furn === 'boolean') return o;
  const f = derivedFurn(snap, o);
  return typeof f === 'boolean' ? Object.assign({}, o, { furn: f }) : o;
}

/** What the customer's browser receives. ctx = { ua, ip, vid, staff } when this open should be counted. */
function publicView(snap, ctx) {
  if (ctx) recordView(snap, ctx);
  return {
    company: snap.company, client: snap.client, firstName: snap.firstName, project: snap.project, address: snap.address,
    billTo: snap.billTo ? { name: snap.billTo.name, relation: snap.billTo.relation || '', address: snap.billTo.address || '' } : null,
    date: snap.date, qn: snap.qn, notes: snap.notes, photos: Array.isArray(snap.photos) ? snap.photos : [], payUrl: payHrefFor(snap), selectedIdx: snap.selectedIdx,
    options: (function () { const cover = coverFor(snap); return withCover(snap.options.map(function (o) { return withFurn(snap, o); }), cover).map(function (w) { return Object.assign({}, w, { terms: terms.forOption(w) }); }); })(),
    depCovered: (function () { const c = coverFor(snap); return c ? { qn: c.qn } : null; })(),
    accepted: acceptedView(snap),
    newerToken: snap.supersededBy || null,
  };
}

function ownerView(snap) {
  const a = snap.accepted ? Object.assign({}, snap.accepted) : null;
  if (a && a.terms) a.terms = { version: a.terms.version, scope: a.terms.scope, initials: a.terms.initials, agreed: true };   // full wording stays on the record
  return Object.assign({ token: snap.token, sent: snap.sent || [], accepted: a, supersededBy: snap.supersededBy, alerts: snap.viewAlerts || [] }, viewSummary(snap), { accepted: a });
}

// ---------------------------------------------------------------- delivery
function baseUrl(req) {
  // LINK_BASE_URL: the branded address customer/installer links carry (e.g. https://go.oakandstone.example, a Render custom domain
  // pointing at this same service). Old links on any other address keep working; the app itself can stay on its current address.
  const env = String(process.env.LINK_BASE_URL || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (env) return env;
  const host = (req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || 'localhost';
  const proto = (req && req.headers && req.headers['x-forwarded-proto']) || (/^localhost|^127\./.test(host) ? 'http' : 'https');
  return String(proto).split(',')[0] + '://' + String(host).split(',')[0];
}

/** The address behind the customer's Pay button. With Payrilla connected it is OUR /pay/<link> address, which makes a payment link just for this quote
 *  (amount and quote number filled in) the moment it is tapped, and falls back to the company-wide payment page if that is not possible. */
function payHrefFor(snap) {
  try { if (require('./payrilla').configured() && snap && snap.token && /^(1|true|yes|on)$/i.test(String(process.env.PAYRILLA_QUOTE_LINKS == null ? 'on' : process.env.PAYRILLA_QUOTE_LINKS))) return '/pay/' + shortFor(snap.token); } catch (e) { /* plain link */ }
  return payUrlOf(snap && snap.payUrl);
}
/** Where a tap on Pay should go (a web address), for the quote with this link. */
/** What the customer is asked to pay now on a signed quote (deposit, or payment in full for Cash & Carry). Same rules as payTarget. */
function depDue(snap) {
  const a = snap && snap.accepted; if (!a) return 0;
  if (a.depCovered) {   // Seller’s Solutions: the $100 was asked on the client's other quote. If that quote is gone (declined, cancelled, not paid), it is due here again (on one quote only).
    const own = Number(a.depAmount) > 0 ? num(a.depAmount) : 0;
    return coverHolds(snap) ? own : num(own + (Number(a.depCovered.waived) || 100));
  }
  return baseDue(snap);
}
/** What a signed page asks, by what was signed (no Seller’s Solutions cover). */
function baseDue(snap) {
  const a = snap && snap.accepted; if (!a) return 0;
  let dep = Number(a.depAmount);
  if (!(dep > 0)) { try { const picked = pickOptions(snap, a.optionIds || [a.optionId]); if (picked) dep = Number(combinedOption(picked).dep) || 0; } catch (e) { dep = 0; } }
  if (a.dep > 0 && (a.pads || a.paintOff || a.addonsOff)) dep = Number(a.dep) || dep;
  return dep > 0 ? num(dep) : 0;
}
function moneyTxt(n) { return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
/** "Paying by check" line for the office (null when they are paying online). */
function checkLine(snap) {
  const a = snap && snap.accepted; if (!a || a.payBy !== 'check') return null;
  const d = depDue(snap);
  return 'PAYING BY CHECK' + (d > 0 ? ' — collect a check for ' + moneyTxt(d) + ' (payable to ' + (snap.company || 'Oak & Stone Flooring Co.') + ')' : '');
}
/** After signing, the customer switches how they will pay: 'check' (we collect it) or 'online' (the Pay button). Tells the office when it becomes a check. */
function setPayBy(token, method, req) {
  const snap = load(token);
  if (!snap) return { status: 404, body: { error: 'not_found', message: 'This quote link is not valid.' } };
  if (!snap.accepted) return { status: 409, body: { error: 'not_accepted', message: 'Please accept your quote first.' } };
  const m = method === 'check' ? 'check' : 'online';
  if ((snap.accepted.payBy || 'online') === m) return { status: 200, body: { ok: true, accepted: acceptedView(snap) } };
  snap.accepted.payBy = m; snap.accepted.payByAt = new Date().toISOString();
  snap.events = (Array.isArray(snap.events) ? snap.events : []).concat([{ at: snap.accepted.payByAt, kind: m === 'check' ? 'paycheck' : 'payonline', signed: true }]).slice(-50);
  save(snap);
  markPayBy(snap);
  notifyPayBy(snap, req);
  return { status: 200, body: { ok: true, accepted: acceptedView(snap) } };
}
// The quote(s) in the app show how the customer is paying.
function markPayBy(snap) {
  try {
    const sync = require('./data/syncStore'), v = snap.accepted.payBy === 'check' ? 'check' : null;
    const recs = appQuotesFor(snap).map(function (t) { return t.q; }).filter(function (q) { return q && (q.acceptedPayBy || null) !== v; })
      .map(function (q) { return Object.assign({}, q, { acceptedPayBy: v, updatedAt: sync.stampAfter(q.updatedAt) }); });
    if (recs.length) sync.pushChanges('quotes', recs, []);
  } catch (e) { /* best effort */ }
}
function notifyPayBy(snap, req) {
  try {
    const to = snap.notifyEmail || process.env.QUOTE_NOTIFY_EMAIL || '';
    const notify = [to, snap.sender && snap.sender.email].filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    if (!notify.length || !providers().email) return;
    const chk = snap.accepted.payBy === 'check', who = snap.accepted.name || snap.client || 'The customer', link = linkFor(req, snap.token);
    const txt = chk ? who + ' will pay by check on quote #' + snap.qn + ' for ' + snap.client + '. ' + checkLine(snap) + '.'
      : who + ' changed to paying online (card or bank) on quote #' + snap.qn + ' for ' + snap.client + '. No check to collect.';
    notify.forEach(function (addr) {
      sendEmail(addr, (chk ? 'Paying by check — ' : 'Paying online — ') + (snap.client || 'customer'), '<p>' + escHtml(txt) + '</p><p><a href="' + escHtml(link) + '">View the signed quote</a></p>', txt + '\n\nSigned quote: ' + link).catch(function () { /* ignore */ });
    });
  } catch (e) { /* best effort */ }
}
async function payTarget(token, req) {
  const snap = load(token);
  const quoteUrl = baseUrl(req) + '/q/' + shortFor(String(token || ''));
  if (!snap) return quoteUrl;
  const plain = payUrlOf(snap.payUrl);
  if (!snap.accepted || snap.supersededBy) return quoteUrl;   // nothing to pay until it is signed
  const dep = depDue(snap);
  if (!(dep > 0)) return snap.accepted.depCovered ? quoteUrl : plain;   // Seller’s Solutions: the $100 was asked on the client's other quote
  const py = require('./payrilla');
  // A deposit link already paid is not offered again (back to the quote). A link from before the receivables release
  // (no [ref], reusable) is not handed out again either: a new one-time link with a [ref] is made, so its payment is applied by itself.
  let L = null; try { L = require('./receivables/ledger'); } catch (e) { L = null; }
  if (L) {
    const qids = (snap.options || []).filter(function (o) { return (snap.accepted.optionIds || [snap.accepted.optionId]).indexOf(o.id) >= 0; }).map(function (o) { return o.qid; });
    const st = L.depositLinkStatus(snap.payLink && snap.payLink.ref, qids);
    if (st.invoiceToken) return baseUrl(req) + '/i/' + st.invoiceToken;   // the job is invoiced: pay the invoice, not the deposit again
    if (st.paid) return quoteUrl;                                          // this deposit link was paid: never offer it again
  }
  if (snap.payLink && snap.payLink.url && snap.payLink.ref && Math.abs(Number(snap.payLink.amount) - dep) < 0.005) return snap.payLink.url;
  // the app's own quote numbers, so the Payments screen can tie the payment to the right quote
  let nums = [];
  try {
    const recs = require('./data/syncStore').liveRecords('quotes');
    nums = (snap.options || []).map(function (o) { return o.qid; }).filter(function (x, i, a) { return x && a.indexOf(x) === i; })
      .map(function (id) { const r = recs.filter(function (q) { return q && q.quoteId === id; })[0]; return r && r.quoteNo ? String(r.quoteNo) : ''; }).filter(Boolean);
  } catch (e) { nums = []; }
  if (!nums.length && snap.qn) nums = [String(snap.qn)];
  const cc = snap.accepted.optionIds && snap.options.filter(function (o) { return (snap.accepted.optionIds || []).indexOf(o.id) >= 0; }).every(function (o) { return o.cashCarry === true; });
  const desc = (nums.length ? 'Quote #' + nums.join(', #') : 'Quote') + (cc ? ' payment' : ' deposit') + (snap.client ? ' - ' + snap.client : '');
  // "[ref XXXXXXX]" lets the receivables ledger apply the payment to the job this quote becomes, by itself and without guessing
  let ref = ''; try { ref = require('./receivables/ledger').newRef(); } catch (e) { ref = ''; }
  const oneTime = !!(L && ref && L.oneTimeLinks());
  const r = await py.createPayLink({ amount: dep, email: snap.email, phone: snap.phone, description: ref ? desc.slice(0, 255 - 14) + ' [ref ' + ref + ']' : desc, name: (snap.billTo && snap.billTo.name) || snap.client, address: (snap.billTo && snap.billTo.address) || snap.address, oneTime: oneTime });
  if (!r.ok) return plain;
  try { snap.payLink = { url: r.url, amount: dep, at: new Date().toISOString(), ref: ref || undefined, oneTime: oneTime || undefined }; save(snap); } catch (e) { /* the link still works */ }
  if (ref) { try { require('./receivables/ledger').recordDepositIntent((snap.options || []).filter(function (o) { return (snap.accepted.optionIds || [snap.accepted.optionId]).indexOf(o.id) >= 0; }).map(function (o) { return o.qid; }), dep, r.url, ref, oneTime); } catch (e) { /* the payment can still be applied by hand */ } }
  return r.url;
}

function linkFor(req, token) { return baseUrl(req) + '/q/' + shortFor(token); }

/** The <title> and link-preview tags for the customer page, so a text or email shows a tidy card ("Sarah, your flooring quote from Oak & Stone Flooring Co.") instead of a bare URL. No prices. */
function previewHead(token, req) {
  const snap = load(token) || {};
  const company = str(snap.company || 'Oak & Stone Flooring Co.', 120);
  const first = str(snap.firstName || (snap.client || '').split(' ')[0] || '', 40);
  const title = (first ? first + ', your flooring quote from ' : 'Your flooring quote from ') + company;
  const desc = 'Tap to view your quote, compare your options, and approve it online.';
  const url = baseUrl(req) + '/q/' + (TOKEN_RE.test(String(token)) ? token : '');
  // The branded card (logo, red stripe, navy band) shown above the link — the same picture every Oak & Stone link uses (src/linkPreview.js).
  const e = escHtml;
  return '<title>' + e(title) + '</title>\n<meta name="description" content="' + e(desc) + '">\n<meta name="theme-color" content="#172e56">\n'
    + '<meta property="og:type" content="website">\n<meta property="og:site_name" content="' + e(company) + '">\n<meta property="og:title" content="' + e(title) + '">\n<meta property="og:description" content="' + e(desc) + '">\n<meta property="og:url" content="' + e(url) + '">\n'
    + '<meta name="twitter:title" content="' + e(title) + '">\n<meta name="twitter:description" content="' + e(desc) + '">\n' + require('./linkPreview').imageTags(req);
}

function toE164(p) {
  const d = String(p || '').replace(/[^\d+]/g, '');
  if (/^\+\d{10,15}$/.test(d)) return d;
  const digits = d.replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return '';
}
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim()); }

function providers() {
  return {
    sms: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID)),
    email: !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM),
  };
}

function httpsRequest(opts, body) {
  return new Promise(function (resolve, reject) {
    const r = https.request(opts, function (res) {
      let data = '';
      res.on('data', function (c) { data += c; });
      res.on('end', function () { resolve({ status: res.statusCode, body: data }); });
    });
    r.setTimeout(20000, function () { r.destroy(new Error('timeout')); });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

const CONFIRM_MS = function () { const n = parseInt(process.env.QUOTE_CONFIRM_DELAY_MS, 10); return isFinite(n) && n >= 0 ? n : 2000; };
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// A text can be ACCEPTED by Twilio (HTTP 201 "queued") and then be blocked by the carrier a few seconds later.
// Look the message up again so a blocked text is reported as not sent instead of silently disappearing.
function twilioReason(code, fallback) {
  const c = String(code || '');
  const map = {
    '30034': 'Carriers blocked it: the Twilio number is not registered for business texting yet (A2P 10DLC registration is still pending or was rejected).',
    '30007': 'The carrier filtered the message as spam. Check the A2P 10DLC registration and campaign in Twilio.',
    '30008': 'The carrier could not deliver the message (unknown error).',
    '30003': 'That phone is switched off or out of service.',
    '30004': 'That number has blocked text messages from this sender.',
    '30005': 'That number does not exist or is no longer in service.',
    '30006': 'That number is a landline or cannot receive texts.',
    '21610': 'That number replied STOP earlier, so Twilio will not text it.',
    '21608': 'The Twilio account can only text verified numbers (trial account).',
    '21211': 'That mobile number is not valid.',
    '21614': 'That number is not a mobile number.',
  };
  return map[c] || fallback || 'The carrier did not deliver the text.';
}
function confirmSms(sid, tries) {
  const acct = process.env.TWILIO_ACCOUNT_SID;
  return httpsRequest({
    method: 'GET', hostname: 'api.twilio.com', path: '/2010-04-01/Accounts/' + encodeURIComponent(acct) + '/Messages/' + encodeURIComponent(sid) + '.json',
    headers: { Authorization: 'Basic ' + Buffer.from(acct + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64') },
  }).then(function (r) {
    let j = null; try { j = JSON.parse(r.body); } catch (e) { /* ignore */ }
    const st = j && j.status;
    if (st === 'undelivered' || st === 'failed') return { failed: true, status: st, code: j.error_code, text: j.error_message };
    if (st === 'delivered') return { status: st };
    if (tries <= 1) return { status: st || 'queued' };
    return sleep(CONFIRM_MS()).then(function () { return confirmSms(sid, tries - 1); });
  }).catch(function () { return { status: 'unknown' }; });
}

function sendSms(to, text) {
  const phone = toE164(to);
  if (!phone) return Promise.resolve({ ok: false, reason: 'bad_phone', message: 'That mobile number does not look right.' });
  if (!providers().sms) return Promise.resolve({ ok: false, reason: 'not_configured', message: 'Text sending is not set up on the server yet.' });
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const form = new URLSearchParams();
  form.set('To', phone);
  if (process.env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);
  else form.set('From', process.env.TWILIO_FROM);
  form.set('Body', text);
  const payload = form.toString();
  return httpsRequest({
    method: 'POST', hostname: 'api.twilio.com', path: '/2010-04-01/Accounts/' + encodeURIComponent(sid) + '/Messages.json',
    headers: {
      Authorization: 'Basic ' + Buffer.from(sid + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload),
    },
  }, payload).then(function (r) {
    if (r.status >= 200 && r.status < 300) {
      let sid = ''; try { sid = JSON.parse(r.body).sid || ''; } catch (e) { /* ignore */ }
      if (!sid) return { ok: true, to: phone };
      return sleep(CONFIRM_MS()).then(function () { return confirmSms(sid, 4); }).then(function (c) {
        if (c.failed) {
          logger.warn('quote_sms_undelivered', { code: c.code, status: c.status });
          return { ok: false, reason: 'undelivered', code: c.code || null, message: twilioReason(c.code, c.text) };
        }
        return { ok: true, to: phone, status: c.status };
      });
    }
    let msg = 'Text message was rejected.';
    try { const j = JSON.parse(r.body); if (j && j.message) msg = String(j.message).slice(0, 200); } catch (e) { /* ignore */ }
    logger.warn('quote_sms_failed', { status: r.status });
    return { ok: false, reason: 'provider_error', message: msg };
  }).catch(function (e) { logger.warn('quote_sms_error', { msg: e && e.message }); return { ok: false, reason: 'network', message: 'Could not reach the text provider.' }; });
}

function confirmEmail(id, tries) {
  return httpsRequest({
    method: 'GET', hostname: 'api.resend.com', path: '/emails/' + encodeURIComponent(id),
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
  }).then(function (r) {
    let j = null; try { j = JSON.parse(r.body); } catch (e) { /* ignore */ }
    const ev = j && j.last_event;
    if (ev === 'bounced' || ev === 'complained' || ev === 'failed' || ev === 'suppressed') return { failed: true, event: ev };
    if (ev === 'delivered' || tries <= 1) return { event: ev || 'sent' };
    return sleep(CONFIRM_MS()).then(function () { return confirmEmail(id, tries - 1); });
  }).catch(function () { return { event: 'unknown' }; });
}

function sendEmail(to, subject, html, text, replyTo) {
  if (!validEmail(to)) return Promise.resolve({ ok: false, reason: 'bad_email', message: 'That email address does not look right.' });
  if (!providers().email) return Promise.resolve({ ok: false, reason: 'not_configured', message: 'Email sending is not set up on the server yet.' });
  // links written as [words](url) become clickable words in the HTML and "words: url" in the plain-text part
  const L = require('./util/emailLinks');
  const body = { from: process.env.MAIL_FROM, to: [String(to).trim()], subject: subject, html: L.fixHtml(L.autoHtml(html)), text: L.toPlain(text) };   // any bare web address in the HTML becomes a real described link; the plain-text part keeps the full address
  const rt = replyTo || process.env.MAIL_REPLY_TO;
  if (rt && validEmail(rt)) body.reply_to = rt;
  const payload = JSON.stringify(body);
  return httpsRequest({
    method: 'POST', hostname: 'api.resend.com', path: '/emails',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
  }, payload).then(function (r) {
    if (r.status >= 200 && r.status < 300) {
      let id = ''; try { id = JSON.parse(r.body).id || ''; } catch (e) { /* ignore */ }
      if (!id) return { ok: true, to: String(to).trim() };
      return sleep(CONFIRM_MS()).then(function () { return confirmEmail(id, 3); }).then(function (c) {
        if (c.failed) {
          logger.warn('quote_email_undelivered', { event: c.event });
          return { ok: false, reason: 'undelivered', message: c.event === 'bounced' ? 'The email bounced: that address does not accept mail. Check the spelling.' : c.event === 'complained' ? 'That address marked a previous email as spam, so it was blocked.' : 'The email could not be delivered (' + c.event + ').' };
        }
        return { ok: true, to: String(to).trim(), status: c.event };
      });
    }
    let msg = 'Email was rejected.';
    try { const j = JSON.parse(r.body); if (j && j.message) msg = String(j.message).slice(0, 200); } catch (e) { /* ignore */ }
    logger.warn('quote_email_failed', { status: r.status });
    return { ok: false, reason: 'provider_error', message: msg };
  }).catch(function (e) { logger.warn('quote_email_error', { msg: e && e.message }); return { ok: false, reason: 'network', message: 'Could not reach the email provider.' }; });
}

function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

/* The text we send with a quote. The team can reword it on the Scripts page (id quote_sms); this is the original. */
const QUOTE_SMS_DEFAULT = 'Hi{ [First Name]}, your flooring quote from [Company] is ready{ ([Options Count] options to compare)}: [Quote Link]{ [Contact Line]}';
const QUOTE_EMAIL_SUBJECT_DEFAULT = 'Your flooring quote from [Company]{ — [Project Name]}';
const QUOTE_EMAIL_BODY_DEFAULT = 'Your flooring quote is ready.{ We put together [Options Count] options so you can compare them side by side.}';
function scriptVars(snap, link) {
  const n = snap.options.length;
  return { 'First Name': snap.firstName || (snap.client || '').split(' ')[0] || '', 'Company': snap.company || '', 'Project Name': snap.project || '',
    'Options Count': n > 1 ? String(n) : '', 'Quote Link': link || '', 'Contact Line': contactLine(snap) || '' };
}
function smsText(snap, link) {
  const scripts = require('./scripts/scriptStore');
  return scripts.fill(scripts.text('quote_sms', QUOTE_SMS_DEFAULT), scriptVars(snap, link)).trim();
}

function emailParts(snap, link) {
  const first = snap.firstName || (snap.client || '').split(' ')[0] || '';
  const n = snap.options.length;
  const scripts = require('./scripts/scriptStore'), sv = scriptVars(snap, link);
  const subject = scripts.fill(scripts.subject('quote_email', QUOTE_EMAIL_SUBJECT_DEFAULT), sv).trim();
  const bodyLine = scripts.fill(scripts.text('quote_email', QUOTE_EMAIL_BODY_DEFAULT), sv).trim();
  const rows = snap.options.map(function (o) {
    return '<tr><td style="padding:8px 0;border-bottom:1px solid #e5e7eb;color:#374151">' + escHtml(o.name) + '</td><td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;color:#111827">$' + o.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</td></tr>';
  }).join('');
  const html = '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#111827">'
    + '<div style="background:#0f2742;color:#fff;padding:18px 20px;border-radius:10px 10px 0 0"><div style="font-size:18px;font-weight:700">' + escHtml(snap.company) + '</div>'
    + (snap.project ? '<div style="opacity:.85;font-size:13px;margin-top:3px">' + escHtml(snap.project) + '</div>' : '') + '</div>'
    + '<div style="border:1px solid #e5e7eb;border-top:0;border-radius:0 0 10px 10px;padding:20px">'
    + '<p style="margin:0 0 12px;font-size:15px">' + (first ? 'Hi ' + escHtml(first) + ',' : 'Hello,') + '</p>'
    + '<p style="margin:0 0 14px;font-size:15px;line-height:1.5">' + escHtml(bodyLine) + '</p>'
    + (n > 1 ? '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px">' + rows + '</table>' : '')
    + '<p style="margin:18px 0;text-align:center"><a href="' + escHtml(link) + '" style="background:#0f7a3d;color:#fff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:9px;display:inline-block;font-size:16px">View your quote</a></p>'
    + (snap.sender ? '<p style="margin:0 0 14px;font-size:14.5px;line-height:1.5">Questions? ' + (snap.sender.phone ? 'Call or text <b>' + escHtml(snap.sender.firstName) + '</b> at <a href="tel:' + escHtml(snap.sender.phone.replace(/\D/g, '')) + '" style="color:#0f2742">' + escHtml(snap.sender.phone) + '</a>' : 'Reply to this email and ' + escHtml(snap.sender.firstName) + ' will get back to you') + '.</p>' : '')
    + '</div></div>';   // no raw address in the body: the button above is the link, and the plain-text version of the email keeps the full address
  const text = (first ? 'Hi ' + first + ',\n\n' : '') + 'Your flooring quote from ' + snap.company + ' is ready'
    + (n > 1 ? ' (' + n + ' options to compare)' : '') + '.\n\nView it here: ' + link + '\n' + (contactLine(snap) ? '\n' + contactLine(snap) + '\n' : '');
  return { subject: subject, html: html, text: text };
}

/** Send to the channels asked for. Returns a per-channel result; records successes. */
function deliver(snap, req, channels, overrides) {
  const link = linkFor(req, snap.token);
  const out = { link: link, providers: providers() };
  const jobs = [];
  overrides = overrides || {};
  if (channels.indexOf('sms') >= 0) {
    jobs.push(sendSms(overrides.phone || snap.phone, smsText(snap, link)).then(function (r) { out.sms = r; }));
  }
  if (channels.indexOf('email') >= 0) {
    const ep = emailParts(snap, link);
    jobs.push(sendEmail(overrides.email || snap.email, ep.subject, ep.html, ep.text, (snap.sender && snap.sender.email) || snap.notifyEmail).then(function (r) { out.email = r; }));
  }
  return Promise.all(jobs).then(function () {
    const fresh = load(snap.token) || snap;
    ['sms', 'email'].forEach(function (ch) {
      if (out[ch] && out[ch].ok) { fresh.sent = (fresh.sent || []).concat([{ channel: ch, to: out[ch].to, at: new Date().toISOString() }]); }
    });
    save(fresh);
    return out;
  });
}

/** The options a customer picked ("optionIds" array, or the older single "optionId"), in the quote's own order. null when any id is unknown. */
function pickOptions(snap, ids) {
  const want = (Array.isArray(ids) ? ids : [ids]).map(function (x) { return String(x == null ? '' : x); }).filter(Boolean);
  const uniq = want.filter(function (x, i, a) { return a.indexOf(x) === i; });
  if (!uniq.length) return null;
  const picked = snap.options.filter(function (o) { return uniq.indexOf(o.id) >= 0; }).map(function (o) { return withFurn(snap, o); });
  return picked.length === uniq.length ? picked : null;
}
/** The option with the painting taken off (the customer's choice): the numbers without caulk & paint, and those lines gone. null = this option has no painting to remove. */
function withPaint(o, choice) {
  if (!choice) return o;
  if (choice !== 'off' || !o.paint) return null;
  const n = (o.padUp && o.padUp.np) ? o.padUp.np : o.paint.np;
  if (!n) return null;
  return Object.assign({}, o, { mat: n.mat, lab: n.lab, disc: n.disc, tax: n.tax, total: n.total, dep: n.dep, bal: n.bal,
    extras: (o.extras || []).filter(function (e) { return o.paint.labels.indexOf(e.label) < 0; }),
    paintOff: { save: Math.round((o.total - n.total) * 100) / 100, labels: o.paint.labels } });
}
/** The picked options with the customer's pad and painting choices applied. null when a choice is not one this quote offers. */
function applyPads(picked, pads, paints, offs) {
  pads = pads || {}; paints = paints || {}; offs = offs || {};
  const out = picked.map(function (o) { const p = withPad(o, pads[o.id]); const q = p ? withPaint(p, paints[o.id]) : null; return q ? withAddons(q, offs[o.id]) : null; });
  return out.every(Boolean) ? out : null;
}
const BAD_PAD = { status: 400, body: { error: 'bad_pad', message: 'That pad choice is no longer available. Refresh the page and choose again.' } };
function paintLine(list) {
  const off = list.filter(function (o) { return o.paintOff; });
  if (!off.length) return '';
  const m = function (n) { return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  return 'Painting removed (customer will not have us caulk & paint): ' + off.map(function (o) { return (list.length > 1 ? o.name + ' — ' : '') + 'saves ' + m(o.paintOff.save); }).join('; ');
}
function padLine(list) {
  const ups = list.filter(function (o) { return o.padUp; });
  if (!ups.length) return '';
  const m = function (n) { return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  return 'Pad upgrade: ' + ups.map(function (o) { return (list.length > 1 ? o.name + ' — ' : '') + o.padUp.name + ' (+' + m(o.padUp.add) + ')'; }).join('; ');
}
/** Does this option offer carpet pad upgrades (so the customer must choose: an upgrade or keep the included pad)? */
function padOffered(o) { return !!(o && o.pad && Array.isArray(o.pad.ups) && o.pad.ups.length); }
/** The option ids where the customer chose "Keep my included pad": an array (JSON body) or "a,b" (string). */
function parseKept(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(',');
  return list.slice(0, 12).map(function (x) { return str(String(x == null ? '' : x).trim(), 40); }).filter(Boolean);
}
function padKeptLine(list, keeps) {
  return 'Kept the included pad (saw the upgrades): ' + keeps.map(function (o) { return (list.length > 1 ? o.name + ' — ' : '') + ((o.pad && o.pad.std) || o.padName || 'included pad'); }).join('; ');
}
function isSsp(o) { return !!o && o.sellersSol === true && o.cashCarry !== true; }
const COVER_DAYS = 180;
const addrKey = require('./util/homeKey').homeKey;
function quotesLive(ids) {
  if (!ids || !ids.length) return false;
  let quotes = []; try { quotes = require('./data/syncStore').liveRecords('quotes'); } catch (e) { return false; }
  return ids.some(function (id) { const q = quotes.filter(function (x) { return x && x.quoteId === id; })[0]; return !!q && (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB'); });
}
/** Does the quote that carries a Seller’s Solutions $100 still carry it? While it is signed or a job, or once its $100 was paid. */
function coverValid(cov) {
  if (!cov) return false;
  if (quotesLive(cov.quoteIds)) return true;
  try {   // declined after the customer paid the $100: that $100 still covers the client's other quotes. Unreadable = not paid (ask again).
    const sn = cov.token ? load(cov.token) : null, ref = sn && sn.payLink && sn.payLink.ref, ids = cov.quoteIds || [], qn = String((sn && sn.qn) || cov.qn || '');
    const pays = require('./receivables/sources').snapshot().payments || {};
    return Object.keys(pays).some(function (k) {
      const p = pays[k];
      if (!p || String(p.kind || 'charge') !== 'charge' || !(Number(p.amount) > 0) || ['declined', 'voided', 'returned'].indexOf(p.state) >= 0) return false;
      if (p.manual) return (!!p.quoteId && ids.indexOf(p.quoteId) >= 0) || (!!qn && String(p.quoteNo || '') === qn);   // a check the office recorded for that quote
      return !!ref && String(p.description || '').indexOf('[ref ' + ref + ']') >= 0;                                      // paid through its deposit link
    });
  } catch (e) { return false; }
}
// Every signed page with a client, read once and kept briefly (the customer page asks on every tick).
let sspIdx = null, sspIdxAt = 0;
function signedIndex(fresh) {
  if (!fresh && sspIdx && Date.now() - sspIdxAt < 30000) return sspIdx;
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { files = []; }
  const out = [], seen = {};
  files.forEach(function (f) {
    if (!/^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f)) return;
    const sn = readJson(path.join(DIR, f), null);
    if (!sn || !sn.accepted || !sn.clientId || seen[sn.token]) return;
    seen[sn.token] = 1;
    let picked = null; try { picked = pickOptions(sn, sn.accepted.optionIds || [sn.accepted.optionId]); } catch (e) { picked = null; }
    if (!picked || !picked.some(isSsp)) return;
    const quoteIds = picked.map(function (o) { return o.qid; }).filter(Boolean);
    if (!quoteIds.length) return;
    out.push({ token: sn.token, clientId: sn.clientId, addr: addrKey(sn.address), qn: sn.qn || '', at: sn.accepted.at, quoteIds: quoteIds,
      cov: sn.accepted.depCovered || null, asked: sn.accepted.depCovered ? 0 : baseDue(sn) });
  });
  sspIdx = out; sspIdxAt = Date.now();
  return out;
}
/** The first quote of a chain of covers (D covered by B, B by A: A), as { token, qn, quoteIds }. */
function rootOf(cov, idx) {
  const by = {}; idx.forEach(function (c) { by[c.token] = c; });
  let cur = { token: cov.token, qn: cov.qn, quoteIds: cov.quoteIds || [] }; const seen = {};
  while (!seen[cur.token]) {
    seen[cur.token] = 1;
    const e = by[cur.token]; if (!e) break;
    if (!e.cov) return { token: e.token, qn: e.qn, quoteIds: e.quoteIds };
    cur = { token: e.cov.token, qn: e.cov.qn, quoteIds: e.cov.quoteIds || [] };
  }
  return cur;
}
/** Which quote carries the client's $100 now, for a cover: the first quote of the chain while it is live (or its $100 was paid);
 *  otherwise the earliest still-live quote anywhere in that chain. So declines move the $100 to ONE quote, never to each. */
function heirOf(cov, clientId, fresh) {
  const idx = signedIndex(fresh), root = rootOf(cov, idx);
  if (coverValid(root)) return root;
  const heirs = idx.filter(function (c) { return c.cov && c.clientId === clientId && c.token !== root.token && rootOf(c.cov, idx).token === root.token && quotesLive(c.quoteIds); })
    .sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); });
  return heirs[0] || null;
}
/** Does this signed page carry its own $100 now (it was never covered, or it took the $100 over)? */
function carries(c, fresh) {
  if (!quotesLive(c.quoteIds)) return false;
  if (!c.cov) return c.asked > 0;
  if (coverValid(c.cov)) return false;
  const h = heirOf(c.cov, c.clientId, fresh); return !!h && h.token === c.token;
}
/** Seller’s Solutions: a client who already signed another quote on the program for the same home (and that quote carries the
 *  $100) pays no second $100. That earlier signature, or null. Within COVER_DAYS of it. */
function sspCover(snap, fresh) {
  if (!snap || !snap.clientId) return null;
  const now = Date.now(), addr = addrKey(snap.address);
  let best = null;
  signedIndex(fresh).forEach(function (c) {
    if (c.token === snap.token || c.clientId !== snap.clientId) return;
    if (addr && c.addr && addr !== c.addr) return;   // another home of the same client: its own program, its own $100
    if (!(now - Date.parse(c.at) < COVER_DAYS * 86400000) || !carries(c, fresh)) return;
    if (!best || String(c.at) < String(best.at)) best = c;
  });
  return best ? { token: best.token, qn: best.qn, at: best.at, quoteIds: best.quoteIds } : null;
}
/** Is this signed page's Seller’s Solutions $100 covered by another quote right now? */
function coverHolds(snap) {
  const cov = snap && snap.accepted && snap.accepted.depCovered; if (!cov) return false;
  if (coverValid(cov)) return true;
  const h = heirOf(cov, snap.clientId);
  return !!h && h.token !== snap.token;   // another quote took the $100 over: still covered (by that one)
}
/** The options with the deposit a covered Seller’s Solutions client owes on them: none on the program options. */
function withCover(list, cover) {
  if (!cover) return list;
  return list.map(function (o) { return isSsp(o) ? Object.assign({}, o, { dep: 0, bal: num(o.total), depCovered: { qn: cover.qn } }) : o; });
}
function coverFor(snap, list) {
  if (snap.accepted) { const c = snap.accepted.depCovered; if (!c || !coverHolds(snap)) return null; if (coverValid(c)) return c; const h = heirOf(c, snap.clientId); return h ? { token: h.token, qn: h.qn, quoteIds: h.quoteIds } : null; }
  return (list || snap.options || []).some(isSsp) ? sspCover(snap) : null;
}
/** Several picked options behave as one job for the terms: every flooring type involved, the combined deposit and total. */
function combinedOption(picked) {
  if (picked.length === 1) return picked[0];
  const ftypes = [];
  let withTypes = true;
  picked.forEach(function (o) { if (!Array.isArray(o.ftypes)) withTypes = false; else o.ftypes.forEach(function (t) { if (ftypes.indexOf(t) < 0) ftypes.push(t); }); });
  const sum = function (k) { return Math.round(picked.reduce(function (s, o) { return s + (Number(o[k]) || 0); }, 0) * 100) / 100; };
  // Seller’s Solutions: one $100 deposit however many program options are signed together (the other options keep their own deposits)
  const ssp = picked.filter(isSsp), sspDeps = ssp.map(function (o) { return Number(o.dep) || 0; });
  const dep = ssp.length > 1 ? Math.round((sum('dep') - sspDeps.reduce(function (a, b) { return a + b; }, 0) + Math.max.apply(null, sspDeps)) * 100) / 100 : sum('dep');
  const out = { id: picked.map(function (o) { return o.id; }).join('+'), name: picked.map(function (o) { return o.name; }).join(' + '), total: sum('total'), dep: dep, bal: Math.round((sum('total') - dep) * 100) / 100, tax: sum('tax'), ship: sum('ship') };
  if (ssp.length > 1) out.sspOneDeposit = true;
  const cov = picked.filter(function (o) { return o.depCovered; })[0]; if (cov) out.depCovered = cov.depCovered;
  if (withTypes) out.ftypes = ftypes;
  if (picked.some(function (o) { return o.furn === true; })) out.furn = true;
  if (picked.some(function (o) { return o.sellersSol === true; })) out.sellersSol = true;
  if (picked.every(function (o) { return o.cashCarry === true; })) out.cashCarry = true;
  if (picked.every(function (o) { return o.matOnly === 'all'; })) out.matOnly = 'all';
  else if (picked.some(function (o) { return o.matOnly === 'all' || o.matOnly === 'some'; })) out.matOnly = 'some';
  return out;
}
/** The option(s) the customer signed, as they signed them (their pad and painting choices applied), for the invoice. null when not signed. */
function signedOptions(token) {
  const snap = load(token);
  if (!snap || !snap.accepted) return null;
  const a = snap.accepted, ids = a.optionIds || [a.optionId];
  const chosen = pickOptions(snap, ids); if (!chosen) return null;
  const pads = {}; (a.pads || []).forEach(function (p) { if (p && p.optionId) pads[p.optionId] = p.id; });
  const paints = {}; (a.paintOff || []).forEach(function (p) { if (p && p.optionId) paints[p.optionId] = 'off'; });
  const offs = {}; (a.addonsOff || []).forEach(function (x) { if (x && x.optionId) offs[x.optionId] = x.ids || []; });
  const picked = applyPads(chosen, pads, paints, offs) || chosen;
  return { signedAt: a.at, signedBy: a.name, total: num(a.total), quoteToken: shortFor(snap.token), qn: snap.qn, project: snap.project, address: snap.address,
    options: picked.map(function (o) {
      return { name: o.name, sellersSol: o.sellersSol === true && o.cashCarry !== true, rooms: (o.rooms || []).map(function (r) { return { name: r.name, product: r.product, includes: r.includes, amount: r.amount, items: r.items }; }),
        extras: o.extras || [], totalOnly: o.totalOnly, itemized: !!o.itemized, mat: o.mat, lab: o.lab, disc: o.disc, discPct: o.discPct, tax: o.tax, taxLabel: o.taxLabel, taxExempt: !!o.taxExempt,
        ship: o.ship, total: o.total, padUp: o.padUp ? { name: o.padUp.name, add: o.padUp.add } : null, paintOff: !!o.paintOff, addonsOff: o.addonsOff ? { labels: o.addonsOff.labels, save: o.addonsOff.save } : null };
    }) };
}
/** Terms for a set of picked options (the customer page asks for these while the boxes are being ticked). */
function termsForPick(token, ids, pads, paints, offs) {
  const snap = load(token) || previewLoad(token);   // a preview shows the terms too (it still cannot be signed)
  if (!snap) return { status: 404, body: { error: 'not_found', message: 'This quote link is not valid.' } };
  const chosen = pickOptions(snap, ids);
  if (!chosen) return { status: 400, body: { error: 'bad_request', message: 'Choose at least one of the options.' } };
  let picked = applyPads(chosen, pads, paints, offs);
  if (!picked) return BAD_PAD;
  picked = withCover(picked, coverFor(snap, picked));
  const c = combinedOption(picked);
  return { status: 200, body: { terms: terms.forOption(c), total: c.total, dep: c.dep, bal: c.bal } };
}

/** What each signed option came to: [{ id, name, qid, total, tax }]. Older signatures did not record it, so rebuild it from the quote page. */
function signedItems(snap) {
  const a = snap.accepted; if (!a) return [];
  if (Array.isArray(a.items) && a.items.length) return a.items;
  const ids = a.optionIds || [a.optionId];
  const opts = (snap.options || []).filter(function (o) { return ids.indexOf(o.id) >= 0; });
  return opts.map(function (o) { return { id: o.id, name: o.name, qid: o.qid || '', total: opts.length === 1 && isFinite(a.total) ? num(a.total) : num(o.total), tax: opts.length === 1 && isFinite(a.tax) && a.tax != null ? num(a.tax) : num(o.tax) }; });
}

const digits10 = function (x) { return String(x || '').replace(/\D/g, '').slice(-10); };
const normName = function (x) { return String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };

/** Which clients in the app this signed page is for: its client id, plus anyone with the same phone / email (a client entered twice). */
function clientIdsFor(snap, clients) {
  const ids = {};
  const all = clients || require('./data/syncStore').liveRecords('clients');
  const ph = digits10(snap.phone), em = String(snap.email || '').trim().toLowerCase(), nm = normName(snap.client);
  all.forEach(function (c) {
    if (!c || !c.clientId) return;
    if (snap.clientId && c.clientId === snap.clientId) { ids[c.clientId] = 1; return; }
    if (ph.length === 10 && digits10(c.phone) === ph) ids[c.clientId] = 1;
    else if (em && String(c.email || '').trim().toLowerCase() === em) ids[c.clientId] = 1;
  });
  if (nm) all.forEach(function (c) { if (c && c.clientId && normName((c.firstName || '') + ' ' + (c.lastName || '')) === nm) ids[c.clientId] = 1; });   // same name entered twice (a match still needs the quote's name, option or amount)
  return ids;
}

/** No exact link between the signature and a quote (e.g. the link was made before the quote was saved): find the quote by its
 *  option ids, the quote id / name in the link's key, the quote number or the amount. Only a clear single best match counts. */
function guessAppQuote(snap, all) {
  const a = snap.accepted; if (!a) return null;
  const items = signedItems(snap); if (!items.length) return null;
  const optIds = items.map(function (i) { return i.id; });
  const cids = clientIdsFor(snap);
  const key = String(snap.quoteKey || ''), keyRest = key.indexOf(':') > 0 ? key.slice(key.indexOf(':') + 1) : '';
  const multi = /^multi:/.test(keyRest);
  const total = Number(a.total) || 0;
  let best = null, bestScore = 0, tie = false;
  all.forEach(function (q) {
    if (!q || !q.quoteId) return;
    if (q.acceptedToken && q.acceptedToken !== snap.token) return;            // signed through a different link
    const sameClient = !!cids[q.clientId];
    const optHit = Array.isArray(q.quoteOptionIds) && q.quoteOptionIds.some(function (id) { return optIds.indexOf(id) >= 0; });
    if (!sameClient && !optHit) return;
    let s = 0;
    if (optHit) s += 100;
    if (!multi && keyRest && keyRest === q.quoteId) s += 100;
    if (sameClient) {
      const qn = normName(q.projectName);
      if (qn && ((!multi && normName(keyRest) === qn) || normName(snap.project) === qn)) s += 40;
      if (snap.qn && (String(q.rmQuoteNo || '') === String(snap.qn) || String(q.quoteNo || '') === String(snap.qn))) s += 30;
      if (total > 0 && Math.abs((Number(q.quoteTotal) || 0) - total) <= Math.max(1, total * 0.01)) s += 25;
    }
    if (s > bestScore) { best = q; bestScore = s; tie = false; } else if (s === bestScore && s > 0) tie = true;
  });
  return best && bestScore >= 40 && !tie ? best : null;
}

/** The app quotes this signature belongs to, each with the signed options that are its own: [{ q, items }]. */
function appQuotesFor(snap, quotes) {
  const all0 = quotes || require('./data/syncStore').liveRecords('quotes');
  const out = appQuotesExact(snap, all0);
  if (out.length) return out;
  const g = guessAppQuote(snap, all0);
  return g ? [{ q: g, items: signedItems(snap).map(function (i) { return Object.assign({}, i, { qid: i.qid || g.quoteId }); }), guessed: true }] : [];
}
function appQuotesExact(snap, quotes) {
  const sync = require('./data/syncStore');
  const all = quotes || sync.liveRecords('quotes');
  const items = signedItems(snap);
  const byToken = all.filter(function (x) { return x && x.shareToken === snap.token; });
  const out = [], used = {};
  const add = function (q, its) { if (q && !used[q.quoteId] && its.length) { used[q.quoteId] = 1; out.push({ q: q, items: its }); } };
  if (items.some(function (i) { return i.qid; })) {                        // we know exactly which quote each option came from
    items.map(function (i) { return i.qid; }).filter(function (x, i, a) { return x && a.indexOf(x) === i; }).forEach(function (qid) {
      add(all.filter(function (x) { return x && x.quoteId === qid; })[0], items.filter(function (i) { return i.qid === qid; }));
    });
    return out;
  }
  if (byToken.length <= 1) { byToken.forEach(function (q) { add(q, items); }); return out; }
  // Older multi-quote link: the options are named "<quote name> — <option>"
  byToken.forEach(function (q) {
    const label = String(q.projectName || '').trim() || ('Quote #' + q.quoteNo);
    add(q, items.filter(function (i) { return String(i.name).indexOf(label.slice(0, 40) + ' \u2014 ') === 0 || String(i.name) === label.slice(0, 80); }));
  });
  if (!out.length) byToken.forEach(function (q) { add(q, items); });
  return out;
}

/** The full Catalog pad name for an upgrade the customer picked (the id is the pad's catseq). */
function padStyleFor(catseq, fallback) {
  try {
    const hit = require('./padUpgrades').get().pads.filter(function (p) { return p.catseq === String(catseq); })[0];
    return str((hit && (hit.style || hit.label)) || fallback || '', 200);
  } catch (e) { return str(fallback || '', 200); }
}
/** The pad the customer chose for this app quote (one of its signed options), or null when they kept the pad that was quoted. */
function chosenPadFor(snap, items) {
  const pads = (snap.accepted && snap.accepted.pads) || [];
  const mine = pads.filter(function (p) { return (items || []).some(function (i) { return i.id === p.optionId; }); })[0];
  return mine && mine.id ? { catseq: String(mine.id), name: str(mine.style || padStyleFor(mine.id, mine.name) || mine.name, 200), add: mine.add } : null;
}
/** The quote's saved measurements with the customer's pad in place of the quoted one, so the pick ticket and the order use the pad they bought. null = nothing to change. */
/** The saved quote with caulk & paint switched off, when the customer took it off. base = the snapshot so far (with the customer's pad), or null to start from the quote's own. */
function snapshotWithoutPaint(q, base) {
  const s0 = base || (q && q.snapshot); if (!s0 || typeof s0 !== 'object') return base || null;
  if (!s0.cpQR && !(Number(s0.cpStairs) > 0)) return base || null;
  return Object.assign({}, s0, { cpQR: false, cpStairs: 0 });
}
/** The saved quote with the optional add-ons the customer took off removed (they are extras lines with these ids). */
function snapshotWithoutAddons(q, base, ids) {
  const s0 = base || (q && q.snapshot); if (!s0 || typeof s0 !== 'object' || !ids || !ids.length) return base || null;
  const ex = Array.isArray(s0.refinishExtras) ? s0.refinishExtras : [];
  if (!ex.some(function (x) { return x && ids.indexOf(x.id) >= 0; })) return base || null;
  return Object.assign({}, s0, { refinishExtras: ex.filter(function (x) { return !(x && ids.indexOf(x.id) >= 0); }) });
}
function snapshotWithPad(q, pick) {
  if (!pick || !q || !q.snapshot || typeof q.snapshot !== 'object') return null;
  const cur = q.snapshot.padProduct;
  if (cur && String(cur.catseq) === pick.catseq) return null;
  // price left empty on purpose: the app fills it from the catalog the next time the quote is opened
  return Object.assign({}, q.snapshot, { padProduct: { catseq: pick.catseq, name: pick.name, cost: null, uom: (cur && cur.uom) || 'SY' } });
}

/** The customer signed: flip the matching quote(s) in the app to ACCEPTED (it syncs to every device and to Home). Best effort. */
/** force = the signed copy is the truth: also rewrite a quote that is already a job (its figures, options and commission become what was signed; it stays a job). */
function markAppQuoteAccepted(snap, taxOnly, force) {
  try {
    const sync = require('./data/syncStore');
    const a = snap.accepted; if (!a) return;
    const targets = appQuotesFor(snap);
    if (targets.length === 1 && targets[0].guessed) {   // write the quote id onto the signed page so it is never lost again
      const qid = targets[0].q.quoteId;
      a.items = signedItems(snap).map(function (i) { return Object.assign({}, i, { qid: i.qid || qid }); });
      (snap.options || []).forEach(function (o) { if ((a.optionIds || [a.optionId]).indexOf(o.id) >= 0 && !o.qid) o.qid = qid; });
      if (!snap.clientId && targets[0].q.clientId) snap.clientId = targets[0].q.clientId;
      try { save(snap); } catch (e) { /* best effort */ }
      logger.info('quote_accept_linked', { token: snap.token, quoteId: qid });
    }
    const multi = targets.length > 1;
    targets.forEach(function (t) {
      const q = t.q, its = t.items;
      if (!force && require('./undoSale').undoneSignature(q, snap.token, a.at)) return;   // its sale was undone (opened in error): this signature doesn't re-open it
      const names = its.map(function (i) { return i.name; });
      const tax = multi || !(isFinite(a.tax) && a.tax != null) ? num(its.reduce(function (s2, i) { return s2 + (Number(i.tax) || 0); }, 0)) : num(a.tax);
      const total = multi || !(isFinite(a.total) && a.total > 0) ? num(its.reduce(function (s2, i) { return s2 + (Number(i.total) || 0); }, 0)) : a.total;
      const padPick = chosenPadFor(snap, its);
      const paintOffs = (a.paintOff || []).filter(function (p) { return its.some(function (i) { return i.id === p.optionId; }); });
      const addOffs = (a.addonsOff || []).filter(function (p) { return its.some(function (i) { return i.id === p.optionId; }); });
      let padSnap = paintOffs.length ? snapshotWithoutPaint(q, snapshotWithPad(q, padPick)) : snapshotWithPad(q, padPick);
      if (addOffs.length) padSnap = snapshotWithoutAddons(q, padSnap, [].concat.apply([], addOffs.map(function (x) { return x.ids || []; })));
      if (q.status === 'CONVERTED_TO_JOB' && !force) {   // already a job: never flip it back; a catch-up may still record the tax that was charged
        const fixPad = !!padSnap && !q.acceptedPadCatseq && !!padPick;
        if ((!taxOnly || 'acceptedTax' in q) && !fixPad) return;
        const patch = { updatedAt: sync.stampAfter(q.updatedAt) };
        if (taxOnly && !('acceptedTax' in q)) patch.acceptedTax = tax;
        if (fixPad) { patch.snapshot = padSnap; patch.acceptedPadCatseq = padPick.catseq; patch.acceptedPadName = padPick.name; }
        sync.pushChanges('quotes', [Object.assign({}, q, patch)], []);
        return;
      }
      const rec = Object.assign({}, q, {
        status: q.status === 'CONVERTED_TO_JOB' ? 'CONVERTED_TO_JOB' : 'ACCEPTED', closedAt: q.closedAt || a.at, acceptedAt: a.at, acceptedBy: a.name, acceptedToken: snap.token,
        acceptedOptionName: multi || its.length === 1 ? names.join(' + ') : a.optionName, acceptedOptions: names, acceptedTotal: total, acceptedPad: a.padText || null, acceptedAddonsOff: addOffs.length ? (a.addonText || true) : null, acceptedPaintOff: paintOffs.length ? (a.paintText || true) : null, acceptedColors: a.colorText || null, acceptedPayBy: a.payBy === 'check' ? 'check' : null,
        acceptedCommission: require('./deals').commissionFor(q.commission, names, (a.pads || []).filter(function (p) { return its.some(function (i) { return i.id === p.optionId; }); }), paintOffs, addOffs),
        acceptedTax: tax,   // the sales tax actually charged on what they signed
        shareToken: q.shareToken || snap.token,
        updatedAt: sync.stampAfter(q.updatedAt),
      });
      if (padSnap) { rec.snapshot = padSnap; if (padPick) { rec.acceptedPadCatseq = padPick.catseq; rec.acceptedPadName = padPick.name; } }   // the pad they chose becomes the quote's pad
      if ((snap.options.length > 1 || multi || force) && isFinite(total) && total > 0) rec.quoteTotal = total;   // several options: the sold amount is what they signed
      if (a.depCovered) rec.depCoveredBy = { qn: a.depCovered.qn, quoteIds: a.depCovered.quoteIds || [], own: num(a.depAmount) || 0 };   // own: a deposit still due on this quote (its other options)   // Seller’s Solutions: its $100 was asked on the client's other quote
      sync.pushChanges('quotes', [rec], []);
    });
  } catch (e) { logger.warn('quote_accept_sync_failed', { msg: e && e.message }); }
}

/** Every signed quote page that belongs to one client: by the client's id, phone, email, the quote it was signed for, or (no id) name. Newest first.
 *  Any whose app quote isn't marked Accepted yet is fixed on the way (repair). */
function signedForClient(c) {
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { return []; }
  const sync = require('./data/syncStore');
  const quotes = sync.liveRecords('quotes'), clients = sync.liveRecords('clients');
  const live = {}; clients.forEach(function (x) { if (x && x.clientId) live[x.clientId] = 1; });
  const id = String(c.clientId || ''), ph = digits10(c.phone), em = String(c.email || '').trim().toLowerCase(), nm = normName(c.name);
  return files.filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }).map(function (f) { return readJson(path.join(DIR, f), null); })
    .filter(function (sn) {
      if (!sn || !sn.accepted) return false;
      if (id && sn.clientId === id) return true;
      if ((ph.length === 10 && digits10(sn.phone) === ph) || (em && String(sn.email || '').trim().toLowerCase() === em)) return true;
      if ((!sn.clientId || !live[sn.clientId]) && nm && normName(sn.client) === nm) return true;
      return !!id && appQuotesFor(sn, quotes).some(function (t) { return t.q.clientId === id; });
    })
    .sort(function (a, b) { return String(b.accepted.at).localeCompare(String(a.accepted.at)); })
    .map(function (sn) {
      repair(sn, quotes);
      const a = sn.accepted, targets = appQuotesFor(sn, quotes);
      const qidOf = {}; targets.forEach(function (t) { t.items.forEach(function (i) { qidOf[i.id] = t.q.quoteId; }); });
      const items = signedItems(sn).map(function (i) { return Object.assign({}, i, { qid: i.qid || qidOf[i.id] || '' }); });
      return { token: sn.token, qn: sn.qn || '', project: sn.project || '', client: sn.client || '', by: a.name || '', at: a.at, total: a.total, tax: a.tax == null ? null : a.tax,
        optionName: a.optionName || '', options: items.map(function (i) { return i.name; }), quoteIds: items.map(function (i) { return i.qid; }).filter(function (x, i, arr) { return x && arr.indexOf(x) === i; }),
        items: items.map(function (i) { return { name: i.name, qid: i.qid || '', total: i.total, tax: i.tax }; }), pad: a.padText || null, check: checkLine(sn) };
    });
}

/** Every signed page on the server, newest first, with the app quote(s) it is attached to (for Tools -> Signed quotes). */
function allSigned() {
  const sync = require('./data/syncStore');
  const quotes = sync.liveRecords('quotes'), clients = {};
  sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) clients[c.clientId] = c; });
  const cname = function (id) { const c = clients[id]; return c ? ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.companyName || '' : ''; };
  return acceptedSince('').sort(function (a, b) { return String(b.accepted.at).localeCompare(String(a.accepted.at)); }).map(function (sn) {
    repair(sn, quotes);
    const fresh = sync.liveRecords('quotes');
    const targets = appQuotesFor(sn, fresh);
    const a = sn.accepted;
    return { token: sn.token, client: sn.client || '', phone: sn.phone || '', email: sn.email || '', clientId: sn.clientId || '', clientName: cname(sn.clientId),
      project: sn.project || '', qn: sn.qn || '', by: a.name || '', at: a.at, total: a.total, options: signedItems(sn).map(function (i) { return i.name; }),
      seller: (sn.sender && sn.sender.name) || '',
      attached: targets.map(function (t) { const q = t.q; return { quoteId: q.quoteId, quoteNo: q.quoteNo || null, projectName: q.projectName || '', clientId: q.clientId || '', clientName: cname(q.clientId), status: q.status || '', guessed: !!t.guessed }; }) };
  });
}
/** Someone says which quote a signature belongs to: attach it (the quote record can come along if the server doesn't have it yet). */
function attach(token, quoteId, quoteRec) {
  const snap = load(token);
  if (!snap || !snap.accepted) return { status: 404, body: { error: 'not_found', message: 'That signed quote wasn\u2019t found.' } };
  const sync = require('./data/syncStore');
  quoteId = str(quoteId, 80);
  let q = sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === quoteId; })[0];
  if (!q && quoteRec && quoteRec.quoteId === quoteId) { sync.pushChanges('quotes', [quoteRec], []); q = sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === quoteId; })[0]; }
  if (!q) return { status: 400, body: { error: 'no_quote', message: 'That quote isn\u2019t on the server yet. Open the app on the phone that made it, then try again.' } };
  if (q.acceptedToken && q.acceptedToken !== snap.token) return { status: 409, body: { error: 'other_signature', message: 'That quote is already attached to a different signature.' } };
  const a = snap.accepted;
  a.items = signedItems(snap).map(function (i) { return Object.assign({}, i, { qid: quoteId }); });
  (snap.options || []).forEach(function (o) { if ((a.optionIds || [a.optionId]).indexOf(o.id) >= 0) o.qid = quoteId; });
  if (q.clientId) snap.clientId = q.clientId;
  save(snap);
  markAppQuoteAccepted(snap);
  logger.info('quote_signature_attached', { token: snap.token, quoteId: quoteId });
  const now = sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === quoteId; })[0];
  return { status: 200, body: { ok: true, quote: now } };
}

/** Make sure the app quote(s) for a signed page say Accepted. Returns true when something was fixed. */
function repair(sn, quotes) {
  if (!sn || !sn.accepted) return false;
  const ts = appQuotesFor(sn, quotes);
  const stale = ts.some(function (t) { return !require('./undoSale').undoneSignature(t.q, sn.token, sn.accepted.at) && (t.guessed || (t.q.status !== 'CONVERTED_TO_JOB' && (t.q.status !== 'ACCEPTED' || t.q.acceptedToken !== sn.token))); });
  if (stale) markAppQuoteAccepted(sn);
  return stale;
}
/** Every signed page: fix any app quote that isn't marked Accepted (runs at start-up and every half hour). */
/**
 * The app quotes a customer link shows: the options it was built from (their quote ids), and any quote that points at it.
 */
function linkQuotes(snap, quotes) {
  const all = quotes || require('./data/syncStore').liveRecords('quotes');
  const ids = {}; (snap.options || []).forEach(function (o) { if (o && o.qid) ids[o.qid] = 1; });
  return all.filter(function (q) { return q && !q.deleted && (ids[q.quoteId] || (snap.token && q.shareToken === snap.token)); });
}
/**
 * A quote still marked Draft whose customer link has been opened by someone else (views only count devices that aren't
 * ours: never a signed-in team member, never a link preview bot) was plainly sent: mark it Sent, dated when the link was
 * first opened (or the first time it was sent, when that is known). Only Drafts are touched. Returns how many were changed.
 */
function markViewedSent(snap, quotes) {
  try {
    if (!snap || !(Number(snap.views) > 0)) return 0;
    const sync = require('./data/syncStore');
    const firstOpen = (Array.isArray(snap.viewLog) && snap.viewLog[0] && snap.viewLog[0].at) || snap.viewedAt || null;
    const firstSent = ((snap.sent || [])[0] || {}).at || null;
    const recs = linkQuotes(snap, quotes).filter(function (q) { return q.status === 'DRAFT'; }).map(function (q) {
      return Object.assign({}, q, { status: 'SENT', sentAt: q.sentAt || firstSent || firstOpen || new Date().toISOString(), sentBy: q.sentBy || 'customer_opened_link',
        shareToken: q.shareToken || snap.token, updatedAt: sync.stampAfter(q.updatedAt) });
    });
    if (!recs.length) return 0;
    sync.pushChanges('quotes', recs, []);
    logger.info('quote_marked_sent_on_view', { token: snap.token, quotes: recs.map(function (q) { return q.quoteNo; }) });
    return recs.length;
  } catch (e) { logger.warn('quote_view_sent_failed', { msg: e && e.message }); return 0; }
}
/** Every link the customer has opened: any quote it shows that is still a Draft becomes Sent (see markViewedSent). */
function viewedSentAll() {
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { return 0; }
  const quotes = require('./data/syncStore').liveRecords('quotes');
  if (!quotes.some(function (q) { return q && q.status === 'DRAFT'; })) return 0;
  let n = 0;
  files.filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }).forEach(function (f) {
    const sn = readJson(path.join(DIR, f), null); if (sn && Number(sn.views) > 0 && !clientGone(sn)) n += markViewedSent(sn, quotes);
  });
  if (n) logger.info('quote_viewed_sent_repair', { fixed: n });
  return n;
}
/**
 * Quotes made with the Copy button before it had its own marker were saved as "copiedFrom" (which means "a changed copy of a
 * sent quote that REPLACES it"), so sending the copy marked the original replaced and pointed the original's link at the copy.
 * Those copies have no copiedFromNo. Put them right: the copy becomes duplicatedFrom, the original is no longer replaced by
 * it, and the original's link works again (unless it was signed). Runs until there is nothing left to fix.
 */
function copyRepair() {
  const sync = require('./data/syncStore');
  const all = sync.liveRecords('quotes'), byId = {}; all.forEach(function (q) { if (q && q.quoteId) byId[q.quoteId] = q; });
  const recs = []; let links = 0;
  all.forEach(function (q) {
    if (!q || !q.copiedFrom || q.copiedFromNo != null) return;
    const o = byId[q.copiedFrom];
    recs.push(Object.assign({}, q, { copiedFrom: null, duplicatedFrom: q.copiedFrom, duplicatedFromNo: o ? o.quoteNo || null : null, updatedAt: sync.stampAfter(q.updatedAt) }));
    if (o && o.replacedBy === q.quoteId) recs.push(Object.assign({}, o, { replacedBy: null, updatedAt: sync.stampAfter(o.updatedAt) }));
    if (o && o.shareToken && q.shareToken && o.shareToken !== q.shareToken) {
      const p = load(o.shareToken);
      if (p && !p.accepted && p.supersededBy === q.shareToken) { p.supersededBy = null; writeJson(fileFor(p.token), p); links++; }
    }
  });
  if (recs.length) { sync.pushChanges('quotes', recs, []); logger.info('quote_copy_repair', { quotes: recs.length, links: links }); }
  return { quotes: recs.length, links: links };
}
function repairAll() {
  try { copyRepair(); } catch (e) { logger.warn('quote_copy_repair_failed', { msg: e && e.message }); }
  try { viewedSentAll(); } catch (e) { /* best effort */ }
  let n = 0;
  try { const quotes = require('./data/syncStore').liveRecords('quotes'); acceptedSince('').forEach(function (sn) { if (repair(sn, quotes)) n++; }); } catch (e) { logger.warn('quote_repair_failed', { msg: e && e.message }); }
  if (n) logger.info('quote_repair', { fixed: n });
  return n;
}

/** Signed share snapshots since a time (newest data straight from the saved quote pages). */
/** The customer this page was sent for has been deleted from the app: its signed / waiting entries are hidden everywhere. */
function clientGone(sn) {
  try { const id = sn && (sn.clientId || clientIdFromKey(sn.quoteKey)); return !!id && require('./data/syncStore').isDeleted('clients', id); } catch (e) { return false; }
}
/**
 * Every signed quote page as money a client owes: for matching bank deposits to clients (bankMatch.suggest). Read only (no repairs).
 * dep = what the customer was asked to pay when they signed (pad upgrades, options taken off and several options signed together
 * included, so it can differ from the quote's own deposit field); total = what they signed for. [{ token, clientId, qn, quoteNos,
 * quoteIds, project, at, total, dep, payRef }]
 */
function signedDeposits(quotes) {
  let all = quotes; if (!all) { try { all = require('./data/syncStore').liveRecords('quotes'); } catch (e) { all = []; } }
  return acceptedSince('').map(function (sn) {
    try {
      if (sn.supersededBy) return null;
      const a = sn.accepted; let targets = [];
      try { targets = appQuotesFor(sn, all); } catch (e) { targets = []; }
      const qs = targets.map(function (t) { return t.q; }).filter(function (q) { return q && !q.deletedAt; });
      if (qs.length && qs.every(function (q) { return ['DECLINED', 'EXPIRED', 'CANCELLED'].indexOf(String(q.status || '').toUpperCase()) >= 0; })) return null;
      const clientId = sn.clientId || (qs[0] && qs[0].clientId) || '';
      if (!clientId) return null;
      let dep = 0; try { dep = depDue(sn); } catch (e) { dep = 0; }
      return { token: sn.token, clientId: clientId, qn: String(sn.qn || (qs[0] && qs[0].quoteNo) || ''), quoteNos: qs.map(function (q) { return String(q.quoteNo || ''); }).filter(Boolean),
        quoteIds: qs.map(function (q) { return q.quoteId; }), project: sn.project || (qs[0] && qs[0].projectName) || '', at: a.at, total: num(a.total) || 0, dep: dep || 0, payRef: (sn.payLink && sn.payLink.ref) || '' };
    } catch (e) { return null; }
  }).filter(Boolean);
}
function acceptedSince(sinceISO) {
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { return []; }
  return files.filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }).map(function (f) { return readJson(path.join(DIR, f), null); })
    .filter(function (sn) { return sn && sn.accepted && String(sn.accepted.at) > String(sinceISO) && !clientGone(sn); });
}

function accept(token, optionIds, name, req, extra, pads) {
  const r = acceptInner(token, optionIds, name, req, extra, pads);
  if (r && r.status !== 200 && r.status !== 404) {
    try {
      const snap = load(token);
      if (snap && !(r.body && r.body.error === 'already_accepted')) {
        snap.attempts = (Array.isArray(snap.attempts) ? snap.attempts : []).concat([{ at: new Date().toISOString(), error: r.body && r.body.error || 'error', message: r.body && r.body.message || '', name: String(name || '').slice(0, 80) }]).slice(-20);
        save(snap);
        logger.warn('quote_accept_refused', { token: snap.token, error: r.body && r.body.error });
      }
    } catch (e) { /* best effort */ }
  }
  return r;
}
/** Things the customer did on the page that matter to us (e.g. tapped Pay deposit). */
function recordEvent(token, kind) {
  const snap = load(token); if (!snap) return false;
  kind = String(kind || '').replace(/[^a-z_]/g, '').slice(0, 20); if (!kind) return false;
  snap.events = (Array.isArray(snap.events) ? snap.events : []).concat([{ at: new Date().toISOString(), kind: kind, signed: !!snap.accepted }]).slice(-50);
  save(snap);
  return true;
}
/** Quote links customers opened (or tried to sign) but haven't signed, newest first (Tools -> Signed quotes). */
function waitingLinks(days) {
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { return []; }
  const since = Date.now() - (days || 45) * 864e5;
  const sync = require('./data/syncStore');
  const quotes = sync.liveRecords('quotes'), clients = {};
  sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) clients[c.clientId] = c; });
  return files.filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }).map(function (f) { return readJson(path.join(DIR, f), null); })
    .filter(function (sn) { return sn && !sn.accepted && !sn.supersededBy && !clientGone(sn) && Date.parse(sn.updatedAt || sn.createdAt) >= since && ((sn.views || 0) > 0 || (sn.attempts || []).length || (sn.events || []).length); })
    .sort(function (a, b) { return String(b.viewedAt || b.updatedAt).localeCompare(String(a.viewedAt || a.updatedAt)); })
    .map(function (sn) {
      const c = clients[sn.clientId];
      const qs0 = quotes.filter(function (q) { return q && (q.shareToken === sn.token || (sn.options || []).some(function (o) { return o.qid && o.qid === q.quoteId; })); });
      return { token: sn.token, client: sn.client || '', clientId: sn.clientId || '', clientName: c ? ((c.firstName || '') + ' ' + (c.lastName || '')).trim() : '', project: sn.project || '',
        createdAt: sn.createdAt, views: sn.views || 0, viewedAt: sn.viewedAt || null, seller: (sn.sender && sn.sender.name) || '',
        total: (sn.options || []).reduce(function (m, o) { return Math.max(m, Number(o.total) || 0); }, 0),
        attempts: (sn.attempts || []).slice(-3), payTaps: (sn.events || []).filter(function (e) { return e.kind === 'pay'; }).length,
        quotes: qs0.map(function (q) { return { quoteId: q.quoteId, quoteNo: q.quoteNo, projectName: q.projectName || '' }; }) };
    });
}

function acceptInner(token, optionIds, name, req, extra, pads) {
  const snap = load(token);
  if (!snap) return { status: 404, body: { error: 'not_found', message: 'This quote link is not valid.' } };
  if (snap.accepted) return { status: 409, body: { error: 'already_accepted', message: 'This quote has already been accepted.' } };
  if (snap.supersededBy) return { status: 409, body: { error: 'superseded', message: 'A newer version of this quote was sent.', newerToken: snap.supersededBy } };
  const chosen = pickOptions(snap, optionIds);
  const nm = String(name || '').trim();
  if (!chosen) return { status: 400, body: { error: 'bad_request', message: 'Choose at least one of the options.' } };
  let picked = applyPads(chosen, pads, parsePads(extra && extra.paints), parseOffs(extra && extra.offs));
  if (!picked) return BAD_PAD;
  // Carpet pad is a required choice: every option that offers upgrades needs an upgrade OR "keep my included pad".
  // Only pages that ask for the choice send padAsk; a quote page opened before that (old dropdown, standard pad
  // already selected) signs with the included pad, as it always did.
  const kept = parseKept(extra && extra.padKept);
  const padMiss = (extra && extra.padAsk) ? chosen.filter(function (o) { return padOffered(o) && !(pads && pads[o.id]) && kept.indexOf(o.id) < 0; }) : [];
  if (padMiss.length) return { status: 400, body: { error: 'pad_required', message: 'Please confirm your pad selection' + (chosen.length > 1 ? ' for ' + padMiss.map(function (o) { return o.name; }).join(', ') : '') + '.' } };
  const cover = picked.some(isSsp) ? sspCover(snap, true) : null;   // Seller’s Solutions: no second $100 for a client who already signed on the program
  const waived = cover ? Math.max.apply(null, picked.filter(isSsp).map(function (o) { return Number(o.dep) || 0; })) : 0;
  picked = withCover(picked, cover);
  // Color TBD: the customer must choose a color for every TBD room from the list we offered. No list (or no choice) = not signable.
  const colorSel = extra && extra.colors && typeof extra.colors === 'object' ? extra.colors : {};
  const chosenColors = [];
  for (let i = 0; i < picked.length; i++) {
    const o = picked[i]; if (!o || !o.colorTbd) continue;
    const picks = o.colorPicks || [];
    if (!picks.length || picks.some(function (p) { return !p.colors || !p.colors.length; })) return { status: 409, body: { error: 'color_tbd', message: 'Your flooring color has not been finalized yet, so this quote can\u2019t be signed just yet. We\u2019ll add your color and send you an updated quote to sign.' } };
    for (let j = 0; j < picks.length; j++) {
      const v = str(colorSel[o.id + '|' + picks[j].id], 80);
      if (!v) return { status: 400, body: { error: 'color_required', message: 'Please choose your color for ' + picks[j].room + '.' } };
      if (picks[j].colors.indexOf(v) < 0) return { status: 400, body: { error: 'color_required', message: 'That color is not one of the choices for ' + picks[j].room + '. Please pick again.' } };
      chosenColors.push({ optionId: o.id, optionName: o.name, pickId: picks[j].id, room: picks[j].room, style: picks[j].style, color: v });
    }
  }
  if (nm.length < 2) return { status: 400, body: { error: 'bad_request', message: 'Please type your full name.' } };
  const opt = combinedOption(picked);   // one option, or the picked ones treated as a single job
  const ack = terms.checkAcknowledgment(terms.forOption(opt), extra);
  if (!ack.ok) return { status: 400, body: { error: 'terms_required', message: ack.message } };
  const ip = (req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
  snap.accepted = { optionId: picked[0].id, optionIds: picked.map(function (o) { return o.id; }), optionName: opt.name, total: opt.total, tax: num(opt.tax), name: nm.slice(0, 120), at: new Date().toISOString(), ip: ip, terms: ack.record };
  snap.accepted.items = picked.map(function (o) { return { id: o.id, name: o.name, qid: o.qid || '', total: num(o.total), tax: num(o.tax) }; });   // what each signed option came to (pad choice included)
  const padUps = picked.filter(function (o) { return o.padUp; });
  if (padUps.length) {
    snap.accepted.pads = padUps.map(function (o) { return { optionId: o.id, optionName: o.name, id: o.padUp.id, name: o.padUp.name, style: padStyleFor(o.padUp.id, o.padUp.name), add: o.padUp.add }; });
    snap.accepted.padText = padLine(picked);
    snap.accepted.dep = opt.dep;
  }
  if (!padUps.length && picked.some(function (o) { return o.paintOff || o.addonsOff; })) snap.accepted.dep = opt.dep;
  const padKeeps = picked.filter(function (o) { return padOffered(o) && !o.padUp && kept.indexOf(o.id) >= 0; });
  if (padKeeps.length) {   // the customer saw the upgrades and chose to keep the pad that was quoted
    snap.accepted.padKept = padKeeps.map(function (o) { return { optionId: o.id, optionName: o.name, name: (o.pad && o.pad.std) || o.padName || 'included pad' }; });
    snap.accepted.padKeptText = padKeptLine(picked, padKeeps);
  }
  const addOffs = picked.filter(function (o) { return o.addonsOff; });
  if (addOffs.length) {   // optional add-ons the customer took off: on the signed record, so the office, the commission and the work order leave them out
    snap.accepted.addonsOff = addOffs.map(function (o) { return { optionId: o.id, optionName: o.name, ids: o.addonsOff.ids, labels: o.addonsOff.labels, save: o.addonsOff.save, cb: o.addonsOff.cb }; });
    snap.accepted.addonText = addonLine(picked);
  }
  const paintOffs = picked.filter(function (o) { return o.paintOff; });
  if (paintOffs.length) {   // the customer took the caulk & paint off: on the signed record, so the office and the work order leave it out
    snap.accepted.paintOff = paintOffs.map(function (o) { return { optionId: o.id, optionName: o.name, save: o.paintOff.save, labels: o.paintOff.labels, padId: o.padUp ? o.padUp.id : '' }; });
    snap.accepted.paintText = paintLine(picked);
  }
  if (chosenColors.length) {   // what the customer picked from their samples: on the signed record, for the office to put on the quote
    snap.accepted.colors = chosenColors;
    snap.accepted.colorText = colorText(chosenColors, picked.length > 1);
  }
  snap.accepted.depAmount = num(opt.dep);   // what the customer is asked to pay now: the payment link is made for this amount
  if (cover) snap.accepted.depCovered = { token: cover.token, qn: cover.qn, quoteIds: cover.quoteIds, at: cover.at, waived: num(waived) };
  if (extra && extra.payBy === 'check' && num(opt.dep) > 0) { snap.accepted.payBy = 'check'; snap.accepted.payByAt = snap.accepted.at; }   // they will hand us a check
  save(snap);
  sspIdx = null;   // a new signature: the next cover check reads it
  markAppQuoteAccepted(snap);   // the quote in the app becomes Accepted (and Home counts it) without anyone having to remember
  const signedLink = linkFor(req, snap.token);
  // Tell the office (best effort).
  const to = snap.notifyEmail || process.env.QUOTE_NOTIFY_EMAIL || '';
  const notify = [to, snap.sender && snap.sender.email].filter(function (x, i, a) { return x && a.indexOf(x) === i; });
  if (notify.length && providers().email) {
    const money = '$' + opt.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    notify.forEach(function (addr) {
      sendEmail(addr, 'Quote accepted — ' + (snap.client || 'customer') + ' — ' + opt.name,
        '<p><b>' + escHtml(nm) + '</b> accepted <b>' + escHtml(opt.name) + '</b> (' + money + ') on quote #' + escHtml(snap.qn) + ' for ' + escHtml(snap.client) + '.' + (snap.accepted.padText ? ' <b>' + escHtml(snap.accepted.padText) + '</b>.' : '') + (snap.accepted.padKeptText ? ' ' + escHtml(snap.accepted.padKeptText) + '.' : '') + (snap.accepted.paintText ? ' <b>' + escHtml(snap.accepted.paintText) + '</b>.' : '') + (snap.accepted.addonText ? ' <b>' + escHtml(snap.accepted.addonText) + '</b>.' : '') + (snap.accepted.colorText ? ' <b>COLOR CHOSEN \u2014 ' + escHtml(snap.accepted.colorText) + '.</b> Put it on the quote (untick Color TBD) before ordering.' : '') + (ack.record ? ' Terms &amp; Expectations (' + escHtml(ack.record.scope) + ') acknowledged and initialed.' : '') + (checkLine(snap) ? ' <b>' + escHtml(checkLine(snap)) + '.</b>' : '') + '</p><p><a href="' + escHtml(signedLink) + '">View / print the signed quote</a></p>',
        nm + ' accepted ' + opt.name + ' (' + money + ') on quote #' + snap.qn + ' for ' + snap.client + '.' + (snap.accepted.padText ? ' ' + snap.accepted.padText + '.' : '') + (snap.accepted.padKeptText ? ' ' + snap.accepted.padKeptText + '.' : '') + (snap.accepted.paintText ? ' ' + snap.accepted.paintText + '.' : '') + (snap.accepted.addonText ? ' ' + snap.accepted.addonText + '.' : '') + (snap.accepted.colorText ? ' COLOR CHOSEN: ' + snap.accepted.colorText + ' - put it on the quote (untick Color TBD) before ordering.' : '') + (ack.record ? ' Terms & Expectations (' + ack.record.scope + ') acknowledged and initialed.' : '') + (checkLine(snap) ? ' ' + checkLine(snap) + '.' : '') + '\n\nSigned quote: ' + signedLink).catch(function () { /* ignore */ });
    });
  }
  return { status: 200, body: { ok: true, accepted: acceptedView(snap), payUrl: payHrefFor(snap) } };
}

/** For the $100 Down list: was this signed page's Seller’s Solutions $100 waived (covered by another quote) as things stand now? */
function depositWaived(token) { const sn = token ? load(token) : null; return !!(sn && sn.accepted && sn.accepted.depCovered && coverHolds(sn)); }
// ---- COMMERCIAL DEMO: texts and e-mails go to the local outbox (simulated), never to a provider ----
if (process.env.COMMERCIAL_DEMO === '1') {
  const __obFile = require('path').join(require('path').dirname(require('./config').ai.dataDir), 'demo_outbox.jsonl');
  const __ob = function (m) { try { require('fs').appendFileSync(__obFile, JSON.stringify(Object.assign({ at: new Date().toISOString(), simulated: true }, m)) + '\n'); } catch (e) { /* best effort */ } };
  providers = function () { return { sms: true, email: true }; };
  sendSms = function (to, text) { const p = toE164(to); if (!p) return Promise.resolve({ ok: false, reason: 'bad_phone', message: 'That mobile number does not look right.' }); __ob({ channel: 'text', to: p, text: String(text || '').slice(0, 4000) }); return Promise.resolve({ ok: true, to: p, simulated: true }); };
  sendEmail = function (to, subject, html, text) { if (!validEmail(to)) return Promise.resolve({ ok: false, reason: 'bad_email', message: 'That email address does not look right.' }); __ob({ channel: 'email', to: String(to).trim(), subject: String(subject || '').slice(0, 300), text: String(text || '').slice(0, 6000) }); return Promise.resolve({ ok: true, to: String(to).trim(), simulated: true }); };
}

module.exports = { signedDeposits, copyRepair, markViewedSent, viewedSentAll, previewCreate, previewLoad, previewView, previewLink, PREVIEW_RE, depositWaived, currentCover: function (snap) { return snap && snap.accepted ? coverFor(snap) : null; }, setPayBy, checkLine, depDue, signedOptions, shortFor, reuse, supersede, payTarget, payHrefFor, recordPing, recordEvent, waitingLinks, allSigned, attach, repair, repairAll, guessAppQuote, signedForClient, appQuotesFor, signedItems, previewHead, parsePads, parseOffs, withAddons, withPad, acceptedSince, markAppQuoteAccepted, viewsOf, viewText, viewSummary, recordView, isBot, _text: { smsText: smsText, emailParts: emailParts }, baseUrl, create, load, publicView, ownerView, deliver, accept, termsForPick, providers, linkFor, sendEmail, toE164, validEmail, sanitizeOptions, TOKEN_RE, sendSms , DIR , save };
